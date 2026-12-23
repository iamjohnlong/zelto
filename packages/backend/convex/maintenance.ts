import { buildSearchText, indexValues, replayLocalizedToggles } from "@zelto/core";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx } from "./_generated/server";
import { permissionsOf } from "./lib/access";
import { tokenPermissions } from "./lib/apps";
import { deleteAssetFiles, purgeAssetLibraryRows } from "./lib/assetLibrary";
import {
  clearDocumentRows,
  deleteDocument,
  deleteEntryEverywhere,
  documentValues,
  fieldLivesIn,
  NEUTRAL_LOCALE,
  rewriteStage,
  stageDocuments,
} from "./lib/entryStore";
import { clearGeoPoints, insertGeoPoints } from "./lib/geo";
import { loadModel, loadSnapshot } from "./lib/snapshot";
import { publishLimitOf } from "./lib/stages";
import { insertTaxonomyWithinRows } from "./lib/taxonomies";
import { TOKEN_ACTOR } from "./lib/webhooks";

/**
 * Content clean-up after schema changes and project deletion. Each mutation handles one batch
 * and reschedules itself until done, staying inside Convex's per-transaction limits. All of them
 * are idempotent, so a re-run after a failure is safe.
 */

const cursorV = v.union(v.string(), v.null());
const fieldArgs = {
  environmentId: v.id("environments"),
  modelId: v.string(),
  fieldId: v.string(),
  cursor: cursorV,
};

/** Entries per run when a run touches every document of an entry. */
const ENTRY_BATCH = 50;
/** Documents per run when a run touches one document at a time. */
const DOCUMENT_BATCH = 200;
/** API tokens per run; each looks up its creator and their role. */
const TOKEN_BATCH = 100;

export const purgeModel = internalMutation({
  args: { environmentId: v.id("environments"), modelId: v.string(), cursor: cursorV },
  returns: v.null(),
  handler: async (ctx, args) => {
    if (args.cursor === null) {
      const previewUrls = await ctx.db
        .query("previewUrls")
        .withIndex("by_env_model", (q) =>
          q.eq("environmentId", args.environmentId).eq("modelId", args.modelId),
        )
        .collect();
      for (const row of previewUrls) await ctx.db.delete(row._id);
      const presets = await ctx.db
        .query("componentPresets")
        .withIndex("by_env_component", (q) =>
          q.eq("environmentId", args.environmentId).eq("componentId", args.modelId),
        )
        .collect();
      for (const row of presets) await ctx.db.delete(row._id);
      const views = await ctx.db
        .query("contentViews")
        .withIndex("by_env_model", (q) =>
          q.eq("environmentId", args.environmentId).eq("modelId", args.modelId),
        )
        .collect();
      for (const row of views) await ctx.db.delete(row._id);
    }
    const page = await ctx.db
      .query("entries")
      .withIndex("by_env_model", (q) =>
        q.eq("environmentId", args.environmentId).eq("modelId", args.modelId),
      )
      .paginate({ numItems: ENTRY_BATCH, cursor: args.cursor });
    for (const entry of page.page) await deleteEntryEverywhere(ctx, entry._id);
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.maintenance.purgeModel, {
        ...args,
        cursor: page.continueCursor,
      });
    }
    return null;
  },
});

/** Removes a deleted (or retyped) field's values and its index and reference rows. */
export const purgeField = internalMutation({
  args: fieldArgs,
  returns: v.null(),
  handler: async (ctx, args) => {
    const snapshot = await loadSnapshot(ctx, args.environmentId);
    const model = snapshot.models.find((candidate) => candidate.id === args.modelId);
    const page = await documentsPage(ctx, args, DOCUMENT_BATCH);
    for (const doc of page.page) {
      await clearDocumentRows(ctx, doc, args.fieldId);
      if (!(args.fieldId in doc.data)) continue;
      const { [args.fieldId]: _removed, ...data } = doc.data;
      const values = model ? await documentValues(ctx, { ...doc, data }, model, snapshot) : null;
      await ctx.db.patch(doc._id, {
        data,
        searchText: model && values ? buildSearchText(model, snapshot, values) : doc.searchText,
      });
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.maintenance.purgeField, {
        ...args,
        cursor: page.continueCursor,
      });
    }
    return null;
  },
});

