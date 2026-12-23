import {
  buildSearchText,
  indexValues,
  isDeepEqual,
  isSharedComponentField,
  type LocaleLayer,
  localeDocumentValues,
  type ModelDef,
  mergeLocalized,
  pruneOverlays,
  referencedEntryIds,
  type SchemaSnapshot,
  type StageDocuments,
  type StoredData,
  UNIQUE_CAPABLE_TYPES,
} from "@zelto/core";
import { getConvexSize, type Value } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { clearAssetUsage, insertAssetUsage } from "./assetUsage";
import { fail } from "./errors";
import { clearGeoPoints, insertGeoPoints } from "./geo";
import {
  afterDocumentRemoved,
  afterPathChange,
  indexedPath,
  insertHierarchyRows,
} from "./hierarchy";
import { insertTaxonomyWithinRows } from "./taxonomies";
import { deleteEntryVariants } from "./variantStore";

/** Stays under Convex's 1 MiB document limit with room for the other columns. */
export const MAX_DOCUMENT_DATA_BYTES = 900_000;

/** The locale-neutral document of an entry in a stage; it exists iff the entry is in the stage. */
export const NEUTRAL_LOCALE = "*";

/**
 * Makes a query that searches the documents of one model, stage and locale run again when any
 * of them is written. The local Convex backend (precompiled 2026-11-30) invalidates neither the
 * subscription nor the cached result of a search when a document starts to match it, so a new
 * or renamed entry never turned up in a search made before, not even after a reload. Every write
 * moves its document to the newest `updatedAt`, which the range read here covers.
 */
export async function watchSearchScope(
  ctx: QueryCtx,
  scope: { environmentId: Id<"environments">; modelId: string; stage: string; locale: string },
): Promise<void> {
  await ctx.db
    .query("entryDocuments")
    .withIndex("by_list", (q) =>
      q
        .eq("environmentId", scope.environmentId)
        .eq("modelId", scope.modelId)
        .eq("stage", scope.stage)
        .eq("locale", scope.locale),
    )
    .order("desc")
    .first();
}

/**
 * Whether a field's values live in documents of `locale` ("*" for non-localized fields). A
 * shared component field lives in both: its structure in "*", localized inner values in each
 * locale's document (docs/LOCALIZATION.md).
 */
export function fieldLivesIn(
  field: { type: ModelDef["fields"][number]["type"]; localized: boolean },
  locale: string,
): boolean {
  if (field.localized) return locale !== NEUTRAL_LOCALE;
  return locale === NEUTRAL_LOCALE || isSharedComponentField(field);
}

/**
 * What one document holds, in entry shape: "*" documents as stored; a locale document with its
 * overlays read against the stage's structure (`localeDocumentValues`), so per-document text,
 * index and usage rows see its localized inner values.
 */
export async function documentValues(
  ctx: QueryCtx | MutationCtx,
  doc: Pick<Doc<"entryDocuments">, "entryId" | "stage" | "locale" | "data">,
  model: ModelDef,
  snapshot: SchemaSnapshot,
): Promise<StoredData> {
  if (doc.locale === NEUTRAL_LOCALE || !model.fields.some(isSharedComponentField)) {
    return doc.data;
  }
  const neutral = await getDocument(ctx, doc.entryId, doc.stage, NEUTRAL_LOCALE);
  return localeDocumentValues(model, snapshot, neutral?.data ?? {}, doc.data);
}

/**
 * Rebuilds the `fieldIndex` and `entryReferences` rows of one document from its data.
 * Every content write calls this, so filters and reverse lookups never drift from content.
 */
export async function reindexDocument(
  ctx: MutationCtx,
  doc: Doc<"entryDocuments">,
  model: ModelDef,
  snapshot: SchemaSnapshot,
): Promise<void> {
  await reindexValues(ctx, doc, model, await documentValues(ctx, doc, model, snapshot));
}

