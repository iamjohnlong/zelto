import {
  type ApiData,
  buildSearchText,
  type FieldDef,
  type FieldType,
  GEO_INDEXABLE_TYPES,
  hierarchySlugField,
  INDEXABLE_TYPES,
  isComponentValue,
  isDeepEqual,
  isInverseField,
  type ModelDef,
  mergeLocalized,
  pairOfInverse,
  parseRichText,
  richTextToPlainText,
  type SchemaSnapshot,
  searchableLocations,
  TERM_WITHIN_PREFIX,
  toApi,
  toStored,
} from "@zelto/core";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { type ContentGuard, hidesSearchText } from "./contentRules";
import type { DeliveryTrace } from "./delivery";
import { NEUTRAL_LOCALE, watchSearchScope } from "./entryStore";
import { describeEntry, type EntryView } from "./entryView";
import {
  distanceMeters,
  type GeoPoint,
  geoEntryIds,
  isInBounds,
  locationPoints,
  parseBounds,
  parseDistanceFilter,
  parsePoint,
} from "./geo";
import { hierarchyDriverIds } from "./hierarchy";
import { inverseOwners } from "./inverseRefs";
import { describeInRelease, type ReleasePerspective } from "./releasePerspective";
import type { RemoteContext } from "./remoteContent";
import { isSearchableModel, lookupSimilar, parseSimilar, type SemanticErrorCode } from "./semantic";
import { resolveTaxonomyWhere } from "./taxonomies";

/**
 * Reads entries for the content APIs: one stage, one locale chain, filters and ordering. One
 * top-level predicate drives the lookup when an index can answer it: `id`, `_search` (the
 * search index), or an equality, list or range filter on a filterable field (`fieldIndex`).
 * Every candidate is then checked against the whole filter, which is how the filters no index
 * holds work: text (case-insensitive too), rich text, list length and component filters.
 * Filters through references (`author_some`) and stages (`documentInStages_some`) read the
 * entries they name, within a budget; with no index filter, a reference filter drives through
 * the reverse references (`entryReferences.by_to`) of the targets it matches.
 * Requests that would check more than CANDIDATE_LIMIT entries fail with QUERY_TOO_BROAD
 * instead of running slowly or answering with part of the result.
 */

export const CANDIDATE_LIMIT = 1000;
export const DEFAULT_PAGE_SIZE = 25;
export const MAX_PAGE_SIZE = 100;
/** The most words `_search` takes: the search index's limit. */
export const MAX_SEARCH_WORDS = 16;
/** How deep reference and stage filters nest: `author_some: { posts_some: { … } }` is two. */
export const MAX_FILTER_DEPTH = 3;
/** The most reference rows a reference filter reads to find the entries pointing at its targets. */
const REFERENCE_ROW_LIMIT = 4 * CANDIDATE_LIMIT;