/** Backfills `fieldIndex` rows for a field that just became filterable. */
export const reindexField = internalMutation({
  args: fieldArgs,
  returns: v.null(),
  handler: async (ctx, args) => {
    const model = await loadModel(ctx, args.environmentId, args.modelId);
    const field = model?.fields.find((candidate) => candidate.id === args.fieldId);
    if (!field) return null;
    const page = await documentsPage(ctx, args, DOCUMENT_BATCH);
    for (const doc of page.page) {
      if (!fieldLivesIn(field, doc.locale)) continue;
      await clearDocumentRows(ctx, doc, field.id);
      for (const value of indexValues(field, doc.data[field.id])) {
        await ctx.db.insert("fieldIndex", {
          environmentId: doc.environmentId,
          modelId: doc.modelId,
          stage: doc.stage,
          locale: doc.locale,
          fieldId: field.id,
          value,
          entryId: doc.entryId,
        });
      }
      // Taxonomies: the `@` rows of each term and its ancestors (lib/taxonomies.ts).
      await insertTaxonomyWithinRows(ctx, doc, field);
      // Geo: a location field's points (lib/geo.ts).
      await insertGeoPoints(ctx, doc, field, doc.data[field.id]);
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.maintenance.reindexField, {
        ...args,
        cursor: page.continueCursor,
      });
    }
    return null;
  },
});

/**
 * Recomputes `searchText` for a model's documents after a field's `searchable` flag changed,
 * or one of a component the model holds (search text reads inside components).
 */
export const rebuildSearchText = internalMutation({
  args: { environmentId: v.id("environments"), modelId: v.string(), cursor: cursorV },
  returns: v.null(),
  handler: async (ctx, args) => {
    const snapshot = await loadSnapshot(ctx, args.environmentId);
    const model = snapshot.models.find((candidate) => candidate.id === args.modelId);
    if (!model) return null;
    const page = await documentsPage(ctx, args, DOCUMENT_BATCH);
    for (const doc of page.page) {
      const values = await documentValues(ctx, doc, model, snapshot);
      const searchText = buildSearchText(model, snapshot, values);
      if (searchText !== doc.searchText) await ctx.db.patch(doc._id, { searchText });
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.maintenance.rebuildSearchText, {
        ...args,
        cursor: page.continueCursor,
      });
    }
    return null;
  },
});

/** Drops the `fieldIndex` rows of a field that is no longer filterable. */
export const purgeFieldIndex = internalMutation({
  args: fieldArgs,
  returns: v.null(),
  handler: async (ctx, args) => {
    const model = await loadModel(ctx, args.environmentId, args.modelId);
    const field = model?.fields.find((candidate) => candidate.id === args.fieldId);
    const page = await documentsPage(ctx, args, DOCUMENT_BATCH);
    for (const doc of page.page) {
      // Reference rows stay: they back reverse lookups, not filters.
      const rows = await ctx.db
        .query("fieldIndex")
        .withIndex("by_entry", (q) =>
          q.eq("entryId", doc.entryId).eq("stage", doc.stage).eq("locale", doc.locale),
        )
        .collect();
      for (const row of rows) if (row.fieldId === args.fieldId) await ctx.db.delete(row._id);
      // Geo: a location field's points (lib/geo.ts).
      await clearGeoPoints(ctx, doc, args.fieldId);
    }
    if (!page.isDone && !field?.filterable) {
      await ctx.scheduler.runAfter(0, internal.maintenance.purgeFieldIndex, {
        ...args,
        cursor: page.continueCursor,
      });
    }
    return null;
  },
});

const toggleV = v.object({ modelId: v.string(), fieldId: v.string(), toLocalized: v.boolean() });

/**
 * Moves content after fields' `localized` flags changed (docs/LOCALIZATION.md, "Schema
 * changes"): in every stage of the model's entries, at every place the field occurs (the entry
 * itself, or items of a component in shared component fields at any depth). `toggles` are one
 * changeset's changes, replayed in order: the schema before them is the current one with each
 * toggled flag reversed. Versions aren't touched.
 */
