import type { FieldDef, ModelDef } from "@zelto/core";
import { type Infer, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { requirePermission } from "./lib/access";
import { authenticateToken } from "./lib/apiTokens";
import { audit } from "./lib/audit";
import { ChangeFeedError, type ChangePage, listChanges } from "./lib/changes";
import { assertNotBroader, assertReadsEverything, roleRestrictions } from "./lib/contentRules";
import { NEUTRAL_LOCALE } from "./lib/entryStore";
import { tokenEnvironment } from "./lib/environments";
import { fail } from "./lib/errors";
import {
  API_KEY_PURPOSE,
  indexesOf,
  indexNameOf,
  loadScope,
  MAX_KEPT_ERRORS,
  newReindex,
  newWork,
  REINDEX_PAGE,
  RETRY_DELAYS_MS,
  SEARCH_KEY_PURPOSE,
  SYNC_BATCH,
  searchConfigOf,
  searchStateOf,
  syncEntry,
} from "./lib/externalSearch";
import { searchModelV, searchProviderV, searchReindexV } from "./lib/externalSearchSchema";
import { mutation, query } from "./lib/functions";
import { logEvent } from "./lib/log";
import { publicReader, publicTargetV } from "./lib/publicAccess";
import { checkRemoteUrl, RemoteFetchError } from "./lib/remoteFetch";
import { searchEngine } from "./lib/searchAdapters";
import { algoliaUrl } from "./lib/searchAdapters/algolia";
import {
  checkIndexPattern,
  defaultSearchFieldIds,
  searchFieldRole,
  searchIndexSettings,
  syncedFields,
} from "./lib/searchMapping";
import { canSealSecrets, checkKeptSecret, openSecret, sealSecret } from "./lib/secrets";
import { loadSnapshot } from "./lib/snapshot";

/**
 * External search engines (SRCH-03, docs/SEARCH.md): Settings → Search configures an engine per
 * environment; `run` keeps it in sync from the change feed, and `/rest/v1/search` proxies
 * searches to it with a search-only key.
 *
 * Sync: a content change sets `pendingRun` and schedules `run` (lib/externalSearch.ts). A run
 * takes a lease, then loops: `loadBatch` reads the next changes after the stored cursor (or the
 * next reindex page) and builds the documents, the action sends them, `commit` stores the new
 * cursor. A failure records the error and retries after a growing delay; a cursor past the
 * feed's retention starts a full reindex. `sweep` (crons.ts) restarts syncs whose run was lost.
 */

const DEFAULT_INDEX_PATTERN = "zelto_{project}_{environment}_{locale}";
/** How long a run holds its lease without committing. */
const LEASE_MS = 5 * 60_000;
/** A run hands over to a fresh one after this long. */
const RUN_BUDGET_MS = 4 * 60_000;

async function environmentOf(ctx: QueryCtx, environmentId: Id<"environments">) {
  const environment = await ctx.db.get(environmentId);
  if (!environment) fail("NOT_FOUND", "Environment not found");
  return environment;
}

const sequenceOf = (cursor: string | undefined) => Number(cursor?.split(".")[1] ?? Number.NaN);

const searchFieldV = v.object({
  id: v.string(),
  apiId: v.string(),
  displayName: v.string(),
  type: v.string(),
  role: v.union(v.literal("text"), v.literal("facet"), v.literal("number")),
});

const statusV = v.object({
  state: v.union(
    v.literal("off"),
    v.literal("reindexing"),
    v.literal("syncing"),
    v.literal("retrying"),
    v.literal("synced"),
  ),
  lastSyncedAt: v.union(v.number(), v.null()),
  lastChangeAt: v.union(v.number(), v.null()),
  lastReindexAt: v.union(v.number(), v.null()),
  /** Feed changes not read yet (some may not concern the engine). */
  backlog: v.number(),
  /** When the oldest of them happened: the sync's lag. */
  oldestPendingAt: v.union(v.number(), v.null()),
  attempts: v.number(),
  retryAt: v.union(v.number(), v.null()),
  lastError: v.union(v.string(), v.null()),
  errors: v.array(v.object({ at: v.number(), message: v.string() })),
  reindex: v.union(
    v.object({
      startedAt: v.number(),
      reason: v.string(),
      documents: v.number(),
      step: v.number(),
      steps: v.number(),
    }),
    v.null(),
  ),
});

/** The environment's engine configuration (no secrets), its sync status, and what can be synced. */
export const get = query({
  args: { environmentId: v.id("environments") },
  returns: v.object({
    config: v.union(
      v.object({
        enabled: v.boolean(),
        provider: searchProviderV,
        url: v.union(v.string(), v.null()),
        appId: v.union(v.string(), v.null()),
        hasApiKey: v.boolean(),
        hasSearchApiKey: v.boolean(),
        indexPattern: v.string(),
        stages: v.array(v.string()),
        locales: v.array(v.string()),
        models: v.array(searchModelV),
        publicOnly: v.boolean(),
        roleId: v.union(v.id("roles"), v.null()),
        updatedAt: v.number(),
        indexes: v.array(v.string()),
      }),
      v.null(),
    ),
    status: v.union(statusV, v.null()),
    canSealSecrets: v.boolean(),
    defaultIndexPattern: v.string(),
    models: v.array(
      v.object({
        modelId: v.string(),
        apiId: v.string(),
        displayName: v.string(),
        fields: v.array(searchFieldV),
        defaultFieldIds: v.array(v.string()),
      }),
    ),
    roles: v.array(v.object({ id: v.id("roles"), name: v.string() })),
    /** The stages each model is public in (Settings → Public API). */
    publicModels: v.array(v.object({ modelId: v.string(), stages: v.array(v.string()) })),
  }),
  handler: async (ctx, { environmentId }) => {
    const environment = await environmentOf(ctx, environmentId);
    await requirePermission(ctx, environment.projectId, "settings:read");
    const snapshot = await loadSnapshot(ctx, environmentId);
    const roles = await ctx.db
      .query("roles")
      .withIndex("by_project_key", (q) => q.eq("projectId", environment.projectId))
      .collect();
    const models = snapshot.models
      .filter((model) => model.kind !== "component")
      .map((model) => ({
        modelId: model.id,
        apiId: model.apiId,
        displayName: model.displayName,
        fields: model.fields.flatMap((field) => {
          const role = searchFieldRole(field);
          return role
            ? [
                {
                  id: field.id,
                  apiId: field.apiId,
                  displayName: field.displayName,
                  type: field.type,
                  role,
                },
              ]
            : [];
        }),
        defaultFieldIds: defaultSearchFieldIds(model, snapshot),
      }));
    const publicAccess = await ctx.db
      .query("publicAccess")
      .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
      .unique();
    const base = {
      canSealSecrets: canSealSecrets(),
      defaultIndexPattern: DEFAULT_INDEX_PATTERN,
      models,
      roles: roles
        .filter((role) => !role.system)
        .map((role) => ({ id: role._id, name: role.name })),
      publicModels: publicAccess?.models ?? [],
    };
    const config = await searchConfigOf(ctx, environmentId);
    if (!config) return { ...base, config: null, status: null };
    const state = await searchStateOf(ctx, config._id);
    const scope = await loadScope(ctx, config);

    const feed = await ctx.db
      .query("changeFeeds")
      .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
      .unique();
    const synced = sequenceOf(state?.cursor);
    const backlog =
      state?.reindex || !Number.isFinite(synced)
        ? 0
        : Math.max(0, (feed?.lastSequence ?? 0) - synced);
    const oldest =
      backlog > 0
        ? await ctx.db
            .query("contentChanges")
            .withIndex("by_env_sequence", (q) =>
              q.eq("environmentId", environmentId).gt("sequence", synced),
            )
            .first()
        : null;
    const now = Date.now();
    const retrying = Boolean(state?.retryAt && state.retryAt > now) || Boolean(state?.attempts);
    const syncState: Infer<typeof statusV>["state"] = !config.enabled
      ? "off"
      : state?.reindex
        ? "reindexing"
        : retrying
          ? "retrying"
          : backlog > 0 || config.pendingRun
            ? "syncing"
            : "synced";
    return {
      ...base,
      config: {
        enabled: config.enabled,
        provider: config.provider,
        url: config.url ?? null,
        appId: config.appId ?? null,
        hasApiKey: Boolean(config.apiKey),
        hasSearchApiKey: Boolean(config.searchApiKey),
        indexPattern: config.indexPattern,
        stages: config.stages,
        locales: config.locales,
        models: config.models,
        publicOnly: config.publicOnly,
        roleId: config.roleId ?? null,
        updatedAt: config.updatedAt,
        indexes: scope ? indexesOf(scope).map((index) => index.name) : [],
      },
      status: {
        state: syncState,
        lastSyncedAt: state?.lastSyncedAt ?? null,
        lastChangeAt: state?.lastChangeAt ?? null,
        lastReindexAt: state?.lastReindexAt ?? null,
        backlog,
        oldestPendingAt: oldest?._creationTime ?? null,
        attempts: state?.attempts ?? 0,
        retryAt: state?.retryAt ?? null,
        lastError: state?.lastError ?? null,
        errors: state?.errors ?? [],
        reindex: state?.reindex
          ? {
              startedAt: state.reindex.startedAt,
              reason: state.reindex.reason,
              documents: state.reindex.documents,
              step: state.reindex.step,
              steps: (scope?.models.size ?? 0) * config.stages.length,
            }
          : null,
      },
    };
  },
});

/** Where an engine's keys go: its URL, or Algolia's host for the application. */
const engineAddress = (config: { url?: string | undefined; appId?: string | undefined }) =>
  config.url ?? (config.appId ? algoliaUrl(config.appId) : undefined);

/** A secret to change: a new value, `null` to clear it, or absent to keep it. */
const secretArg = v.optional(v.union(v.string(), v.null()));

/** Starts a reindex: revokes a running sync's lease and schedules a fresh run. */
async function startReindex(
  ctx: MutationCtx,
  config: Doc<"searchSyncConfigs">,
  reason: string,
): Promise<void> {
  const reindex = await newReindex(ctx, config.environmentId, reason);
  const state = await searchStateOf(ctx, config._id);
  const fresh = {
    reindex,
    attempts: 0,
    leaseId: undefined,
    leaseUntil: undefined,
    retryAt: undefined,
    lastError: undefined,
  };
  if (state) await ctx.db.patch(state._id, fresh);
  else {
    await ctx.db.insert("searchSyncStates", {
      configId: config._id,
      environmentId: config.environmentId,
      errors: [],
      ...fresh,
    });
  }
  await ctx.db.patch(config._id, { pendingRun: true });
  await ctx.scheduler.runAfter(0, internal.externalSearch.run, { configId: config._id });
}

/**
 * Changes the sync's settings. It copies content to someone else's engine, so it takes
 * content:read, and a sync that follows no role someone who may read everything; one that does
 * can't copy more than the caller reads.
 */
export const update = mutation({
  args: {
    environmentId: v.id("environments"),
    enabled: v.boolean(),
    provider: searchProviderV,
    url: v.union(v.string(), v.null()),
    appId: v.union(v.string(), v.null()),
    apiKey: secretArg,
    searchApiKey: secretArg,
    indexPattern: v.string(),
    stages: v.array(v.string()),
    locales: v.array(v.string()),
    models: v.array(searchModelV),
    publicOnly: v.boolean(),
    roleId: v.union(v.id("roles"), v.null()),
  },
  returns: v.null(),
  handler: async (ctx, { environmentId, apiKey, searchApiKey, ...args }) => {
    const environment = await environmentOf(ctx, environmentId);
    const { projectId } = environment;
    const { userId } = await requirePermission(ctx, projectId, "settings:write");
    if (args.roleId) await requirePermission(ctx, projectId, "content:read");
    else await assertReadsEverything(ctx, projectId, userId, "sync a search engine");
    function invalid(field: string, message: string): never {
      fail("VALIDATION_FAILED", message, { field });
    }

    const url = args.url?.trim() || undefined;
    const appId = args.appId?.trim() || undefined;
    if (args.provider !== "algolia" && !url) invalid("url", "Enter the engine's URL");
    if (args.provider === "algolia" && !(appId && /^[A-Za-z0-9]{4,32}$/.test(appId))) {
      invalid("appId", "Enter your Algolia application ID");
    }
    if (url) {
      try {
        checkRemoteUrl(url);
      } catch (error) {
        if (error instanceof RemoteFetchError) invalid("url", error.message);
        throw error;
      }
    }
    const indexPattern = args.indexPattern.trim();
    const patternProblem = checkIndexPattern(indexPattern);
    if (patternProblem) invalid("indexPattern", patternProblem);

    const stageIds = environment.stages.map((stage) => stage.apiId);
    if (args.stages.length === 0) invalid("stages", "Choose at least one stage");
    for (const stage of args.stages) {
      if (!stageIds.includes(stage))
        invalid("stages", `${stage} isn't a stage of this environment`);
    }
    const localeCodes = environment.locales.map((locale) => locale.code);
    if (args.locales.length === 0) invalid("locales", "Choose at least one locale");
    for (const locale of args.locales) {
      if (!localeCodes.includes(locale)) {
        invalid("locales", `${locale} isn't a locale of this environment`);
      }
    }
    const snapshot = await loadSnapshot(ctx, environmentId);
    const chosen: { model: ModelDef; fields: FieldDef[] }[] = [];
    for (const entry of args.models) {
      const model = snapshot.models.find((candidate) => candidate.id === entry.modelId);
      if (!model || model.kind === "component") {
        invalid("models", "A synced model doesn't exist (or is a component)");
      }
      const fields = syncedFields(model, entry.fieldIds);
      if (fields.length !== new Set(entry.fieldIds).size) {
        invalid("models", `Some fields of ${model.displayName} can't be synced`);
      }
      chosen.push({ model, fields });
    }
    if (new Set(args.models.map((entry) => entry.modelId)).size !== args.models.length) {
      invalid("models", "A model is listed twice");
    }
    if (args.enabled && chosen.length === 0) invalid("models", "Choose at least one model");
    const { conflicts } = searchIndexSettings(chosen, null);
    if (conflicts[0]) invalid("models", conflicts[0]);
    if (args.roleId) {
      const role = await ctx.db.get(args.roleId);
      if (!role || role.projectId !== environment.projectId || role.system) {
        invalid("roleId", "Choose a custom role of this project");
      }
      await assertNotBroader(ctx, {
        projectId,
        userId,
        permissions: ["content:read"],
        restrictions: roleRestrictions(role),
        what: `sync a search engine as ${role.name}`,
      });
    }

    const row = await searchConfigOf(ctx, environmentId);
    const from = [row ? engineAddress(row) : undefined];
    const to = [engineAddress({ url, appId })];
    checkKeptSecret({
      kept: apiKey === undefined && row?.apiKey !== undefined,
      from,
      to,
      field: "apiKey",
      label: "The admin API key",
    });
    checkKeptSecret({
      kept: searchApiKey === undefined && row?.searchApiKey !== undefined,
      from,
      to,
      field: "searchApiKey",
      label: "The search-only key",
    });
    const seal = async (
      value: string | null | undefined,
      current: string | undefined,
      purpose: string,
    ) => {
      if (value === undefined) return current;
      const trimmed = value?.trim();
      return trimmed ? await sealSecret(trimmed, purpose) : undefined;
    };
    const fields = {
      enabled: args.enabled,
      provider: args.provider,
      url,
      appId: args.provider === "algolia" ? appId : undefined,
      apiKey: await seal(apiKey, row?.apiKey, API_KEY_PURPOSE),
      searchApiKey: await seal(searchApiKey, row?.searchApiKey, SEARCH_KEY_PURPOSE),
      indexPattern,
      stages: args.stages,
      locales: args.locales,
      models: args.models,
      publicOnly: args.publicOnly,
      roleId: args.roleId ?? undefined,
      updatedBy: userId,
      updatedAt: Date.now(),
    };
    if (args.enabled && !fields.apiKey)
      invalid("apiKey", "Enter an API key that can write indexes");

    // What the documents and their indexes depend on: a change means a full reindex.
    const mappingOf = (config: Doc<"searchSyncConfigs">) =>
      JSON.stringify([
        config.provider,
        config.url,
        config.appId,
        config.indexPattern,
        config.stages,
        config.locales,
        config.models,
        config.publicOnly,
        config.roleId,
      ]);
    let configId: Id<"searchSyncConfigs">;
    if (row) {
      configId = row._id;
      await ctx.db.replace(row._id, {
        ...fields,
        projectId: row.projectId,
        environmentId,
        pendingRun: row.pendingRun,
      });
    } else {
      configId = await ctx.db.insert("searchSyncConfigs", {
        ...fields,
        projectId: environment.projectId,
        environmentId,
        pendingRun: false,
      });
    }
    const saved = await ctx.db.get(configId);
    if (saved && args.enabled) {
      const state = await searchStateOf(ctx, configId);
      const turnedOn = !row?.enabled;
      if (turnedOn || !state || mappingOf(row ?? saved) !== mappingOf(saved)) {
        await startReindex(ctx, saved, "settings");
      } else if (state.attempts > 0) {
        // New keys or a fixed URL: try again now.
        await ctx.db.patch(state._id, { retryAt: undefined, leaseId: undefined });
        await ctx.db.patch(configId, { pendingRun: true });
        await ctx.scheduler.runAfter(0, internal.externalSearch.run, { configId });
      }
    } else if (saved) {
      const state = await searchStateOf(ctx, configId);
      if (state) await ctx.db.patch(state._id, { leaseId: undefined, leaseUntil: undefined });
    }
    await audit(ctx, {
      projectId: environment.projectId,
      environmentId,
      actorId: userId,
      action: "externalSearch.update",
      targetType: "environment",
      targetId: environmentId,
      details: {
        enabled: args.enabled,
        provider: args.provider,
        stages: args.stages,
        locales: args.locales,
        models: args.models.map((entry) => entry.modelId),
        publicOnly: args.publicOnly,
      },
    });
    return null;
  },
});

/** Removes the configuration and sync state; what the engine holds stays there. */
export const remove = mutation({
  args: { environmentId: v.id("environments") },
  returns: v.null(),
  handler: async (ctx, { environmentId }) => {
    const environment = await environmentOf(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "settings:write");
    const config = await searchConfigOf(ctx, environmentId);
    if (!config) return null;
    const state = await searchStateOf(ctx, config._id);
    if (state) await ctx.db.delete(state._id);
    await ctx.db.delete(config._id);
    await audit(ctx, {
      projectId: environment.projectId,
      environmentId,
      actorId: userId,
      action: "externalSearch.remove",
      targetType: "environment",
      targetId: environmentId,
    });
    return null;
  },
});

/** Empties the indexes and copies everything again ("Reindex now"). */
export const reindex = mutation({
  args: { environmentId: v.id("environments") },
  returns: v.null(),
  handler: async (ctx, { environmentId }) => {
    const environment = await environmentOf(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "settings:write");
    const config = await searchConfigOf(ctx, environmentId);
    if (!config?.enabled) fail("VALIDATION_FAILED", "Turn the search engine sync on first");
    await startReindex(ctx, config, "manual");
    await audit(ctx, {
      projectId: environment.projectId,
      environmentId,
      actorId: userId,
      action: "externalSearch.reindex",
      targetType: "environment",
      targetId: environmentId,
    });
    return null;
  },
});

// ——— The syncer ———

/** Takes the lease of a run; false when another run holds it or a retry isn't due. */
export const begin = internalMutation({
  args: { configId: v.id("searchSyncConfigs"), leaseId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { configId, leaseId }) => {
    const config = await ctx.db.get(configId);
    if (!config?.enabled) return false;
    const state = await searchStateOf(ctx, configId);
    const now = Date.now();
    if (!state) return false;
    if (state.leaseId && (state.leaseUntil ?? 0) > now) return false;
    if (state.retryAt && state.retryAt > now) return false;
    await ctx.db.patch(configId, { pendingRun: false });
    await ctx.db.patch(state._id, { leaseId, leaseUntil: now + LEASE_MS });
    return true;
  },
});

const connectionV = v.object({
  provider: searchProviderV,
  url: v.optional(v.string()),
  appId: v.optional(v.string()),
  apiKey: v.string(),
});

const indexWorkV = v.object({
  upserts: v.array(v.object({ index: v.string(), documents: v.array(v.any()) })),
  deletes: v.array(v.object({ index: v.string(), ids: v.array(v.string()) })),
});

const batchV = v.union(
  v.object({ kind: v.literal("idle") }),
  v.object({ kind: v.literal("expired") }),
  v.object({
    kind: v.literal("configure"),
    connection: connectionV,
    indexes: v.array(
      v.object({ name: v.string(), settings: v.any(), conflicts: v.array(v.string()) }),
    ),
    reindex: searchReindexV,
  }),
  v.object({
    kind: v.literal("documents"),
    connection: connectionV,
    work: indexWorkV,
    count: v.number(),
    cursor: v.optional(v.string()),
    /** The reindex's next state; null when it's done. */
    reindex: v.optional(v.union(searchReindexV, v.null())),
    lastChangeAt: v.optional(v.number()),
    more: v.boolean(),
  }),
);

/** The next piece of work: the indexes to set up, a reindex page, or the next changes. */
export const loadBatch = internalQuery({
  args: { configId: v.id("searchSyncConfigs") },
  returns: batchV,
  handler: async (ctx, { configId }) => {
    const config = await ctx.db.get(configId);
    const state = await searchStateOf(ctx, configId);
    if (!config?.enabled || !config.apiKey || !state) return { kind: "idle" as const };
    const scope = await loadScope(ctx, config);
    if (!scope) return { kind: "idle" as const };
    const connection = {
      provider: config.provider,
      apiKey: config.apiKey,
      ...(config.url ? { url: config.url } : {}),
      ...(config.appId ? { appId: config.appId } : {}),
    };
    const work = newWork();
    const result = (extra: {
      count: number;
      more: boolean;
      cursor?: string;
      reindex?: Doc<"searchSyncStates">["reindex"] | null;
      lastChangeAt?: number;
    }) => ({
      kind: "documents" as const,
      connection,
      work: {
        upserts: [...work.upserts].map(([index, documents]) => ({ index, documents })),
        deletes: [...work.deletes].map(([index, ids]) => ({ index, ids })),
      },
      ...extra,
    });

    const { reindex } = state;
    if (reindex) {
      if (!reindex.cleared) {
        return { kind: "configure" as const, connection, indexes: indexesOf(scope), reindex };
      }
      const plan = [...scope.models.values()].flatMap(({ model }) =>
        config.stages.map((stage) => ({ model, stage })),
      );
      const step = plan[reindex.step];
      if (!step) return result({ count: 0, more: true, reindex: null });
      const page = await ctx.db
        .query("entryDocuments")
        .withIndex("by_list", (q) =>
          q
            .eq("environmentId", config.environmentId)
            .eq("modelId", step.model.id)
            .eq("stage", step.stage)
            .eq("locale", NEUTRAL_LOCALE),
        )
        .paginate({ numItems: REINDEX_PAGE, cursor: reindex.pageCursor });
      let count = 0;
      for (const doc of page.page) {
        count += await syncEntry(ctx, scope, work, {
          entryId: doc.entryId,
          modelApiId: step.model.apiId,
          stages: [step.stage],
        });
      }
      return result({
        count,
        more: true,
        reindex: {
          ...reindex,
          documents: reindex.documents + count,
          ...(page.isDone
            ? { step: reindex.step + 1, pageCursor: null }
            : { pageCursor: page.continueCursor }),
        },
      });
    }

    if (!state.cursor) return { kind: "expired" as const };
    let page: ChangePage;
    try {
      page = await listChanges(ctx, {
        environment: scope.environment,
        stages: config.stages,
        // Every change: an entry the followed role can't read any more leaves the index. What's
        // indexed is read with the role's guard.
        guard: null,
        since: state.cursor,
        limit: SYNC_BATCH,
      });
    } catch (error) {
      // Past the retention, or from before an environment swap: only a reindex catches up.
      if (error instanceof ChangeFeedError) return { kind: "expired" as const };
      throw error;
    }
    const synced = new Map([...scope.models.values()].map(({ model }) => [model.apiId, model]));
    const entries = new Map<string, { modelApiId: string; stages: Set<string> }>();
    let lastChangeAt: number | undefined;
    for (const change of page.changes) {
      lastChangeAt = Date.parse(change.at);
      if (change.type !== "entry" || !change.model || !synced.has(change.model)) continue;
      const entry = entries.get(change.id) ?? { modelApiId: change.model, stages: new Set() };
      for (const stage of change.stages) entry.stages.add(stage);
      entries.set(change.id, entry);
    }
    let count = 0;
    for (const [entryId, entry] of entries) {
      count += await syncEntry(ctx, scope, work, {
        entryId,
        modelApiId: entry.modelApiId,
        stages: [...entry.stages],
      });
    }
    return result({
      count,
      more: page.hasMore,
      cursor: page.cursor,
      ...(lastChangeAt === undefined ? {} : { lastChangeAt }),
    });
  },
});

/** Stores a batch's progress; false when the run lost its lease (it stops). */
export const commit = internalMutation({
  args: {
    configId: v.id("searchSyncConfigs"),
    leaseId: v.string(),
    cursor: v.optional(v.string()),
    reindex: v.optional(v.union(searchReindexV, v.null())),
    lastChangeAt: v.optional(v.number()),
  },
  returns: v.boolean(),
  handler: async (ctx, { configId, leaseId, cursor, reindex, lastChangeAt }) => {
    const state = await searchStateOf(ctx, configId);
    if (!state || state.leaseId !== leaseId) return false;
    const now = Date.now();
    const patch: Partial<Doc<"searchSyncStates">> = {
      leaseUntil: now + LEASE_MS,
      attempts: 0,
      retryAt: undefined,
      lastError: undefined,
      lastSyncedAt: now,
    };
    if (cursor !== undefined) patch.cursor = cursor;
    if (lastChangeAt !== undefined) patch.lastChangeAt = lastChangeAt;
    if (reindex === null) {
      patch.reindex = undefined;
      patch.cursor = state.reindex?.feedCursor;
      patch.lastReindexAt = now;
    } else if (reindex !== undefined) {
      patch.reindex = reindex;
    }
    await ctx.db.patch(state._id, patch);
    return true;
  },
});

/** The cursor fell off the feed: copy everything again, then read on from now. */
export const expire = internalMutation({
  args: { configId: v.id("searchSyncConfigs"), leaseId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, { configId, leaseId }) => {
    const state = await searchStateOf(ctx, configId);
    const config = await ctx.db.get(configId);
    if (!state || !config || state.leaseId !== leaseId) return false;
    await ctx.db.patch(state._id, {
      reindex: await newReindex(ctx, config.environmentId, "cursorExpired"),
    });
    return true;
  },
});

/** Records a failed attempt and schedules the next one after a growing delay. */
export const failRun = internalMutation({
  args: { configId: v.id("searchSyncConfigs"), leaseId: v.string(), message: v.string() },
  returns: v.null(),
  handler: async (ctx, { configId, leaseId, message }) => {
    const state = await searchStateOf(ctx, configId);
    if (!state || state.leaseId !== leaseId) return null;
    const now = Date.now();
    const delay = RETRY_DELAYS_MS[Math.min(state.attempts, RETRY_DELAYS_MS.length - 1)] ?? 0;
    const text = message.slice(0, 1000);
    await ctx.db.patch(state._id, {
      attempts: state.attempts + 1,
      retryAt: now + delay,
      lastError: text,
      errors: [{ at: now, message: text }, ...state.errors].slice(0, MAX_KEPT_ERRORS),
      leaseId: undefined,
      leaseUntil: undefined,
    });
    // For log streams (docs/OBSERVABILITY.md).
    logEvent("error", "search.sync_failed", {
      config: configId,
      environment: state.environmentId,
      attempt: state.attempts + 1,
      error: text,
    });
    await ctx.scheduler.runAfter(delay, internal.externalSearch.run, { configId });
    return null;
  },
});

/** Gives the lease back; runs again when changes arrived meanwhile or work is left. */
export const end = internalMutation({
  args: { configId: v.id("searchSyncConfigs"), leaseId: v.string(), more: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { configId, leaseId, more }) => {
    const state = await searchStateOf(ctx, configId);
    if (!state || state.leaseId !== leaseId) return null;
    await ctx.db.patch(state._id, { leaseId: undefined, leaseUntil: undefined });
    const config = await ctx.db.get(configId);
    if (config?.enabled && (config.pendingRun || more)) {
      await ctx.scheduler.runAfter(0, internal.externalSearch.run, { configId });
    }
    return null;
  },
});

/** One sync run: batches until the feed is read, the lease is lost or the time budget is spent. */
export const run = internalAction({
  args: { configId: v.id("searchSyncConfigs") },
  returns: v.null(),
  handler: async (ctx, { configId }): Promise<null> => {
    const leaseId = crypto.randomUUID();
    const began: boolean = await ctx.runMutation(internal.externalSearch.begin, {
      configId,
      leaseId,
    });
    if (!began) return null;
    const started = Date.now();
    let more = false;
    try {
      for (;;) {
        if (Date.now() - started > RUN_BUDGET_MS) {
          more = true;
          break;
        }
        const batch = await ctx.runQuery(internal.externalSearch.loadBatch, { configId });
        if (batch.kind === "idle") break;
        if (batch.kind === "expired") {
          const kept: boolean = await ctx.runMutation(internal.externalSearch.expire, {
            configId,
            leaseId,
          });
          if (!kept) return null;
          continue;
        }
        const { connection } = batch;
        const engine = searchEngine(connection.provider, {
          url: connection.url,
          appId: connection.appId,
          apiKey: await openSecret(connection.apiKey, API_KEY_PURPOSE),
          outbound: ctx,
        });
        let committed: boolean;
        if (batch.kind === "configure") {
          for (const index of batch.indexes) {
            if (index.conflicts[0]) throw new Error(index.conflicts[0]);
            const target = engine.index(index.name);
            await target.configure(index.settings);
            await target.clear();
          }
          committed = await ctx.runMutation(internal.externalSearch.commit, {
            configId,
            leaseId,
            reindex: { ...batch.reindex, cleared: true },
          });
        } else {
          for (const { index, ids } of batch.work.deletes) await engine.index(index).delete(ids);
          for (const { index, documents } of batch.work.upserts) {
            await engine.index(index).upsert(documents);
          }
          committed = await ctx.runMutation(internal.externalSearch.commit, {
            configId,
            leaseId,
            ...(batch.cursor === undefined ? {} : { cursor: batch.cursor }),
            ...(batch.reindex === undefined ? {} : { reindex: batch.reindex }),
            ...(batch.lastChangeAt === undefined ? {} : { lastChangeAt: batch.lastChangeAt }),
          });
          if (committed && !batch.more) break;
        }
        if (!committed) return null;
      }
    } catch (error) {
      await ctx.runMutation(internal.externalSearch.failRun, {
        configId,
        leaseId,
        message: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
    await ctx.runMutation(internal.externalSearch.end, { configId, leaseId, more });
    return null;
  },
});

/** Restarts syncs that have work but no run coming: a lost run, a due retry (crons.ts). */
export const sweep = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const now = Date.now();
    const configs = await ctx.db.query("searchSyncConfigs").take(500);
    for (const config of configs) {
      if (!config.enabled) continue;
      const state = await searchStateOf(ctx, config._id);
      if (!state) continue;
      if (state.leaseId && (state.leaseUntil ?? 0) > now) continue;
      if (state.retryAt && state.retryAt > now) continue;
      const feed = await ctx.db
        .query("changeFeeds")
        .withIndex("by_env", (q) => q.eq("environmentId", config.environmentId))
        .unique();
      const behind = (feed?.lastSequence ?? 0) > sequenceOf(state.cursor);
      if (config.pendingRun || state.reindex || state.attempts > 0 || behind) {
        await ctx.scheduler.runAfter(0, internal.externalSearch.run, { configId: config._id });
      }
    }
    return null;
  },
});

// ——— The search proxy (`GET /rest/v1/search`) ———

const proxyErrorV = v.object({ status: v.number(), code: v.string(), message: v.string() });

/**
 * Where a `/rest/v1/search` request goes: the caller (a token, or a public reader) and the
 * request's model, stage and locale checked against the configuration, then the index, the
 * filters that pin it to what the caller may read, and the facets it may ask for.
 */
export const proxyTarget = internalQuery({
  args: {
    token: v.optional(v.string()),
    target: v.optional(publicTargetV),
    model: v.optional(v.string()),
    stage: v.optional(v.string()),
    locale: v.optional(v.string()),
  },
  returns: v.union(
    v.object({ error: proxyErrorV }),
    v.object({
      connection: connectionV,
      index: v.string(),
      filters: v.record(v.string(), v.union(v.string(), v.array(v.string()))),
      facets: v.array(v.string()),
    }),
  ),
  handler: async (ctx, args) => {
    const error = (status: number, code: string, message: string) => ({
      error: { status, code, message },
    });
    let environment: Doc<"environments"> | null = null;
    let stages: readonly string[] = [];
    /** Public readers: the models they may read, by apiId, with their stages. */
    let publicModels: Readonly<Record<string, readonly string[]>> | null = null;
    let tokenRoleId: Id<"roles"> | undefined;
    if (args.token) {
      const token = await authenticateToken(ctx, args.token);
      if (!token) return error(401, "UNAUTHENTICATED", "Invalid or expired API token");
      if (!token.permissions.includes("content:read")) {
        return error(403, "FORBIDDEN", "This token can't read content");
      }
      environment = await tokenEnvironment(ctx, token);
      stages = token.stages;
      tokenRoleId = token.roleId;
    } else if (args.target) {
      const reader = await publicReader(ctx, args.target);
      if (reader) {
        environment = reader.environment;
        publicModels = reader.models;
        stages = [...new Set(Object.values(reader.models).flat())];
      }
    }
    if (!environment) return error(404, "NOT_FOUND", "No search here");
    const config = await searchConfigOf(ctx, environment._id);
    if (!config?.enabled || !config.searchApiKey) {
      return error(
        404,
        "SEARCH_NOT_CONFIGURED",
        "This environment has no search engine with a search-only key",
      );
    }
    if (tokenRoleId && tokenRoleId !== config.roleId) {
      return error(
        403,
        "FORBIDDEN",
        "Tokens limited by a role can search only when the sync follows the same role",
      );
    }
    const scope = await loadScope(ctx, config);
    if (!scope) return error(404, "NOT_FOUND", "No search here");
    const stage = args.stage ?? "PUBLISHED";
    if (!config.stages.includes(stage) || !stages.includes(stage)) {
      return error(403, "FORBIDDEN", `Searching ${stage} isn't allowed`);
    }
    const locale = args.locale ?? environment.defaultLocale;
    if (!config.locales.includes(locale)) {
      return error(400, "BAD_REQUEST", `The ${locale} locale isn't synced`);
    }
    const syncedModels = [...scope.models.values()].map(({ model }) => model.apiId);
    if (args.model && !syncedModels.includes(args.model)) {
      return error(400, "BAD_REQUEST", `${args.model} isn't synced`);
    }
    const readable = publicModels
      ? syncedModels.filter((apiId) => publicModels?.[apiId]?.includes(stage))
      : syncedModels;
    if (args.model && !readable.includes(args.model)) {
      return error(403, "FORBIDDEN", `${args.model} isn't public`);
    }
    if (!args.model && config.indexPattern.includes("{model}")) {
      return error(400, "BAD_REQUEST", "Pass `model`: this environment has an index per model");
    }
    const model = args.model ?? readable[0] ?? syncedModels[0] ?? "";
    const index = indexNameOf(scope, stage, locale, model);
    const filters: Record<string, string | string[]> = { stage, locale };
    if (args.model) filters.model = args.model;
    else if (publicModels) filters.model = readable.length > 0 ? readable : ["-"];
    const settings = indexesOf(scope).find((candidate) => candidate.name === index)?.settings;
    return {
      connection: {
        provider: config.provider,
        apiKey: config.searchApiKey,
        ...(config.url ? { url: config.url } : {}),
        ...(config.appId ? { appId: config.appId } : {}),
      },
      index,
      filters,
      facets: (settings?.facets ?? []).filter((facet) => facet !== "entryId"),
    };
  },
});
