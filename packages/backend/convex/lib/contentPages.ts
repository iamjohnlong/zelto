import type { ModelDef } from "@zelto/core";
import type { Doc, Id } from "../_generated/dataModel";
import {
  CANDIDATE_LIMIT,
  ContentQueryError,
  compareSortKeys,
  DEFAULT_PAGE_SIZE,
  driverIds,
  type FilterKey,
  type FindArgs,
  type FindPlan,
  filterViews,
  loadView,
  loadViews,
  MAX_PAGE_SIZE,
  type Order,
  planFind,
  type QueryScope,
  scanIds,
  sortKeyOf,
} from "./contentQuery";
import { NEUTRAL_LOCALE } from "./entryStore";
import type { EntryView } from "./entryView";

/**
 * Cursor pages of a model's entries: the GraphQL API's `<models>Connection` and the
 * `after`/`before`/`last` arguments (API-01), and the REST API's cursors (API-05).
 *
 * A cursor is an opaque position in the order the query engine reads in (lib/contentQuery.ts),
 * so it stays valid when entries around it change or are deleted:
 * - without filters, ordered by `updatedAt` or by a filterable field: the index position (the
 *   value, then the index row's creation time, the index's own tiebreak). Pages read straight
 *   from the index, so they can go past the first 1,000 entries;
 * - with filters, in a release perspective, or ordered by another field: the sort value and
 *   entry id, in the order every match is sorted in;
 * - by `_search` relevance (no `orderBy`): the entry id, and its offset for when it's gone.
 * Entries the caller can't read (content rules) are skipped. A page reads at most
 * CANDIDATE_LIMIT index rows: past that it comes back short, even empty, with `hasNextPage`
 * (or `hasPreviousPage` going backwards) and a cursor to continue from. The row it stopped at
 * may be of an entry the caller can't read, so that cursor names the row instead of holding its
 * value, and stops working once the entry changes.
 */

export interface PageArgs extends FindArgs {
  /** The last entries before `before` (or of the whole list); excludes `first`. */
  last?: number | null;
  after?: string | null;
  before?: string | null;
}

export interface PageInfo {
  hasNextPage: boolean;
  hasPreviousPage: boolean;
  startCursor: string | null;
  endCursor: string | null;
}

export interface EntryPage {
  edges: { view: EntryView; cursor: string }[];
  pageInfo: PageInfo;
}

/** Counts are exact up to this many entries; past it they read this and are `capped`. */
export const COUNT_LIMIT = CANDIDATE_LIMIT;

type IndexValue = string | number | boolean | null;
type Direction = "asc" | "desc";

/**
 * A place in the order: `u`/`f` an index row's (updatedAt or a field's `fieldIndex` value,
 * then the row's creation time), `x` the index row with id `i` as it was at `t`, `s` a sort key,
 * `r` a relevance rank.
 */
type Position =
  | { k: "u" | "f"; v: IndexValue; t: number }
  | { k: "x"; i: string; t: number }
  | { k: "s"; v: unknown; i: string }
  | { k: "r"; i: string; n: number };

type IndexPosition = Extract<Position, { k: "u" | "f" }>;

/** A cursor: the model and `orderBy` it was made for, and its position. */
interface Cursor {
  m: string;
  o: string;
  p: Position;
}