export const relocalize = internalMutation({
  args: {
    environmentId: v.id("environments"),
    modelId: v.string(),
    toggles: v.array(toggleV),
    cursor: cursorV,
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const environment = await ctx.db.get(args.environmentId);
    if (!environment) return null;
    const after = await loadSnapshot(ctx, args.environmentId);
    const model = after.models.find((candidate) => candidate.id === args.modelId);
    if (!model) return null;
    const chains = Object.fromEntries(
      environment.locales.map((locale) => [locale.code, [locale.code, ...locale.fallbacks]]),
    );
    const page = await ctx.db
      .query("entries")
      .withIndex("by_env_model", (q) =>
        q.eq("environmentId", args.environmentId).eq("modelId", args.modelId),
      )
      .paginate({ numItems: ENTRY_BATCH, cursor: args.cursor });

    for (const entry of page.page) {
      const docs = await ctx.db
        .query("entryDocuments")
        .withIndex("by_entry_stage_locale", (q) => q.eq("entryId", entry._id))
        .collect();
      for (const stage of new Set(docs.map((doc) => doc.stage))) {
        const stageDocs = docs.filter((doc) => doc.stage === stage);
        if (!stageDocs.some((doc) => doc.locale === NEUTRAL_LOCALE)) continue;
        const moved = replayLocalizedToggles({
          modelId: model.id,
          after,
          toggles: args.toggles,
          docs: stageDocuments(stageDocs),
          defaultLocale: environment.defaultLocale,
          chains,
        });
        await rewriteStage(ctx, { model, snapshot: after, docs: stageDocs, next: moved });
      }
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.maintenance.relocalize, {
        ...args,
        cursor: page.continueCursor,
      });
    }
    return null;
  },
});

/** One page of a model's documents across all stages and locales. */
function documentsPage(
  ctx: MutationCtx,
  args: { environmentId: Id<"environments">; modelId: string; cursor: string | null },
  numItems: number,
) {
  return ctx.db
    .query("entryDocuments")
    .withIndex("by_list", (q) =>
      q.eq("environmentId", args.environmentId).eq("modelId", args.modelId),
    )
    .paginate({ numItems, cursor: args.cursor });
}

/**
 * Deletes everything of an environment whose project was deleted: entries (with their documents,
 * versions, index and reference rows), then the schema and any leftover rows, then the
 * environment itself. Each run deletes one batch and reschedules until nothing is left.
 */