export class ContentQueryError extends Error {
  constructor(
    readonly code: "QUERY_TOO_BROAD" | "BAD_REQUEST" | SemanticErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export interface QueryScope {
  ctx: QueryCtx;
  snapshot: SchemaSnapshot;
  environment: Doc<"environments">;
  stage: string;
  chain: string[];
  /** Entry views loaded during this request, shared by every resolver. */
  views: Map<string, Promise<EntryView | null>>;
  /** Read the stage as it will be once this release runs (the release perspective). */
  release?: ReleasePerspective | undefined;
  /**
   * Content permissions of the caller (lib/contentRules.ts): entries it can't read are left
   * out, so a page can hold fewer entries than asked for while more remain; hidden fields are
   * left out of the data and can't be filtered or ordered on. Null for requests without a token,
   * which `readable` limits to public models.
   */
  guard: ContentGuard | null;
  /** Remote data of a REST read (lib/remoteContent.ts); absent where it isn't fetched. */
  remote?: RemoteContext | undefined;
  /**
   * Variants (lib/variants.ts, docs/VARIANTS.md): the reader's segments by apiId, in priority
   * order. Entries of models with variants are read with their first matching variant's
   * fields over their own; filters, ordering and search still use the entries' own values.
   */
  segments?: readonly string[] | undefined;
  /**
   * Whether the reader may read `modelApiId`'s entries in `stage`: requests without a token
   * read their public models only, tokens their stages. Reference and stage filters treat what
   * it can't read as absent. Absent: every model in every stage.
   */
  readable?: ((modelApiId: string, stage: string) => boolean) | undefined;
  /**
   * What the read touches, for its cache headers (lib/delivery.ts): reference filters depend on
   * their target models' lists, stage filters on the stages they read.
   */
  delivery?: DeliveryTrace | undefined;
}

/** The release's items still to run, by entry id; fails when the release doesn't exist. */
async function releaseItems(release: ReleasePerspective) {
  const items = await release.items;
  if (!items) {
    throw new ContentQueryError("BAD_REQUEST", `No release "${release.releaseId}" here`);
  }
  return items;
}

/**
 * `parent`, `path` and `descendants` (`_descendants_of`): hierarchical models (lib/hierarchy.ts).
 * `stage`: inside a `documentInStages_*` filter, the stage of the document checked.
 */
export type SystemField =
  | "id"
  | "createdAt"
  | "updatedAt"
  | "publishedAt"
  | "parent"
  | "path"
  | "descendants"
  | "stage";

/** Filters that compare one value: a field's, or for list filters the list. */
export type ValueOp =
  | "eq"
  | "not"
  | "in"
  | "not_in"
  | "lt"
  | "lte"
  | "gt"
  | "gte"
  | "contains"
  | "not_contains"
  | "starts_with"
  | "not_starts_with"
  | "ends_with"
  | "not_ends_with"
  | "contains_i"
  | "not_contains_i"
  | "starts_with_i"
  | "ends_with_i"
  | "contains_some"
  | "contains_all"
  | "contains_none"
  | "length"
  | "length_gt"
  | "length_lt"
  /** Taxonomy fields: the term or a term below it; `_descendants_of`: entries below an entry. */
  | "descendants_of"
  /** Location fields (lib/geo.ts): a point within `meters` of `from`, or inside a box. */
  | "distance_lt"
  | "within";

/** Filters on component fields: `seo: { … }` for one component, `blocks_some: { … }` for lists. */
export type ComponentOp = "component" | "some" | "every" | "none";

/** Filters through references: `author: { … }` (one reference), `authors_some: { … }` (any). */
export type ReferenceOp = "reference" | "some" | "every" | "none";

export type FilterOp =
  | ValueOp
  | ComponentOp
  | ReferenceOp
  /** `_empty`: a union reference, or a field of several components, holds nothing. */
  | "empty"
  /** `compareWithParent`, inside a stage filter. */
  | "compare_with_parent"
  | "search"
  | "similar";

type FieldTarget = { kind: "field"; field: FieldDef };

/** What one key of a where input filters on, e.g. `title_starts_with`. */
export type FilterKey =
  | { target: FieldTarget | { kind: "system"; name: SystemField }; op: ValueOp }
  /** `_search`: full-text search over the model's searchable fields. */
  | { target: { kind: "search"; model: ModelDef; snapshot: SchemaSnapshot }; op: "search" }
  /** `_similar`: semantic search, driven by the vector index (lib/semantic.ts). */
  | { target: { kind: "similar"; model: ModelDef }; op: "similar" }
  | {
      target: FieldTarget;
      op: ComponentOp;
      /**
       * The where keys of each component the field allows, by apiId. With several, the filter
       * names the component it matches: `{ Hero: { heading_contains: "x" } }`.
       */
      components: ReadonlyMap<string, ReadonlyMap<string, FilterKey>>;
    }
  | {
      target: FieldTarget;
      op: ReferenceOp;
      /**
       * The where keys of each model the field references, by apiId (filled once every model's
       * keys are built: models reference each other). With several (a union), the filter names
       * the models it matches: `{ Author: { name: "Ada" } }`.
       */
      references: ReadonlyMap<string, ReadonlyMap<string, FilterKey>>;
    }
  | { target: FieldTarget; op: "empty" }
  /** `documentInStages_some`, `_every`, `_none`: the entry's documents in its stages. */
  | {
      target: { kind: "stages"; model: ModelDef; keys: ReadonlyMap<string, FilterKey> };
      op: "some" | "every" | "none";
    }
  /** `compareWithParent: { outdated_to: true }`, inside a stage filter. */
  | { target: { kind: "parent" }; op: "compare_with_parent" };

export type Where = { [key: string]: unknown };

/** A filter through a reference field. */
type ReferenceKey = Extract<FilterKey, { references: unknown }>;

/** Keys that take a list of values. */
export const LIST_OPS: Partial<Record<FilterOp, true>> = {
  in: true,
  not_in: true,
  contains_some: true,
  contains_all: true,
  contains_none: true,
};

/** Keys that take a number of items. */
export const LENGTH_OPS: Partial<Record<FilterOp, true>> = {
  length: true,
  length_gt: true,
  length_lt: true,
};

/** What the filters beyond the comparisons do, for the API schemas. */
const FILTER_DESCRIPTIONS: Partial<Record<FilterOp, string>> = {
  search:
    "Full-text search over the searchable fields: entries holding every word (the last may be the start of a word), ignoring case. Without orderBy the best matches come first.",
  similar:
    'Semantic search: the entries closest in meaning to `text`, or to the entry `id` ("more like this"; it is left out). `limit` (default 50, at most 200) caps how many of the closest are considered before the other filters; `threshold` (-1 to 1) drops weaker matches. Without orderBy the closest come first. Top level only; HTTP API only (not live queries).',
  contains_i: "Contains the text, ignoring case.",
  not_contains_i: "Doesn't contain the text, ignoring case.",
  starts_with_i: "Starts with the text, ignoring case.",
  ends_with_i: "Ends with the text, ignoring case.",
  length: "Holds exactly this many items (an empty field holds 0).",
  length_gt: "Holds more than this many items.",
  length_lt: "Holds fewer than this many items.",
  descendants_of:
    "Taxonomy fields: this term (by apiId) or any term below it. `_descendants_of`: entries anywhere below this entry.",
  component: "The component matches the filter; null: the field is empty.",
  some: "At least one component matches the filter.",
  every: "Every component matches the filter (true when there are none).",
  none: "No component matches the filter.",
  reference: "The referenced entry matches the filter ({}: any entry); null: it references none.",
  empty: "true: the field references or holds nothing; false: it holds something.",
  distance_lt:
    "Location fields: a point (any, for a list) less than `meters` from `from`. On a filterable field the geo index answers it, so it narrows any number of entries.",
  within:
    "Location fields: a point (any, for a list) inside the box; `west` greater than `east` crosses the antimeridian.",
  compare_with_parent:
    "`outdated_to: true`: this stage's content differs from the stage read and was changed before it (a published version older than the draft).",
};

/** What a where key does, for the API schemas; undefined for plain comparisons. */
export function filterDescription(key: FilterKey): string | undefined {
  if ("references" in key) {
    if (key.op === "some") return "At least one referenced entry matches the filter ({}: any).";
    if (key.op === "every") {
      return "Every referenced entry matches the filter (true when it references none).";
    }
    if (key.op === "none")
      return "No referenced entry matches the filter ({}: it references none).";
  }
  if (key.target.kind === "stages") {
    if (key.op === "some") return "The entry has a document in a stage matching the filter.";
    if (key.op === "every") return "Every stage the entry is in matches the filter.";
    return "No stage the entry is in matches the filter.";
  }
  return FILTER_DESCRIPTIONS[key.op];
}

/** Types with range filters, besides equality. */
const COMPARABLE: Partial<Record<FieldType, true>> = {
  string: true,
  slug: true,
  email: true,
  url: true,
  int: true,
  float: true,
  date: true,
  datetime: true,
};
/** Types with text filters: `_contains`, `_starts_with`, `_ends_with`, their negations and `_i` forms. */
const TEXTUAL: Partial<Record<FieldType, true>> = {
  string: true,
  text: true,
  markdown: true,
  code: true,
  slug: true,
  email: true,
  url: true,
};
/** Types whose lists have `_contains_some`, `_contains_all` and `_contains_none`. */
const LISTABLE: Partial<Record<FieldType, true>> = {
  ...TEXTUAL,
  int: true,
  float: true,
  boolean: true,
  date: true,
  datetime: true,
  enum: true,
  color: true,
  taxonomy: true,
};

const RANGE_OPS = ["lt", "lte", "gt", "gte"] as const;
const TEXT_OPS = [
  "contains",
  "not_contains",
  "starts_with",
  "not_starts_with",
  "ends_with",
  "not_ends_with",
  "contains_i",
  "not_contains_i",
  "starts_with_i",
  "ends_with_i",
] as const;

/** The value filters a field offers; `compared` adds equality, `_in` and range filters. */
function valueOps(field: FieldDef, compared: boolean): readonly ValueOp[] {
  // Location fields: distance and area filters (lib/geo.ts).
  if (field.type === "location") return compared ? (["distance_lt", "within"] as const) : [];
  // Taxonomy terms match their whole subtree (lib/taxonomies.ts).
  const subtree = field.type === "taxonomy" ? (["descendants_of"] as const) : [];
  if (field.list) {
    return [
      ...(LISTABLE[field.type]
        ? (["contains_some", "contains_all", "contains_none"] as const)
        : []),
      ...subtree,
      "length",
      "length_gt",
      "length_lt",
    ];
  }
  // Rich text filters match its plain text.
  if (field.type === "richText")
    return ["contains", "not_contains", "contains_i", "not_contains_i"];
  return [
    ...(compared ? (["eq", "not", "in", "not_in"] as const) : []),
    ...(compared && COMPARABLE[field.type] ? RANGE_OPS : []),
    ...(TEXTUAL[field.type] ? TEXT_OPS : []),
    ...subtree,
  ];
}

/** The where keys built so far, by model id: models' and components' (they reference each other). */
interface KeyRegistry {
  snapshot: SchemaSnapshot;
  models: Map<string, Map<string, FilterKey>>;
  components: Map<string, Map<string, FilterKey>>;
}

/**
 * The where keys a model offers, by name (`title_starts_with`), and what each filters: the
 * GraphQL API's where inputs and the REST API's `where` parameter both read this.
 */
export function whereKeys(model: ModelDef, snapshot: SchemaSnapshot): Map<string, FilterKey> {
  return modelKeys(model, { snapshot, models: new Map(), components: new Map() });
}

/** `model`'s keys, registered before they're filled so models referencing each other end. */
function modelKeys(model: ModelDef, registry: KeyRegistry): Map<string, FilterKey> {
  const known = registry.models.get(model.id);
  if (known) return known;
  const { snapshot } = registry;
  const keys = new Map<string, FilterKey>();
  registry.models.set(model.id, keys);
  keys.set("id", { target: { kind: "system", name: "id" }, op: "eq" });
  keys.set("id_in", { target: { kind: "system", name: "id" }, op: "in" });
  for (const name of ["createdAt", "updatedAt", "publishedAt"] as const) {
    for (const op of RANGE_OPS) {
      keys.set(`${name}_${op}`, { target: { kind: "system", name }, op });
    }
  }
  // Searchable text, inside components too (docs/LOCALIZATION.md).
  const searchable = searchableLocations(model, snapshot);
  if (searchable.neutral || searchable.localized) {
    keys.set("_search", { target: { kind: "search", model, snapshot }, op: "search" });
  }
  // Semantic search (docs/SEMANTIC-SEARCH.md): models whose searchable text is indexed.
  if (isSearchableModel(model, snapshot)) {
    keys.set("_similar", { target: { kind: "similar", model }, op: "similar" });
  }
  addFieldKeys(keys, model, registry);
  // Hierarchies: the parent (null: top level), entries below an entry, and the slug path.
  if (model.hierarchical) {
    keys.set("parent", { target: { kind: "system", name: "parent" }, op: "eq" });
    keys.set("_descendants_of", {
      target: { kind: "system", name: "descendants" },
      op: "descendants_of",
    });
    keys.set("path", { target: { kind: "system", name: "path" }, op: "eq" });
  }
  // Stages (Hygraph's `documentInStages_*`): the entry's document in each stage it's in, with
  // the model's filters (`_similar` aside), its `stage` and `compareWithParent`.
  const stageKeys = new Map<string, FilterKey>([...keys].filter(([, key]) => key.op !== "similar"));
  stageKeys.set("stage", { target: { kind: "system", name: "stage" }, op: "eq" });
  stageKeys.set("compareWithParent", { target: { kind: "parent" }, op: "compare_with_parent" });
  for (const op of ["some", "every", "none"] as const) {
    keys.set(`documentInStages_${op}`, {
      target: { kind: "stages", model, keys: stageKeys },
      op,
    });
  }
  return keys;
}

/**
 * Adds the keys of `model`'s fields. Equality and range filters need a filterable field, except
 * inside components: their fields are never indexed, and every one is compared on the loaded
 * entry.
 */
function addFieldKeys(keys: Map<string, FilterKey>, model: ModelDef, registry: KeyRegistry) {
  const { snapshot, components } = registry;
  for (const field of model.fields) {
    if (
      field.type === "enum" &&
      !snapshot.enumerations.some((enumeration) => enumeration.id === field.config?.enumerationId)
    ) {
      continue;
    }
    const target = { kind: "field", field } as const;
    const fieldKeys: FilterKey[] = [];
    if (field.type === "component") {
      const allowed = new Map<string, ReadonlyMap<string, FilterKey>>();
      for (const id of field.config?.allowedComponentIds ?? []) {
        const component = snapshot.models.find(
          (candidate) => candidate.id === id && candidate.kind === "component",
        );
        if (!component) continue;
        let componentKeys = components.get(component.id);
        if (!componentKeys) {
          // Registered before it's filled, so a component inside itself can't recurse forever.
          componentKeys = new Map();
          components.set(component.id, componentKeys);
          addFieldKeys(componentKeys, component, registry);
        }
        allowed.set(component.apiId, componentKeys);
      }
      if (allowed.size === 0) continue;
      for (const op of field.list
        ? (["some", "every", "none"] as const)
        : (["component"] as const)) {
        fieldKeys.push({ target, op, components: allowed });
      }
      // Modular components (a union of components): whether the field holds any.
      if (allowed.size > 1) fieldKeys.push({ target, op: "empty" });
    }
    if (field.type === "reference") {
      const references = new Map<string, ReadonlyMap<string, FilterKey>>();
      for (const id of field.config?.allowedModelIds ?? []) {
        const referenced = snapshot.models.find(
          (candidate) => candidate.id === id && candidate.kind !== "component",
        );
        if (referenced) references.set(referenced.apiId, modelKeys(referenced, registry));
      }
      if (references.size > 0) {
        if (!field.list) fieldKeys.push({ target, op: "reference", references });
        for (const op of ["some", "every", "none"] as const) {
          fieldKeys.push({ target, op, references });
        }
        if (references.size > 1) fieldKeys.push({ target, op: "empty" });
      }
    }
    const compared =
      (INDEXABLE_TYPES[field.type] === true || GEO_INDEXABLE_TYPES[field.type] === true) &&
      (model.kind === "component" || field.filterable);
    for (const op of valueOps(field, compared)) fieldKeys.push({ target, op });
    for (const key of fieldKeys) {
      const bare = key.op === "eq" || key.op === "component" || key.op === "reference";
      keys.set(bare ? field.apiId : `${field.apiId}_${key.op}`, key);
    }
  }
}

export interface FindArgs {
  where?: Where | null;
  /** `<field>_ASC` or `<field>_DESC`; defaults to `updatedAt_DESC`, or with `_search` relevance. */
  orderBy?: string | null;
  first?: number | null;
  skip?: number | null;
  /**
   * Location fields (lib/geo.ts): where `<field>_distance_ASC`/`_DESC` measures from; defaults
   * to the `from` of the field's top-level `_distance_lt` filter.
   */
  distanceFrom?: GeoPoint | null;
}

type IndexValue = string | number | boolean | null;

export function loadView(scope: QueryScope, id: string): Promise<EntryView | null> {
  const key = `${id}|${scope.stage}|${scope.chain.join(",")}|${scope.release?.releaseId ?? ""}`;
  let view = scope.views.get(key);
  if (!view) {
    view = (async () => {
      const entryId = scope.ctx.db.normalizeId("entries", id);
      const entry = entryId ? await scope.ctx.db.get(entryId) : null;
      if (!entry || entry.environmentId !== scope.environment._id) return null;
      const item = scope.release ? (await releaseItems(scope.release)).get(entry._id) : undefined;
      const target = {
        entry,
        snapshot: scope.snapshot,
        stage: scope.stage,
        chain: scope.chain,
        guard: scope.guard,
      };
      return item?.stage === scope.stage
        ? await describeInRelease(scope.ctx, { ...target, item })
        : await describeEntry(scope.ctx, target);
    })();
    scope.views.set(key, view);
  }
  return view;
}

/** What a read filters and orders by; in a release perspective, the release's entries too. */
export interface FindPlan {
  where: Where | null;
  order: Order;
  released: string[] | null;
}

/**
 * The checked plan of a read: the filter (taxonomy terms resolved), the order, and in a release
 * perspective the release's entries of the model. findEntries and the cursor pages of
 * lib/contentPages.ts share it.
 */
export async function planFind(
  scope: QueryScope,
  model: ModelDef,
  keys: ReadonlyMap<string, FilterKey>,
  args: Pick<FindArgs, "where" | "orderBy" | "distanceFrom">,
): Promise<FindPlan> {
  const given = args.where && Object.keys(args.where).length > 0 ? args.where : null;
  // Content permissions: hidden fields aren't filters (lib/contentRules.ts).
  const limited = scope.guard?.fields(model.id) ?? {};
  if (given) checkWhere(given, visibleKeys(scope, model, keys), { scope, depth: 0, within: null });
  // Taxonomy filters name terms by apiId: resolved to term ids and subtrees (lib/taxonomies.ts).
  const where = given && (await resolveTaxonomyWhere(scope, keys, given));
  const order = parseOrder(model, args.orderBy ?? "updatedAt_DESC", args.distanceFrom, where);
  if (typeof order.target !== "string" && limited[order.target.apiId] === "hidden") {
    throw new ContentQueryError("BAD_REQUEST", `Can't order by "${order.target.apiId}"`);
  }

  const released = await releasedIds(scope, model);
  return { where, order, released };
}

/** Entries of `model` matching `args`, in order. */
export async function findEntries(
  scope: QueryScope,
  model: ModelDef,
  keys: ReadonlyMap<string, FilterKey>,
  args: FindArgs,
): Promise<EntryView[]> {
  const first = Math.min(args.first ?? DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE);
  const skip = args.skip ?? 0;
  if (first < 0 || skip < 0)
    throw new ContentQueryError("BAD_REQUEST", "first and skip can't be negative");
  if (skip + first > CANDIDATE_LIMIT) {
    throw new ContentQueryError("QUERY_TOO_BROAD", `skip + first can't exceed ${CANDIDATE_LIMIT}`);
  }
  const { where, order, released } = await planFind(scope, model, keys, args);

  // Without filters, an order that an index already holds is read straight from the index.
  if (!where && !released && order.target === "updatedAt") {
    const docs = scope.ctx.db
      .query("entryDocuments")
      .withIndex("by_list", (q) =>
        q
          .eq("environmentId", scope.environment._id)
          .eq("modelId", model.id)
          .eq("stage", scope.stage)
          .eq("locale", NEUTRAL_LOCALE),
      )
      .order(order.direction);
    return await indexPage(scope, model, docs, skip, first);
  }
  if (
    !where &&
    !released &&
    typeof order.target !== "string" &&
    !order.target.localized &&
    !order.from
  ) {
    const field = order.target;
    const rows = scope.ctx.db
      .query("fieldIndex")
      .withIndex("by_value", (q) =>
        q
          .eq("environmentId", scope.environment._id)
          .eq("modelId", model.id)
          .eq("stage", scope.stage)
          .eq("locale", NEUTRAL_LOCALE)
          .eq("fieldId", field.id),
      )
      .order(order.direction);
    return await indexPage(scope, model, rows, skip, first);
  }

  const budget = newBudget();
  const driver = where ? await driverIds(scope, model, keys, where, budget) : null;
  const candidates = driver?.ids ?? (await scanIds(scope, model));
  const loaded = await loadViews(
    scope,
    model,
    released ? [...new Set([...candidates, ...released])] : candidates,
  );
  const views = await filterViews(scope, keys, where, loaded, budget);
  // `_search` without an orderBy keeps the search index's relevance order.
  if (!driver?.ranked || args.orderBy) {
    views.sort((a, b) => compareSortKeys(sortKeyOf(a, order), sortKeyOf(b, order), order));
  }
  return views.slice(skip, skip + first);
}

/**
 * `first` entries after `skip`, in the order of `rows`. Entries the reader can't read are passed
 * over before anything is counted, so where the page starts says nothing about them. For such a
 * reader it checks at most CANDIDATE_LIMIT entries, and may come back short.
 */
async function indexPage(
  scope: QueryScope,
  model: ModelDef,
  rows: AsyncIterable<{ entryId: Id<"entries"> }>,
  skip: number,
  first: number,
): Promise<EntryView[]> {
  const end = skip + first;
  if (end === 0) return [];
  const checks = scope.guard?.limitsRead ?? false;
  const seen = new Set<Id<"entries">>();
  const views: EntryView[] = [];
  let batch: Id<"entries">[] = [];
  for await (const { entryId } of rows) {
    if (seen.has(entryId)) continue;
    seen.add(entryId);
    // Without rules on reading, the skipped entries needn't be loaded.
    if (checks || seen.size > skip) batch.push(entryId);
    const last = seen.size === (checks ? CANDIDATE_LIMIT : end);
    if (!last && views.length + batch.length < end) continue;
    views.push(...(await loadViews(scope, model, batch)));
    batch = [];
    if (last || views.length >= end) break;
  }
  views.push(...(await loadViews(scope, model, batch)));
  return checks ? views.slice(skip, end) : views;
}

/** In a release perspective, the release's entries of `model` in the stage: they join every list. */
async function releasedIds(scope: QueryScope, model: ModelDef): Promise<string[] | null> {
  if (!scope.release) return null;
  return [...(await releaseItems(scope.release)).values()]
    .filter((item) => item.modelId === model.id && item.stage === scope.stage)
    .map((item) => item.entryId);
}

/**
 * `keys` as `scope`'s reader may use them on `model`: without the fields the role hides, what is
 * read from them (a path's slugs, an inverse field's owning reference, the text similarity is
 * measured on), and reference filters whose every target model the reader can't read (requests
 * without a token: models that aren't public).
 */
function visibleKeys(
  scope: QueryScope,
  model: ModelDef,
  keys: ReadonlyMap<string, FilterKey>,
): ReadonlyMap<string, FilterKey> {
  const { guard, readable, snapshot } = scope;
  if (!guard?.restricted && !readable) return keys;
  const limited = guard?.fields(model.id) ?? {};
  const slug = hierarchySlugField(model);
  return new Map(
    [...keys].filter(([, key]) => {
      if (key.target.kind === "similar") return !hidesSearchText(guard, model, snapshot);
      if (key.target.kind === "system") {
        return key.target.name !== "path" || !slug || limited[slug.apiId] !== "hidden";
      }
      if (key.target.kind !== "field") return true;
      const { field } = key.target;
      if (limited[field.apiId] === "hidden" || inverseHidden(scope, model, field)) return false;
      return (
        !("references" in key) ||
        !readable ||
        [...key.references.keys()].some((apiId) => readable(apiId, scope.stage))
      );
    }),
  );
}

/**
 * What reference and stage filters may read in one query: entries (by id and stage) beyond
 * the candidates, at most CANDIDATE_LIMIT of them.
 */
export interface Budget {
  loaded: Set<string>;
}

export const newBudget = (): Budget => ({ loaded: new Set() });

function charge(budget: Budget, id: string, stage: string) {
  budget.loaded.add(`${id}|${stage}`);
  if (budget.loaded.size > CANDIDATE_LIMIT) {
    throw new ContentQueryError(
      "QUERY_TOO_BROAD",
      `Reference and stage filters would check more than ${CANDIDATE_LIMIT} entries: narrow the filter`,
    );
  }
}

/**
 * The views matching `where`, in their order: the filter check every read runs on its
 * candidates. Reference and stage filters load the entries they name within `budget`.
 */
export async function filterViews(
  scope: QueryScope,
  keys: ReadonlyMap<string, FilterKey>,
  where: Where | null,
  views: readonly EntryView[],
  budget: Budget = newBudget(),
): Promise<EntryView[]> {
  if (!where) return [...views];
  const context: MatchContext = { scope, budget, parent: null };
  const results = await Promise.all(
    views.map((view) => matches(view.data, where, keys, view, context)),
  );
  return views.filter((_, index) => results[index]);
}

/** Entries of `model` matching `where` (already resolved), in no particular order. */
async function matchingViews(
  scope: QueryScope,
  model: ModelDef,
  keys: ReadonlyMap<string, FilterKey>,
  where: Where,
  budget: Budget,
): Promise<EntryView[]> {
  const driver = await driverIds(scope, model, keys, where, budget);
  const candidates = driver?.ids ?? (await scanIds(scope, model));
  const released = await releasedIds(scope, model);
  const views = await loadViews(
    scope,
    model,
    released ? [...new Set([...candidates, ...released])] : candidates,
  );
  return await filterViews(scope, keys, where, views, budget);
}

/**
 * The entries of `model` among `ids` that the reader can read. Ids can come from the request
 * (`id`, `id_in`, `_similar`), so an entry of another model is left out like a missing one.
 */
export async function loadViews(
  scope: QueryScope,
  model: ModelDef,
  ids: readonly string[],
): Promise<EntryView[]> {
  const views = await Promise.all(ids.map((id) => loadView(scope, id)));
  return views.filter((view): view is EntryView => view?.modelApiId === model.apiId);
}

export async function scanIds(scope: QueryScope, model: ModelDef): Promise<string[]> {
  const docs = await scope.ctx.db
    .query("entryDocuments")
    .withIndex("by_list", (q) =>
      q
        .eq("environmentId", scope.environment._id)
        .eq("modelId", model.id)
        .eq("stage", scope.stage)
        .eq("locale", NEUTRAL_LOCALE),
    )
    .take(CANDIDATE_LIMIT + 1);
  if (docs.length > CANDIDATE_LIMIT) {
    throw new ContentQueryError(
      "QUERY_TOO_BROAD",
      `More than ${CANDIDATE_LIMIT} ${model.pluralApiId} to check: add a filter an index answers (equality, _in, range or list filter on a filterable field, or _search)`,
    );
  }
  return docs.map((doc) => doc.entryId);
}

const DRIVER_RANK: Partial<Record<FilterOp, number>> = {
  eq: 1,
  in: 2,
  contains_some: 2,
  contains_all: 2,
  gt: 3,
  gte: 3,
  lt: 3,
  lte: 3,
  descendants_of: 1,
  distance_lt: 2,
  within: 2,
};
/** Hierarchy filters (lib/hierarchy.ts): a path names one entry; parents and subtrees, a few. */
const HIERARCHY_RANK: Partial<Record<SystemField, number>> = {
  path: 0,
  parent: 1,
  descendants: 1,
};
/** `_search` drives ahead of every index filter but equality on a unique field. */
const SEARCH_RANK = 0.5;

/**
 * Candidate ids from the most selective top-level predicate an index can answer, or null when
 * none can; `ranked` when they come from the search index, best match first. Every candidate
 * is re-checked against the whole filter afterwards. Without an index filter, a reference
 * filter that names what its targets must match drives: the targets matching it, then the
 * entries referencing them (`referrerIds`).
 */
export async function driverIds(
  scope: QueryScope,
  model: ModelDef,
  keys: ReadonlyMap<string, FilterKey>,
  where: Where,
  budget: Budget = newBudget(),
): Promise<{ ids: string[]; ranked: boolean } | null> {
  let best: { key: FilterKey; value: unknown; rank: number } | null = null;
  let search: string[] = [];
  let reference: { key: ReferenceKey; filter: Where } | null = null;
  for (const [name, value] of Object.entries(where)) {
    // `_similar` always drives: it restricts the result to the closest entries.
    if (keys.get(name)?.op === "similar" && value !== undefined && value !== null) {
      return await similarIds(scope, model, value);
    }
    const key = keys.get(name);
    if (!key || value === undefined) continue;
    const { target } = key;
    if (target.kind === "system") {
      if (target.name === "id" && (key.op === "eq" || key.op === "in")) {
        const ids = (Array.isArray(value) ? value : [value]).filter((id) => typeof id === "string");
        return { ids, ranked: false };
      }
      const rank = HIERARCHY_RANK[target.name];
      if (rank !== undefined && (!best || rank < best.rank)) best = { key, value, rank };
      continue;
    }
    if (target.kind === "search") {
      if (typeof value === "string") search = searchWords(value);
      continue;
    }
    if (target.kind === "similar" || target.kind === "stages" || target.kind === "parent") continue;
    if ("references" in key) {
      // `author: { … }` and `authors_some: { … }` need a target matching the filter.
      if (!reference && (key.op === "reference" || key.op === "some") && isWhere(value)) {
        reference = { key, filter: value };
      }
      continue;
    }
    // Only filterable fields have index rows; other filters are checked on the loaded entries.
    const base = DRIVER_RANK[key.op];
    if (
      base === undefined ||
      !target.field.filterable ||
      !(INDEXABLE_TYPES[target.field.type] || GEO_INDEXABLE_TYPES[target.field.type])
    ) {
      continue;
    }
    const rank = key.op === "eq" && target.field.unique ? 0 : base;
    if (!best || rank < best.rank) best = { key, value, rank };
  }
  if (search.length > 0 && (!best || best.rank > SEARCH_RANK)) {
    return { ids: await searchIds(scope, model, search), ranked: true };
  }
  if (best?.key.target.kind === "system") {
    const ids = await hierarchyDriverIds(
      scope,
      model,
      best.key.target.name,
      best.value,
      CANDIDATE_LIMIT + 1,
    );
    if (ids.length > CANDIDATE_LIMIT) {
      throw new ContentQueryError(
        "QUERY_TOO_BROAD",
        `More than ${CANDIDATE_LIMIT} ${model.pluralApiId} match: narrow the filter`,
      );
    }
    return { ids, ranked: false };
  }
  if (!best && reference) {
    return await referrerIds(scope, model, reference.key, reference.filter, budget);
  }
  if (best?.key.target.kind !== "field") return null;
  const { field } = best.key.target;
  const op = best.key.op;
  // Location filters: the geo index (lib/geo.ts), in each locale of the chain when localized.
  if (op === "distance_lt" || op === "within") {
    const name = `${field.apiId}_${op}`;
    const parsed =
      op === "distance_lt" ? parseDistanceFilter(best.value, name) : parseBounds(best.value, name);
    if ("error" in parsed) throw new ContentQueryError("BAD_REQUEST", parsed.error);
    const ids = await geoEntryIds(scope.ctx, {
      environmentId: scope.environment._id,
      modelId: model.id,
      stage: scope.stage,
      locales: field.localized ? scope.chain : [NEUTRAL_LOCALE],
      field,
      filter: "from" in parsed ? parsed : { bounds: parsed },
      limit: CANDIDATE_LIMIT + 1,
    });
    if (ids.length > CANDIDATE_LIMIT) {
      throw new ContentQueryError(
        "QUERY_TOO_BROAD",
        `More than ${CANDIDATE_LIMIT} ${model.pluralApiId} match ${name}: narrow the filter`,
      );
    }
    return { ids, ranked: false };
  }
  const values = (Array.isArray(best.value) ? best.value : [best.value]).map((value) =>
    toIndexValue(scope.snapshot, field, value),
  );
  // A localized value may come from any locale of the chain, so each one is looked up.
  const locales = field.localized ? scope.chain : [NEUTRAL_LOCALE];
  const ids = new Set<string>();
  for (const locale of locales) {
    // `_descendants_of` reads the `@` rows of the subtree's root term (lib/taxonomies.ts).
    const lookups =
      op === "contains_all"
        ? values.slice(0, 1)
        : op === "descendants_of"
          ? values.slice(0, 1).map((value) => `${TERM_WITHIN_PREFIX}${String(value)}`)
          : values;
    for (const value of lookups) {
      const rows = await scope.ctx.db
        .query("fieldIndex")
        .withIndex("by_value", (q) => {
          const prefix = q
            .eq("environmentId", scope.environment._id)
            .eq("modelId", model.id)
            .eq("stage", scope.stage)
            .eq("locale", locale)
            .eq("fieldId", field.id);
          // Index ranges span types (null < number < boolean < string): a number range stops
          // below `false`, and a string range starts at "".
          switch (op) {
            case "gt":
              return typeof value === "number"
                ? prefix.gt("value", value).lt("value", false)
                : prefix.gt("value", value);
            case "gte":
              return typeof value === "number"
                ? prefix.gte("value", value).lt("value", false)
                : prefix.gte("value", value);
            case "lt":
              return typeof value === "number"
                ? prefix.gt("value", null).lt("value", value)
                : prefix.gte("value", "").lt("value", value);
            case "lte":
              return typeof value === "number"
                ? prefix.gt("value", null).lte("value", value)
                : prefix.gte("value", "").lte("value", value);
            default:
              return prefix.eq("value", value);
          }
        })
        .take(CANDIDATE_LIMIT + 1);
      for (const row of rows) ids.add(row.entryId);
      if (ids.size > CANDIDATE_LIMIT) {
        throw new ContentQueryError(
          "QUERY_TOO_BROAD",
          `More than ${CANDIDATE_LIMIT} ${model.pluralApiId} match ${field.apiId}: narrow the filter`,
        );
      }
    }
  }
  return { ids: [...ids], ranked: false };
}

/**
 * Candidates of a reference filter: the target entries matching its filter (found like any
 * read of their model), then the entries of `model` whose field references one of them, from
 * the reverse references (`entryReferences.by_to`). Null when the filter can't narrow: it
 * names no filter (any target matches), or its targets are too many to list; the referring
 * entries are then scanned instead.
 */
async function referrerIds(
  scope: QueryScope,
  model: ModelDef,
  key: ReferenceKey,
  filter: Where,
  budget: Budget,
): Promise<{ ids: string[]; ranked: boolean } | null> {
  const members =
    key.references.size === 1
      ? [...key.references].map(([apiId, keys]) => [apiId, keys, filter] as const)
      : Object.entries(filter).flatMap(([apiId, nested]) => {
          const keys = key.references.get(apiId);
          return keys && nested !== undefined && nested !== null
            ? [[apiId, keys, nested] as const]
            : [];
        });
  if (members.length === 0) return null;
  const targets = new Set<string>();
  for (const [apiId, keys, nested] of members) {
    if (!isWhere(nested) || Object.keys(nested).length === 0) return null;
    const target = scope.snapshot.models.find((candidate) => candidate.apiId === apiId);
    if (!target || scope.readable?.(apiId, scope.stage) === false) continue;
    try {
      for (const view of await matchingViews(scope, target, keys, nested, budget)) {
        targets.add(view.id);
      }
    } catch (error) {
      if (error instanceof ContentQueryError && error.code === "QUERY_TOO_BROAD") return null;
      throw error;
    }
  }
  const { field } = key.target;
  const ids = new Set<string>();
  // Two-way references: an inverse field's referrers are what the matching owning entries
  // point at (their own, stored side of the pair).
  const pair = pairOfInverse(scope.snapshot, model, field);
  if (pair) {
    for (const id of targets) {
      const owner = await loadView(scope, id);
      for (const target of referenceIds(owner?.data[pair.owner.apiId] ?? null)) {
        const entryId = scope.ctx.db.normalizeId("entries", target);
        const entry = entryId ? await scope.ctx.db.get(entryId) : null;
        if (entry?.modelId === model.id) ids.add(entry._id);
      }
    }
    return { ids: [...ids], ranked: false };
  }
  let rows = 0;
  for (const id of targets) {
    const toEntryId = scope.ctx.db.normalizeId("entries", id);
    if (!toEntryId) continue;
    const references = scope.ctx.db
      .query("entryReferences")
      .withIndex("by_to", (q) => q.eq("toEntryId", toEntryId).eq("stage", scope.stage));
    for await (const row of references) {
      rows += 1;
      if (rows > REFERENCE_ROW_LIMIT) {
        throw new ContentQueryError(
          "QUERY_TOO_BROAD",
          `The ${field.apiId} filter matches entries referenced more than ${REFERENCE_ROW_LIMIT} times: narrow it`,
        );
      }
      if (row.fromModelId === model.id && row.fieldId === field.id) ids.add(row.fromEntryId);
    }
  }
  if (ids.size > CANDIDATE_LIMIT) {
    throw new ContentQueryError(
      "QUERY_TOO_BROAD",
      `More than ${CANDIDATE_LIMIT} ${model.pluralApiId} match ${field.apiId}: narrow the filter`,
    );
  }
  return { ids: [...ids], ranked: false };
}

/**
 * `_similar`'s candidates, closest first, from the vector index through the request's HTTP
 * action (lib/semantic.ts): none on the run that asks for them. "More like this" needs an entry
 * the reader can read in this stage.
 */
async function similarIds(
  scope: QueryScope,
  model: ModelDef,
  value: unknown,
): Promise<{ ids: string[]; ranked: boolean }> {
  const request = parseSimilar(value);
  if ("error" in request) throw new ContentQueryError("BAD_REQUEST", request.error);
  let like: EntryView | null = null;
  if (request.id !== undefined) {
    like = await loadView(scope, request.id);
    if (!like || scope.readable?.(like.modelApiId, scope.stage) === false) {
      throw new ContentQueryError(
        "BAD_REQUEST",
        `_similar.id: no entry "${request.id}" in ${scope.stage} to compare with`,
      );
    }
  }
  const found = await lookupSimilar(scope, [model], request, like);
  if (found.status === "error") throw new ContentQueryError(found.code, found.message);
  return { ids: found.status === "ready" ? found.hits.map((hit) => hit.id) : [], ranked: true };
}

/**
 * Entries whose searchable text has any of `words`, best match first. The search index holds
 * each document's text: localized fields' in the locale documents of the chain, the others' in
 * the neutral one. An entry ranks by its best-ranked document.
 */
async function searchIds(scope: QueryScope, model: ModelDef, words: string[]): Promise<string[]> {
  const searchable = searchableLocations(model, scope.snapshot);
  const locales = [
    ...(searchable.localized ? scope.chain : []),
    ...(searchable.neutral ? [NEUTRAL_LOCALE] : []),
  ];
  const ranks = new Map<string, number>();
  for (const locale of locales) {
    await watchSearchScope(scope.ctx, {
      environmentId: scope.environment._id,
      modelId: model.id,
      stage: scope.stage,
      locale,
    });
    const docs = await scope.ctx.db
      .query("entryDocuments")
      .withSearchIndex("search_text", (q) =>
        q
          .search("searchText", words.join(" "))
          .eq("environmentId", scope.environment._id)
          .eq("modelId", model.id)
          .eq("stage", scope.stage)
          .eq("locale", locale),
      )
      .take(CANDIDATE_LIMIT + 1);
    docs.forEach((doc, rank) => {
      const known = ranks.get(doc.entryId);
      if (known === undefined || rank < known) ranks.set(doc.entryId, rank);
    });
    if (docs.length > CANDIDATE_LIMIT || ranks.size > CANDIDATE_LIMIT) {
      throw new ContentQueryError(
        "QUERY_TOO_BROAD",
        `More than ${CANDIDATE_LIMIT} ${model.pluralApiId} have a word of _search: search for fewer, rarer words`,
      );
    }
  }
  return [...ranks].sort((a, b) => a[1] - b[1]).map(([id]) => id);
}

/** Words as the search index splits text: at whitespace and punctuation, lowercased, ≤32 chars. */
function searchWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== "")
    .map((word) => word.slice(0, 32));
}