const encodeCursor = (cursor: Cursor) => {
  let binary = "";
  for (const byte of new TextEncoder().encode(JSON.stringify(cursor))) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

const badCursor = (name: string) =>
  new ContentQueryError("BAD_REQUEST", `\`${name}\` isn't a cursor of this query`);

const isIndexValue = (value: unknown): value is IndexValue =>
  value === null || ["string", "number", "boolean"].includes(typeof value);

/** The position `text` holds, for a query of `model` ordered by `orderBy` read by `kinds`. */
function decodeCursor(
  text: string,
  name: string,
  model: ModelDef,
  orderBy: string,
  ...kinds: Position["k"][]
): Position {
  let cursor: unknown;
  try {
    const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
    cursor = JSON.parse(
      new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0))),
    );
  } catch {
    throw badCursor(name);
  }
  if (typeof cursor !== "object" || cursor === null) throw badCursor(name);
  const { m, o, p } = cursor as Partial<Cursor>;
  if (
    m !== model.id ||
    o !== orderBy ||
    typeof p !== "object" ||
    p === null ||
    !kinds.includes(p.k)
  ) {
    throw badCursor(name);
  }
  const valid =
    p.k === "s"
      ? typeof p.i === "string"
      : p.k === "r"
        ? typeof p.i === "string" && Number.isInteger(p.n) && p.n >= 0
        : p.k === "x"
          ? typeof p.i === "string" && typeof p.t === "number"
          : typeof p.t === "number" &&
            isIndexValue(p.v) &&
            (p.k === "f" || typeof p.v === "number");
  if (!valid) throw badCursor(name);
  return p;
}

/** One index row: its id, the entry and where the row sits. */
interface IndexRow {
  id: string;
  entryId: Id<"entries">;
  at: IndexPosition;
}

/**
 * Index rows in `direction` from `from` on (after it, or from it when `inclusive`), stopping
 * before `until`. Rows with equal values sit in creation order, so the time breaks ties.
 */
type RowSource = (
  direction: Direction,
  from: IndexPosition | null,
  inclusive: boolean,
  until: IndexPosition | null,
) => AsyncGenerator<IndexRow>;

interface IndexSource {
  rows: RowSource;
  /** Where the row `id` sits; null when it's gone, or its entry changed since `asOf`. */
  find(id: string, asOf: number): Promise<IndexPosition | null>;
}

/** Whether `at` comes before `from` (or is `from`, when not `inclusive`) in `direction`. */
function beforeStart(
  at: IndexPosition,
  direction: Direction,
  from: IndexPosition | null,
  inclusive: boolean,
) {
  if (!from || at.v !== from.v) return false;
  if (at.t === from.t) return !inclusive;
  return direction === "asc" ? at.t < from.t : at.t > from.t;
}

/** Whether `at` is `until` or past it in `direction`. */
const reached = (at: IndexPosition, direction: Direction, until: IndexPosition | null) =>
  until !== null && at.v === until.v && (direction === "asc" ? at.t >= until.t : at.t <= until.t);

/**
 * The rows of the index an unfiltered read is ordered by: `by_list` for `updatedAt`, the
 * field's `fieldIndex` rows for a non-localized filterable field; null for other orders.
 */
