import {
  isSharedComponentField,
  MAX_HIERARCHY_DEPTH,
  mergeLocalized,
  type SchemaSnapshot,
  splitLocalized,
  toApi,
  toStored,
} from "@zelto/core";
import { collectLinks, mapLinks } from "@zelto/importers";
import type { WithoutSystemFields } from "convex/server";
import { internal } from "../_generated/api";
import type { Doc, Id, TableNames } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { setAssetTags } from "./assetLibrary";
import { audit } from "./audit";
import { assertUnrestricted } from "./contentRules";
import { loadValidators } from "./customValidators";
import { NEUTRAL_LOCALE, writeDocument } from "./entryStore";
import { assertNameFree } from "./environments";
import { fail } from "./errors";
import { loadSnapshot } from "./snapshot";
import { copyEntryVariants, segmentIdMap } from "./variantStore";

/**
 * Environment clones (ENV-01; docs/ENVIRONMENTS.md). `startClone` makes the new environment
 * with the source's schema and settings in one transaction. Content follows in batches
 * (convex/environmentClones.ts `step`): assets (sharing the source's files), then every entry
 * row, then each entry's documents in every stage (and, optionally, its versions) with
 * references, embeds and asset links pointing at the clone's own entries and assets. What each
 * source id became is kept in `importMappings` (source `clone:<cloneId>`), so every batch is
 * idempotent and a failed clone resumes where it stopped. Entries in the trash aren't copied.
 *
 * Taxonomies and their terms are copied with the schema, keeping their stable ids like models
 * and fields do: term ids are scoped by environment, so the clone's entries, `@` index rows and
 * fields' subtrees (`rootTermId`) point at the clone's own terms without rewriting. Hierarchies
 * keep each entry's position; parents are set to the clone's entries in the documents phase.
 */

/** Rows per batch: assets and entry rows are cheap; documents carry index and reference rows. */
const ASSET_BATCH = 100;
const ENTRY_BATCH = 100;
const DOCUMENT_BATCH = 20;
/** Settings tables are small; more rows than this aren't copied. */
const SETTINGS_LIMIT = 500;
/** Terms are copied in the clone's first transaction; more than this can't be. */
const MAX_CLONE_TERMS = 8000;

type Mapped = "entry" | "asset";

/** What a clone's source ids became; `load` an id before `get` reads it. */
interface CloneMappings {
  load(kind: Mapped, id: string): Promise<string | null>;
  /** Only after `load`: undefined drops the link. */
  get(kind: Mapped, id: string): string | undefined;
  save(kind: Mapped, sourceId: string, targetId: string): Promise<void>;
}

/** Inserts copies of `rows` into the target environment (and project, for project clones). */
async function insertCopies<T extends TableNames>(
  ctx: MutationCtx,
  table: T,
  rows: Doc<T>[],
  environmentId: Id<"environments">,
  projectId: Id<"projects">,
): Promise<void> {
  for (const { _id, _creationTime, ...row } of rows) {
    // A row of `table` with another environment is still a row of `table`.
    const copy = {
      ...row,
      environmentId,
      ...("projectId" in row ? { projectId } : {}),
    } as unknown as WithoutSystemFields<Doc<T>>;
    await ctx.db.insert(table, copy);
  }
}

export interface CloneOptions {
  source: Doc<"environments">;
  apiId: string;
  displayName: string;
  includeContent: boolean;
  includeVersions: boolean;
  includeFreezes: boolean;
  userId: string;
  /** Project clones (convex/projectClones.ts): the new project; absent: the source's own. */
  targetProjectId?: Id<"projects">;
  /** Project clones: whether it's the new project's primary environment. */
  isPrimary?: boolean;
}

/**
 * Creates the environment `apiId` as a copy of `source`'s schema and settings (locales, stages,
 * glossary, brand kit, public access, workflows, preview URLs, shared views and optionally
 * content freezes), and starts copying its content when `includeContent`. Content rules name
 * environments, and don't follow content into a copy, so a role they limit can't make one.
 */
