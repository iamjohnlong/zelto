import type { ModelDef, SchemaSnapshot } from "@zelto/core";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { type ContentGuard, roleGuard } from "./contentRules";
import { describeEntry, localeChain } from "./entryView";
import type { SearchReindex } from "./externalSearchSchema";
import type { IndexSettings, SearchDocument } from "./searchAdapters/types";
import {
  ALGOLIA_MAX_TEXT_LENGTH,
  buildSearchDocument,
  indexLanguage,
  searchDocumentId,
  searchIndexName,
  searchIndexSettings,
  searchUrl,
  syncedFields,
} from "./searchMapping";
import { loadSnapshot } from "./snapshot";
import { getTerm, termAncestors } from "./taxonomies";

/**
 * The external search sync (SRCH-03, docs/SEARCH.md): content changes wake the syncer
 * (`kickSearchSync`, from lib/changes.ts); it reads the change feed from its stored cursor and
 * sends what changed to the engine (convex/externalSearch.ts). Here: what one entry looks like
 * in each index, and which indexes the configuration has.
 */

export const API_KEY_PURPOSE = "externalSearch:apiKey";
export const SEARCH_KEY_PURPOSE = "externalSearch:searchKey";

/** How long a change waits for others to join its batch. */
export const SYNC_DEBOUNCE_MS = 2_000;
/** Changes read per batch. */
export const SYNC_BATCH = 100;
/** Entries copied per reindex page. */
export const REINDEX_PAGE = 50;
/** Waits after failed attempts, in order; the last one repeats. */
export const RETRY_DELAYS_MS = [5_000, 30_000, 120_000, 600_000, 1_800_000, 3_600_000];
export const MAX_KEPT_ERRORS = 10;

export async function searchConfigOf(
  ctx: QueryCtx | MutationCtx,
  environmentId: Id<"environments">,
): Promise<Doc<"searchSyncConfigs"> | null> {
  return await ctx.db
    .query("searchSyncConfigs")
    .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
    .unique();
}

export async function searchStateOf(
  ctx: QueryCtx | MutationCtx,
  configId: Id<"searchSyncConfigs">,
): Promise<Doc<"searchSyncStates"> | null> {
  return await ctx.db
    .query("searchSyncStates")
    .withIndex("by_config", (q) => q.eq("configId", configId))
    .unique();
}

/**
 * Wakes the syncer after an entry change: schedules one run unless one is already due. Called
 * in the transaction of the change, so the run sees it.
 */
export async function kickSearchSync(
  ctx: MutationCtx,
  environmentId: Id<"environments">,
): Promise<void> {
  const config = await searchConfigOf(ctx, environmentId);
  if (!config?.enabled || config.pendingRun) return;
  await ctx.db.patch(config._id, { pendingRun: true });
  await ctx.scheduler.runAfter(SYNC_DEBOUNCE_MS, internal.externalSearch.run, {
    configId: config._id,
  });
}

/** The feed cursor of the newest change: where a reindex started now resumes the feed. */
export async function currentFeedCursor(
  ctx: QueryCtx | MutationCtx,
  environmentId: Id<"environments">,
): Promise<string> {
  const feed = await ctx.db
    .query("changeFeeds")
    .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
    .unique();
  return `${environmentId}.${feed?.lastSequence ?? 0}`;
}

/** A fresh reindex, to resume the feed from now once it's done. */
export async function newReindex(
  ctx: QueryCtx | MutationCtx,
  environmentId: Id<"environments">,
  reason: string,
): Promise<SearchReindex> {
  return {
    startedAt: Date.now(),
    feedCursor: await currentFeedCursor(ctx, environmentId),
    reason,
    cleared: false,
    step: 0,
    pageCursor: null,
    documents: 0,
  };
}

/** Everything building documents needs, loaded once per batch. */
export interface SyncScope {
  config: Doc<"searchSyncConfigs">;
  environment: Doc<"environments">;
  project: Doc<"projects">;
  snapshot: SchemaSnapshot;
  /** Synced models by stable id, with their synced fields. */
  models: Map<string, { model: ModelDef; fields: ModelDef["fields"] }>;
  /** The public stages of each model; null when the configuration doesn't limit to them. */
  publicStages: Record<string, string[]> | null;
  guard: ContentGuard | null;
  /** The first preview URL template of each model. */
  urlTemplates: Map<string, string>;
  termPaths: Map<string, string>;
}

export async function loadScope(
  ctx: QueryCtx,
  config: Doc<"searchSyncConfigs">,
): Promise<SyncScope | null> {
  const [environment, project] = await Promise.all([
    ctx.db.get(config.environmentId),
    ctx.db.get(config.projectId),
  ]);
  if (!environment || !project) return null;
  const snapshot = await loadSnapshot(ctx, environment._id);
  const models: SyncScope["models"] = new Map();
  for (const entry of config.models) {
    const model = snapshot.models.find((candidate) => candidate.id === entry.modelId);
    if (model && model.kind !== "component") {
      models.set(model.id, { model, fields: syncedFields(model, entry.fieldIds) });
    }
  }
  let publicStages: SyncScope["publicStages"] = null;
  if (config.publicOnly) {
    const row = await ctx.db
      .query("publicAccess")
      .withIndex("by_env", (q) => q.eq("environmentId", environment._id))
      .unique();
    publicStages = Object.fromEntries((row?.models ?? []).map((m) => [m.modelId, m.stages]));
  }
  const urlTemplates = new Map<string, string>();
  for (const modelId of models.keys()) {
    const preview = await ctx.db
      .query("previewUrls")
      .withIndex("by_env_model", (q) =>
        q.eq("environmentId", environment._id).eq("modelId", modelId),
      )
      .first();
    if (preview) urlTemplates.set(modelId, preview.template);
  }
  return {
    config,
    environment,
    project,
    snapshot,
    models,
    publicStages,
    guard: config.roleId ? await roleGuard(ctx, environment, config.roleId, snapshot) : null,
    urlTemplates,
    termPaths: new Map(),
  };
}