export const purgeEnvironment = internalMutation({
  args: { environmentId: v.id("environments") },
  returns: v.null(),
  handler: async (ctx, { environmentId }) => {
    const entries = await ctx.db
      .query("entries")
      .withIndex("by_env_model", (q) => q.eq("environmentId", environmentId))
      .take(ENTRY_BATCH);
    for (const entry of entries) await deleteEntryEverywhere(ctx, entry._id);

    let budget = entries.length > 0 ? 0 : DOCUMENT_BATCH;
    if (budget > 0) {
      const models = await ctx.db
        .query("models")
        .withIndex("by_env_modelId", (q) => q.eq("environmentId", environmentId))
        .take(budget);
      for (const row of models) await ctx.db.delete(row._id);
      budget -= models.length;
    }
    if (budget > 0) {
      const enumerations = await ctx.db
        .query("enumerations")
        .withIndex("by_env_enumId", (q) => q.eq("environmentId", environmentId))
        .take(budget);
      for (const row of enumerations) await ctx.db.delete(row._id);
      budget -= enumerations.length;
    }
    if (budget > 0) {
      // Custom validators and their versions (lib/customValidators.ts).
      const validators = await ctx.db
        .query("customValidators")
        .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
        .take(budget);
      const versions = await ctx.db
        .query("customValidatorVersions")
        .withIndex("by_env_validator", (q) => q.eq("environmentId", environmentId))
        .take(Math.max(0, budget - validators.length));
      for (const row of [...validators, ...versions]) await ctx.db.delete(row._id);
      budget -= validators.length + versions.length;
    }
    if (budget > 0) {
      // Taxonomies and their terms (docs/TAXONOMIES.md).
      const taxonomies = await ctx.db
        .query("taxonomies")
        .withIndex("by_env_taxonomyId", (q) => q.eq("environmentId", environmentId))
        .take(budget);
      for (const row of taxonomies) await ctx.db.delete(row._id);
      budget -= taxonomies.length;
    }
    if (budget > 0) {
      const terms = await ctx.db
        .query("taxonomyTerms")
        .withIndex("by_env_termId", (q) => q.eq("environmentId", environmentId))
        .take(budget);
      for (const row of terms) await ctx.db.delete(row._id);
      budget -= terms.length;
    }
    if (budget > 0) {
      const changesets = await ctx.db
        .query("schemaChangesets")
        .withIndex("by_env_status", (q) => q.eq("environmentId", environmentId))
        .take(budget);
      for (const row of changesets) await ctx.db.delete(row._id);
      budget -= changesets.length;
    }
    if (budget > 0) {
      // Documents left behind by a deleted entry; deleting one also drops its reference rows,
      // which have no environment index of their own.
      const docs = await ctx.db
        .query("entryDocuments")
        .withIndex("by_list", (q) => q.eq("environmentId", environmentId))
        .take(budget);
      for (const doc of docs) await deleteDocument(ctx, doc);
      budget -= docs.length;
    }
    if (budget > 0) {
      const indexRows = await ctx.db
        .query("fieldIndex")
        .withIndex("by_value", (q) => q.eq("environmentId", environmentId))
        .take(budget);
      for (const row of indexRows) await ctx.db.delete(row._id);
      budget -= indexRows.length;
    }
    if (budget > 0) {
      const previewUrls = await ctx.db
        .query("previewUrls")
        .withIndex("by_env_model", (q) => q.eq("environmentId", environmentId))
        .take(budget);
      for (const row of previewUrls) await ctx.db.delete(row._id);
      budget -= previewUrls.length;
    }
    if (budget > 0) {
      // Remote sources (docs/REMOTE-CONTENT.md); their cache and debug log go in batches.
      const sources = await ctx.db
        .query("remoteSources")
        .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
        .take(Math.min(budget, 10));
      for (const row of sources) {
        await ctx.db.delete(row._id);
        await ctx.scheduler.runAfter(0, internal.remoteSources.purgeSource, {
          sourceRowId: row._id,
        });
      }
      budget -= sources.length;
    }
    if (budget > 0) {
      const presets = await ctx.db
        .query("componentPresets")
        .withIndex("by_env_component", (q) => q.eq("environmentId", environmentId))
        .take(budget);
      for (const row of presets) await ctx.db.delete(row._id);
      budget -= presets.length;
    }
    if (budget > 0) {
      const views = await ctx.db
        .query("contentViews")
        .withIndex("by_env_model", (q) => q.eq("environmentId", environmentId))
        .take(budget);
      for (const row of views) await ctx.db.delete(row._id);
      budget -= views.length;
    }
    if (budget > 0) {
      const mappings = await ctx.db
        .query("importMappings")
        .withIndex("by_source", (q) => q.eq("environmentId", environmentId))
        .take(budget);
      for (const row of mappings) await ctx.db.delete(row._id);
      budget -= mappings.length;
    }
    if (budget > 0) {
      // Asset folders, tag links and saved searches (lib/assetLibrary.ts).
      budget -= await purgeAssetLibraryRows(ctx, environmentId, budget);
    }
    if (budget > 0) {
      // Files are deleted with their assets; a smaller share keeps the run within its limits.
      const limit = Math.min(budget, 100);
      const assets = await ctx.db
        .query("assets")
        .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
        .take(limit);
      for (const asset of assets) await ctx.db.delete(asset._id);
      // Files they replaced too (docs/ASSETS.md).
      await deleteAssetFiles(ctx, assets);
      // A full batch may leave more behind: run again before deleting the environment.
      budget = assets.length === limit ? 0 : budget - assets.length;
    }
    if (budget > 0) {
      const access = await ctx.db
        .query("publicAccess")
        .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
        .first();
      if (access) {
        await ctx.db.delete(access._id);
        budget -= 1;
      }
    }
    if (budget > 0) {
      // Each webhook's deliveries are deleted by a job of their own.
      const webhooks = await ctx.db
        .query("webhooks")
        .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
        .take(budget);
      for (const webhook of webhooks) {
        await ctx.db.delete(webhook._id);
        await ctx.scheduler.runAfter(0, internal.webhooks.purgeDeliveries, {
          webhookId: webhook._id,
        });
      }
      budget -= webhooks.length;
    }
    // Settings, publishing and workflow rows of the environment (ENV-01 environment deletion).
    if (budget > 0) {
      const glossaries = await ctx.db
        .query("glossaries")
        .withIndex("by_environment", (q) => q.eq("environmentId", environmentId))
        .take(budget);
      const kits = await ctx.db
        .query("brandKits")
        .withIndex("by_environment", (q) => q.eq("environmentId", environmentId))
        .take(budget);
      const workflows = await ctx.db
        .query("workflows")
        .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
        .take(budget);
      for (const row of [...glossaries, ...kits, ...workflows]) await ctx.db.delete(row._id);
      budget -= glossaries.length + kits.length + workflows.length;
    }
    if (budget > 0) {
      const freezes = await ctx.db
        .query("contentFreezes")
        .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
        .take(Math.min(budget, 100));
      for (const freeze of freezes) {
        const overrides = await ctx.db
          .query("freezeOverrides")
          .withIndex("by_freeze_user", (q) => q.eq("freezeId", freeze._id))
          .take(100);
        for (const override of overrides) await ctx.db.delete(override._id);
        await ctx.db.delete(freeze._id);
      }
      budget -= freezes.length;
    }
    if (budget > 0) {
      const schedules = await ctx.db
        .query("scheduledActions")
        .withIndex("by_env_runAt", (q) => q.eq("environmentId", environmentId))
        .take(Math.min(budget, 100));
      const releases = await ctx.db
        .query("releases")
        .withIndex("by_env_runAt", (q) => q.eq("environmentId", environmentId))
        .take(Math.min(budget, 20));
      // A pending run must not start against the deleted environment.
      for (const row of [...schedules, ...releases]) {
        const job = row.jobId ? await ctx.db.system.get(row.jobId) : null;
        if (job && job.state.kind === "pending") await ctx.scheduler.cancel(job._id);
      }
      for (const release of releases) {
        const items = await ctx.db
          .query("releaseItems")
          .withIndex("by_release", (q) => q.eq("releaseId", release._id))
          .take(1000);
        for (const item of items) await ctx.db.delete(item._id);
      }
      for (const row of [...schedules, ...releases]) await ctx.db.delete(row._id);
      budget -= schedules.length + releases.length;
    }
    if (budget > 0) {
      const clones = [
        ...(await ctx.db
          .query("environmentClones")
          .withIndex("by_target", (q) => q.eq("targetEnvironmentId", environmentId))
          .take(budget)),
        ...(await ctx.db
          .query("environmentClones")
          .withIndex("by_source", (q) => q.eq("sourceEnvironmentId", environmentId))
          .take(budget)),
      ];
      for (const row of clones) await ctx.db.delete(row._id);
      // Aliases never point at a deleted environment, but may still roll back to it.
      const aliases = await ctx.db
        .query("environmentAliases")
        .withIndex("by_previous", (q) => q.eq("previousEnvironmentId", environmentId))
        .take(budget);
      for (const alias of aliases) {
        await ctx.db.patch(alias._id, { previousEnvironmentId: undefined });
      }
      budget -= clones.length + aliases.length;
    }
    if (budget > 0) {
      // The change feed and persisted queries (lib/apiExtrasSchema.ts).
      const changes = await ctx.db
        .query("contentChanges")
        .withIndex("by_env_sequence", (q) => q.eq("environmentId", environmentId))
        .take(budget);
      const feeds = await ctx.db
        .query("changeFeeds")
        .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
        .take(budget);
      const queries = await ctx.db
        .query("persistedQueries")
        .withIndex("by_env_hash", (q) => q.eq("environmentId", environmentId))
        .take(budget);
      const lockdowns = await ctx.db
        .query("persistedQueryLockdowns")
        .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
        .take(budget);
      for (const row of [...changes, ...feeds, ...queries, ...lockdowns]) {
        await ctx.db.delete(row._id);
      }
      budget -= changes.length + feeds.length + queries.length + lockdowns.length;
    }

    if (budget <= 0) {
      await ctx.scheduler.runAfter(0, internal.maintenance.purgeEnvironment, { environmentId });
    } else if (await ctx.db.get(environmentId)) {
      await ctx.db.delete(environmentId);
    }
    return null;
  },
});