/** Whether the searchable fields of `data` hold every word of `text`, the last as a word's start. */
function matchesSearch(
  model: ModelDef,
  snapshot: SchemaSnapshot,
  data: ApiData,
  text: string,
): boolean {
  const words = searchWords(text);
  if (words.length === 0) return true;
  const stored = toStored(model, snapshot, data);
  const found = new Set(searchWords(buildSearchText(model, snapshot, stored)));
  const last = words.length - 1;
  return words.every((word, index) =>
    index < last ? found.has(word) : [...found].some((candidate) => candidate.startsWith(word)),
  );
}

/** Enum filters name values by apiId; the index holds the stable value id. */
function toIndexValue(snapshot: SchemaSnapshot, field: FieldDef, value: unknown): IndexValue {
  if (field.type === "enum" && typeof value === "string") {
    const enumeration = snapshot.enumerations.find((e) => e.id === field.config?.enumerationId);
    return enumeration?.values.find((candidate) => candidate.apiId === value)?.id ?? value;
  }
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? value
    : null;
}

function systemValue(view: EntryView, name: SystemField): string | string[] | null {
  switch (name) {
    case "id":
      return view.id;
    case "createdAt":
      return new Date(view.createdAt).toISOString();
    case "updatedAt":
      return new Date(view.updatedAt).toISOString();
    case "publishedAt":
      return view.publishedAt === null ? null : new Date(view.publishedAt).toISOString();
    case "parent":
      return view.hierarchy?.parentId ?? null;
    case "path":
      return view.hierarchy?.path ?? null;
    case "descendants":
      return view.hierarchy?.ancestorIds ?? [];
    case "stage":
      return view.stage;
  }
}

