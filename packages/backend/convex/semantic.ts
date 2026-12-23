import { type Infer, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  action,
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { permissionsOf, requirePermission } from "./lib/access";
import { audit } from "./lib/audit";
import { loadView, type QueryScope } from "./lib/contentQuery";
import { actorGuard, hidesSearchText } from "./lib/contentRules";
import { embeddingConfig } from "./lib/embeddings";
import { describeEntry, localeChain } from "./lib/entryView";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { logEvent } from "./lib/log";
import {
  type HitSummary,
  hitSummaryV,
  hitV,
  indexDocsOf,
  indexedModels,
  isSearchableModel,
  loadSemanticSettings,
  MAX_SIMILAR_TEXT,
  modelKeyOf,
  namespaceOf,
} from "./lib/semantic";
import { requireEmbeddings, runSyncStep, searchAs } from "./lib/semanticSearch";
import { loadSnapshot } from "./lib/snapshot";

/**
 * Semantic search (AI-06, docs/SEMANTIC-SEARCH.md): the per-environment settings, the index's
 * sync with the change feed and its backfill, and the Studio's searches (⌘K, suggested
 * references). The Content API's `_similar` and `related` go through lib/semantic.ts.
 */

/** Changes a feed step reads, and entries it indexes, at most. */
const FEED_SCAN = 200;
const ENTRIES_PER_STEP = 10;
/** Index rows a backfill's orphan sweep looks at per step. */
const ORPHANS_PER_STEP = 100;
/** Failed steps in a row after which a backfill gives up (a feed sync keeps retrying). */
const MAX_BACKFILL_FAILURES = 5;
/** A step that hasn't finished after this long is assumed lost, and the sweep restarts it. */
const STALE_STEP_MS = 15 * 60 * 1000;
/** Counted up to here; past it the Studio shows "5,000+". */
const COUNT_CAP = 5_000;

async function loadEnvironment(ctx: QueryCtx, environmentId: Id<"environments">) {
  const environment = await ctx.db.get(environmentId);
  if (!environment) fail("NOT_FOUND", "Environment not found");
  return environment;
}

const modeV = v.union(v.literal("feed"), v.literal("backfill"));
const stepArgs = {
  environmentId: v.id("environments"),
  mode: modeV,
  startedAt: v.optional(v.number()),
};

/** Retry delay after `failures` failed steps in a row: 10 s doubling, up to 30 minutes. */
const backoffMs = (failures: number) => Math.min(10_000 * 2 ** (failures - 1), 30 * 60 * 1000);

// ---------------------------------------------------------------------------------------------
// Settings

const statusV = v.object({
  /** Whether an embedding provider is set up on the deployment. */
  configured: v.boolean(),
  /** Why not, and how to set it up. */
  reason: v.optional(v.string()),
  providerLabel: v.optional(v.string()),
  model: v.optional(v.string()),
  dimension: v.optional(v.number()),
  /** On in this environment (and set up). */
  enabled: v.boolean(),
  /** The models whose entries are indexed. */
  modelIds: v.array(v.string()),
});

async function statusOf(ctx: QueryCtx, environmentId: Id<"environments">) {
  const config = embeddingConfig();
  const settings = await loadSemanticSettings(ctx, environmentId);
  const snapshot = await loadSnapshot(ctx, environmentId);
  const configured = !("reason" in config);
  const status: Infer<typeof statusV> = {
    configured,
    ...("reason" in config
      ? { reason: config.reason }
      : {
          providerLabel: config.providerLabel,
          model: config.modelId,
          dimension: config.dimension,
        }),
    enabled: configured && Boolean(settings?.enabled),
    modelIds: indexedModels(snapshot, settings).map((model) => model.id),
  };
  return { settings, snapshot, status };
}

/**
 * The indexed models `userId` can search by meaning: those whose searchable text isn't partly
 * hidden from them, since similarity is worked out on all of it (lib/contentRules.ts).
 */
async function modelsFor(ctx: QueryCtx, environment: Doc<"environments">, userId: string) {
  const { snapshot, status } = await statusOf(ctx, environment._id);
  const guard = await actorGuard(ctx, environment, userId, snapshot);
  const indexed = snapshot.models.filter((model) => status.modelIds.includes(model.id));
  const searched = indexed.filter((model) => !hidesSearchText(guard, model, snapshot));
  return { status, modelIds: searched.map((model) => model.id) };
}

/** Whether the caller can search by meaning here, for the Studio to show its controls. */
export const status = query({
  args: { environmentId: v.id("environments") },
  returns: statusV,
  handler: async (ctx, { environmentId }) => {
    const environment = await loadEnvironment(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    const { status, modelIds } = await modelsFor(ctx, environment, userId);
    return { ...status, enabled: status.enabled && modelIds.length > 0, modelIds };
  },
});

/** Settings → Search: provider, selection, what's indexed, sync and backfill progress. */
export const overview = query({
  args: { environmentId: v.id("environments") },
  handler: async (ctx, { environmentId }) => {
    const environment = await loadEnvironment(ctx, environmentId);
    await requirePermission(ctx, environment.projectId, "settings:read");
    const { settings, snapshot, status } = await statusOf(ctx, environmentId);
    const docs = await ctx.db
      .query("semanticDocs")
      .withIndex("by_env_model", (q) => q.eq("environmentId", environmentId))
      .take(COUNT_CAP + 1);
    const feed = await ctx.db
      .query("changeFeeds")
      .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
      .unique();
    const models = await Promise.all(
      snapshot.models
        .filter((model) => isSearchableModel(model, snapshot))
        .map(async (model) => {
          const own = docs.filter((doc) => doc.modelId === model.id);
          const entries = await ctx.db
            .query("entries")
            .withIndex("by_env_model", (q) =>
              q.eq("environmentId", environmentId).eq("modelId", model.id),
            )
            .take(COUNT_CAP + 1);
          return {
            id: model.id,
            apiId: model.apiId,
            displayName: model.displayName,
            selected: status.modelIds.includes(model.id),
            entries: Math.min(entries.length, COUNT_CAP),
            indexedEntries: new Set(own.map((doc) => doc.entryId)).size,
            documents: own.length,
          };
        }),
    );
    return {
      ...status,
      /** The chosen models; null: every model with searchable fields. */
      selection: settings?.modelIds ?? null,
      models,
      documents: Math.min(docs.length, COUNT_CAP),
      capped: docs.length > COUNT_CAP,
      /** Changes not indexed yet. */
      behind: Math.max(0, (feed?.lastSequence ?? 0) - (settings?.cursor ?? 0)),
      syncing: settings?.syncScheduledAt !== undefined,
      lastSyncAt: settings?.lastSyncAt ?? null,
      lastError: settings?.lastError ?? null,
      backfill: settings?.backfill ?? null,
    };
  },
});

/** Starts a backfill: every entry is (re)indexed, then vectors of gone entries are dropped. */
async function startBackfill(ctx: MutationCtx, settings: Doc<"semanticSettings">, force: boolean) {
  const now = Date.now();
  const entries = await ctx.db
    .query("entries")
    .withIndex("by_env_model", (q) => q.eq("environmentId", settings.environmentId))
    .take(COUNT_CAP);
  await ctx.db.patch(settings._id, {
    failures: 0,
    backfill: {
      status: "running",
      force,
      phase: "entries",
      cursor: null,
      processed: 0,
      total: entries.length,
      startedAt: now,
      updatedAt: now,
    },
  });
  await ctx.scheduler.runAfter(0, internal.semantic.backfillRun, {
    environmentId: settings.environmentId,
    startedAt: now,
  });
}

/** Turns semantic search on or off and picks the models it indexes (null: every searchable one). */
export const updateSettings = mutation({
  args: {
    environmentId: v.id("environments"),
    enabled: v.boolean(),
    modelIds: v.union(v.array(v.string()), v.null()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const environment = await loadEnvironment(ctx, args.environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "settings:write");
    if (args.enabled) requireConfigured();
    const snapshot = await loadSnapshot(ctx, environment._id);
    const unknown = args.modelIds?.find(
      (id) =>
        !snapshot.models.some((model) => model.id === id && isSearchableModel(model, snapshot)),
    );
    if (unknown !== undefined) {
      fail("VALIDATION_FAILED", `${unknown} isn't a model with searchable fields`);
    }
    const settings = await loadSemanticSettings(ctx, environment._id);
    const feed = await ctx.db
      .query("changeFeeds")
      .withIndex("by_env", (q) => q.eq("environmentId", environment._id))
      .unique();
    const patch = {
      enabled: args.enabled,
      modelIds: args.modelIds ?? undefined,
      updatedBy: userId,
      updatedAt: Date.now(),
    };
    let row: Doc<"semanticSettings"> | null;
    if (settings) {
      // Turning it on, or choosing other models, reindexes from scratch; the backfill skips
      // documents whose text didn't change since they were embedded.
      const changed =
        args.enabled &&
        (!settings.enabled ||
          JSON.stringify(settings.modelIds ?? null) !== JSON.stringify(args.modelIds));
      await ctx.db.patch(settings._id, {
        ...patch,
        ...(changed ? { cursor: feed?.lastSequence ?? 0, syncScheduledAt: undefined } : {}),
      });
      row = changed ? await ctx.db.get(settings._id) : null;
    } else {
      const id = await ctx.db.insert("semanticSettings", {
        ...patch,
        projectId: environment.projectId,
        environmentId: environment._id,
        cursor: feed?.lastSequence ?? 0,
        failures: 0,
      });
      row = args.enabled ? await ctx.db.get(id) : null;
    }
    if (row) await startBackfill(ctx, row, false);
    await audit(ctx, {
      projectId: environment.projectId,
      environmentId: environment._id,
      actorId: userId,
      action: "semanticSearch.update",
      targetType: "environment",
      targetId: environment._id,
      details: { enabled: args.enabled, modelIds: args.modelIds },
    });
    return null;
  },
});

function requireConfigured() {
  const config = embeddingConfig();
  if ("reason" in config) fail("CONFLICT", config.reason);
}

/** Re-embeds every document of the environment ("Reindex"), even unchanged ones. */
export const reindex = mutation({
  args: { environmentId: v.id("environments") },
  returns: v.null(),
  handler: async (ctx, { environmentId }) => {
    const environment = await loadEnvironment(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "settings:write");
    requireConfigured();
    const settings = await loadSemanticSettings(ctx, environmentId);
    if (!settings?.enabled) fail("CONFLICT", "Turn semantic search on first");
    await startBackfill(ctx, settings, true);
    await audit(ctx, {
      projectId: environment.projectId,
      environmentId,
      actorId: userId,
      action: "semanticSearch.reindex",
      targetType: "environment",
      targetId: environmentId,
    });
    return null;
  },
});

// ---------------------------------------------------------------------------------------------
// Sync and backfill

const upsertV = v.object({
  entryId: v.id("entries"),
  modelId: v.string(),
  stage: v.string(),
  locale: v.string(),
  namespace: v.string(),
  text: v.string(),
  contentHash: v.string(),
});
const deleteV = v.object({
  entryId: v.id("entries"),
  stage: v.string(),
  locale: v.string(),
  namespace: v.string(),
});
const backfillStepV = v.object({
  phase: v.union(v.literal("entries"), v.literal("orphans"), v.literal("done")),
  cursor: v.union(v.string(), v.null()),
  processed: v.number(),
});

/** What one sync step indexes: the documents to (re)embed and the ones to drop. */
const workV = v.union(
  v.object({ kind: v.literal("idle") }),
  v.object({ kind: v.literal("off"), reason: v.string() }),
  /** The feed dropped changes the index hadn't read (past retention): a backfill catches up. */
  v.object({ kind: v.literal("gap") }),
  v.object({
    kind: v.literal("work"),
    projectId: v.id("projects"),
    upserts: v.array(upsertV),
    deletes: v.array(deleteV),
    /** Feed steps: the sequence number read up to. */
    through: v.optional(v.number()),
    /** Backfill steps: where the walk goes on. */
    backfill: v.optional(backfillStepV),
  }),
);

/** Compares entries' index rows with their current text: what to (re)embed and what to drop. */
async function plan(
  ctx: QueryCtx,
  settings: Doc<"semanticSettings">,
  entryIds: readonly Id<"entries">[],
  force: boolean,
) {
  const config = requireEmbeddings();
  const modelKey = modelKeyOf(config);
  const snapshot = await loadSnapshot(ctx, settings.environmentId);
  const indexed = indexedModels(snapshot, settings).map((model) => model.id);
  const upserts: Infer<typeof upsertV>[] = [];
  const deletes: Infer<typeof deleteV>[] = [];
  for (const entryId of new Set(entryIds)) {
    const entry = await ctx.db.get(entryId);
    const rows = await ctx.db
      .query("semanticDocs")
      .withIndex("by_entry", (q) => q.eq("entryId", entryId))
      .collect();
    const wanted =
      entry && entry.environmentId === settings.environmentId && indexed.includes(entry.modelId)
        ? await indexDocsOf(ctx, entry, modelKey)
        : [];
    for (const doc of wanted) {
      const row = rows.find((item) => item.stage === doc.stage && item.locale === doc.locale);
      if (!entry || (!force && row?.contentHash === doc.contentHash)) continue;
      upserts.push({ entryId, modelId: entry.modelId, ...doc });
    }
    for (const row of rows) {
      if (wanted.some((doc) => doc.stage === row.stage && doc.locale === row.locale)) continue;
      deletes.push({
        entryId,
        stage: row.stage,
        locale: row.locale,
        namespace: namespaceOf(row.environmentId, row.stage, row.locale),
      });
    }
  }
  return { upserts, deletes };
}

/** The next step's work: changed entries from the feed, or the backfill's next page. */
export const work = internalQuery({
  args: stepArgs,
  returns: workV,
  handler: async (ctx, { environmentId, mode, startedAt }): Promise<Infer<typeof workV>> => {
    const settings = await loadSemanticSettings(ctx, environmentId);
    if (!settings?.enabled) return { kind: "idle" as const };
    const config = embeddingConfig();
    if ("reason" in config) return { kind: "off" as const, reason: config.reason };
    if (mode === "backfill") {
      const backfill = settings.backfill;
      if (backfill?.status !== "running" || backfill.startedAt !== startedAt) {
        return { kind: "idle" as const };
      }
      if (backfill.phase === "entries") {
        const page = await ctx.db
          .query("entries")
          .withIndex("by_env_model", (q) => q.eq("environmentId", environmentId))
          .paginate({ numItems: ENTRIES_PER_STEP, cursor: backfill.cursor });
        return {
          kind: "work" as const,
          projectId: settings.projectId,
          ...(await plan(
            ctx,
            settings,
            page.page.map((entry) => entry._id),
            backfill.force,
          )),
          backfill: {
            phase: page.isDone ? ("orphans" as const) : ("entries" as const),
            cursor: page.isDone ? null : page.continueCursor,
            processed: backfill.processed + page.page.length,
          },
        };
      }
      // Vectors of entries that are gone (purged while semantic search was off).
      const page = await ctx.db
        .query("semanticDocs")
        .withIndex("by_env_model", (q) => q.eq("environmentId", environmentId))
        .paginate({ numItems: ORPHANS_PER_STEP, cursor: backfill.cursor });
      const gone: Id<"entries">[] = [];
      for (const row of page.page) {
        if (!(await ctx.db.get(row.entryId))) gone.push(row.entryId);
      }
      return {
        kind: "work" as const,
        projectId: settings.projectId,
        ...(await plan(ctx, settings, gone, false)),
        backfill: {
          phase: page.isDone ? ("done" as const) : ("orphans" as const),
          cursor: page.isDone ? null : page.continueCursor,
          processed: backfill.processed,
        },
      };
    }
    const oldest = await ctx.db
      .query("contentChanges")
      .withIndex("by_env_sequence", (q) => q.eq("environmentId", environmentId))
      .first();
    if (oldest && oldest.sequence > settings.cursor + 1) return { kind: "gap" as const };
    const changes = await ctx.db
      .query("contentChanges")
      .withIndex("by_env_sequence", (q) =>
        q.eq("environmentId", environmentId).gt("sequence", settings.cursor),
      )
      .take(FEED_SCAN);
    if (changes.length === 0) return { kind: "idle" as const };
    const entryIds = new Set<Id<"entries">>();
    let through = settings.cursor;
    for (const change of changes) {
      const entryId =
        change.type === "entry" ? ctx.db.normalizeId("entries", change.targetId) : null;
      if (entryId && !entryIds.has(entryId) && entryIds.size === ENTRIES_PER_STEP) break;
      if (entryId) entryIds.add(entryId);
      through = change.sequence;
    }
    return {
      kind: "work" as const,
      projectId: settings.projectId,
      ...(await plan(ctx, settings, [...entryIds], false)),
      through,
    };
  },
});

/** Records a step's result and queues the next step while work remains. */
export const commit = internalMutation({
  args: {
    ...stepArgs,
    upserted: v.array(
      v.object({
        entryId: v.id("entries"),
        modelId: v.string(),
        stage: v.string(),
        locale: v.string(),
        contentHash: v.string(),
        chunks: v.number(),
      }),
    ),
    deleted: v.array(v.object({ entryId: v.id("entries"), stage: v.string(), locale: v.string() })),
    through: v.optional(v.number()),
    backfill: v.optional(backfillStepV),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const settings = await loadSemanticSettings(ctx, args.environmentId);
    if (!settings) return null;
    const now = Date.now();
    const rowOf = (doc: { entryId: Id<"entries">; stage: string; locale: string }) =>
      ctx.db
        .query("semanticDocs")
        .withIndex("by_entry", (q) =>
          q.eq("entryId", doc.entryId).eq("stage", doc.stage).eq("locale", doc.locale),
        )
        .unique();
    for (const doc of args.upserted) {
      const row = await rowOf(doc);
      const fields = { ...doc, environmentId: args.environmentId, indexedAt: now };
      if (row) await ctx.db.patch(row._id, fields);
      else await ctx.db.insert("semanticDocs", fields);
    }
    for (const doc of args.deleted) {
      const row = await rowOf(doc);
      if (row) await ctx.db.delete(row._id);
    }
    if (args.mode === "feed") {
      const cursor = Math.max(settings.cursor, args.through ?? settings.cursor);
      const feed = await ctx.db
        .query("changeFeeds")
        .withIndex("by_env", (q) => q.eq("environmentId", args.environmentId))
        .unique();
      const more = settings.enabled && (feed?.lastSequence ?? 0) > cursor;
      await ctx.db.patch(settings._id, {
        cursor,
        failures: 0,
        lastError: undefined,
        lastSyncAt: now,
        syncScheduledAt: more ? now : undefined,
      });
      if (more) {
        await ctx.scheduler.runAfter(0, internal.semantic.sync, {
          environmentId: args.environmentId,
        });
      }
      return null;
    }
    const backfill = settings.backfill;
    // A newer backfill replaced this one: its own steps carry on.
    if (!backfill || backfill.startedAt !== args.startedAt || !args.backfill) return null;
    const done = args.backfill.phase === "done";
    await ctx.db.patch(settings._id, {
      failures: 0,
      lastError: undefined,
      lastSyncAt: now,
      backfill: {
        ...backfill,
        status: done ? "done" : "running",
        phase: args.backfill.phase === "done" ? "orphans" : args.backfill.phase,
        cursor: args.backfill.cursor,
        processed: args.backfill.processed,
        updatedAt: now,
        ...(done ? { finishedAt: now } : {}),
      },
    });
    if (!done && settings.enabled) {
      await ctx.scheduler.runAfter(0, internal.semantic.backfillRun, {
        environmentId: args.environmentId,
        startedAt: backfill.startedAt,
      });
    }
    return null;
  },
});

/** Ends a step that had nothing to do; a feed gap starts a backfill instead. */
export const release = internalMutation({
  args: { ...stepArgs, reason: v.optional(v.string()), gap: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { environmentId, mode, startedAt, reason, gap }) => {
    const settings = await loadSemanticSettings(ctx, environmentId);
    if (!settings) return null;
    if (mode === "feed") {
      const feed = await ctx.db
        .query("changeFeeds")
        .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
        .unique();
      await ctx.db.patch(settings._id, {
        syncScheduledAt: undefined,
        ...(reason ? { lastError: reason } : {}),
        ...(gap ? { cursor: feed?.lastSequence ?? settings.cursor } : {}),
      });
      if (gap && settings.enabled) await startBackfill(ctx, settings, false);
      return null;
    }
    // Turned off (or the provider removed) mid-way: the backfill stops; turning it on restarts it.
    const backfill = settings.backfill;
    if (backfill?.status === "running" && backfill.startedAt === startedAt) {
      const error = reason ?? "Stopped: semantic search was turned off";
      await ctx.db.patch(settings._id, {
        backfill: { ...backfill, status: "failed", error, finishedAt: Date.now() },
      });
    }
    return null;
  },
});

/** Records a failed step and retries it later. */
export const recordFailure = internalMutation({
  args: { ...stepArgs, message: v.string() },
  returns: v.null(),
  handler: async (ctx, { environmentId, mode, startedAt, message }) => {
    const settings = await loadSemanticSettings(ctx, environmentId);
    if (!settings) return null;
    const failures = settings.failures + 1;
    const delay = backoffMs(failures);
    const lastError = message.slice(0, 500);
    // For log streams (docs/OBSERVABILITY.md).
    logEvent("error", "semantic.sync_failed", {
      environment: environmentId,
      mode,
      failures,
      error: lastError,
    });
    if (mode === "feed") {
      await ctx.db.patch(settings._id, { failures, lastError, syncScheduledAt: Date.now() });
      await ctx.scheduler.runAfter(delay, internal.semantic.sync, { environmentId });
      return null;
    }
    const backfill = settings.backfill;
    if (!backfill || backfill.startedAt !== startedAt) return null;
    const failed = failures >= MAX_BACKFILL_FAILURES;
    await ctx.db.patch(settings._id, {
      failures,
      lastError,
      backfill: {
        ...backfill,
        updatedAt: Date.now(),
        ...(failed ? { status: "failed" as const, error: lastError, finishedAt: Date.now() } : {}),
      },
    });
    if (!failed) {
      await ctx.scheduler.runAfter(delay, internal.semantic.backfillRun, {
        environmentId,
        startedAt: backfill.startedAt,
      });
    }
    return null;
  },
});

/** One feed step: indexes entries changed since the cursor (queued by lib/changes.ts). */
export const sync = internalAction({
  args: { environmentId: v.id("environments") },
  returns: v.null(),
  handler: async (ctx, { environmentId }): Promise<null> => {
    await runSyncStep(ctx, environmentId, "feed");
    return null;
  },
});

/** One backfill step. */
export const backfillRun = internalAction({
  args: { environmentId: v.id("environments"), startedAt: v.number() },
  returns: v.null(),
  handler: async (ctx, { environmentId, startedAt }): Promise<null> => {
    await runSyncStep(ctx, environmentId, "backfill", startedAt);
    return null;
  },
});

/**
 * Safety net (crons.ts): restarts syncs and backfills whose steps were lost, and catches up
 * environments whose changes arrived while no provider was set up.
 */
export const sweep = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    if ("reason" in embeddingConfig()) return null;
    const now = Date.now();
    for (const settings of await ctx.db.query("semanticSettings").collect()) {
      if (!settings.enabled) continue;
      const { environmentId } = settings;
      const backfill = settings.backfill;
      if (backfill?.status === "running" && now - backfill.updatedAt > STALE_STEP_MS) {
        await ctx.db.patch(settings._id, { backfill: { ...backfill, updatedAt: now } });
        await ctx.scheduler.runAfter(0, internal.semantic.backfillRun, {
          environmentId,
          startedAt: backfill.startedAt,
        });
      }
      const feed = await ctx.db
        .query("changeFeeds")
        .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
        .unique();
      const lost =
        settings.syncScheduledAt !== undefined && now - settings.syncScheduledAt > STALE_STEP_MS;
      if (
        (feed?.lastSequence ?? 0) > settings.cursor &&
        (settings.syncScheduledAt === undefined || lost)
      ) {
        await ctx.db.patch(settings._id, { syncScheduledAt: now });
        await ctx.scheduler.runAfter(0, internal.semantic.sync, { environmentId });
      }
    }
    return null;
  },
});