export async function startClone(
  ctx: MutationCtx,
  options: CloneOptions,
): Promise<{ environmentId: Id<"environments">; cloneId: Id<"environmentClones"> }> {
  const { source, userId } = options;
  await assertUnrestricted(ctx, source.projectId, userId, "copy an environment");
  const projectId = options.targetProjectId ?? source.projectId;
  await assertNameFree(ctx, projectId, options.apiId);
  const displayName = options.displayName.trim() || options.apiId;
  if (displayName.length > 64) fail("VALIDATION_FAILED", "Names can be up to 64 characters");

  const environmentId = await ctx.db.insert("environments", {
    projectId,
    apiId: options.apiId,
    displayName,
    isPrimary: options.isPrimary ?? false,
    schemaVersion: source.schemaVersion,
    defaultLocale: source.defaultLocale,
    locales: source.locales,
    stages: source.stages,
  });

  const [models, enumerations] = await Promise.all([
    ctx.db
      .query("models")
      .withIndex("by_env_modelId", (q) => q.eq("environmentId", source._id))
      .take(SETTINGS_LIMIT),
    ctx.db
      .query("enumerations")
      .withIndex("by_env_enumId", (q) => q.eq("environmentId", source._id))
      .take(SETTINGS_LIMIT),
  ]);
  await insertCopies(ctx, "models", models, environmentId, projectId);
  await insertCopies(ctx, "enumerations", enumerations, environmentId, projectId);
  const [taxonomies, terms] = await Promise.all([
    ctx.db
      .query("taxonomies")
      .withIndex("by_env_taxonomyId", (q) => q.eq("environmentId", source._id))
      .take(SETTINGS_LIMIT),
    ctx.db
      .query("taxonomyTerms")
      .withIndex("by_env_termId", (q) => q.eq("environmentId", source._id))
      .take(MAX_CLONE_TERMS + 1),
  ]);
  if (terms.length > MAX_CLONE_TERMS) {
    fail(
      "VALIDATION_FAILED",
      `This environment has more than ${MAX_CLONE_TERMS} taxonomy terms, more than a clone copies`,
    );
  }
  await insertCopies(ctx, "taxonomies", taxonomies, environmentId, projectId);
  await insertCopies(ctx, "taxonomyTerms", terms, environmentId, projectId);
  // Custom validators: the copied fields name them (lib/customValidators.ts).
  const validators = await loadValidators(ctx, source._id);
  await insertCopies(ctx, "customValidators", validators, environmentId, projectId);
  const [glossaries, brandKits, publicAccess, workflows, previewUrls, views, freezes] =
    await Promise.all([
      ctx.db
        .query("glossaries")
        .withIndex("by_environment", (q) => q.eq("environmentId", source._id))
        .take(1),
      ctx.db
        .query("brandKits")
        .withIndex("by_environment", (q) => q.eq("environmentId", source._id))
        .take(1),
      ctx.db
        .query("publicAccess")
        .withIndex("by_env", (q) => q.eq("environmentId", source._id))
        .take(1),
      ctx.db
        .query("workflows")
        .withIndex("by_env", (q) => q.eq("environmentId", source._id))
        .take(SETTINGS_LIMIT),
      ctx.db
        .query("previewUrls")
        .withIndex("by_env_model", (q) => q.eq("environmentId", source._id))
        .take(SETTINGS_LIMIT),
      ctx.db
        .query("contentViews")
        .withIndex("by_env_model", (q) => q.eq("environmentId", source._id))
        .take(SETTINGS_LIMIT),
      options.includeFreezes
        ? ctx.db
            .query("contentFreezes")
            .withIndex("by_env", (q) => q.eq("environmentId", source._id))
            .take(SETTINGS_LIMIT)
        : Promise.resolve([]),
    ]);
  await insertCopies(ctx, "glossaries", glossaries, environmentId, projectId);
  await insertCopies(ctx, "brandKits", brandKits, environmentId, projectId);
  await insertCopies(ctx, "publicAccess", publicAccess, environmentId, projectId);
  await insertCopies(ctx, "workflows", workflows, environmentId, projectId);
  await insertCopies(ctx, "previewUrls", previewUrls, environmentId, projectId);
  // Personal views stay with their owner's environment; shared ones are part of the setup.
  await insertCopies(
    ctx,
    "contentViews",
    views.filter((view) => view.shared),
    environmentId,
    projectId,
  );
  await insertCopies(ctx, "contentFreezes", freezes, environmentId, projectId);
  // Remote sources keep their stable ids, so the cloned fields read them; their secrets are
  // sealed per source id and copy as they are (docs/REMOTE-CONTENT.md). Caches stay behind.
  const remoteSources = await ctx.db
    .query("remoteSources")
    .withIndex("by_env", (q) => q.eq("environmentId", source._id))
    .take(SETTINGS_LIMIT);
  await insertCopies(
    ctx,
    "remoteSources",
    remoteSources.map(({ accessToken: _token, ...row }) => row),
    environmentId,
    projectId,
  );
  // Variants (docs/VARIANTS.md): segments and the variant limit are setup; variants follow
  // their entries in the documents phase, with segment ids matched by apiId.
  const [segments, variantSettings] = await Promise.all([
    ctx.db
      .query("segments")
      .withIndex("by_env_apiId", (q) => q.eq("environmentId", source._id))
      .take(SETTINGS_LIMIT),
    ctx.db
      .query("variantSettings")
      .withIndex("by_env", (q) => q.eq("environmentId", source._id))
      .take(1),
  ]);
  await insertCopies(ctx, "segments", segments, environmentId, projectId);
  await insertCopies(ctx, "variantSettings", variantSettings, environmentId, projectId);

  const now = Date.now();
  const cloneId = await ctx.db.insert("environmentClones", {
    projectId,
    sourceEnvironmentId: source._id,
    targetEnvironmentId: environmentId,
    includeContent: options.includeContent,
    includeVersions: options.includeContent && options.includeVersions,
    status: options.includeContent ? "running" : "done",
    phase: options.includeContent ? "assets" : "done",
    cursor: null,
    copied: { assets: 0, entries: 0, documents: 0, versions: 0 },
    createdBy: userId,
    updatedAt: now,
    ...(options.includeContent ? {} : { finishedAt: now }),
  });
  if (options.includeContent) {
    await ctx.scheduler.runAfter(0, internal.environmentClones.step, { cloneId });
  }
  await audit(ctx, {
    projectId,
    environmentId,
    actorId: userId,
    action: "environment.clone",
    targetType: "environment",
    targetId: environmentId,
    details: {
      apiId: options.apiId,
      from: source.apiId,
      ...(projectId !== source.projectId ? { fromProject: source.projectId } : {}),
      content: options.includeContent,
      versions: options.includeContent && options.includeVersions,
    },
  });
  return { environmentId, cloneId };
}