/** The index an entry's document goes to. */
export const indexNameOf = (scope: SyncScope, stage: string, locale: string, model: string) =>
  searchIndexName(scope.config.indexPattern, {
    project: scope.project.slug,
    environment: scope.environment.apiId,
    stage,
    locale,
    model,
  });

/** Every index of the configuration with its settings. */
export function indexesOf(
  scope: SyncScope,
): { name: string; settings: IndexSettings; conflicts: string[] }[] {
  const byName = new Map<string, { locale: string; models: ModelDef[] }>();
  for (const stage of scope.config.stages) {
    for (const locale of scope.config.locales) {
      for (const { model } of scope.models.values()) {
        const name = indexNameOf(scope, stage, locale, model.apiId);
        const index = byName.get(name) ?? { locale, models: [] };
        if (!index.models.includes(model)) index.models.push(model);
        byName.set(name, index);
      }
    }
  }
  return [...byName].map(([name, index]) => {
    const { settings, conflicts } = searchIndexSettings(
      index.models.map((model) => ({
        model,
        fields: scope.models.get(model.id)?.fields ?? [],
      })),
      indexLanguage(scope.config.indexPattern, index.locale),
    );
    return { name, settings, conflicts };
  });
}

/** `root/child/term` apiId paths of taxonomy terms, cached on the scope. */
async function loadTermPaths(ctx: QueryCtx, scope: SyncScope, termIds: readonly string[]) {
  for (const termId of termIds) {
    if (scope.termPaths.has(termId)) continue;
    const term = await getTerm(ctx, scope.environment._id, termId);
    if (!term) continue;
    const ancestors = await termAncestors(ctx, term);
    scope.termPaths.set(termId, [...ancestors, term].map((row) => row.apiId).join("/"));
  }
}

/** Documents to send and ids to delete, by index name. */
export interface IndexWork {
  upserts: Map<string, SearchDocument[]>;
  deletes: Map<string, string[]>;
}

export const newWork = (): IndexWork => ({ upserts: new Map(), deletes: new Map() });

function push<T>(map: Map<string, T[]>, key: string, value: T) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

/**
 * Brings an entry's documents up to date in `stages`: one per configured locale where the
 * entry (as the sync may read it) exists, deletions for the others. `modelApiId` names the
 * model of an entry that's gone.
 */
export async function syncEntry(
  ctx: QueryCtx,
  scope: SyncScope,
  work: IndexWork,
  args: { entryId: string; modelApiId: string; stages: readonly string[] },
): Promise<number> {
  const entryId = ctx.db.normalizeId("entries", args.entryId);
  const entry = entryId ? await ctx.db.get(entryId) : null;
  const synced = entry ? scope.models.get(entry.modelId) : undefined;
  const modelApiId = synced?.model.apiId ?? args.modelApiId;
  let sent = 0;
  for (const stage of args.stages) {
    if (!scope.config.stages.includes(stage)) continue;
    const publicHere =
      !synced ||
      scope.publicStages === null ||
      (scope.publicStages[synced.model.id] ?? []).includes(stage);
    for (const locale of scope.config.locales) {
      const index = indexNameOf(scope, stage, locale, modelApiId);
      const id = searchDocumentId(args.entryId, stage, locale);
      let view =
        entry && synced && publicHere
          ? await describeEntry(ctx, {
              entry,
              snapshot: scope.snapshot,
              stage,
              chain: localeChain(scope.environment, locale),
              guard: scope.guard,
            })
          : null;
      if (view && !view.localizations.includes(locale)) view = null;
      if (!view || !entry || !synced) {
        push(work.deletes, index, id);
        continue;
      }
      const { model, fields } = synced;
      const termIds = fields
        .filter((field) => field.type === "taxonomy")
        .flatMap((field) => {
          const value = view?.data[field.apiId];
          return (Array.isArray(value) ? value : [value]).filter(
            (item): item is string => typeof item === "string",
          );
        });
      await loadTermPaths(ctx, scope, termIds);
      const template = scope.urlTemplates.get(model.id);
      const url = template
        ? searchUrl(template, {
            ...view.data,
            id: entry._id,
            locale,
            stage,
            model: model.apiId,
            environment: scope.environment.apiId,
          })
        : null;
      push(
        work.upserts,
        index,
        buildSearchDocument({
          entryId: entry._id,
          model,
          fields,
          snapshot: scope.snapshot,
          stage,
          locale,
          data: view.data,
          updatedAt: view.updatedAt,
          publishedAt: view.publishedAt,
          url,
          termPaths: scope.termPaths,
          ...(scope.config.provider === "algolia"
            ? { maxTextLength: ALGOLIA_MAX_TEXT_LENGTH }
            : {}),
        }),
      );
      sent++;
    }
  }
  return sent;
}