// ---------------------------------------------------------------------------------------------
// Lookups for actions

/** The environment's project, for metering a Content API lookup. */
export const projectOf = internalQuery({
  args: { environmentId: v.id("environments") },
  returns: v.union(v.id("projects"), v.null()),
  handler: async (ctx, { environmentId }) => (await ctx.db.get(environmentId))?.projectId ?? null,
});

/**
 * The entry a "more like this" lookup starts from: its index row in the first locale of the
 * chain it's indexed in (to reuse its stored vectors), and its text to embed when it isn't.
 */
export const sourceOf = internalQuery({
  args: {
    environmentId: v.id("environments"),
    entryId: v.string(),
    stage: v.string(),
    locales: v.array(v.string()),
  },
  returns: v.union(
    v.object({
      namespace: v.string(),
      contentHash: v.union(v.string(), v.null()),
      text: v.string(),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    const entryId = ctx.db.normalizeId("entries", args.entryId);
    const entry = entryId ? await ctx.db.get(entryId) : null;
    if (!entry || entry.environmentId !== args.environmentId) return null;
    const config = embeddingConfig();
    if ("reason" in config) return null;
    const docs = (await indexDocsOf(ctx, entry, modelKeyOf(config))).filter(
      (doc) => doc.stage === args.stage,
    );
    for (const locale of args.locales) {
      const doc = docs.find((candidate) => candidate.locale === locale);
      if (!doc) continue;
      const row = await ctx.db
        .query("semanticDocs")
        .withIndex("by_entry", (q) =>
          q.eq("entryId", entry._id).eq("stage", args.stage).eq("locale", locale),
        )
        .unique();
      return {
        namespace: doc.namespace,
        // Stored vectors are reused only while they match the text.
        contentHash: row?.contentHash === doc.contentHash ? row.contentHash : null,
        text: doc.text,
      };
    }
    return null;
  },
});

/** Who searches from the Studio: the signed-in member, who must be able to read content. */
export const reader = internalQuery({
  args: { environmentId: v.id("environments") },
  returns: v.object({ projectId: v.id("projects"), userId: v.string(), defaultLocale: v.string() }),
  handler: async (ctx, { environmentId }) => {
    const environment = await loadEnvironment(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    return { projectId: environment.projectId, userId, defaultLocale: environment.defaultLocale };
  },
});

/** The first `limit` hits `userId` may read, in order, as summaries. */
export const summarize = internalQuery({
  args: {
    environmentId: v.id("environments"),
    userId: v.string(),
    stage: v.string(),
    locale: v.string(),
    hits: v.array(hitV),
    limit: v.number(),
  },
  returns: v.array(hitSummaryV),
  handler: async (ctx, args) => {
    const environment = await loadEnvironment(ctx, args.environmentId);
    const permissions = await permissionsOf(ctx, environment.projectId, args.userId);
    if (!permissions?.includes("content:read")) return [];
    const snapshot = await loadSnapshot(ctx, environment._id);
    const scope: QueryScope = {
      ctx,
      snapshot,
      environment,
      stage: args.stage,
      chain: localeChain(environment, args.locale),
      views: new Map(),
      guard: await actorGuard(ctx, environment, args.userId, snapshot),
    };
    const summaries: HitSummary[] = [];
    for (const hit of args.hits) {
      if (summaries.length === args.limit) break;
      const view = await loadView(scope, hit.id);
      if (!view) continue;
      const model = snapshot.models.find((candidate) => candidate.apiId === view.modelApiId);
      const titleField = model?.fields.find((field) => field.id === model.titleFieldId);
      const title = titleField ? view.data[titleField.apiId] : undefined;
      const excerpt = (model?.fields ?? [])
        .filter((field) => field.searchable && typeof view.data[field.apiId] === "string")
        .map((field) => String(view.data[field.apiId]))
        .join(" · ");
      summaries.push({
        id: view.id,
        modelApiId: view.modelApiId,
        title: typeof title === "string" && title.length > 0 ? title : null,
        documentInStages: view.documentInStages,
        updatedAt: view.updatedAt,
        score: hit.score,
        excerpt: excerpt.slice(0, 280),
      });
    }
    return summaries;
  },
});

/**
 * How `userId` reads in `locale`: it and its fallbacks, and whether rules keep some entries from
 * them. Null when they can't read the entry to compare with (`likeId`), or part of its text is
 * hidden from them.
 */
export const reading = internalQuery({
  args: {
    environmentId: v.id("environments"),
    userId: v.string(),
    locale: v.string(),
    likeId: v.optional(v.string()),
  },
  returns: v.union(v.object({ locales: v.array(v.string()), limited: v.boolean() }), v.null()),
  handler: async (ctx, { environmentId, userId, locale, likeId }) => {
    const environment = await loadEnvironment(ctx, environmentId);
    const snapshot = await loadSnapshot(ctx, environmentId);
    const guard = await actorGuard(ctx, environment, userId, snapshot);
    const locales = localeChain(environment, locale);
    if (likeId !== undefined) {
      const entryId = ctx.db.normalizeId("entries", likeId);
      const entry = entryId ? await ctx.db.get(entryId) : null;
      const model = snapshot.models.find((candidate) => candidate.id === entry?.modelId);
      if (!entry || !model || hidesSearchText(guard, model, snapshot)) return null;
      const like = { entry, snapshot, stage: "DRAFT", chain: locales, guard };
      if (!(await describeEntry(ctx, like))) return null;
    }
    return { locales, limited: guard.limitsRead };
  },
});

/** The models a search by `userId` covers: the asked-for ones they can search, else all of those. */
export const searchModels = internalQuery({
  args: {
    environmentId: v.id("environments"),
    userId: v.string(),
    modelIds: v.optional(v.array(v.string())),
  },
  returns: v.array(v.string()),
  handler: async (ctx, { environmentId, userId, modelIds: asked }) => {
    const environment = await loadEnvironment(ctx, environmentId);
    const { status, modelIds } = await modelsFor(ctx, environment, userId);
    if (!status.enabled) {
      fail(
        "CONFLICT",
        status.reason ??
          "Semantic search is off in this environment: turn it on in Settings → Search",
      );
    }
    return asked ? modelIds.filter((id) => asked.includes(id)) : modelIds;
  },
});

/** ⌘K's semantic mode: entries whose meaning is close to `text`, drafts, best first. */
export const search = action({
  args: {
    environmentId: v.id("environments"),
    text: v.string(),
    locale: v.string(),
    modelIds: v.optional(v.array(v.string())),
  },
  returns: v.array(hitSummaryV),
  handler: async (ctx, args): Promise<HitSummary[]> => {
    const who = await ctx.runQuery(internal.semantic.reader, { environmentId: args.environmentId });
    const text = args.text.trim().slice(0, MAX_SIMILAR_TEXT);
    if (!text) return [];
    const modelIds = await ctx.runQuery(internal.semantic.searchModels, {
      environmentId: args.environmentId,
      userId: who.userId,
      ...(args.modelIds ? { modelIds: args.modelIds } : {}),
    });
    return await searchAs(ctx, {
      ...who,
      environmentId: args.environmentId,
      locale: args.locale,
      modelIds,
      text,
      limit: 12,
      // Loosely related entries aren't worth listing in a search box.
      threshold: 0.2,
    });
  },
});

/**
 * Suggested references (the reference picker): entries of the field's allowed models most like
 * the entry being edited, the entry itself and those already chosen left out.
 */
export const suggestRelated = action({
  args: {
    environmentId: v.id("environments"),
    entryId: v.string(),
    modelIds: v.array(v.string()),
    locale: v.string(),
    excludeIds: v.optional(v.array(v.string())),
  },
  returns: v.array(hitSummaryV),
  handler: async (ctx, args): Promise<HitSummary[]> => {
    const who = await ctx.runQuery(internal.semantic.reader, { environmentId: args.environmentId });
    const modelIds = await ctx.runQuery(internal.semantic.searchModels, {
      environmentId: args.environmentId,
      userId: who.userId,
      modelIds: args.modelIds,
    });
    const excluded = args.excludeIds ?? [];
    const results = await searchAs(ctx, {
      ...who,
      environmentId: args.environmentId,
      locale: args.locale,
      modelIds,
      id: args.entryId,
      limit: 8 + excluded.length,
      // Unrelated entries make poor suggestions: better none than noise.
      threshold: 0.1,
    });
    return results.filter((hit) => !excluded.includes(hit.id)).slice(0, 8);
  },
});

/** The Copilot's member: may they read content, and is semantic search on? */
export const copilotReader = internalQuery({
  args: { environmentId: v.id("environments"), userId: v.string() },
  returns: v.union(
    v.object({ error: v.string() }),
    v.object({
      projectId: v.id("projects"),
      defaultLocale: v.string(),
      modelIds: v.array(v.string()),
    }),
  ),
  handler: async (ctx, { environmentId, userId }) => {
    const environment = await ctx.db.get(environmentId);
    if (!environment) return { error: "Environment not found" };
    const permissions = await permissionsOf(ctx, environment.projectId, userId);
    if (!permissions?.includes("content:read"))
      return { error: "No access to this project's content" };
    const { status, modelIds } = await modelsFor(ctx, environment, userId);
    if (!status.enabled || modelIds.length === 0) {
      const why = status.enabled
        ? "the role of the person you work for hides some of the text it compares"
        : (status.reason ?? "it's off in this environment (Settings → Search)");
      return {
        error: `Semantic search isn't available: ${why}. Read the likely models with readEntries instead; don't guess at the content.`,
      };
    }
    return { projectId: environment.projectId, defaultLocale: environment.defaultLocale, modelIds };
  },
});