/** `reindexDocument` with the document's values (`documentValues`) already read. */
async function reindexValues(
  ctx: MutationCtx,
  doc: Doc<"entryDocuments">,
  model: ModelDef,
  values: StoredData,
): Promise<void> {
  // Hierarchies: the path before, so descendants follow when it changes (lib/hierarchy.ts).
  const pathBefore = model.hierarchical ? await indexedPath(ctx, doc) : null;
  await clearDocumentRows(ctx, doc);

  for (const field of model.fields) {
    if (!fieldLivesIn(field, doc.locale)) continue;
    const value = values[field.id];
    for (const indexValue of indexValues(field, value)) {
      await ctx.db.insert("fieldIndex", {
        environmentId: doc.environmentId,
        modelId: doc.modelId,
        stage: doc.stage,
        locale: doc.locale,
        fieldId: field.id,
        value: indexValue,
        entryId: doc.entryId,
      });
    }
    // Taxonomies: `@` rows for each term and its ancestors (lib/taxonomies.ts).
    await insertTaxonomyWithinRows(ctx, doc, field);
    // Geo: a filterable location field's points, for distance and area filters (lib/geo.ts).
    await insertGeoPoints(ctx, doc, field, value);
    // References and rich text embeds both become reference rows (reverse lookups, "where used").
    for (const [position, target] of referencedEntryIds(field, value).entries()) {
      const toEntryId = ctx.db.normalizeId("entries", target);
      if (!toEntryId) continue;
      await ctx.db.insert("entryReferences", {
        environmentId: doc.environmentId,
        stage: doc.stage,
        locale: doc.locale,
        fromEntryId: doc.entryId,
        fromModelId: doc.modelId,
        fieldId: field.id,
        toEntryId,
        position,
      });
    }
  }
  // Assets: where each asset is used, inside components too (lib/assetUsage.ts).
  await insertAssetUsage(ctx, { ...doc, data: values }, model, (field) =>
    fieldLivesIn(field, doc.locale),
  );
  if (model.hierarchical) {
    await afterPathChange(ctx, doc, pathBefore, await insertHierarchyRows(ctx, doc, model));
  }
}

/**
 * Deletes the `fieldIndex` and `entryReferences` rows derived from one document, or only the
 * rows of `fieldId` when given.
 */
export async function clearDocumentRows(
  ctx: MutationCtx,
  doc: Doc<"entryDocuments">,
  fieldId?: string,
): Promise<void> {
  const [indexRows, referenceRows] = await Promise.all([
    ctx.db
      .query("fieldIndex")
      .withIndex("by_entry", (q) =>
        q.eq("entryId", doc.entryId).eq("stage", doc.stage).eq("locale", doc.locale),
      )
      .collect(),
    ctx.db
      .query("entryReferences")
      .withIndex("by_from", (q) =>
        q.eq("fromEntryId", doc.entryId).eq("stage", doc.stage).eq("locale", doc.locale),
      )
      .collect(),
  ]);
  for (const row of [...indexRows, ...referenceRows]) {
    if (fieldId === undefined || row.fieldId === fieldId) await ctx.db.delete(row._id);
  }
  // Assets: the document's usage rows (lib/assetUsage.ts).
  await clearAssetUsage(ctx, doc, fieldId);
  // Geo: the document's points (lib/geo.ts).
  await clearGeoPoints(ctx, doc, fieldId);
}

/** Deletes a document together with its index and reference rows. */
export async function deleteDocument(ctx: MutationCtx, doc: Doc<"entryDocuments">): Promise<void> {
  await clearDocumentRows(ctx, doc);
  await ctx.db.delete(doc._id);
  // Hierarchies: children lose their path in this stage (lib/hierarchy.ts).
  await afterDocumentRemoved(ctx, doc);
}