const isWhere = (value: unknown): value is Where =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `value` as a nested filter, or BAD_REQUEST naming the key that was given it. */
function whereOf(value: unknown, name: string): Where {
  if (!isWhere(value)) throw new ContentQueryError("BAD_REQUEST", `${name} takes filters`);
  return value;
}

/** Where a filter being checked sits: how deep in reference and stage filters, and inside what. */
interface CheckContext {
  scope: QueryScope;
  depth: number;
  /** Set inside AND, OR, NOT and nested filters, where `_similar` can't go. */
  within: string | null;
}

/** The context of a reference or stage filter's nested filter; BAD_REQUEST past the depth limit. */
function deeper(check: CheckContext, name: string): CheckContext {
  if (check.depth >= MAX_FILTER_DEPTH) {
    throw new ContentQueryError(
      "BAD_REQUEST",
      `${name}: reference and stage filters nest at most ${MAX_FILTER_DEPTH} levels deep`,
    );
  }
  return { ...check, depth: check.depth + 1, within: "a reference or stage filter" };
}

/** A referenced model's keys as the reader may use them. */
function targetKeys(scope: QueryScope, apiId: string, keys: ReadonlyMap<string, FilterKey>) {
  const model = scope.snapshot.models.find((candidate) => candidate.apiId === apiId);
  return model ? visibleKeys(scope, model, keys) : keys;
}