/** Deletes a deleted project's audit log in batches. */
export const purgeAuditLog = internalMutation({
  args: { projectId: v.id("projects") },
  returns: v.null(),
  handler: async (ctx, { projectId }) => {
    const rows = await ctx.db
      .query("auditLog")
      .withIndex("by_project", (q) => q.eq("projectId", projectId))
      .take(DOCUMENT_BATCH);
    for (const row of rows) await ctx.db.delete(row._id);
    if (rows.length === DOCUMENT_BATCH) {
      await ctx.scheduler.runAfter(0, internal.maintenance.purgeAuditLog, { projectId });
    }
    return null;
  },
});

/** An app's token with only the permissions its installation's scopes give; others as they are. */
async function withinScopes(ctx: MutationCtx, token: Doc<"apiTokens">): Promise<Doc<"apiTokens">> {
  const app = token.appInstallationId ? await ctx.db.get(token.appInstallationId) : null;
  if (!app) return token;
  const allowed = tokenPermissions(app.scopes);
  const permissions = token.permissions.filter((held) => allowed.some((own) => own === held));
  if (permissions.length === token.permissions.length) return token;
  await ctx.db.patch(token._id, { permissions });
  return { ...token, permissions };
}

/** Runs after every upgrade; ends at once when there's nothing left to do. */
const EVERY_UPGRADE = { privateFiles: internal.assetMigration.retirePrivate };
/** Run once per deployment, over data that versions without the rule wrote. */
const FIRST_UPGRADE = {
  tokenStages: internal.maintenance.limitTokenStages,
  tokenPermissions: internal.roles.trimFollowingTokens,
  assetUsage: internal.assetUsages.backfill,
  ssoSessions: internal.sso.endOtherSessions,
  ssoAccounts: internal.sso.forgetOldAccounts,
  downloadHeaders: internal.assetMigration.downloadHeaders,
};

