import {
  buildSearchText,
  type ModelDef,
  mergeLocalized,
  type SchemaSnapshot,
  toApi,
  toStored,
} from "@zelto/core";
import { paginationOptsValidator } from "convex/server";
import { ConvexError, v } from "convex/values";
import { components } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { requirePermission } from "./lib/access";
import { actorGuard, type ContentGuard, hidesSearchText, readsEntryIn } from "./lib/contentRules";
import { NEUTRAL_LOCALE, watchSearchScope } from "./lib/entryStore";
import { describeEntry, type EntryView, localeChain } from "./lib/entryView";
import {
  createEntry,
  DRAFT,
  publishEntry,
  removeEntry,
  unpublishEntry,
  updateDraft,
} from "./lib/entryWrites";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { getModelByApiId, loadSnapshot } from "./lib/snapshot";
import { usernamesOf } from "./lib/users";
import { TOKEN_ACTOR } from "./lib/webhooks";

const MAX_PAGE_SIZE = 100;

async function loadEnvironment(ctx: QueryCtx | MutationCtx, environmentId: Id<"environments">) {
  const environment = await ctx.db.get(environmentId);
  if (!environment) fail("NOT_FOUND", "Environment not found");
  return environment;
}

async function loadEntry(ctx: QueryCtx | MutationCtx, entryId: Id<"entries">) {
  const entry = await ctx.db.get(entryId);
  if (!entry) fail("NOT_FOUND", "Entry not found");
  const environment = await loadEnvironment(ctx, entry.environmentId);
  return { entry, environment };
}