/**
 * Rejects a filter with keys the model doesn't offer, or values they can't take, even when
 * there is nothing to match.
 */
function checkWhere(where: Where, keys: ReadonlyMap<string, FilterKey>, check: CheckContext) {
  const { scope } = check;
  for (const [name, value] of Object.entries(where)) {
    if (name === "AND" || name === "OR" || name === "NOT") {
      for (const item of Array.isArray(value) ? value : [value]) {
        checkWhere(whereOf(item, name), keys, {
          ...check,
          within: check.within ?? "AND, OR or NOT",
        });
      }
      continue;
    }
    const key = keys.get(name);
    if (!key) throw new ContentQueryError("BAD_REQUEST", `Unknown filter "${name}"`);
    if (value === undefined || value === null) continue;
    if ("components" in key) {
      const filter = whereOf(value, name);
      if (key.components.size === 1) {
        for (const componentKeys of key.components.values()) {
          checkWhere(filter, componentKeys, check);
        }
        continue;
      }
      for (const [component, nested] of Object.entries(filter)) {
        const componentKeys = key.components.get(component);
        if (!componentKeys) {
          throw new ContentQueryError("BAD_REQUEST", `${name} has no component "${component}"`);
        }
        if (nested !== undefined && nested !== null) {
          checkWhere(whereOf(nested, `${name}.${component}`), componentKeys, check);
        }
      }
    } else if ("references" in key) {
      const filter = whereOf(value, name);
      const nested = deeper(check, name);
      if (key.references.size === 1) {
        for (const [apiId, referenced] of key.references) {
          checkWhere(filter, targetKeys(scope, apiId, referenced), nested);
        }
      } else {
        for (const [apiId, member] of Object.entries(filter)) {
          const referenced = key.references.get(apiId);
          if (!referenced || scope.readable?.(apiId, scope.stage) === false) {
            throw new ContentQueryError("BAD_REQUEST", `${name} has no model "${apiId}"`);
          }
          if (member !== undefined && member !== null) {
            checkWhere(
              whereOf(member, `${name}.${apiId}`),
              targetKeys(scope, apiId, referenced),
              nested,
            );
          }
        }
      }
      // The result depends on the referenced models' entries: one that starts matching too.
      for (const apiId of key.references.keys()) {
        const referenced = scope.snapshot.models.find((model) => model.apiId === apiId);
        if (referenced) scope.delivery?.list(referenced.id);
      }
    } else if (isStagesKey(key)) {
      const { model, keys: stageKeys } = key.target;
      checkWhere(whereOf(value, name), visibleKeys(scope, model, stageKeys), deeper(check, name));
    } else if (key.op === "empty") {
      if (typeof value !== "boolean") {
        throw new ContentQueryError("BAD_REQUEST", `${name} takes true or false`);
      }
    } else if (key.op === "compare_with_parent") {
      for (const [option, flag] of Object.entries(whereOf(value, name))) {
        if (option !== "outdated_to" || (flag !== null && typeof flag !== "boolean")) {
          throw new ContentQueryError("BAD_REQUEST", `${name} takes { outdated_to: true }`);
        }
      }
    } else if (key.target.kind === "system" && key.target.name === "stage") {
      if (!scope.environment.stages.some((stage) => stage.apiId === value)) {
        throw new ContentQueryError("BAD_REQUEST", `No stage "${String(value)}"`);
      }
    } else if (key.op === "similar") {
      if (check.within) {
        throw new ContentQueryError("BAD_REQUEST", `${name} can't be inside ${check.within}`);
      }
      const request = parseSimilar(value);
      if ("error" in request) throw new ContentQueryError("BAD_REQUEST", request.error);
    } else if (key.op === "search") {
      if (typeof value !== "string")
        throw new ContentQueryError("BAD_REQUEST", `${name} takes text`);
      if (searchWords(value).length > MAX_SEARCH_WORDS) {
        throw new ContentQueryError(
          "BAD_REQUEST",
          `${name} takes at most ${MAX_SEARCH_WORDS} words`,
        );
      }
    } else if (LENGTH_OPS[key.op] && !Number.isInteger(value)) {
      throw new ContentQueryError("BAD_REQUEST", `${name} takes a whole number`);
    } else if (key.op === "distance_lt" || key.op === "within") {
      const parsed =
        key.op === "distance_lt" ? parseDistanceFilter(value, name) : parseBounds(value, name);
      if ("error" in parsed) throw new ContentQueryError("BAD_REQUEST", parsed.error);
    }
  }
}