/** What a source id became in the clone, cached for one batch. */
function mappings(ctx: MutationCtx, clone: Doc<"environmentClones">): CloneMappings {
  const source = `clone:${clone._id}`;
  const cache = new Map<string, string | null>();
  const key = (kind: Mapped, id: string) => `${kind}:${id}`;
  return {
    async load(kind: Mapped, id: string): Promise<string | null> {
      const cached = cache.get(key(kind, id));
      if (cached !== undefined) return cached;
      const row = await ctx.db
        .query("importMappings")
        .withIndex("by_source", (q) =>
          q
            .eq("environmentId", clone.targetEnvironmentId)
            .eq("source", source)
            .eq("kind", kind)
            .eq("sourceId", id),
        )
        .unique();
      cache.set(key(kind, id), row?.targetId ?? null);
      return row?.targetId ?? null;
    },
    /** Only after `load`: undefined drops the link. */
    get(kind: Mapped, id: string): string | undefined {
      return cache.get(key(kind, id)) ?? undefined;
    },
    async save(kind: Mapped, sourceId: string, targetId: string): Promise<void> {
      await ctx.db.insert("importMappings", {
        environmentId: clone.targetEnvironmentId,
        source,
        kind,
        sourceId,
        targetId,
      });
      cache.set(key(kind, sourceId), targetId);
    },
  };
}

/** Stored data with its links mapped to the clone's entries and assets (loaded beforehand). */
async function mapStored(
  snapshot: SchemaSnapshot,
  modelId: string,
  data: Doc<"entryDocuments">["data"],
  map: CloneMappings,
): Promise<Doc<"entryDocuments">["data"]> {
  const model = snapshot.models.find((candidate) => candidate.id === modelId);
  if (!model) return data;
  const api = toApi(model, snapshot, data);
  const links = collectLinks(model, snapshot, api);
  for (const id of links.entries) await map.load("entry", id);
  for (const id of links.assets) await map.load("asset", id);
  if (links.entries.length === 0 && links.assets.length === 0) return data;
  const mapped = mapLinks(model, snapshot, api, {
    entry: (id) => map.get("entry", id),
    asset: (id) => map.get("asset", id),
  });
  return toStored(model, snapshot, mapped);
}

export type ClonePatch = Partial<
  Pick<Doc<"environmentClones">, "phase" | "cursor" | "copied" | "status" | "finishedAt">
>;