/** Replaces a document's data, refreshing its search text and index rows. */
export async function replaceDocumentData(
  ctx: MutationCtx,
  doc: Doc<"entryDocuments">,
  data: StoredData,
  model: ModelDef,
  snapshot: SchemaSnapshot,
): Promise<void> {
  const values = await documentValues(ctx, { ...doc, data }, model, snapshot);
  const searchText = buildSearchText(model, snapshot, values);
  await ctx.db.patch(doc._id, { data, searchText });
  await reindexValues(ctx, { ...doc, data, searchText }, model, values);
}

/**
 * Creates or replaces the document of (entry, stage, locale). Every content write goes through
 * here, so size limits, search text and index rows are always applied together. A locale
 * document's overlays are read against the stage's "*" document, so write that one first.
 */
export async function writeDocument(
  ctx: MutationCtx,
  args: {
    entry: Doc<"entries">;
    stage: string;
    locale: string;
    data: StoredData;
    model: ModelDef;
    snapshot: SchemaSnapshot;
    userId: string;
    now: number;
    publishedAt?: number;
    /** Drafts: the last slug each templated slug field's template made (lib/slugTemplates.ts). */
    slugOutputs?: Record<string, string>;
  },
): Promise<void> {
  const { entry, stage, locale, data, model, snapshot, userId, now, publishedAt } = args;
  const { slugOutputs } = args;
  const size = getConvexSize(data as Value);
  if (size > MAX_DOCUMENT_DATA_BYTES) {
    fail(
      "DOCUMENT_TOO_LARGE",
      `The ${locale} content is ${size} bytes; the limit is ${MAX_DOCUMENT_DATA_BYTES}`,
      {
        locale,
        size,
      },
    );
  }
  const values = await documentValues(
    ctx,
    { entryId: entry._id, stage, locale, data },
    model,
    snapshot,
  );
  const fields = {
    data,
    searchText: buildSearchText(model, snapshot, values),
    updatedAt: now,
    updatedBy: userId,
    ...(publishedAt === undefined ? {} : { publishedAt }),
    // An empty record clears the column.
    ...(slugOutputs === undefined
      ? {}
      : { slugOutputs: Object.keys(slugOutputs).length > 0 ? slugOutputs : undefined }),
  };
  const existing = await getDocument(ctx, entry._id, stage, locale);
  if (existing) {
    await ctx.db.patch(existing._id, fields);
    await reindexValues(ctx, { ...existing, ...fields }, model, values);
    return;
  }
  const docId = await ctx.db.insert("entryDocuments", {
    projectId: entry.projectId,
    environmentId: entry.environmentId,
    modelId: entry.modelId,
    entryId: entry._id,
    stage,
    locale,
    ...fields,
  });
  const inserted = await ctx.db.get(docId);
  if (inserted) await reindexValues(ctx, inserted, model, values);
}

/**
 * After the structure ("*") of `stage` changed, drops the overlay values of removed items from
 * every locale document of the stage (docs/LOCALIZATION.md).
 */
export async function pruneStageOverlays(
  ctx: MutationCtx,
  args: {
    entryId: Id<"entries">;
    stage: string;
    model: ModelDef;
    snapshot: SchemaSnapshot;
    neutral: StoredData;
  },
): Promise<void> {
  const { model, snapshot, neutral } = args;
  if (!model.fields.some(isSharedComponentField)) return;
  const docs = await ctx.db
    .query("entryDocuments")
    .withIndex("by_entry_stage_locale", (q) =>
      q.eq("entryId", args.entryId).eq("stage", args.stage),
    )
    .collect();
  for (const doc of docs) {
    if (doc.locale === NEUTRAL_LOCALE) continue;
    const pruned = pruneOverlays(model, snapshot, neutral, doc.data);
    if (pruned) await replaceDocumentData(ctx, doc, pruned, model, snapshot);
  }
}

/**
 * Writes a stage's documents as `next` lays them out (`relocalizeStage`, `normalizeStage`):
 * "*" first, then each locale's document that changed or is new. For maintenance: no size
 * check, and the documents keep their update times.
 */