type StagesKey = Extract<FilterKey, { target: { kind: "stages" } }>;

const isStagesKey = (key: FilterKey): key is StagesKey => key.target.kind === "stages";

/**
 * What matching reads through: the scope (its stage switches inside stage filters), the
 * budget of entries reference and stage filters may load, and inside a stage filter the entry
 * as read (`compareWithParent`'s parent).
 */
export interface MatchContext {
  scope: QueryScope;
  budget: Budget;
  parent: EntryView | null;
}

/** Whether checking `name` reads other entries: such keys are checked after the rest. */
function readsEntries(name: string, keys: ReadonlyMap<string, FilterKey>): boolean {
  if (name === "AND" || name === "OR" || name === "NOT") return true;
  const key = keys.get(name);
  return (
    key !== undefined &&
    ("references" in key ||
      key.op === "empty" ||
      key.target.kind === "stages" ||
      key.target.kind === "parent")
  );
}

/** Whether `data`, an entry's or a component's, matches `where`; system keys read `view`. */
export async function matches(
  data: ApiData,
  where: Where,
  keys: ReadonlyMap<string, FilterKey>,
  view: EntryView | null,
  context: MatchContext,
): Promise<boolean> {
  // The checks that read nothing go first: they often decide alone.
  const checks = Object.entries(where)
    .filter(([, expected]) => expected !== undefined)
    .sort(([a], [b]) => Number(readsEntries(a, keys)) - Number(readsEntries(b, keys)));
  for (const [name, expected] of checks) {
    if (name === "AND" || name === "OR" || name === "NOT") {
      const nested = (Array.isArray(expected) ? expected : [expected]).filter(isWhere);
      if (name === "OR") {
        if (!(await someAsync(nested, (item) => matches(data, item, keys, view, context)))) {
          return false;
        }
        continue;
      }
      for (const item of nested) {
        const hit = await matches(data, item, keys, view, context);
        if (hit !== (name === "AND")) return false;
      }
      continue;
    }
    const key = keys.get(name);
    if (!key) throw new ContentQueryError("BAD_REQUEST", `Unknown filter "${name}"`);
    if (!(await satisfies(key, data, expected, view, context))) return false;
  }
  return true;
}

/** Whether `test` holds for one of `items`, checked in order until one does. */
async function someAsync<T>(
  items: readonly T[],
  test: (item: T) => Promise<boolean>,
): Promise<boolean> {
  for (const item of items) {
    if (await test(item)) return true;
  }
  return false;
}