function indexSource(scope: QueryScope, model: ModelDef, order: Order): IndexSource | null {
  const { ctx, environment, stage } = scope;
  /** Whether a row is one this read goes through. */
  const own = (row: Pick<Doc<"fieldIndex">, "environmentId" | "modelId" | "stage" | "locale">) =>
    row.environmentId === environment._id &&
    row.modelId === model.id &&
    row.stage === stage &&
    row.locale === NEUTRAL_LOCALE;
  if (order.target === "updatedAt") {
    const rows: RowSource = async function* (direction, from, inclusive, until) {
      const [lower, upper] = direction === "asc" ? [from, until] : [until, from];
      const low = typeof lower?.v === "number" ? lower.v : undefined;
      const high = typeof upper?.v === "number" ? upper.v : undefined;
      const docs = ctx.db
        .query("entryDocuments")
        .withIndex("by_list", (q) => {
          const prefix = q
            .eq("environmentId", environment._id)
            .eq("modelId", model.id)
            .eq("stage", stage)
            .eq("locale", NEUTRAL_LOCALE);
          if (low !== undefined && high !== undefined) {
            return prefix.gte("updatedAt", low).lte("updatedAt", high);
          }
          if (low !== undefined) return prefix.gte("updatedAt", low);
          if (high !== undefined) return prefix.lte("updatedAt", high);
          return prefix;
        })
        .order(direction);
      for await (const doc of docs) {
        const at: IndexPosition = { k: "u", v: doc.updatedAt, t: doc._creationTime };
        if (beforeStart(at, direction, from, inclusive)) continue;
        if (reached(at, direction, until)) return;
        yield { id: doc._id, entryId: doc.entryId, at };
      }
    };
    const find: IndexSource["find"] = async (id, asOf) => {
      const docId = ctx.db.normalizeId("entryDocuments", id);
      const doc = docId ? await ctx.db.get(docId) : null;
      if (!doc || !own(doc) || doc.updatedAt > asOf) return null;
      return { k: "u", v: doc.updatedAt, t: doc._creationTime };
    };
    return { rows, find };
  }
  // Distance orders (lib/geo.ts) aren't held by an index.
  if (typeof order.target === "string" || order.target.localized || order.from) return null;
  const field = order.target;
  const rows: RowSource = async function* (direction, from, inclusive, until) {
    const [lower, upper] = direction === "asc" ? [from, until] : [until, from];
    const rows = ctx.db
      .query("fieldIndex")
      .withIndex("by_value", (q) => {
        const prefix = q
          .eq("environmentId", environment._id)
          .eq("modelId", model.id)
          .eq("stage", stage)
          .eq("locale", NEUTRAL_LOCALE)
          .eq("fieldId", field.id);
        if (lower && upper) return prefix.gte("value", lower.v).lte("value", upper.v);
        if (lower) return prefix.gte("value", lower.v);
        if (upper) return prefix.lte("value", upper.v);
        return prefix;
      })
      .order(direction);
    for await (const row of rows) {
      const at: IndexPosition = { k: "f", v: row.value, t: row._creationTime };
      if (beforeStart(at, direction, from, inclusive)) continue;
      if (reached(at, direction, until)) return;
      yield { id: row._id, entryId: row.entryId, at };
    }
  };
  // Every write replaces an entry's index rows, so one that's still there hasn't changed.
  const find: IndexSource["find"] = async (id) => {
    const rowId = ctx.db.normalizeId("fieldIndex", id);
    const row = rowId ? await ctx.db.get(rowId) : null;
    if (!row || !own(row) || row.fieldId !== field.id) return null;
    return { k: "f", v: row.value, t: row._creationTime };
  };
  return { rows, find };
}

/** Whether `rows` hold an entry the caller can read, within the scan budget (assumed so past it). */
async function anyReadable(scope: QueryScope, rows: AsyncGenerator<IndexRow>) {
  let scanned = 0;
  for await (const row of rows) {
    if (++scanned > CANDIDATE_LIMIT || (await loadView(scope, row.entryId))) {
      await rows.return(undefined);
      return true;
    }
  }
  return false;
}

interface Window {
  size: number;
  skip: number;
  backward: boolean;
}

/** A page in index order, as entries with positions, in reading order (not yet reversed). */
interface RawPage {
  items: { view: EntryView; at: Position }[];
  /** Entries past the page's far end (after it going forwards, before it going backwards). */
  farMore: boolean;
  /** Entries on the near side: skipped, or before the starting cursor. */
  nearMore: boolean;
  /** Where to continue from when the scan budget cut the page short. */
  resume: Position | null;
}

async function indexPage(
  scope: QueryScope,
  source: RowSource,
  direction: Direction,
  window: Window,
  start: IndexPosition | null,
  stop: IndexPosition | null,
): Promise<RawPage> {
  const items: RawPage["items"] = [];
  const seen = new Set<string>();
  let skipped = 0;
  let scanned = 0;
  let farMore = false;
  let resume: Position | null = null;
  let previous: IndexRow | null = null;
  const rows = source(direction, start, false, stop);
  for await (const row of rows) {
    if (scanned === CANDIDATE_LIMIT) {
      // Out of budget: a short page, continued from the last row read.
      farMore = true;
      resume = previous && { k: "x", i: previous.id, t: Date.now() };
      break;
    }
    scanned++;
    previous = row;
    if (seen.has(row.entryId)) continue;
    seen.add(row.entryId);
    const view = await loadView(scope, row.entryId);
    if (!view) continue;
    if (skipped < window.skip) {
      skipped++;
      continue;
    }
    if (items.length === window.size) {
      farMore = true;
      break;
    }
    items.push({ view, at: row.at });
  }
  await rows.return(undefined);
  // Stopped at the other cursor: there's more past the page when it (or a later entry) is there.
  if (!farMore && stop) farMore = await anyReadable(scope, source(direction, stop, true, null));
  const nearMore =
    skipped > 0 ||
    (start !== null &&
      (await anyReadable(scope, source(direction === "asc" ? "desc" : "asc", start, true, null))));
  return { items, farMore, nearMore, resume };
}