/**
 * Brings data that earlier versions wrote in line with this one (docs/SELF-HOSTING.md): a daily
 * cron, or `npx convex run maintenance:upgrade` to do it right away. Returns the jobs it started.
 */
export const upgrade = internalMutation({
  args: {},
  returns: v.array(v.string()),
  handler: async (ctx): Promise<string[]> => {
    const started: string[] = [];
    for (const [name, job] of Object.entries(FIRST_UPGRADE)) {
      const done = await ctx.db
        .query("upgradeJobs")
        .withIndex("by_name", (q) => q.eq("name", name))
        .unique();
      if (done) continue;
      await ctx.scheduler.runAfter(0, job, {});
      await ctx.db.insert("upgradeJobs", { name, startedAt: Date.now() });
      started.push(name);
    }
    for (const [name, job] of Object.entries(EVERY_UPGRADE)) {
      await ctx.scheduler.runAfter(0, job, {});
      started.push(name);
    }
    return started;
  },
});

/**
 * Brings API tokens in line with the rules new ones are made by (docs/PUBLISHING.md). An app's
 * tokens keep only the permissions its scopes give. Tokens without a publish-stage limit get the
 * limit their creator has now, so this runs once per deployment (`upgrade`). Tokens that have a
 * limit, and those whose creator is gone, stay as they are; MCP connections follow their person
 * anyway. A token's own tokens are newer than it, so they're reached once it has its limit.
 */
export const limitTokenStages = internalMutation({
  args: { cursor: v.optional(cursorV) },
  returns: v.null(),
  handler: async (ctx, { cursor }) => {
    const page = await ctx.db
      .query("apiTokens")
      .paginate({ cursor: cursor ?? null, numItems: TOKEN_BATCH });
    for (const row of page.page) {
      const token = await withinScopes(ctx, row);
      if (token.publishStages || token.oauth) continue;
      if (!token.permissions.includes("content:publish")) continue;
      const { projectId, createdBy } = token;
      const parentId = createdBy.startsWith(TOKEN_ACTOR)
        ? ctx.db.normalizeId("apiTokens", createdBy.slice(TOKEN_ACTOR.length))
        : null;
      const creator = parentId
        ? await ctx.db.get(parentId)
        : await permissionsOf(ctx, projectId, createdBy);
      if (!creator) continue;
      const publishStages = await publishLimitOf(ctx, projectId, createdBy);
      if (publishStages) await ctx.db.patch(token._id, { publishStages });
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.maintenance.limitTokenStages, {
        cursor: page.continueCursor,
      });
    }
    return null;
  },
});
