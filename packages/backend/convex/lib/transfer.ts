import {
  API_ID_PATTERN,
  assetKind,
  MAX_VARIANTS_LIMIT,
  type ModelDef,
  mergeLocalized,
  newId,
  type SchemaSnapshot,
  toApi,
  variantFields,
  variantModel,
} from "@zelto/core";
import {
  type BundleAsset,
  type BundleEntry,
  type BundleEnvironment,
  type BundleSegment,
  type BundleTerm,
  type BundleVariant,
  bundleLocaleDocument,
  bundleLocaleView,
  collectLinks,
  type DocumentData,
  mapLinks,
  withBundleItemIds,
} from "@zelto/importers";
import { ConvexError, v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { sha256Hex } from "./assetLibrary";
import {
  defaultBackend,
  fileRefOf,
  requirePrivateBucket,
  requireUnusedFile,
  sameRef,
} from "./assetStorage";
import { keepsLocation } from "./assetStorageSettings";
import { type AssetVisibility, assetVisibilityV } from "./assetsSchema";
import { assetFileUrl, ensureSigningKey } from "./assetUrls";
import { audit } from "./audit";
import type { ContentGuard } from "./contentRules";
import { NEUTRAL_LOCALE } from "./entryStore";
import { createEntry, DRAFT, publishEntry, updateDraft } from "./entryWrites";
import { fail } from "./errors";
import { assertCanMove, placeEntry } from "./hierarchy";
import { loadSnapshot } from "./snapshot";
import { getTerm } from "./taxonomies";
import { allVariantDocs, entryVariants, mergeVariantDocs } from "./variantStore";
import {
  createVariant,
  publishVariant,
  segmentsById,
  updateVariantDraft,
  variantReader,
} from "./variants";
import { emitWebhookEvent } from "./webhooks";

/**
 * Export and import of environments as Zelto bundles (see `@zelto/importers` and
 * docs/IMPORT-EXPORT.md). Export reads an environment page by page in the bundle's shapes.
 * Import goes through the same paths as every other write: the schema through a changeset (the
 * CLI applies it with the management API), entries through `entryWrites`, assets deduplicated by
 * SHA-256 like uploads. Entries come in two passes, because they link to each other: `create`
 * makes every entry's draft without its links, `link` sets references and embeds to the entries
 * the first pass made and publishes what was published. Taxonomy terms come before entries
 * (`importTerms`), so entries' tags point at them from the first pass; an entry's place in a
 * hierarchy is set in the link pass, once its parent exists. `importMappings` remembers what
 * each source id became, so an interrupted import resumes where it stopped.
 */

/** Entries per export page and import batch, well inside a transaction's limits. */
export const MAX_EXPORT_PAGE = 100;
export const MAX_IMPORT_BATCH = 50;

export const importAssetV = v.object({
  id: v.string(),
  fileName: v.string(),
  alt: v.optional(v.record(v.string(), v.string())),
  title: v.optional(v.record(v.string(), v.string())),
  focalPoint: v.optional(v.object({ x: v.number(), y: v.number() })),
  /** Who may fetch the file; anyone without. */
  visibility: v.optional(assetVisibilityV),
});

export const bundleSegmentV = v.object({
  apiId: v.string(),
  name: v.string(),
  description: v.optional(v.string()),
});

export const environmentSettingsV = v.object({
  defaultLocale: v.string(),
  locales: v.array(
    v.object({ code: v.string(), displayName: v.string(), fallbacks: v.array(v.string()) }),
  ),
  stages: v.array(
    v.object({ apiId: v.string(), displayName: v.string(), color: v.optional(v.string()) }),
  ),
  /** Bundle version 3: segments and the variant limit (docs/VARIANTS.md). */
  segments: v.optional(v.array(bundleSegmentV)),
  maxVariantsPerEntry: v.optional(v.number()),
});

/** The environment as a bundle's `environment.json`, with its segments and variant limit. */
export async function bundleEnvironment(
  ctx: QueryCtx,
  environment: Doc<"environments">,
): Promise<BundleEnvironment> {
  const [segments, settings] = await Promise.all([
    ctx.db
      .query("segments")
      .withIndex("by_env_apiId", (q) => q.eq("environmentId", environment._id))
      .collect(),
    ctx.db
      .query("variantSettings")
      .withIndex("by_env", (q) => q.eq("environmentId", environment._id))
      .unique(),
  ]);
  return {
    defaultLocale: environment.defaultLocale,
    locales: environment.locales.map(({ code, displayName, fallbacks }) => ({
      code,
      displayName,
      fallbacks,
    })),
    stages: environment.stages.map(({ apiId, displayName, color }) => ({
      apiId,
      displayName,
      color,
    })),
    ...(segments.length > 0
      ? {
          segments: segments.map(({ apiId, name, description }) => ({
            apiId,
            name,
            ...(description ? { description } : {}),
          })),
        }
      : {}),
    ...(settings ? { maxVariantsPerEntry: settings.maxVariantsPerEntry } : {}),
  };
}

/** One page of the environment's entries, with their documents in `stages`, by apiId. */
export async function exportEntries(
  ctx: QueryCtx,
  args: {
    environment: Doc<"environments">;
    stages: readonly string[];
    /** The exporter's content permissions (lib/contentRules.ts). */
    guard: ContentGuard;
    cursor: string | null;
    numItems: number;
  },
): Promise<{ entries: BundleEntry[]; continueCursor: string; isDone: boolean }> {
  const { environment, stages, guard } = args;
  const snapshot = await loadSnapshot(ctx, environment._id);
  const page = await ctx.db
    .query("entries")
    .withIndex("by_env_model", (q) => q.eq("environmentId", environment._id))
    .paginate({
      cursor: args.cursor,
      numItems: Math.min(Math.max(args.numItems, 1), MAX_EXPORT_PAGE),
    });
  const entries: BundleEntry[] = [];
  for (const row of page.page) {
    const model = snapshot.models.find((candidate) => candidate.id === row.modelId);
    // Trashed entries aren't exported (lib/trash.ts).
    if (!model || row.deletedAt !== undefined) continue;
    const docs = await ctx.db
      .query("entryDocuments")
      .withIndex("by_entry_stage_locale", (q) => q.eq("entryId", row._id))
      .collect();
    const documents: BundleEntry["documents"] = {};
    for (const stageName of stages) {
      const stageDocs = docs.filter((doc) => doc.stage === stageName);
      const neutral = stageDocs.find((doc) => doc.locale === NEUTRAL_LOCALE);
      if (!neutral) continue;
      // Content permissions: only locales the exporter reads, without hidden fields.
      const readable = guard.restricted
        ? stageDocs.filter(
            (doc) =>
              doc.locale !== NEUTRAL_LOCALE &&
              guard.allows("read", {
                modelId: model.id,
                locale: doc.locale,
                stage: stageName,
                data: toApi(model, snapshot, mergeLocalized(model, snapshot, neutral.data, [doc])),
              }),
          )
        : stageDocs;
      if (readable.length === 0) continue;
      const stage: Record<string, DocumentData> = {};
      for (const doc of guard.restricted ? [neutral, ...readable] : stageDocs) {
        // Bundle version 4: a locale's document holds its own values, shared components' items
        // by id with only its localized inner values (docs/IMPORT-EXPORT.md).
        const data =
          doc.locale === NEUTRAL_LOCALE
            ? toApi(model, snapshot, doc.data)
            : bundleLocaleDocument(snapshot, model, neutral.data, doc.data);
        stage[doc.locale] = guard.strip(model.id, data);
      }
      documents[stageName] = stage;
    }
    if (Object.keys(documents).length === 0) continue;
    const variants = await exportVariants(ctx, {
      entry: row,
      model,
      snapshot,
      documents,
      guard,
    });
    entries.push({
      id: row._id,
      model: model.apiId,
      createdAt: new Date(row._creationTime).toISOString(),
      updatedAt: new Date(row.updatedAt).toISOString(),
      documents,
      // Hierarchies: the parent's id in this export and the place among siblings.
      ...(row.parentId !== undefined ? { parent: row.parentId } : {}),
      ...(row.position !== undefined ? { position: row.position } : {}),
      ...(variants.length > 0 ? { variants } : {}),
    });
  }
  return { entries, continueCursor: page.continueCursor, isDone: page.isDone };
}

/**
 * An exported entry's variants in order, by apiId: each one's documents in the stages and
 * locales the entry was exported in and the exporter may read the variant in, its segments by
 * apiId.
 */
async function exportVariants(
  ctx: QueryCtx,
  args: {
    entry: Doc<"entries">;
    model: ModelDef;
    snapshot: SchemaSnapshot;
    documents: BundleEntry["documents"];
    guard: ContentGuard;
  },
): Promise<BundleVariant[]> {
  const { model, snapshot, documents, guard } = args;
  const rows = await entryVariants(ctx, args.entry._id);
  if (rows.length === 0) return [];
  const segments = await segmentsById(ctx, args.entry.environmentId);
  const values = variantModel(model, new Set());
  const readers = new Map<string, ReturnType<typeof variantReader>>();
  /** Content permissions: whether the exporter reads the entry as the variant shows it there. */
  const readable = async (docs: Doc<"variantDocuments">[], stage: string, locale: string) => {
    const key = `${stage}|${locale}`;
    let reader = readers.get(key);
    if (!reader) {
      const entryId = args.entry._id;
      reader = variantReader(ctx, { entryId, model, snapshot, stage, chain: [locale], guard });
      readers.set(key, reader);
    }
    const stageDocs = docs.filter((doc) => doc.stage === stage);
    return (await reader)(toApi(values, snapshot, mergeVariantDocs(model, stageDocs, [locale])));
  };
  const variants: BundleVariant[] = [];
  for (const row of rows) {
    const docs = await allVariantDocs(ctx, row._id);
    // Where the entry itself was exported (stage and locale), so permissions carry over.
    const locales = new Map<string, string[]>();
    for (const [stage, exported] of Object.entries(documents)) {
      const kept: string[] = [];
      for (const locale of Object.keys(exported)) {
        if (locale === NEUTRAL_LOCALE) continue;
        if (await readable(docs, stage, locale)) kept.push(locale);
      }
      // The shared values go with any locale the variant is read in.
      if (kept.length > 0 || !guard.limitsRead) kept.push(NEUTRAL_LOCALE);
      locales.set(stage, kept);
    }
    const variant: BundleVariant = {
      id: row._id,
      ...(row.name ? { name: row.name } : {}),
      segments: row.segmentIds.flatMap((id) => segments.get(id)?.apiId ?? []),
      documents: {},
    };
    for (const doc of docs) {
      if (!locales.get(doc.stage)?.includes(doc.locale)) continue;
      const stage = variant.documents[doc.stage] ?? {};
      stage[doc.locale] = guard.strip(model.id, toApi(values, snapshot, doc.data));
      variant.documents[doc.stage] = stage;
    }
    // The import recreates it from its draft, or its first exported stage.
    if (Object.keys(variant.documents).length > 0) variants.push(variant);
  }
  return variants;
}

/** One page of the environment's taxonomy terms; their taxonomy is named by apiId. */
export async function exportTerms(
  ctx: QueryCtx,
  args: { environment: Doc<"environments">; cursor: string | null; numItems: number },
): Promise<{ terms: BundleTerm[]; continueCursor: string; isDone: boolean }> {
  const snapshot = await loadSnapshot(ctx, args.environment._id);
  const taxonomies = new Map(
    (snapshot.taxonomies ?? []).map((taxonomy) => [taxonomy.id, taxonomy.apiId]),
  );
  const page = await ctx.db
    .query("taxonomyTerms")
    .withIndex("by_env_termId", (q) => q.eq("environmentId", args.environment._id))
    .paginate({
      cursor: args.cursor,
      numItems: Math.min(Math.max(args.numItems, 1), MAX_EXPORT_PAGE),
    });
  const terms: BundleTerm[] = [];
  for (const row of page.page) {
    const taxonomy = taxonomies.get(row.taxonomyId);
    if (!taxonomy) continue;
    terms.push({
      id: row.termId,
      taxonomy,
      apiId: row.apiId,
      name: row.name,
      ...(row.names ? { names: row.names } : {}),
      parent: row.parentId,
      position: row.position,
    });
  }
  return { terms, continueCursor: page.continueCursor, isDone: page.isDone };
}

/**
 * One page of the environment's assets, each with a URL to download its file: the stable URL,
 * or a signed one for private assets (docs/ASSETS.md), never the raw storage URL.
 */
export async function exportAssets(
  ctx: QueryCtx,
  args: { environment: Doc<"environments">; cursor: string | null; numItems: number },
): Promise<{
  assets: (BundleAsset & { url: string })[];
  continueCursor: string;
  isDone: boolean;
}> {
  const page = await ctx.db
    .query("assets")
    .withIndex("by_env", (q) => q.eq("environmentId", args.environment._id))
    .paginate({
      cursor: args.cursor,
      numItems: Math.min(Math.max(args.numItems, 1), MAX_EXPORT_PAGE),
    });
  const assets: (BundleAsset & { url: string })[] = [];
  for (const asset of page.page) {
    const url = await assetFileUrl(ctx, asset, { publicRead: false });
    if (!url) continue;
    assets.push({
      id: asset._id,
      fileName: asset.fileName,
      mimeType: asset.mimeType,
      size: asset.size,
      sha256: sha256Hex(asset.sha256),
      url,
      ...(asset.width !== undefined ? { width: asset.width } : {}),
      ...(asset.height !== undefined ? { height: asset.height } : {}),
      ...(asset.focalPoint ? { focalPoint: asset.focalPoint } : {}),
      // Bundle version 5: a file that isn't public stays that way where it's imported.
      ...(asset.visibility && asset.visibility !== "public"
        ? { visibility: asset.visibility }
        : {}),
      alt: asset.alt,
      title: asset.title,
    });
  }
  return { assets, continueCursor: page.continueCursor, isDone: page.isDone };
}

type MappingKind = Doc<"importMappings">["kind"];

async function findMapping(
  ctx: QueryCtx,
  environmentId: Id<"environments">,
  source: string,
  kind: MappingKind,
  sourceId: string,
) {
  return await ctx.db
    .query("importMappings")
    .withIndex("by_source", (q) =>
      q
        .eq("environmentId", environmentId)
        .eq("source", source)
        .eq("kind", kind)
        .eq("sourceId", sourceId),
    )
    .unique();
}

async function saveMapping(
  ctx: MutationCtx,
  row: Omit<Doc<"importMappings">, "_id" | "_creationTime">,
): Promise<void> {
  const existing = await findMapping(ctx, row.environmentId, row.source, row.kind, row.sourceId);
  if (existing) await ctx.db.patch(existing._id, row);
  else await ctx.db.insert("importMappings", row);
}

export interface ImportEntryResult {
  id: string;
  status: "created" | "linked" | "skipped" | "failed";
  entryId?: string;
  error?: string;
}

/** Terms per import batch. */
export const MAX_TERM_BATCH = 200;

export interface ImportTermResult {
  id: string;
  /** `matched`: the taxonomy already had a term with the apiId, which the bundle's now names. */
  status: "created" | "matched" | "skipped" | "failed";
  termId?: string;
  error?: string;
}

/**
 * Imports a batch of bundle terms, parents before their children (earlier batches count). A
 * term whose taxonomy already has its apiId is matched to that term and left as it is; a new
 * term keeps the bundle's id when the environment doesn't use it, so field subtrees
 * (`rootTermId`) still point at it. What each term became is remembered for the entries.
 */
export async function importTerms(
  ctx: MutationCtx,
  args: {
    environment: Doc<"environments">;
    userId: string;
    source: string;
    terms: BundleTerm[];
  },
): Promise<ImportTermResult[]> {
  const { environment, source } = args;
  if (args.terms.length > MAX_TERM_BATCH) {
    fail("VALIDATION_FAILED", `Send at most ${MAX_TERM_BATCH} terms at once`);
  }
  const snapshot = await loadSnapshot(ctx, environment._id);
  const results: ImportTermResult[] = [];
  for (const term of args.terms) {
    try {
      const existing = await findMapping(ctx, environment._id, source, "term", term.id);
      if (existing && (await getTerm(ctx, environment._id, existing.targetId))) {
        results.push({ id: term.id, status: "skipped", termId: existing.targetId });
        continue;
      }
      const taxonomy = snapshot.taxonomies?.find((candidate) => candidate.apiId === term.taxonomy);
      if (!taxonomy) fail("NOT_FOUND", `There's no taxonomy "${term.taxonomy}"`);
      const remember = (targetId: string) =>
        saveMapping(ctx, {
          environmentId: environment._id,
          source,
          kind: "term",
          sourceId: term.id,
          targetId,
        });
      const same = await ctx.db
        .query("taxonomyTerms")
        .withIndex("by_taxonomy_apiId", (q) =>
          q
            .eq("environmentId", environment._id)
            .eq("taxonomyId", taxonomy.id)
            .eq("apiId", term.apiId),
        )
        .first();
      if (same) {
        await remember(same.termId);
        results.push({ id: term.id, status: "matched", termId: same.termId });
        continue;
      }
      if (!API_ID_PATTERN.test(term.apiId)) {
        fail("VALIDATION_FAILED", `Invalid term apiId "${term.apiId}"`);
      }
      const name = term.name.trim();
      if (!name) fail("VALIDATION_FAILED", "A term needs a name");
      let parentId: string | null = null;
      if (term.parent !== null) {
        const parent = await findMapping(ctx, environment._id, source, "term", term.parent);
        const row = parent ? await getTerm(ctx, environment._id, parent.targetId) : null;
        if (!row || row.taxonomyId !== taxonomy.id) {
          fail("NOT_FOUND", "The parent term wasn't imported: send parents first");
        }
        parentId = row.termId;
      }
      const keepId =
        /^trm_[a-z0-9]{1,32}$/.test(term.id) && !(await getTerm(ctx, environment._id, term.id));
      const termId = keepId ? term.id : newId("trm");
      await ctx.db.insert("taxonomyTerms", {
        projectId: environment.projectId,
        environmentId: environment._id,
        taxonomyId: taxonomy.id,
        termId,
        apiId: term.apiId,
        name,
        ...(term.names ? { names: term.names } : {}),
        parentId,
        position: term.position,
      });
      await remember(termId);
      await audit(ctx, {
        projectId: environment.projectId,
        environmentId: environment._id,
        actorId: args.userId,
        action: "term.create",
        targetType: "taxonomyTerm",
        targetId: termId,
        details: { taxonomyId: taxonomy.id, apiId: term.apiId, imported: true },
      });
      results.push({ id: term.id, status: "created", termId });
    } catch (error) {
      results.push({ id: term.id, status: "failed", error: describeError(error) });
    }
  }
  return results;
}

/** A failure's words, with the first validation issue's path when there is one. */
export function describeError(error: unknown): string {
  if (error instanceof ConvexError && typeof error.data === "object" && error.data !== null) {
    const data: Record<string, unknown> = error.data;
    const details = data.details;
    const first =
      typeof details === "object" &&
      details !== null &&
      "errors" in details &&
      Array.isArray(details.errors)
        ? details.errors[0]
        : undefined;
    const path =
      typeof first === "object" && first !== null && "path" in first
        ? `${String(first.path)}: `
        : "";
    return `${String(data.code)}: ${path}${String(data.message)}`;
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * Imports a batch of bundle entries, as `userId`, in one of the two passes. Each entry stands on
 * its own: one that fails is reported and the rest go on. `locales` maps bundle locale codes to
 * the environment's; documents in locales the environment doesn't have are left out.
 */
export async function importEntries(
  ctx: MutationCtx,
  args: {
    environment: Doc<"environments">;
    userId: string;
    source: string;
    pass: "create" | "link";
    entries: BundleEntry[];
    locales: Record<string, string>;
  },
): Promise<ImportEntryResult[]> {
  const { environment, source, userId } = args;
  if (args.entries.length > MAX_IMPORT_BATCH) {
    fail("VALIDATION_FAILED", `Send at most ${MAX_IMPORT_BATCH} entries at once`);
  }
  const snapshot = await loadSnapshot(ctx, environment._id);
  const configured = new Set(environment.locales.map((locale) => locale.code));
  const cache = new Map<string, string | undefined>();
  const mapped = async (kind: MappingKind, sourceId: string) => {
    const key = `${kind}:${sourceId}`;
    if (!cache.has(key)) {
      const row = await findMapping(ctx, environment._id, source, kind, sourceId);
      cache.set(key, row?.targetId);
    }
    return cache.get(key);
  };
  /** Looks up what the documents' links became, for `remap` to read synchronously. */
  const resolveLinks = async (model: ModelDef, docs: DocumentData[]) => {
    for (const data of docs) {
      const links = collectLinks(model, snapshot, data);
      for (const id of links.entries) await mapped("entry", id);
      for (const id of links.assets) await mapped("asset", id);
      for (const id of links.terms) await mapped("term", id);
    }
  };
  const remap = (model: ModelDef, data: DocumentData, withEntries: boolean) =>
    mapLinks(model, snapshot, data, {
      entry: (id) => (withEntries ? cache.get(`entry:${id}`) : undefined),
      asset: (id) => cache.get(`asset:${id}`),
      // Unknown terms stay: they may be this environment's ids or apiIds, which writes resolve.
      term: (id) => cache.get(`term:${id}`) ?? id,
    });
  /** The documents' locale codes in this environment, without the ones it doesn't have. */
  const localeDocs = (documents: Record<string, DocumentData>) =>
    Object.entries(documents).flatMap(([code, data]): [string, DocumentData][] => {
      if (code === NEUTRAL_LOCALE) return [];
      const locale = args.locales[code] ?? code;
      return configured.has(locale) ? [[locale, data]] : [];
    });
  /**
   * Each locale's own view of one stage's documents, to write in that locale (bundle version 4,
   * docs/IMPORT-EXPORT.md): the default locale's first, else the first locale's, which also
   * takes the localized inner values older bundles left in `*`. Without localized content, the
   * default locale's view stands for the entry.
   */
  const localeViews = (
    model: ModelDef,
    documents: Record<string, DocumentData>,
  ): [string, DocumentData][] => {
    const locales = localeDocs(documents);
    const codes = locales.map(([locale]) => locale);
    const primary = codes.includes(environment.defaultLocale)
      ? environment.defaultLocale
      : (codes[0] ?? environment.defaultLocale);
    const byLocale = {
      [NEUTRAL_LOCALE]: documents[NEUTRAL_LOCALE] ?? {},
      ...Object.fromEntries(locales),
    };
    return [primary, ...codes.filter((code) => code !== primary)].map((locale) => [
      locale,
      bundleLocaleView(snapshot, model, byLocale, locale, primary),
    ]);
  };

  const results: ImportEntryResult[] = [];
  for (const bundled of args.entries) {
    // Items without ids get ones from their place, the same in both passes (bundles before v4).
    const entry = withBundleItemIds(snapshot, bundled);
    try {
      const model = snapshot.models.find(
        (candidate) => candidate.apiId === entry.model && candidate.kind !== "component",
      );
      if (!model) fail("NOT_FOUND", `There's no model "${entry.model}"`);
      const existing = await findMapping(ctx, environment._id, source, "entry", entry.id);
      const existingId = existing ? ctx.db.normalizeId("entries", existing.targetId) : null;
      const target = existingId ? await ctx.db.get(existingId) : null;
      const allDocs = Object.values(entry.documents).flatMap((documents) =>
        Object.values(documents),
      );
      await resolveLinks(model, allDocs);

      if (args.pass === "create") {
        if (target) {
          results.push({ id: entry.id, status: "skipped", entryId: target._id });
          continue;
        }
        const draft = entry.documents[DRAFT] ?? Object.values(entry.documents)[0] ?? {};
        const views = localeViews(model, draft);
        const [primaryLocale, primaryView] = views[0] ?? [environment.defaultLocale, {}];
        const data = remap(model, primaryView, false);
        let entryId: Id<"entries">;
        const singleton =
          model.kind === "singleton"
            ? await ctx.db
                .query("entries")
                .withIndex("by_env_model", (q) =>
                  q.eq("environmentId", environment._id).eq("modelId", model.id),
                )
                // A trashed singleton entry doesn't count (lib/trash.ts).
                .filter((q) => q.eq(q.field("deletedAt"), undefined))
                .first()
            : null;
        if (singleton) {
          // A singleton's one entry takes the imported content.
          await updateDraft(ctx, {
            entry: singleton,
            environment,
            userId,
            locale: primaryLocale,
            data,
          });
          entryId = singleton._id;
        } else {
          entryId = await createEntry(ctx, {
            environment,
            userId,
            modelApiId: model.apiId,
            locale: primaryLocale,
            data,
          });
        }
        // Remembered right away, so a failure below still leaves the entry known.
        const needsLink =
          (model.hierarchical === true &&
            (entry.parent !== undefined || entry.position !== undefined)) ||
          Object.keys(entry.documents).some((stage) => stage !== DRAFT) ||
          allDocs.some((doc) => collectLinks(model, snapshot, doc).entries.length > 0) ||
          (entry.variants?.length ?? 0) > 0;
        await saveMapping(ctx, {
          environmentId: environment._id,
          source,
          kind: "entry",
          sourceId: entry.id,
          targetId: entryId,
          linked: !needsLink,
        });
        cache.set(`entry:${entry.id}`, entryId);
        const created = await ctx.db.get(entryId);
        if (!created) fail("NOT_FOUND", "The entry wasn't created");
        for (const [locale, view] of views.slice(1)) {
          await updateDraft(ctx, {
            entry: created,
            environment,
            userId,
            locale,
            data: remap(model, view, false),
          });
        }
        results.push({ id: entry.id, status: "created", entryId });
        continue;
      }

      // The link pass.
      if (!existing || !target)
        fail("NOT_FOUND", "The entry wasn't created yet: run the create pass first");
      if (existing.linked) {
        results.push({ id: entry.id, status: "skipped", entryId: target._id });
        continue;
      }
      // Hierarchies: the entry goes under its parent's copy, where it sat among its siblings.
      if (model.hierarchical && (entry.parent !== undefined || entry.position !== undefined)) {
        const copy = entry.parent ? await mapped("entry", entry.parent) : undefined;
        const parentId = (copy && ctx.db.normalizeId("entries", copy)) || undefined;
        await assertCanMove(ctx, { entry: target, environment, userId, model, parentId });
        await placeEntry(ctx, target, model, parentId, entry.position);
      }
      /**
       * A locale's view with every field it lacks set to null, so writing it over the draft
       * (which merges) leaves exactly the bundle's content.
       */
      const complete = (data: DocumentData) => {
        const full = { ...data };
        for (const field of model.fields) {
          if (!(field.apiId in full)) full[field.apiId] = null;
        }
        return full;
      };
      const writeDraft = async (documents: Record<string, DocumentData>) => {
        const views = localeViews(model, documents);
        const current = await ctx.db.get(target._id);
        if (!current) fail("NOT_FOUND", "The entry was deleted during the import");
        for (const [locale, view] of views) {
          await updateDraft(ctx, {
            entry: current,
            environment,
            userId,
            locale,
            data: complete(remap(model, view, true)),
          });
        }
        return views.map(([locale]) => locale);
      };
      // Each stage's content is drafted and published in turn; the draft's own content last.
      for (const [stage, documents] of Object.entries(entry.documents)) {
        if (stage === DRAFT || !environment.stages.some((candidate) => candidate.apiId === stage))
          continue;
        const locales = await writeDraft(documents);
        const current = await ctx.db.get(target._id);
        if (!current) fail("NOT_FOUND", "The entry was deleted during the import");
        await publishEntry(ctx, { entry: current, environment, userId, locales, toStage: stage });
      }
      const draft = entry.documents[DRAFT];
      if (draft) await writeDraft(draft);
      if (entry.variants?.length) {
        await importVariants(ctx, {
          entryId: target._id,
          environment,
          userId,
          model,
          variants: entry.variants,
          localeDocs,
        });
      }
      await ctx.db.patch(existing._id, { linked: true });
      results.push({ id: entry.id, status: "linked", entryId: target._id });
    } catch (error) {
      results.push({ id: entry.id, status: "failed", error: describeError(error) });
    }
  }
  return results;
}

/**
 * Recreates an imported entry's variants (bundle version 3) through the variant write path, as
 * entries are: each stage's content is drafted and published in turn, the draft's own last.
 * Their segments must exist by apiId (`importSegments` first). An entry that has variants
 * already keeps them, so a resumed import doesn't duplicate them.
 */
async function importVariants(
  ctx: MutationCtx,
  args: {
    entryId: Id<"entries">;
    environment: Doc<"environments">;
    userId: string;
    model: ModelDef;
    variants: BundleVariant[];
    localeDocs: (documents: Record<string, DocumentData>) => [string, DocumentData][];
  },
): Promise<void> {
  const { entryId, environment, userId, model } = args;
  if ((await entryVariants(ctx, entryId)).length > 0) return;
  const byApiId = new Map(
    [...(await segmentsById(ctx, environment._id)).values()].map((row) => [row.apiId, row._id]),
  );
  const fields = variantFields(model);
  /** The document's values with every variant field it lacks set to null (removed). */
  const complete = (data: DocumentData, localized: boolean) => {
    const full = { ...data };
    for (const field of fields) {
      if (field.localized === localized && !(field.apiId in full)) full[field.apiId] = null;
    }
    return full;
  };
  const current = async () => {
    const entry = await ctx.db.get(entryId);
    if (!entry) fail("NOT_FOUND", "The entry was deleted during the import");
    return entry;
  };
  for (const source of args.variants) {
    const segmentIds = source.segments.map((apiId) => {
      const id = byApiId.get(apiId);
      if (!id) fail("NOT_FOUND", `There's no segment "${apiId}": import the bundle's segments`);
      return id;
    });
    const stages = Object.entries(source.documents).filter(
      ([stage]) =>
        stage !== DRAFT && environment.stages.some((candidate) => candidate.apiId === stage),
    );
    const draft = source.documents[DRAFT] ?? stages[0]?.[1] ?? {};
    const neutral = draft[NEUTRAL_LOCALE] ?? {};
    const [first, ...others] = args.localeDocs(draft);
    const variantId = await createVariant(ctx, {
      entry: await current(),
      environment,
      userId,
      segmentIds,
      name: source.name,
      locale: first?.[0] ?? environment.defaultLocale,
      data: { ...neutral, ...first?.[1] },
    });
    const variant = async () => {
      const row = await ctx.db.get(variantId);
      if (!row) fail("NOT_FOUND", "The variant was deleted during the import");
      return row;
    };
    for (const [locale, data] of others) {
      await updateVariantDraft(ctx, {
        entry: await current(),
        environment,
        userId,
        variant: await variant(),
        locale,
        data,
      });
    }
    const writeDraft = async (documents: Record<string, DocumentData>) => {
      const neutralData = complete(documents[NEUTRAL_LOCALE] ?? {}, false);
      const locales = args.localeDocs(documents);
      const targets: [string, DocumentData][] =
        locales.length > 0 ? locales : [[environment.defaultLocale, {}]];
      for (const [locale, data] of targets) {
        await updateVariantDraft(ctx, {
          entry: await current(),
          environment,
          userId,
          variant: await variant(),
          locale,
          data: { ...neutralData, ...complete(data, true) },
        });
      }
      return targets.map(([locale]) => locale);
    };
    if (stages.length === 0) continue;
    for (const [stage, documents] of stages) {
      const locales = await writeDraft(documents);
      await publishVariant(ctx, {
        entry: await current(),
        environment,
        userId,
        variant: await variant(),
        locales,
        toStage: stage,
      });
    }
    const ownDraft = source.documents[DRAFT];
    if (ownDraft) await writeDraft(ownDraft);
  }
}

export interface ImportSegmentsResult {
  created: number;
  matched: number;
}

/**
 * Adds a bundle's segments (version 3) the environment doesn't have by apiId, and its variant
 * limit when the environment has none set. Existing segments are kept as they are.
 */
export async function importSegments(
  ctx: MutationCtx,
  args: {
    environment: Doc<"environments">;
    userId: string;
    segments: BundleSegment[];
    maxVariantsPerEntry?: number | undefined;
  },
): Promise<ImportSegmentsResult> {
  const { environment, userId } = args;
  const existing = new Set(
    [...(await segmentsById(ctx, environment._id)).values()].map((row) => row.apiId),
  );
  const result: ImportSegmentsResult = { created: 0, matched: 0 };
  for (const segment of args.segments) {
    if (existing.has(segment.apiId)) {
      result.matched++;
      continue;
    }
    const name = segment.name.trim().slice(0, 80);
    if (!API_ID_PATTERN.test(segment.apiId) || !name) {
      fail("VALIDATION_FAILED", `The segment "${segment.apiId}" needs a valid apiId and a name`);
    }
    const description = segment.description?.trim().slice(0, 500);
    const segmentId = await ctx.db.insert("segments", {
      projectId: environment.projectId,
      environmentId: environment._id,
      apiId: segment.apiId,
      name,
      ...(description ? { description } : {}),
      createdBy: userId,
      updatedAt: Date.now(),
    });
    existing.add(segment.apiId);
    result.created++;
    await audit(ctx, {
      projectId: environment.projectId,
      environmentId: environment._id,
      actorId: userId,
      action: "segment.create",
      targetType: "segment",
      targetId: segmentId,
      details: { apiId: segment.apiId, name, import: true },
    });
  }
  const limit = args.maxVariantsPerEntry;
  if (limit !== undefined && Number.isInteger(limit) && limit >= 1 && limit <= MAX_VARIANTS_LIMIT) {
    const settings = await ctx.db
      .query("variantSettings")
      .withIndex("by_env", (q) => q.eq("environmentId", environment._id))
      .unique();
    if (!settings) {
      await ctx.db.insert("variantSettings", {
        environmentId: environment._id,
        maxVariantsPerEntry: limit,
      });
    }
  }
  return result;
}

/**
 * Which of a bundle's assets the environment already has: imported before (by id), or the same
 * file (by SHA-256, base64 as storage keeps it), which is then remembered as this asset.
 * Returns the asset ids by bundle id; the rest need uploading.
 */
export async function lookupAssets(
  ctx: MutationCtx,
  args: {
    environment: Doc<"environments">;
    source: string;
    assets: { id: string; sha256?: string | undefined }[];
  },
): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const asset of args.assets) {
    const mapping = await findMapping(ctx, args.environment._id, args.source, "asset", asset.id);
    const mappedId = mapping ? ctx.db.normalizeId("assets", mapping.targetId) : null;
    if (mappedId && (await ctx.db.get(mappedId))) {
      found[asset.id] = mappedId;
      continue;
    }
    const sha256 = asset.sha256;
    if (!sha256) continue;
    const same = await ctx.db
      .query("assets")
      .withIndex("by_env_sha", (q) =>
        q.eq("environmentId", args.environment._id).eq("sha256", sha256),
      )
      .first();
    if (!same) continue;
    await saveMapping(ctx, {
      environmentId: args.environment._id,
      source: args.source,
      kind: "asset",
      sourceId: asset.id,
      targetId: same._id,
    });
    found[asset.id] = same._id;
  }
  return found;
}

const localeTexts = (texts: Record<string, string> | undefined, locales: Set<string>) =>
  Object.fromEntries(
    Object.entries(texts ?? {})
      .filter(([locale, text]) => locales.has(locale) && text.trim())
      .map(([locale, text]) => [locale, text.trim().slice(0, 1000)]),
  );

/**
 * Adds an uploaded file to the library as a bundle's asset, or, when the environment already
 * has the same file, remembers that one and drops the upload, as uploading does. Committing the
 * same upload again gives the asset it became. An asset that's there already keeps its visibility.
 */
export async function commitAsset(
  ctx: MutationCtx,
  args: {
    environment: Doc<"environments">;
    userId: string;
    source: string;
    asset: {
      id: string;
      fileName: string;
      alt?: Record<string, string> | undefined;
      title?: Record<string, string> | undefined;
      focalPoint?: { x: number; y: number } | undefined;
      visibility?: AssetVisibility | undefined;
    };
    storageId: Id<"_storage">;
    maxBytes: number;
  },
): Promise<{ assetId: Id<"assets">; duplicate: boolean }> {
  const { environment, asset, storageId } = args;
  const file = await ctx.db.system.get("_storage", storageId);
  if (!file) fail("NOT_FOUND", "The upload wasn't found; upload the file again");
  if (file.size > args.maxBytes) {
    fail("VALIDATION_FAILED", `Files can be up to ${args.maxBytes / 1024 / 1024} MB`);
  }
  const remember = (assetId: Id<"assets">) =>
    saveMapping(ctx, {
      environmentId: environment._id,
      source: args.source,
      kind: "asset",
      sourceId: asset.id,
      targetId: assetId,
    });
  const same = await ctx.db
    .query("assets")
    .withIndex("by_env_sha", (q) =>
      q.eq("environmentId", environment._id).eq("sha256", file.sha256),
    )
    .first();
  const committed = same !== null && sameRef(fileRefOf(same), { storageId });
  if (!committed) await requireUnusedFile(ctx, { storageId });
  if (same) {
    if (!committed) await ctx.storage.delete(storageId);
    await remember(same._id);
    return { assetId: same._id, duplicate: true };
  }
  const visibility = asset.visibility === "public" ? undefined : asset.visibility;
  if (visibility) {
    if (defaultBackend() === "r2") requirePrivateBucket();
    await ensureSigningKey(ctx);
  }
  const locales = new Set(environment.locales.map((locale) => locale.code));
  const fileName = asset.fileName.trim().slice(0, 255) || "file";
  const alt = localeTexts(asset.alt, locales);
  const title = localeTexts(asset.title, locales);
  const point = asset.focalPoint;
  const mimeType =
    (file.contentType ?? "application/octet-stream").split(";")[0]?.trim().toLowerCase() ||
    "application/octet-stream";
  const kind = assetKind(mimeType);
  // Images aren't served until `analyze` has checked them for a location (docs/ASSETS.md).
  const removesLocation = !(await keepsLocation(ctx, environment.projectId));
  const assetId = await ctx.db.insert("assets", {
    projectId: environment.projectId,
    environmentId: environment._id,
    storageId,
    fileName,
    mimeType,
    kind,
    size: file.size,
    sha256: file.sha256,
    ...(point && point.x >= 0 && point.x <= 1 && point.y >= 0 && point.y <= 1
      ? { focalPoint: point }
      : {}),
    alt,
    title,
    searchText: [fileName, ...Object.values(title), ...Object.values(alt)].join("\n"),
    createdBy: args.userId,
    updatedAt: Date.now(),
    ...(kind === "image" && removesLocation ? { locationCheck: "pending" as const } : {}),
    ...(visibility ? { visibility } : {}),
  });
  await remember(assetId);
  // Files of other types are looked at too: a photo may be uploaded as one.
  if (kind === "image" || removesLocation) {
    await ctx.scheduler.runAfter(0, internal.assets.analyze, { assetId });
  }
  // Bundles upload to Convex storage; on an R2 deployment the file moves there (AST-01).
  if (defaultBackend() === "r2") {
    await ctx.scheduler.runAfter(0, internal.assetMigration.moveOne, { assetId, to: "r2" });
  }
  await audit(ctx, {
    projectId: environment.projectId,
    environmentId: environment._id,
    actorId: args.userId,
    action: "asset.create",
    targetType: "asset",
    targetId: assetId,
    details: { fileName, mimeType, size: file.size, imported: true },
  });
  await emitWebhookEvent(ctx, {
    environment,
    event: "asset.create",
    actorId: args.userId,
    asset: { id: assetId, fileName, mimeType },
  });
  return { assetId, duplicate: false };
}