/**
 * Every entry matching the plan, in order: the general path of lib/contentQuery.ts, bounded by
 * CANDIDATE_LIMIT. `ranked` when it keeps `_search`'s relevance order.
 */
async function matchingViews(
  scope: QueryScope,
  model: ModelDef,
  keys: ReadonlyMap<string, FilterKey>,
  plan: FindPlan,
  orderBy: string | null | undefined,
): Promise<{ views: EntryView[]; ranked: boolean }> {
  const { where, order, released } = plan;
  const driver = where ? await driverIds(scope, model, keys, where) : null;
  const candidates = driver?.ids ?? (await scanIds(scope, model));
  const loaded = await loadViews(
    scope,
    model,
    released ? [...new Set([...candidates, ...released])] : candidates,
  );
  const views = [...(await filterViews(scope, keys, where, loaded))];
  const ranked = Boolean(driver?.ranked) && !orderBy;
  if (!ranked) {
    views.sort((a, b) => compareSortKeys(sortKeyOf(a, order), sortKeyOf(b, order), order));
  }
  return { views, ranked };
}

/** A page of the sorted (or ranked) matches, between the cursors. */
function listPage(
  views: EntryView[],
  ranked: boolean,
  order: Order,
  window: Window,
  after: Position | null,
  before: Position | null,
): RawPage {
  /** The index of the first entry past `at` (`strict`), or at it or past it. */
  const indexAfter = (at: Position, strict: boolean) => {
    if (at.k === "r") {
      const index = views.findIndex((view) => view.id === at.i);
      // Gone: the entries after it moved up into its place.
      if (index < 0) return Math.min(at.n, views.length);
      return strict ? index + 1 : index;
    }
    if (at.k !== "s") return views.length;
    const key = { value: at.v, id: at.i };
    const index = views.findIndex((view) => {
      const result = compareSortKeys(sortKeyOf(view, order), key, order);
      return strict ? result > 0 : result >= 0;
    });
    return index < 0 ? views.length : index;
  };
  const low = after ? indexAfter(after, true) : 0;
  const high = Math.max(low, before ? indexAfter(before, false) : views.length);
  let from: number;
  let to: number;
  if (window.backward) {
    to = Math.max(high - window.skip, low);
    from = Math.max(to - window.size, low);
  } else {
    from = Math.min(low + window.skip, high);
    to = Math.min(from + window.size, high);
  }
  const items = views.slice(from, to).map((view, index) => ({
    view,
    at: (ranked
      ? { k: "r", i: view.id, n: from + index }
      : { k: "s", v: sortKeyOf(view, order).value, i: view.id }) satisfies Position,
  }));
  // Reading order: backwards pages are reversed by the caller.
  if (window.backward) items.reverse();
  return {
    items,
    farMore: window.backward ? from > 0 : to < views.length,
    nearMore: window.backward ? to < views.length : from > 0,
    resume: null,
  };
}