export async function rewriteStage(
  ctx: MutationCtx,
  args: {
    model: ModelDef;
    snapshot: SchemaSnapshot;
    docs: readonly Doc<"entryDocuments">[];
    next: StageDocuments;
  },
): Promise<void> {
  const { model, snapshot, docs, next } = args;
  const neutral = docs.find((doc) => doc.locale === NEUTRAL_LOCALE);
  if (!neutral) return;
  if (!isDeepEqual(next.neutral, neutral.data)) {
    await replaceDocumentData(ctx, neutral, next.neutral, model, snapshot);
  }
  for (const [locale, data] of Object.entries(next.locales)) {
    const doc = docs.find((candidate) => candidate.locale === locale);
    if (doc) {
      if (!isDeepEqual(data, doc.data)) await replaceDocumentData(ctx, doc, data, model, snapshot);
      continue;
    }
    const docId = await ctx.db.insert("entryDocuments", {
      projectId: neutral.projectId,
      environmentId: neutral.environmentId,
      modelId: neutral.modelId,
      entryId: neutral.entryId,
      stage: neutral.stage,
      locale,
      data,
      searchText: "",
      updatedAt: neutral.updatedAt,
      updatedBy: neutral.updatedBy,
      ...(neutral.publishedAt === undefined ? {} : { publishedAt: neutral.publishedAt }),
    });
    const inserted = await ctx.db.get(docId);
    if (inserted) await replaceDocumentData(ctx, inserted, data, model, snapshot);
  }
}

/** A stage's documents as `relocalizeStage` and `normalizeStage` take them. */
export function stageDocuments(
  docs: readonly Pick<Doc<"entryDocuments">, "locale" | "data">[],
): StageDocuments {
  return {
    neutral: docs.find((doc) => doc.locale === NEUTRAL_LOCALE)?.data ?? {},
    locales: Object.fromEntries(
      docs.filter((doc) => doc.locale !== NEUTRAL_LOCALE).map((doc) => [doc.locale, doc.data]),
    ),
  };
}

export async function getDocument(
  ctx: QueryCtx | MutationCtx,
  entryId: Id<"entries">,
  stage: string,
  locale: string,
): Promise<Doc<"entryDocuments"> | null> {
  return await ctx.db
    .query("entryDocuments")
    .withIndex("by_entry_stage_locale", (q) =>
      q.eq("entryId", entryId).eq("stage", stage).eq("locale", locale),
    )
    .unique();
}

/**
 * An entry's data in a stage as read along `localeChain` (`mergeLocalized`): `docs` are the
 * stage's documents, "*" among them.
 */
export function mergeLocales(
  model: ModelDef,
  snapshot: SchemaSnapshot,
  docs: readonly Pick<Doc<"entryDocuments">, "locale" | "data">[],
  localeChain: readonly string[],
): StoredData {
  const neutral = docs.find((doc) => doc.locale === NEUTRAL_LOCALE)?.data ?? {};
  const layers: LocaleLayer[] = localeChain.flatMap((locale) => {
    const doc = docs.find((candidate) => candidate.locale === locale);
    return doc ? [{ locale, data: doc.data }] : [];
  });
  return mergeLocalized(model, snapshot, neutral, layers);
}

/** A uniqueness check of one document's `data` against the other entries in `stage`. */
interface UniqueCheck {
  model: ModelDef;
  environmentId: Id<"environments">;
  stage: string;
  locale: string;
  data: StoredData;
  entryId: Id<"entries">;
}

/** A unique value of `data` that another entry already holds. */
export interface UniqueConflict {
  field: ModelDef["fields"][number];
  value: string | number;
  message: string;
}