/** Copies one batch of the clone's current phase; returns how the clone moves on. */
export async function cloneBatch(
  ctx: MutationCtx,
  clone: Doc<"environmentClones">,
): Promise<ClonePatch> {
  const map = mappings(ctx, clone);
  const copied = { ...clone.copied };
  const target = clone.targetEnvironmentId;

  if (clone.phase === "assets") {
    const page = await ctx.db
      .query("assets")
      .withIndex("by_env", (q) => q.eq("environmentId", clone.sourceEnvironmentId))
      .paginate({ cursor: clone.cursor, numItems: ASSET_BATCH });
    // Assets: folders aren't cloned and replaced files stay with the source; tags get their
    // links here (lib/assetLibrary.ts, docs/ASSETS.md).
    for (const {
      _id,
      _creationTime,
      folderId: _folder,
      previousFiles: _previous,
      ...asset
    } of page.page) {
      if (await map.load("asset", _id)) continue;
      const assetId = await ctx.db.insert("assets", {
        ...asset,
        projectId: clone.projectId,
        environmentId: target,
      });
      const created = asset.tags?.length ? await ctx.db.get(assetId) : null;
      if (created) await setAssetTags(ctx, created, asset.tags ?? []);
      // A copy of an image still being checked for a location gets its own check.
      if (asset.locationCheck === "pending") {
        await ctx.scheduler.runAfter(0, internal.assets.analyze, { assetId });
      }
      // So does a file still waiting for a new address.
      if (asset.retiring) {
        await ctx.scheduler.runAfter(0, internal.assetMigration.relocate, { assetId });
      }
      await map.save("asset", _id, assetId);
      copied.assets += 1;
    }
    return page.isDone
      ? { phase: "entries", cursor: null, copied }
      : { cursor: page.continueCursor, copied };
  }

  if (clone.phase === "entries") {
    const page = await ctx.db
      .query("entries")
      .withIndex("by_env_model", (q) => q.eq("environmentId", clone.sourceEnvironmentId))
      .paginate({ cursor: clone.cursor, numItems: ENTRY_BATCH });
    for (const entry of page.page) {
      if (entry.deletedAt !== undefined || (await map.load("entry", entry._id))) continue;
      const entryId = await ctx.db.insert("entries", {
        projectId: clone.projectId,
        environmentId: target,
        modelId: entry.modelId,
        createdBy: entry.createdBy,
        updatedBy: entry.updatedBy,
        updatedAt: entry.updatedAt,
        revision: entry.revision,
        ...(entry.firstPublishedAt !== undefined
          ? { firstPublishedAt: entry.firstPublishedAt }
          : {}),
        ...(entry.workflowStepId !== undefined ? { workflowStepId: entry.workflowStepId } : {}),
        // Hierarchies: the parent follows in the documents phase, once every entry is mapped.
        ...(entry.position !== undefined ? { position: entry.position } : {}),
      });
      await map.save("entry", entry._id, entryId);
      // Per-locale workflows: the entry's step in each locale (lib/workflows.ts).
      const localeSteps = await ctx.db
        .query("entryLocaleSteps")
        .withIndex("by_entry_locale", (q) => q.eq("entryId", entry._id))
        .collect();
      for (const { locale, stepId } of localeSteps) {
        await ctx.db.insert("entryLocaleSteps", {
          projectId: clone.projectId,
          environmentId: target,
          entryId,
          locale,
          stepId,
        });
      }
      copied.entries += 1;
    }
    return page.isDone
      ? { phase: "documents", cursor: null, copied }
      : { cursor: page.continueCursor, copied };
  }

  if (clone.phase === "documents") {
    const snapshot = await loadSnapshot(ctx, target);
    const segments = await segmentIdMap(ctx, clone.sourceEnvironmentId, target);
    const page = await ctx.db
      .query("entries")
      .withIndex("by_env_model", (q) => q.eq("environmentId", clone.sourceEnvironmentId))
      .paginate({ cursor: clone.cursor, numItems: DOCUMENT_BATCH });
    for (const source of page.page) {
      const targetId = source.deletedAt === undefined ? await map.load("entry", source._id) : null;
      const entry = targetId ? await ctx.db.get(targetId as Id<"entries">) : null;
      if (!entry) continue;
      const model = snapshot.models.find((candidate) => candidate.id === entry.modelId);
      if (!model) continue;
      // Hierarchies: the entry and its ancestors get their parents before documents are
      // written, so their index rows see the whole chain.
      let current: Doc<"entries"> | null = source;
      for (let depth = 0; current?.parentId !== undefined && depth < MAX_HIERARCHY_DEPTH; depth++) {
        const copyId = await map.load("entry", current._id);
        const parentCopyId = await map.load("entry", current.parentId);
        const copy = copyId ? await ctx.db.get(copyId as Id<"entries">) : null;
        // A copy with a parent was linked with its whole chain already.
        if (!copy || !parentCopyId || copy.parentId !== undefined) break;
        await ctx.db.patch(copy._id, { parentId: parentCopyId as Id<"entries"> });
        current = await ctx.db.get(current.parentId);
      }
      const docs = await ctx.db
        .query("entryDocuments")
        .withIndex("by_entry_stage_locale", (q) => q.eq("entryId", source._id))
        .collect();
      for (const doc of docs) {
        // A locale document's overlays have their links mapped in entry shape, read against
        // the stage's structure (docs/LOCALIZATION.md).
        const neutral = docs.find(
          (other) => other.stage === doc.stage && other.locale === NEUTRAL_LOCALE,
        );
        const data =
          doc.locale === NEUTRAL_LOCALE || !neutral || !model.fields.some(isSharedComponentField)
            ? await mapStored(snapshot, entry.modelId, doc.data, map)
            : splitLocalized(
                model,
                snapshot,
                await mapStored(
                  snapshot,
                  entry.modelId,
                  mergeLocalized(model, snapshot, neutral.data, [
                    { locale: doc.locale, data: doc.data },
                  ]),
                  map,
                ),
              ).localized;
        await writeDocument(ctx, {
          entry,
          stage: doc.stage,
          locale: doc.locale,
          data,
          model,
          snapshot,
          userId: doc.updatedBy,
          now: doc.updatedAt,
          ...(doc.publishedAt !== undefined ? { publishedAt: doc.publishedAt } : {}),
          // Slug templates: cloned slugs keep following their template (lib/slugTemplates.ts).
          ...(doc.slugOutputs !== undefined ? { slugOutputs: doc.slugOutputs } : {}),
        });
        copied.documents += 1;
      }
      if (clone.includeVersions) {
        const [versions, existing] = await Promise.all([
          ctx.db
            .query("entryVersions")
            .withIndex("by_entry_revision", (q) => q.eq("entryId", source._id))
            .collect(),
          ctx.db
            .query("entryVersions")
            .withIndex("by_entry_revision", (q) => q.eq("entryId", entry._id))
            .collect(),
        ]);
        const have = new Set(existing.map((row) => `${row.revision}/${row.stage}/${row.locale}`));
        for (const version of versions) {
          if (have.has(`${version.revision}/${version.stage}/${version.locale}`)) continue;
          await ctx.db.insert("entryVersions", {
            projectId: clone.projectId,
            environmentId: target,
            entryId: entry._id,
            revision: version.revision,
            stage: version.stage,
            locale: version.locale,
            data: await mapStored(snapshot, entry.modelId, version.data, map),
            createdBy: version.createdBy,
          });
          copied.versions += 1;
        }
      }
      const variantCopies = await copyEntryVariants(ctx, {
        sourceEntryId: source._id,
        target: entry,
        model,
        segments,
        mapData: (data) => mapStored(snapshot, entry.modelId, data, map),
        includeVersions: clone.includeVersions,
      });
      copied.documents += variantCopies.documents;
      copied.versions += variantCopies.versions;
    }
    if (!page.isDone) return { cursor: page.continueCursor, copied };

    // Block presets come last: their images and links point at the clone's assets and entries.
    const presets = await ctx.db
      .query("componentPresets")
      .withIndex("by_env_component", (q) => q.eq("environmentId", clone.sourceEnvironmentId))
      .take(SETTINGS_LIMIT);
    const existing = await ctx.db
      .query("componentPresets")
      .withIndex("by_env_component", (q) => q.eq("environmentId", target))
      .take(SETTINGS_LIMIT);
    for (const { _id, _creationTime, imageAssetId, ...preset } of presets) {
      if (
        existing.some((row) => row.componentId === preset.componentId && row.name === preset.name)
      )
        continue;
      const image = imageAssetId ? await map.load("asset", imageAssetId) : null;
      await ctx.db.insert("componentPresets", {
        ...preset,
        projectId: clone.projectId,
        environmentId: target,
        data: await mapStored(snapshot, preset.componentId, preset.data, map),
        ...(image ? { imageAssetId: image as Id<"assets"> } : {}),
      });
    }
    return { phase: "done", cursor: null, copied, status: "done", finishedAt: Date.now() };
  }
  return { status: "done", finishedAt: Date.now() };
}