export const create = mutation({
  args: {
    environmentId: v.id("environments"),
    modelApiId: v.string(),
    locale: v.optional(v.string()),
    data: v.record(v.string(), v.any()),
  },
  returns: v.id("entries"),
  handler: async (ctx, args) => {
    const environment = await loadEnvironment(ctx, args.environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:create");
    return await createEntry(ctx, {
      environment,
      userId,
      modelApiId: args.modelApiId,
      locale: args.locale,
      data: args.data,
    });
  },
});

/**
 * Merges `data` into the DRAFT: neutral fields into "*", localized fields into `locale`. With
 * `bases` (component field apiId → the value the editor last saw, the locale's own view),
 * those component fields merge three ways with what's stored (docs/COLLABORATION.md, "Blocks").
 * The result then has their values as saved (read like `get` does, fallbacks included), where
 * this save overwrote a concurrent change (`conflicts`) and the save before this one; without
 * `bases`, every field sent replaces what's stored and the result is null.
 */
export const update = mutation({
  args: {
    entryId: v.id("entries"),
    locale: v.string(),
    data: v.record(v.string(), v.any()),
    bases: v.optional(v.record(v.string(), v.any())),
    /** AI-10: the fields (apiIds) of `data` the Studio's page agent set (lib/agentChanges.ts). */
    agentFields: v.optional(v.array(v.string())),
  },
  returns: v.union(
    v.null(),
    v.object({
      merged: v.record(v.string(), v.any()),
      conflicts: v.array(v.string()),
      previous: v.object({ username: v.union(v.string(), v.null()), at: v.number() }),
    }),
  ),
  handler: async (ctx, args) => {
    const { entry, environment } = await loadEntry(ctx, args.entryId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:update");
    const conflicts = await updateDraft(ctx, {
      entry,
      environment,
      userId,
      locale: args.locale,
      data: args.data,
      bases: args.bases,
      agentFields: args.agentFields,
    });
    if (!args.bases) return null;
    const snapshot = await loadSnapshot(ctx, environment._id);
    const view = await describeEntry(ctx, {
      entry,
      snapshot,
      stage: DRAFT,
      chain: localeChain(environment, args.locale),
      guard: await actorGuard(ctx, environment, userId, snapshot),
    });
    const merged = Object.fromEntries(
      Object.keys(args.bases).flatMap((apiId) =>
        apiId in args.data ? [[apiId, view?.data[apiId] ?? null]] : [],
      ),
    );
    // The save before this one: whose changes the merge kept, or overwrote in `conflicts`.
    const names = await usernamesOf(ctx, [entry.updatedBy]);
    return {
      merged,
      conflicts,
      previous: { username: names.get(entry.updatedBy) ?? null, at: entry.updatedAt },
    };
  },
});

export const get = query({
  args: { entryId: v.id("entries"), stage: v.string(), locale: v.string() },
  handler: async (ctx, args): Promise<EntryView | null> => {
    const entry = await ctx.db.get(args.entryId);
    if (!entry) return null;
    const environment = await loadEnvironment(ctx, entry.environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    const snapshot = await loadSnapshot(ctx, environment._id);
    return await describeEntry(ctx, {
      entry,
      snapshot,
      stage: args.stage,
      chain: localeChain(environment, args.locale),
      // Content permissions: unreadable entries are null, hidden fields left out.
      guard: await actorGuard(ctx, environment, userId, snapshot),
    });
  },
});

const whereV = v.object({
  field: v.string(),
  op: v.union(
    v.literal("eq"),
    v.literal("gt"),
    v.literal("gte"),
    v.literal("lt"),
    v.literal("lte"),
  ),
  value: v.union(v.string(), v.number(), v.boolean(), v.null()),
});

/**
 * Lists entries of a model in a stage. Without `where`, ordered by `updatedAt`; with `where`,
 * served by `fieldIndex` in value order (the field must be filterable).
 */
export const list = query({
  args: {
    environmentId: v.id("environments"),
    modelApiId: v.string(),
    stage: v.string(),
    locale: v.string(),
    paginationOpts: paginationOptsValidator,
    order: v.optional(v.union(v.literal("updatedAt_DESC"), v.literal("updatedAt_ASC"))),
    where: v.optional(whereV),
  },
  handler: async (ctx, args) => {
    const environment = await loadEnvironment(ctx, args.environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    const snapshot = await loadSnapshot(ctx, environment._id);
    const model = getModelByApiId(snapshot, args.modelApiId);
    // Content permissions: pages leave out what the caller can't read, so they can come back
    // short while more remain (lib/contentRules.ts).
    const guard = await actorGuard(ctx, environment, userId, snapshot);
    const paginationOpts = {
      ...args.paginationOpts,
      numItems: Math.min(args.paginationOpts.numItems, MAX_PAGE_SIZE),
    };
    const describe = async (entryId: Id<"entries">) => {
      const entry = await ctx.db.get(entryId);
      return entry
        ? await describeEntry(ctx, {
            entry,
            snapshot,
            stage: args.stage,
            chain: localeChain(environment, args.locale),
            guard,
          })
        : null;
    };

    if (!args.where) {
      const result = await ctx.db
        .query("entryDocuments")
        .withIndex("by_list", (q) =>
          q
            .eq("environmentId", environment._id)
            .eq("modelId", model.id)
            .eq("stage", args.stage)
            .eq("locale", NEUTRAL_LOCALE),
        )
        .order(args.order === "updatedAt_ASC" ? "asc" : "desc")
        .paginate(paginationOpts);
      const page = await Promise.all(result.page.map((doc) => describe(doc.entryId)));
      return { ...result, page: page.filter((item) => item !== null) };
    }

    const { where } = args;
    const field = model.fields.find((candidate) => candidate.apiId === where.field);
    if (!field?.filterable || guard.fields(model.id)[field.apiId] === "hidden") {
      fail("VALIDATION_FAILED", `"${where.field}" is not a filterable field of "${model.apiId}"`, {
        errors: [
          {
            path: where.field,
            code: "type",
            message: "Mark the field as filterable to filter on it",
          },
        ],
      });
    }
    // Enum filters take the value apiId; the index holds the stable value id.
    let value = where.value;
    if (field.type === "enum" && typeof value === "string") {
      const enumeration = snapshot.enumerations.find((e) => e.id === field.config?.enumerationId);
      value = enumeration?.values.find((candidate) => candidate.apiId === value)?.id ?? value;
    }
    const locale = field.localized ? args.locale : NEUTRAL_LOCALE;
    const result = await ctx.db
      .query("fieldIndex")
      .withIndex("by_value", (q) => {
        const prefix = q
          .eq("environmentId", environment._id)
          .eq("modelId", model.id)
          .eq("stage", args.stage)
          .eq("locale", locale)
          .eq("fieldId", field.id);
        // Index ranges span types (null < number < boolean < string), so a range on a number
        // is bounded below by null and above by `false`, and a range on a string from "".
        switch (where.op) {
          case "eq":
            return prefix.eq("value", value);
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
        }
      })
      .paginate(paginationOpts);
    const page = await Promise.all(result.page.map((row) => describe(row.entryId)));
    return { ...result, page: page.filter((item) => item !== null) };
  },
});

/**
 * Copies the DRAFT into `toStage` for the given locales (default: all draft locales) after
 * publish-mode validation and per-stage uniqueness checks, and records a version per document.
 */
export const publish = mutation({
  args: {
    entryId: v.id("entries"),
    locales: v.optional(v.array(v.string())),
    toStage: v.optional(v.string()),
  },
  returns: v.object({ revision: v.number() }),
  handler: async (ctx, args) => {
    const { entry, environment } = await loadEntry(ctx, args.entryId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:publish");
    const revision = await publishEntry(ctx, {
      entry,
      environment,
      userId,
      locales: args.locales,
      toStage: args.toStage,
    });
    return { revision };
  },
});

/** Removes the entry from a stage, or only some locales of it. */
export const unpublish = mutation({
  args: {
    entryId: v.id("entries"),
    fromStage: v.optional(v.string()),
    locales: v.optional(v.array(v.string())),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const { entry, environment } = await loadEntry(ctx, args.entryId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:publish");
    await unpublishEntry(ctx, {
      entry,
      environment,
      userId,
      fromStage: args.fromStage,
      locales: args.locales,
    });
    return null;
  },
});

export const remove = mutation({
  args: { entryId: v.id("entries") },
  returns: v.null(),
  handler: async (ctx, { entryId }) => {
    const { entry, environment } = await loadEntry(ctx, entryId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:delete");
    await removeEntry(ctx, { entry, environment, userId });
    return null;
  },
});

const MAX_BULK = 50;

const bulkActionV = v.union(
  v.object({ type: v.literal("publish"), toStage: v.optional(v.string()) }),
  v.object({ type: v.literal("unpublish"), fromStage: v.optional(v.string()) }),
  v.object({ type: v.literal("delete") }),
  /** Sets one field (by apiId) of each entry's DRAFT in `locale`. */
  v.object({ type: v.literal("set"), locale: v.string(), field: v.string(), value: v.any() }),
);

/**
 * Runs one action on up to 50 entries of a project. Each entry succeeds or fails on its own:
 * the checks of every action run before it writes, so a failed entry changes nothing, and the
 * others go ahead. Returns which entries failed and why.
 */
export const bulk = mutation({
  args: { entryIds: v.array(v.id("entries")), action: bulkActionV },
  returns: v.object({
    succeeded: v.array(v.id("entries")),
    failed: v.array(v.object({ entryId: v.id("entries"), message: v.string() })),
  }),
  handler: async (ctx, { entryIds, action }) => {
    if (entryIds.length > MAX_BULK) {
      fail("VALIDATION_FAILED", `Change at most ${MAX_BULK} entries at once`);
    }
    const permission =
      action.type === "delete"
        ? "content:delete"
        : action.type === "set"
          ? "content:update"
          : "content:publish";
    const succeeded: Id<"entries">[] = [];
    const failed: { entryId: Id<"entries">; message: string }[] = [];
    const access = new Map<Id<"projects">, string>();
    for (const entryId of new Set(entryIds)) {
      const { entry, environment } = await loadEntry(ctx, entryId);
      let userId = access.get(entry.projectId);
      if (userId === undefined) {
        userId = (await requirePermission(ctx, entry.projectId, permission)).userId;
        access.set(entry.projectId, userId);
      }
      const target = { entry, environment, userId };
      try {
        if (action.type === "publish") {
          await publishEntry(ctx, { ...target, toStage: action.toStage });
        } else if (action.type === "unpublish") {
          await unpublishEntry(ctx, { ...target, fromStage: action.fromStage });
        } else if (action.type === "delete") {
          await removeEntry(ctx, target);
        } else {
          await updateDraft(ctx, {
            ...target,
            locale: action.locale,
            data: { [action.field]: action.value },
          });
        }
        succeeded.push(entryId);
      } catch (error) {
        // Only the checks' own errors: they're raised before the entry is written.
        if (!(error instanceof ConvexError)) throw error;
        const data: unknown = error.data;
        const message =
          typeof data === "object" && data !== null && "message" in data
            ? String(data.message)
            : "Failed";
        failed.push({ entryId, message });
      }
    }
    return { succeeded, failed };
  },
});

export const versions = query({
  args: { entryId: v.id("entries") },
  returns: v.array(
    v.object({
      revision: v.number(),
      stage: v.string(),
      locale: v.string(),
      createdAt: v.number(),
      createdBy: v.string(),
    }),
  ),
  handler: async (ctx, { entryId }) => {
    const { entry, environment } = await loadEntry(ctx, entryId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    const rows = await ctx.db
      .query("entryVersions")
      .withIndex("by_entry_revision", (q) => q.eq("entryId", entryId))
      .order("desc")
      .take(100);
    // Content permissions: only versions the role may read (lib/contentRules.ts).
    const guard = await actorGuard(ctx, environment, userId);
    const stages = [DRAFT, ...rows.map((row) => row.stage)];
    if (!(await readsEntryIn(ctx, guard, entry, stages))) return [];
    return readableVersions(guard, entry, rows).map((row) => ({
      revision: row.revision,
      stage: row.stage,
      locale: row.locale,
      createdAt: row._creationTime,
      createdBy: row.createdBy,
    }));
  },
});

/** The entry's draft history, newest first: one snapshot per author per 5 minutes of editing. */
export const draftHistory = query({
  args: { entryId: v.id("entries") },
  returns: v.array(
    v.object({
      _id: v.id("draftHistory"),
      locale: v.string(),
      author: v.union(v.string(), v.null()),
      byToken: v.boolean(),
      createdAt: v.number(),
      updatedAt: v.number(),
      /** AI-10: an agent's change (lib/agentChanges.ts): the fields it set, and if it's undone. */
      agent: v.optional(v.object({ fields: v.array(v.string()), undone: v.boolean() })),
    }),
  ),
  handler: async (ctx, { entryId }) => {
    const { entry, environment } = await loadEntry(ctx, entryId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    const rows = await ctx.db
      .query("draftHistory")
      .withIndex("by_entry", (q) => q.eq("entryId", entryId))
      .order("desc")
      .take(50);
    // Content permissions: only snapshots the role may read (lib/contentRules.ts).
    const guard = await actorGuard(ctx, environment, userId);
    if (!(await readsEntryIn(ctx, guard, entry, [DRAFT]))) return [];
    const readable = readableVersions(guard, entry, rows);
    const names = new Map<string, string | null>();
    for (const row of rows) {
      if (names.has(row.createdBy) || row.createdBy.startsWith(TOKEN_ACTOR)) continue;
      names.set(
        row.createdBy,
        await ctx.runQuery(components.authUsername.public.getUsername, { userId: row.createdBy }),
      );
    }
    const fields = readable.some((row) => row.source === "agent")
      ? (await loadSnapshot(ctx, environment._id)).models.find(
          (model) => model.id === entry.modelId,
        )?.fields
      : undefined;
    return readable.map((row) => ({
      _id: row._id,
      locale: row.locale,
      author: names.get(row.createdBy) ?? null,
      byToken: row.createdBy.startsWith(TOKEN_ACTOR),
      createdAt: row._creationTime,
      updatedAt: row.updatedAt,
      ...(row.source === "agent"
        ? {
            agent: {
              fields: Object.keys(row.previous ?? {}).map(
                (fieldId) => fields?.find((field) => field.id === fieldId)?.apiId ?? fieldId,
              ),
              undone: row.undoneAt !== undefined,
            },
          }
        : {}),
    }));
  },
});

/** Full-text search over the searchable fields of one model, stage and locale. */
export const search = query({
  args: {
    environmentId: v.id("environments"),
    modelApiId: v.string(),
    stage: v.string(),
    locale: v.string(),
    text: v.string(),
  },
  handler: async (ctx, args): Promise<EntryView[]> => {
    const environment = await loadEnvironment(ctx, args.environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    const snapshot = await loadSnapshot(ctx, environment._id);
    const model = getModelByApiId(snapshot, args.modelApiId);
    const guard = await actorGuard(ctx, environment, userId, snapshot);
    // Localized text lives in the locale document and neutral text in "*": search both.
    const hits = await Promise.all(
      [args.locale, NEUTRAL_LOCALE].map(async (locale) => {
        const scope = { environmentId: environment._id, modelId: model.id, stage: args.stage };
        await watchSearchScope(ctx, { ...scope, locale });
        return await ctx.db
          .query("entryDocuments")
          .withSearchIndex("search_text", (q) =>
            q
              .search("searchText", args.text)
              .eq("environmentId", scope.environmentId)
              .eq("modelId", scope.modelId)
              .eq("stage", scope.stage)
              .eq("locale", locale),
          )
          .take(20);
      }),
    );
    const entryIds = [...new Set(hits.flat().map((doc) => doc.entryId))].slice(0, 20);
    const views = await Promise.all(
      entryIds.map(async (entryId) => {
        const entry = await ctx.db.get(entryId);
        return entry
          ? await describeEntry(ctx, {
              entry,
              snapshot,
              stage: args.stage,
              chain: localeChain(environment, args.locale),
              guard,
            })
          : null;
      }),
    );
    // Content permissions: unreadable entries are left out, and so are hits that only a hidden
    // field's text matched (lib/contentRules.ts).
    return visibleHits(guard, model, snapshot, args.text, views);
  },
});

/**
 * Search hits as the caller may see them (`views` read with their guard). When some of the text
 * searched is hidden from them, a hit counts only when every word searched for is in the fields
 * they can see.
 */
function visibleHits(
  guard: ContentGuard,
  model: ModelDef,
  snapshot: SchemaSnapshot,
  text: string,
  views: (EntryView | null)[],
): EntryView[] {
  const readable = views.filter((view) => view !== null);
  if (!hidesSearchText(guard, model, snapshot)) return readable;
  const words = text.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  return readable.filter((view) => {
    const searchText = buildSearchText(model, snapshot, toStored(model, snapshot, view.data));
    const haystack = searchText.toLocaleLowerCase();
    return words.every((word) => haystack.includes(word));
  });
}

/**
 * Which of an entry's published versions or draft snapshots `guard` lets the caller read
 * (`readVersions`), each judged on its own locale's content; a row of the neutral document
 * goes with its revision's readable locales.
 */
function readableVersions<
  Row extends { revision?: number; stage?: string; locale: string; data: Record<string, unknown> },
>(guard: ContentGuard, entry: Doc<"entries">, rows: Row[]): Row[] {
  if (!guard.restricted) return rows;
  const { snapshot } = guard;
  const model = snapshot?.models.find((candidate) => candidate.id === entry.modelId);
  if (!model || !snapshot) return [];
  const revisionOf = (row: Row) => `${row.stage}|${row.revision}`;
  const neutral = new Map(
    rows.filter((row) => row.locale === NEUTRAL_LOCALE).map((row) => [revisionOf(row), row.data]),
  );
  const readable = rows.filter(
    (row) =>
      row.locale !== NEUTRAL_LOCALE &&
      guard.allows("readVersions", {
        modelId: model.id,
        locale: row.locale,
        stage: row.stage ?? DRAFT,
        data: toApi(model, snapshot, versionData(model, snapshot, neutral, row)),
      }),
  );
  const revisions = new Set(readable.map(revisionOf));
  return rows.filter(
    (row) =>
      readable.includes(row) || (row.locale === NEUTRAL_LOCALE && revisions.has(revisionOf(row))),
  );
}

/**
 * A version row's data as the locale saw it: a published document's merged with its revision's
 * neutral one (docs/LOCALIZATION.md); a draft snapshot holds the whole entry already.
 */
function versionData(
  model: ModelDef,
  snapshot: SchemaSnapshot,
  neutral: ReadonlyMap<string, Record<string, unknown>>,
  row: { revision?: number; stage?: string; locale: string; data: Record<string, unknown> },
): Record<string, unknown> {
  const base = neutral.get(`${row.stage}|${row.revision}`);
  return base
    ? mergeLocalized(model, snapshot, base, [{ locale: row.locale, data: row.data }])
    : row.data;
}
/** What pickers and reference fields show for an entry: its title, model and stages. */
const summaryV = v.object({
  id: v.id("entries"),
  modelApiId: v.string(),
  title: v.union(v.string(), v.null()),
  documentInStages: v.array(v.string()),
  updatedAt: v.number(),
});

/** The title field's value, when the model has a title field and the entry a text value. */
function titleOf(model: ModelDef | undefined, view: EntryView): string | null {
  const titleField = model?.fields.find((field) => field.id === model.titleFieldId);
  const value = titleField ? view.data[titleField.apiId] : undefined;
  return typeof value === "string" && value.length > 0 ? value : null;
}

const summaryOf = (model: ModelDef | undefined, view: EntryView) => ({
  id: view.id,
  modelApiId: view.modelApiId,
  title: titleOf(model, view),
  documentInStages: view.documentInStages,
  updatedAt: view.updatedAt,
});

/** Summaries of referenced or embedded entries, for showing them in the editor. */
export const summaries = query({
  args: {
    environmentId: v.id("environments"),
    entryIds: v.array(v.string()),
    locale: v.string(),
  },
  returns: v.array(v.union(summaryV, v.null())),
  handler: async (ctx, args) => {
    const environment = await loadEnvironment(ctx, args.environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    if (args.entryIds.length > MAX_PAGE_SIZE) {
      fail("VALIDATION_FAILED", `Ask for at most ${MAX_PAGE_SIZE} entries at once`);
    }
    const snapshot = await loadSnapshot(ctx, environment._id);
    const guard = await actorGuard(ctx, environment, userId, snapshot);
    const chain = localeChain(environment, args.locale);
    return await Promise.all(
      args.entryIds.map(async (id) => {
        const entryId = ctx.db.normalizeId("entries", id);
        const entry = entryId ? await ctx.db.get(entryId) : null;
        if (!entry || entry.environmentId !== environment._id) return null;
        const view = await describeEntry(ctx, { entry, snapshot, stage: DRAFT, chain, guard });
        const model = snapshot.models.find((candidate) => candidate.id === entry.modelId);
        return view && summaryOf(model, view);
      }),
    );
  },
});

const PICK_LIMIT = 20;
/** How many recent drafts per model a title search looks through. */
const TITLE_SCAN = 200;

/**
 * Entries to choose from for a reference or an embed, newest first: the most recently edited
 * drafts of the allowed models, or, with `text`, those whose title contains it (among each
 * model's recent drafts) or whose searchable fields match it.
 */
export const pick = query({
  args: {
    environmentId: v.id("environments"),
    modelIds: v.array(v.string()),
    locale: v.string(),
    text: v.string(),
  },
  returns: v.array(summaryV),
  handler: async (ctx, args) => {
    const environment = await loadEnvironment(ctx, args.environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    const snapshot = await loadSnapshot(ctx, environment._id);
    const guard = await actorGuard(ctx, environment, userId, snapshot);
    const models = snapshot.models.filter(
      (model) => args.modelIds.includes(model.id) && model.kind !== "component",
    );
    const text = args.text.trim();
    const recentDocs = (modelId: string, locale: string, take: number) =>
      ctx.db
        .query("entryDocuments")
        .withIndex("by_list", (q) =>
          q
            .eq("environmentId", environment._id)
            .eq("modelId", modelId)
            .eq("stage", DRAFT)
            .eq("locale", locale),
        )
        .order("desc")
        .take(take);

    const needle = text.toLocaleLowerCase();
    const found = new Map<Id<"entries">, { model: ModelDef; at: number }>();
    for (const model of models) {
      const add = (doc: Doc<"entryDocuments">) => {
        found.set(doc.entryId, {
          model,
          at: Math.max(found.get(doc.entryId)?.at ?? 0, doc.updatedAt),
        });
      };
      if (!text) {
        for (const doc of await recentDocs(model.id, NEUTRAL_LOCALE, PICK_LIMIT)) add(doc);
        continue;
      }
      const titleField = model.fields.find((field) => field.id === model.titleFieldId);
      // Content permissions: a hidden title isn't searched (lib/contentRules.ts).
      if (titleField && guard.fields(model.id)[titleField.apiId] !== "hidden") {
        const docs = await recentDocs(
          model.id,
          titleField.localized ? args.locale : NEUTRAL_LOCALE,
          TITLE_SCAN,
        );
        for (const doc of docs) {
          const title = doc.data[titleField.id];
          if (typeof title === "string" && title.toLocaleLowerCase().includes(needle)) add(doc);
        }
      }
      for (const locale of [args.locale, NEUTRAL_LOCALE]) {
        const hits = await ctx.db
          .query("entryDocuments")
          .withSearchIndex("search_text", (q) =>
            q
              .search("searchText", text)
              .eq("environmentId", environment._id)
              .eq("modelId", model.id)
              .eq("stage", DRAFT)
              .eq("locale", locale),
          )
          .take(PICK_LIMIT);
        for (const doc of hits) add(doc);
      }
    }
    const chain = localeChain(environment, args.locale);
    const newest = [...found].sort((a, b) => b[1].at - a[1].at).slice(0, PICK_LIMIT);
    const picked = await Promise.all(
      newest.map(async ([entryId, { model }]) => {
        const entry = await ctx.db.get(entryId);
        const view =
          entry && (await describeEntry(ctx, { entry, snapshot, stage: DRAFT, chain, guard }));
        if (!view) return null;
        const summary = summaryOf(model, view);
        // Content permissions: a match only on hidden text isn't shown (lib/contentRules.ts).
        const matches =
          summary.title?.toLocaleLowerCase().includes(needle) ||
          visibleHits(guard, model, snapshot, text, [view]).length > 0;
        return matches ? summary : null;
      }),
    );
    return picked.filter((summary) => summary !== null);
  },
});