/** The unique values in `data` another entry already holds in `stage`: `[]` when all are free. */
export async function uniqueConflicts(
  ctx: QueryCtx | MutationCtx,
  args: UniqueCheck,
): Promise<UniqueConflict[]> {
  const { model, environmentId, stage, locale, data, entryId } = args;
  const conflicts: UniqueConflict[] = [];
  for (const field of model.fields) {
    if (!field.unique || !UNIQUE_CAPABLE_TYPES[field.type] || !fieldLivesIn(field, locale))
      continue;
    const value = data[field.id];
    if (typeof value !== "string" && typeof value !== "number") continue;
    if (value === "") continue;
    const rows = await ctx.db
      .query("fieldIndex")
      .withIndex("by_value", (q) =>
        q
          .eq("environmentId", environmentId)
          .eq("modelId", model.id)
          .eq("stage", stage)
          .eq("locale", locale)
          .eq("fieldId", field.id)
          .eq("value", value),
      )
      .take(2);
    if (rows.some((row) => row.entryId !== entryId)) {
      conflicts.push({
        field,
        value,
        message: `Another entry already uses this ${field.displayName}`,
      });
    }
  }
  return conflicts;
}

/** Deletes an entry's documents, index rows, reference rows and versions in every stage. */
export async function deleteEntryEverywhere(
  ctx: MutationCtx,
  entryId: Id<"entries">,
): Promise<void> {
  const docs = await ctx.db
    .query("entryDocuments")
    .withIndex("by_entry_stage_locale", (q) => q.eq("entryId", entryId))
    .collect();
  for (const doc of docs) await deleteDocument(ctx, doc);
  const versions = await ctx.db
    .query("entryVersions")
    .withIndex("by_entry_revision", (q) => q.eq("entryId", entryId))
    .collect();
  for (const version of versions) await ctx.db.delete(version._id);
  // Variants: their documents and versions (lib/variantStore.ts).
  await deleteEntryVariants(ctx, entryId);
  // Everything else that hangs off the entry goes with it.
  const [history, favorites, comments, notifications, presence] = await Promise.all([
    ctx.db
      .query("draftHistory")
      .withIndex("by_entry", (q) => q.eq("entryId", entryId))
      .collect(),
    ctx.db
      .query("favorites")
      .withIndex("by_entry", (q) => q.eq("entryId", entryId))
      .collect(),
    ctx.db
      .query("comments")
      .withIndex("by_entry", (q) => q.eq("entryId", entryId))
      .collect(),
    ctx.db
      .query("notifications")
      .withIndex("by_entry", (q) => q.eq("entryId", entryId))
      .collect(),
    ctx.db
      .query("presence")
      .withIndex("by_entry", (q) => q.eq("entryId", entryId))
      .collect(),
  ]);
  for (const row of [...history, ...favorites, ...comments, ...notifications, ...presence]) {
    await ctx.db.delete(row._id);
  }
  // Review workflows: the entry's moves between steps (lib/workflowMoves.ts).
  const transitions = await ctx.db
    .query("entryTransitions")
    .withIndex("by_entry", (q) => q.eq("entryId", entryId))
    .collect();
  for (const transition of transitions) await ctx.db.delete(transition._id);
  // Per-locale workflows: the entry's step in each locale (lib/workflows.ts).
  const localeSteps = await ctx.db
    .query("entryLocaleSteps")
    .withIndex("by_entry_locale", (q) => q.eq("entryId", entryId))
    .collect();
  for (const row of localeSteps) await ctx.db.delete(row._id);
  // A trashed entry's moved-out documents and its trash row (lib/trash.ts).
  const [trashed, trashRows] = await Promise.all([
    ctx.db
      .query("trashedDocuments")
      .withIndex("by_entry", (q) => q.eq("entryId", entryId))
      .collect(),
    ctx.db
      .query("trash")
      .withIndex("by_entry", (q) => q.eq("entryId", entryId))
      .collect(),
  ]);
  for (const row of [...trashed, ...trashRows]) await ctx.db.delete(row._id);
  await ctx.db.delete(entryId);
}