/** `_some`, `_every` and `_none` over `items`. */
async function quantify<T>(
  op: "some" | "every" | "none",
  items: readonly T[],
  test: (item: T) => Promise<boolean>,
): Promise<boolean> {
  if (op === "some") return await someAsync(items, test);
  if (op === "none") return !(await someAsync(items, test));
  return !(await someAsync(items, async (item) => !(await test(item))));
}

async function satisfies(
  key: FilterKey,
  data: ApiData,
  expected: unknown,
  view: EntryView | null,
  context: MatchContext,
): Promise<boolean> {
  // `_similar` matched when it drove the lookup (`similarIds`).
  if (key.op === "similar") return true;
  if (key.op === "search") {
    return (
      typeof expected !== "string" ||
      matchesSearch(key.target.model, key.target.snapshot, data, expected)
    );
  }
  if ("components" in key) {
    const { components } = key;
    const actual = data[key.target.field.apiId] ?? null;
    if (key.op === "component") {
      return expected === null
        ? actual === null
        : isWhere(expected) && (await matchesComponent(actual, expected, components, context));
    }
    // A null filter filters nothing.
    if (!isWhere(expected)) return true;
    const filter: Where = expected;
    const items = Array.isArray(actual) ? actual : [];
    return await quantify(key.op, items, (item) =>
      matchesComponent(item, filter, components, context),
    );
  }
  if ("references" in key) return await satisfiesReference(key, data, expected, view, context);
  if (key.op === "empty") {
    if (typeof expected !== "boolean") return true;
    const { field } = key.target;
    const actual = data[field.apiId] ?? null;
    const empty =
      field.type === "reference"
        ? (await loadTargets(context, await heldIds(field, actual, view, context.scope))).length ===
          0
        : Array.isArray(actual)
          ? actual.length === 0
          : actual === null;
    return empty === expected;
  }
  if (isStagesKey(key)) {
    return view !== null && (await satisfiesStages(key, view, expected, context));
  }
  if (key.op === "compare_with_parent") {
    if (!isWhere(expected) || expected.outdated_to !== true) return true;
    return (
      view !== null &&
      context.parent !== null &&
      (await isOutdated(context.scope, view, context.parent))
    );
  }
  const { target, op } = key;
  if (target.kind === "system") {
    return view !== null && test(op, systemValue(view, target.name), expected);
  }
  const actual = data[target.field.apiId] ?? null;
  if (target.field.type !== "richText") return test(op, actual, expected);
  const parsed = parseRichText(actual);
  return test(op, "document" in parsed ? richTextToPlainText(parsed.document) : null, expected);
}

/** Whether `field` is an inverse field whose owning reference is hidden from the reader. */
function inverseHidden(scope: QueryScope, model: ModelDef, field: FieldDef): boolean {
  const { guard } = scope;
  const pair = guard?.restricted ? pairOfInverse(scope.snapshot, model, field) : null;
  return pair !== null && guard?.fields(pair.ownerModel.id)[pair.owner.apiId] === "hidden";
}

/** The entry ids a reference value holds. */
function referenceIds(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return Array.isArray(value) ? value.filter((id) => typeof id === "string") : [];
}

/** Inverse fields read during a request, keyed by its shared views. */
const inverseReads = new WeakMap<QueryScope["views"], Map<string, Promise<string[]>>>();

/**
 * Two-way references (lib/inverseRefs.ts): the entries the inverse field `field` of `view`
 * reads in the scope's stage, the latest link first. The field stores nothing: they're the
 * entries whose owning field points at the entry.
 */
export function inverseIds(
  scope: QueryScope,
  view: Pick<EntryView, "id" | "modelApiId">,
  field: FieldDef,
): Promise<string[]> {
  let cache = inverseReads.get(scope.views);
  if (!cache) {
    cache = new Map();
    inverseReads.set(scope.views, cache);
  }
  const key = `${view.id}|${scope.stage}|${field.id}`;
  let ids = cache.get(key);
  if (!ids) {
    ids = (async () => {
      const model = scope.snapshot.models.find((candidate) => candidate.apiId === view.modelApiId);
      const pair = model ? pairOfInverse(scope.snapshot, model, field) : null;
      if (!model || !pair || inverseHidden(scope, model, field)) return [];
      const owners = await inverseOwners(scope.ctx, { entryId: view.id, stage: scope.stage, pair });
      if (owners.more) {
        throw new ContentQueryError(
          "QUERY_TOO_BROAD",
          `${view.modelApiId}.${field.apiId} holds too many entries to read at once: read ${pair.ownerModel.pluralApiId} filtered on ${pair.owner.apiId} instead`,
        );
      }
      return owners.ids;
    })();
    cache.set(key, ids);
  }
  return ids;
}

/** The entry ids a reference field holds for `view`: its stored value, or an inverse field's read. */
async function heldIds(
  field: FieldDef,
  value: unknown,
  view: EntryView | null,
  scope: QueryScope,
): Promise<string[]> {
  if (!isInverseField(field)) return referenceIds(value);
  return view ? await inverseIds(scope, view, field) : [];
}

/**
 * The referenced entries as the reader sees them in the stage: ones missing from it, or that
 * the reader can't read, are left out (the API reads them as null), so filters can't reveal them.
 */
async function loadTargets(context: MatchContext, ids: readonly string[]): Promise<EntryView[]> {
  const { scope, budget } = context;
  for (const id of ids) charge(budget, id, scope.stage);
  const views = await Promise.all(ids.map((id) => loadView(scope, id)));
  return views.filter(
    (view): view is EntryView =>
      view !== null && scope.readable?.(view.modelApiId, scope.stage) !== false,
  );
}

/**
 * A reference filter: `author: { … }` (null: it references nothing) and `authors_some`,
 * `_every`, `_none` (`{}` matches any referenced entry, so `_some: {}` means "references one").
 */
async function satisfiesReference(
  key: ReferenceKey,
  data: ApiData,
  expected: unknown,
  view: EntryView | null,
  context: MatchContext,
): Promise<boolean> {
  // A null filter filters nothing, but `author: null` asks for no reference.
  if (!isWhere(expected) && (key.op !== "reference" || expected !== null)) return true;
  const { field } = key.target;
  const targets = await loadTargets(
    context,
    await heldIds(field, data[field.apiId] ?? null, view, context.scope),
  );
  if (!isWhere(expected)) return targets.length === 0;
  const filter: Where = expected;
  const hit = (target: EntryView) => matchesTarget(target, filter, key.references, context);
  if (key.op === "reference") return await someAsync(targets.slice(0, 1), hit);
  return await quantify(key.op, targets, hit);
}

/**
 * Whether a referenced entry is of a model `references` holds and matches `filter`. With several
 * models (a union) the filter names the ones it matches, each with its own filter; naming none
 * matches any entry.
 */
async function matchesTarget(
  target: EntryView,
  filter: Where,
  references: ReadonlyMap<string, ReadonlyMap<string, FilterKey>>,
  context: MatchContext,
): Promise<boolean> {
  const keys = references.get(target.modelApiId);
  if (!keys) return false;
  const inner = { ...context, parent: null };
  if (references.size === 1) return await matches(target.data, filter, keys, target, inner);
  const named = Object.values(filter).some((nested) => nested !== undefined && nested !== null);
  if (!named) return true;
  const nested = filter[target.modelApiId];
  return isWhere(nested) && (await matches(target.data, nested, keys, target, inner));
}

/**
 * `documentInStages_*`: the entry's document in each stage it's in, checked against the filter
 * (its `stage`, fields and `compareWithParent`). Stages the reader can't read are left out; an
 * entry it can't read in a stage doesn't match there.
 */
async function satisfiesStages(
  key: StagesKey,
  view: EntryView,
  expected: unknown,
  context: MatchContext,
): Promise<boolean> {
  if (!isWhere(expected)) return true;
  const filter: Where = expected;
  const { scope, budget } = context;
  const stages = view.documentInStages.filter(
    (stage) => scope.readable?.(view.modelApiId, stage) !== false,
  );
  return await quantify(key.op, stages, async (stage) => {
    const stageScope = stage === scope.stage ? scope : { ...scope, stage };
    let staged: EntryView | null = view;
    if (stage !== view.stage) {
      charge(budget, view.id, stage);
      scope.delivery?.read(stage, false);
      staged = await loadView(stageScope, view.id);
    }
    if (!staged) return false;
    return await matches(staged.data, filter, key.target.keys, staged, {
      scope: stageScope,
      budget,
      parent: view,
    });
  });
}

/** An entry's content in one stage: per locale, by apiId as the reader sees it; when it changed. */
interface StageContent {
  updatedAt: number;
  locales: Map<string, ApiData>;
}

/** Stage contents read during a request, keyed by its shared views. */
const stageContents = new WeakMap<QueryScope["views"], Map<string, Promise<StageContent>>>();