/** A page of `model`'s entries matching `args`, with cursors (see the top of this file). */
export async function findPage(
  scope: QueryScope,
  model: ModelDef,
  keys: ReadonlyMap<string, FilterKey>,
  args: PageArgs,
): Promise<EntryPage> {
  if (args.first != null && args.last != null) {
    throw new ContentQueryError("BAD_REQUEST", "Pass first or last, not both");
  }
  const backward = args.last != null;
  const size = Math.min((backward ? args.last : args.first) ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
  const skip = args.skip ?? 0;
  if (size < 0 || skip < 0) {
    throw new ContentQueryError("BAD_REQUEST", "first, last and skip can't be negative");
  }
  if (skip + size > CANDIDATE_LIMIT) {
    throw new ContentQueryError("QUERY_TOO_BROAD", `skip + first can't exceed ${CANDIDATE_LIMIT}`);
  }
  const plan = await planFind(scope, model, keys, args);
  // The default order is updatedAt_DESC; `_search`'s relevance order has its own cursor kind.
  const orderBy = args.orderBy ?? "updatedAt_DESC";
  const window = { size, skip, backward };
  const source = plan.where || plan.released ? null : indexSource(scope, model, plan.order);

  let raw: RawPage;
  if (source) {
    const kind = plan.order.target === "updatedAt" ? "u" : "f";
    const decode = async (text: string | null | undefined, name: string) => {
      if (!text) return null;
      const at = decodeCursor(text, name, model, orderBy, kind, "x");
      if (at.k !== "x") return at as IndexPosition;
      const found = await source.find(at.i, at.t);
      if (found) return found;
      throw new ContentQueryError(
        "BAD_REQUEST",
        `The entry \`${name}\` stopped at has changed since: read the list again from its start`,
      );
    };
    const after = await decode(args.after, "after");
    const before = await decode(args.before, "before");
    const direction = backward
      ? plan.order.direction === "asc"
        ? "desc"
        : "asc"
      : plan.order.direction;
    raw = await indexPage(
      scope,
      source.rows,
      direction,
      window,
      backward ? before : after,
      backward ? after : before,
    );
  } else {
    const { views, ranked } = await matchingViews(scope, model, keys, plan, args.orderBy);
    const kind = ranked ? "r" : "s";
    const decode = (text: string | null | undefined, name: string) =>
      text ? decodeCursor(text, name, model, orderBy, kind) : null;
    raw = listPage(
      views,
      ranked,
      plan.order,
      window,
      decode(args.after, "after"),
      decode(args.before, "before"),
    );
  }

  const cursorOf = (p: Position) => encodeCursor({ m: model.id, o: orderBy, p });
  const edges = raw.items.map((item) => ({ view: item.view, cursor: cursorOf(item.at) }));
  if (backward) edges.reverse();
  const resume = raw.resume ? cursorOf(raw.resume) : null;
  const first = edges[0]?.cursor ?? null;
  const last = edges.at(-1)?.cursor ?? null;
  return {
    edges,
    pageInfo: backward
      ? {
          hasPreviousPage: raw.farMore,
          hasNextPage: raw.nearMore,
          startCursor: resume ?? first,
          endCursor: last ?? resume,
        }
      : {
          hasNextPage: raw.farMore,
          hasPreviousPage: raw.nearMore,
          startCursor: first ?? resume,
          endCursor: resume ?? last,
        },
  };
}

/**
 * How many entries of `model` match `where` in the scope's stage, ignoring paging: exact up to
 * COUNT_LIMIT, else COUNT_LIMIT with `capped`. Entries the caller can't read aren't counted.
 */
export async function countEntries(
  scope: QueryScope,
  model: ModelDef,
  keys: ReadonlyMap<string, FilterKey>,
  args: Pick<FindArgs, "where">,
): Promise<{ count: number; capped: boolean }> {
  const plan = await planFind(scope, model, keys, { where: args.where ?? null });
  let count: number;
  if (plan.where || plan.released) {
    count = (await matchingViews(scope, model, keys, plan, null)).views.length;
  } else {
    const docs = await scope.ctx.db
      .query("entryDocuments")
      .withIndex("by_list", (q) =>
        q
          .eq("environmentId", scope.environment._id)
          .eq("modelId", model.id)
          .eq("stage", scope.stage)
          .eq("locale", NEUTRAL_LOCALE),
      )
      .take(COUNT_LIMIT + 1);
    // Content rules that limit reads hide some entries: those are loaded to tell.
    count = scope.guard?.limitsRead
      ? (
          await loadViews(
            scope,
            model,
            docs.map((doc) => doc.entryId),
          )
        ).length
      : docs.length;
  }
  return { count: Math.min(count, COUNT_LIMIT), capped: count > COUNT_LIMIT };
}