function stageContent(scope: QueryScope, view: EntryView): Promise<StageContent> {
  let cache = stageContents.get(scope.views);
  if (!cache) {
    cache = new Map();
    stageContents.set(scope.views, cache);
  }
  const key = `${view.id}|${view.stage}`;
  let content = cache.get(key);
  if (!content) {
    content = (async () => {
      const { snapshot, guard } = scope;
      const docs = await scope.ctx.db
        .query("entryDocuments")
        .withIndex("by_entry_stage_locale", (q) => q.eq("entryId", view.id).eq("stage", view.stage))
        .collect();
      const model = snapshot.models.find((candidate) => candidate.apiId === view.modelApiId);
      const neutral = docs.find((doc) => doc.locale === NEUTRAL_LOCALE)?.data ?? {};
      const locales = new Map<string, ApiData>();
      if (model) {
        for (const doc of docs) {
          const layers = doc.locale === NEUTRAL_LOCALE ? [] : [doc];
          const data = toApi(model, snapshot, mergeLocalized(model, snapshot, neutral, layers));
          const target = { modelId: model.id, locale: doc.locale, stage: view.stage, data };
          if (guard && doc.locale !== NEUTRAL_LOCALE && !guard.allows("read", target)) continue;
          locales.set(doc.locale, guard ? guard.strip(model.id, data) : data);
        }
      }
      return { updatedAt: Math.max(0, ...docs.map((doc) => doc.updatedAt)), locales };
    })();
    cache.set(key, content);
  }
  return content;
}

/**
 * `compareWithParent: { outdated_to: true }`: whether the entry's content in `child`'s stage is
 * outdated next to the stage read (`parent`): it differs, in any locale and as the reader sees
 * it, and was last changed before. Comparing content, not only update times (Hygraph's way),
 * leaves out saves that changed nothing.
 */
async function isOutdated(scope: QueryScope, child: EntryView, parent: EntryView) {
  if (child.stage === parent.stage) return false;
  const [mine, theirs] = await Promise.all([
    stageContent(scope, child),
    stageContent(scope, parent),
  ]);
  if (mine.updatedAt >= theirs.updatedAt) return false;
  const same =
    mine.locales.size === theirs.locales.size &&
    [...mine.locales].every(
      ([locale, data]) =>
        theirs.locales.has(locale) && isDeepEqual(data, theirs.locales.get(locale)),
    );
  return !same;
}

/**
 * Whether a component value is one `components` holds and matches `filter`. With several
 * components the filter names the ones it matches, each with its own filter; naming none
 * matches any component.
 */
async function matchesComponent(
  item: unknown,
  filter: Where,
  components: ReadonlyMap<string, ReadonlyMap<string, FilterKey>>,
  context: MatchContext,
): Promise<boolean> {
  if (!isComponentValue(item)) return false;
  const keys = components.get(item.component);
  if (!keys) return false;
  if (components.size === 1) return await matches(item.data, filter, keys, null, context);
  const named = Object.values(filter).some((nested) => nested !== undefined && nested !== null);
  if (!named) return true;
  const nested = filter[item.component];
  return isWhere(nested) && (await matches(item.data, nested, keys, null, context));
}

function compare(a: unknown, b: unknown): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

function test(op: ValueOp, actual: unknown, expected: unknown): boolean {
  const list = Array.isArray(expected) ? expected : [expected];
  const text = typeof actual === "string" ? actual : null;
  const needle = typeof expected === "string" ? expected : "";
  const length = Array.isArray(actual) ? actual.length : 0;
  switch (op) {
    case "eq":
      return isDeepEqual(actual, expected);
    case "not":
      return !isDeepEqual(actual, expected);
    case "in":
      return list.some((item) => isDeepEqual(actual, item));
    case "not_in":
      return !list.some((item) => isDeepEqual(actual, item));
    case "lt":
      return actual !== null && compare(actual, expected) < 0;
    case "lte":
      return actual !== null && compare(actual, expected) <= 0;
    case "gt":
      return actual !== null && compare(actual, expected) > 0;
    case "gte":
      return actual !== null && compare(actual, expected) >= 0;
    case "contains":
      return text?.includes(needle) === true;
    case "not_contains":
      return text?.includes(needle) !== true;
    case "starts_with":
      return text?.startsWith(needle) === true;
    case "not_starts_with":
      return text?.startsWith(needle) !== true;
    case "ends_with":
      return text?.endsWith(needle) === true;
    case "not_ends_with":
      return text?.endsWith(needle) !== true;
    case "contains_i":
      return text?.toLowerCase().includes(needle.toLowerCase()) === true;
    case "not_contains_i":
      return text?.toLowerCase().includes(needle.toLowerCase()) !== true;
    case "starts_with_i":
      return text?.toLowerCase().startsWith(needle.toLowerCase()) === true;
    case "ends_with_i":
      return text?.toLowerCase().endsWith(needle.toLowerCase()) === true;
    case "contains_some":
      return Array.isArray(actual) && list.some((item) => actual.includes(item));
    case "contains_all":
      return Array.isArray(actual) && list.every((item) => actual.includes(item));
    case "contains_none":
      return !Array.isArray(actual) || !list.some((item) => actual.includes(item));
    // The value (an entry's ancestors, or terms) holds one of the subtree's ids.
    case "descendants_of":
      return (Array.isArray(actual) ? actual : [actual]).some((item) => list.includes(item));
    // A null count filters nothing.
    case "length":
      return expected === null || length === expected;
    case "length_gt":
      return expected === null || (typeof expected === "number" && length > expected);
    case "length_lt":
      return expected === null || (typeof expected === "number" && length < expected);
    // Location fields (lib/geo.ts); `checkWhere` checked the value's shape.
    case "distance_lt": {
      const filter = parseDistanceFilter(expected, op);
      return (
        !("error" in filter) &&
        locationPoints(actual).some((point) => distanceMeters(point, filter.from) < filter.meters)
      );
    }
    case "within": {
      const bounds = parseBounds(expected, op);
      return (
        !("error" in bounds) && locationPoints(actual).some((point) => isInBounds(point, bounds))
      );
    }
  }
}

export interface Order {
  target: SystemField | FieldDef;
  direction: "asc" | "desc";
  /** `<field>_distance_ASC`/`_DESC` (a location field): the distance from this point. */
  from?: GeoPoint;
}

function parseOrder(
  model: ModelDef,
  orderBy: string,
  distanceFrom: GeoPoint | null | undefined,
  where: Where | null,
): Order {
  const split = orderBy.lastIndexOf("_");
  const name = orderBy.slice(0, split);
  const direction = orderBy.slice(split + 1) === "ASC" ? "asc" : "desc";
  if (name === "createdAt" || name === "updatedAt" || name === "publishedAt") {
    return { target: name, direction };
  }
  // Location fields: nearest (or farthest) first, from `distanceFrom` or the distance filter's
  // `from` (lib/geo.ts).
  if (name.endsWith("_distance")) {
    const apiId = name.slice(0, -"_distance".length);
    const field = model.fields.find((candidate) => candidate.apiId === apiId);
    if (!field?.filterable || !GEO_INDEXABLE_TYPES[field.type]) {
      throw new ContentQueryError("BAD_REQUEST", `Can't order by "${name}"`);
    }
    const filter = where?.[`${apiId}_distance_lt`];
    let from: GeoPoint | null = null;
    if (distanceFrom) {
      const point = parsePoint(distanceFrom, "distanceFrom");
      if ("error" in point) throw new ContentQueryError("BAD_REQUEST", point.error);
      from = point;
    } else if (filter !== undefined && filter !== null) {
      const parsed = parseDistanceFilter(filter, `${apiId}_distance_lt`);
      if ("error" in parsed) throw new ContentQueryError("BAD_REQUEST", parsed.error);
      from = parsed.from;
    }
    if (!from) {
      throw new ContentQueryError(
        "BAD_REQUEST",
        `${orderBy} measures from distanceFrom, or the from of ${apiId}_distance_lt: give one`,
      );
    }
    return { target: field, direction, from };
  }
  const field = model.fields.find((candidate) => candidate.apiId === name);
  if (!field?.filterable || field.list) {
    throw new ContentQueryError("BAD_REQUEST", `Can't order by "${name}"`);
  }
  return { target: field, direction };
}

/** Where a view sits in an order: its sort value and id. Cursors keep it (lib/contentPages.ts). */
export interface SortKey {
  value: unknown;
  id: string;
}

export const sortKeyOf = (view: EntryView, order: Order): SortKey => {
  const { target, from } = order;
  if (typeof target === "string") return { value: systemValue(view, target), id: view.id };
  const value = view.data[target.apiId] ?? null;
  if (!from) return { value, id: view.id };
  // By distance: the nearest of a list's points; an empty field sorts last.
  const distances = locationPoints(value).map((point) => distanceMeters(point, from));
  return { value: distances.length > 0 ? Math.min(...distances) : null, id: view.id };
};

/** Orders by the target, missing values last, then by id so pages are stable. */
export function compareSortKeys(a: SortKey, b: SortKey, order: Order): number {
  const left = a.value;
  const right = b.value;
  if (left === null || right === null) {
    if (left !== right) return left === null ? 1 : -1;
  } else {
    const result = compare(left, right);
    if (result !== 0) return order.direction === "asc" ? result : -result;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
