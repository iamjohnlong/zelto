import { type ModelDef, type StoredData, variantFields } from "@zelto/core";
import { getConvexSize, type Value } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { clearAssetUsage, insertAssetUsage } from "./assetUsage";
import { fieldLivesIn, MAX_DOCUMENT_DATA_BYTES, NEUTRAL_LOCALE } from "./entryStore";
import { fail } from "./errors";

/**
 * Storage of entry variants (docs/VARIANTS.md): `variantDocuments` per (variant, stage, locale),
 * beside the entry's own `entryDocuments`, which variants never touch. Like an entry, a variant
 * is in a stage exactly when its locale-neutral (`*`) document is there.
 */

/** An entry's variants in order: the first one targeting a segment wins it. */
export async function entryVariants(
  ctx: QueryCtx | MutationCtx,
  entryId: Id<"entries">,
): Promise<Doc<"entryVariants">[]> {
  return await ctx.db
    .query("entryVariants")
    .withIndex("by_entry", (q) => q.eq("entryId", entryId))
    .collect();
}

/** A variant's documents in `stage`, every locale. */
export async function variantStageDocs(
  ctx: QueryCtx | MutationCtx,
  variantId: Id<"entryVariants">,
  stage: string,
): Promise<Doc<"variantDocuments">[]> {
  return await ctx.db
    .query("variantDocuments")
    .withIndex("by_variant_stage_locale", (q) => q.eq("variantId", variantId).eq("stage", stage))
    .collect();
}

/** A variant's documents in every stage. */
export async function allVariantDocs(
  ctx: QueryCtx | MutationCtx,
  variantId: Id<"entryVariants">,
): Promise<Doc<"variantDocuments">[]> {
  return await ctx.db
    .query("variantDocuments")
    .withIndex("by_variant_stage_locale", (q) => q.eq("variantId", variantId))
    .collect();
}

/** The stages a variant is in. */
export function stagesOf(docs: readonly Doc<"variantDocuments">[]): string[] {
  return docs.filter((doc) => doc.locale === NEUTRAL_LOCALE).map((doc) => doc.stage);
}

/**
 * A variant's values (stored, by field id) from its documents of one stage: each variant field
 * of the model now, a non-localized one from the `*` document and a localized one from the first
 * locale in `chain` whose document has it. Values of fields that no longer vary are left out.
 */
export function mergeVariantDocs(
  model: ModelDef,
  docs: readonly Pick<Doc<"variantDocuments">, "locale" | "data">[],
  chain: readonly string[],
): StoredData {
  const merged: StoredData = {};
  const neutral = docs.find((doc) => doc.locale === NEUTRAL_LOCALE);
  for (const field of variantFields(model)) {
    if (!field.localized) {
      if (neutral && field.id in neutral.data) merged[field.id] = neutral.data[field.id];
      continue;
    }
    for (const locale of chain) {
      const doc = docs.find((candidate) => candidate.locale === locale);
      if (doc && field.id in doc.data) {
        merged[field.id] = doc.data[field.id];
        break;
      }
    }
  }
  return merged;
}

/** Rebuilds the usage rows (lib/assetUsage.ts) of the assets a variant's document embeds. */
export async function trackVariantAssets(
  ctx: MutationCtx,
  doc: Omit<Doc<"variantDocuments">, "_id" | "_creationTime">,
  model: ModelDef,
): Promise<void> {
  await clearAssetUsage(ctx, doc);
  await insertAssetUsage(ctx, doc, { ...model, fields: variantFields(model) }, (field) =>
    fieldLivesIn(field, doc.locale),
  );
}

/** Creates or replaces the document of (variant, stage, locale). */
export async function writeVariantDocument(
  ctx: MutationCtx,
  args: {
    variant: Doc<"entryVariants">;
    model: ModelDef;
    stage: string;
    locale: string;
    data: StoredData;
    userId: string;
    now: number;
    publishedAt?: number;
  },
): Promise<void> {
  const { variant, model, stage, locale, data, userId, now, publishedAt } = args;
  const size = getConvexSize(data as Value);
  if (size > MAX_DOCUMENT_DATA_BYTES) {
    fail(
      "DOCUMENT_TOO_LARGE",
      `The variant's ${locale} content is ${size} bytes; the limit is ${MAX_DOCUMENT_DATA_BYTES}`,
      { locale, size },
    );
  }
  const doc = {
    projectId: variant.projectId,
    environmentId: variant.environmentId,
    modelId: variant.modelId,
    entryId: variant.entryId,
    variantId: variant._id,
    stage,
    locale,
    data,
    updatedAt: now,
    updatedBy: userId,
    ...(publishedAt === undefined ? {} : { publishedAt }),
  };
  const existing = await ctx.db
    .query("variantDocuments")
    .withIndex("by_variant_stage_locale", (q) =>
      q.eq("variantId", variant._id).eq("stage", stage).eq("locale", locale),
    )
    .unique();
  if (existing) await ctx.db.patch(existing._id, doc);
  else await ctx.db.insert("variantDocuments", doc);
  await trackVariantAssets(ctx, doc, model);
}

/** Deletes a variant's document of one stage and locale. */
export async function deleteVariantDocument(
  ctx: MutationCtx,
  doc: Doc<"variantDocuments">,
): Promise<void> {
  await clearAssetUsage(ctx, doc);
  await ctx.db.delete(doc._id);
}

/** Deletes a variant with its documents in every stage and its versions. */
export async function deleteVariantEverywhere(
  ctx: MutationCtx,
  variantId: Id<"entryVariants">,
): Promise<void> {
  const [docs, versions] = await Promise.all([
    allVariantDocs(ctx, variantId),
    ctx.db
      .query("variantVersions")
      .withIndex("by_variant_revision", (q) => q.eq("variantId", variantId))
      .collect(),
  ]);
  for (const doc of docs) await deleteVariantDocument(ctx, doc);
  for (const version of versions) await ctx.db.delete(version._id);
  await ctx.db.delete(variantId);
}

/** Deletes every variant of an entry (lib/entryStore.ts `deleteEntryEverywhere`). */
export async function deleteEntryVariants(ctx: MutationCtx, entryId: Id<"entries">): Promise<void> {
  for (const variant of await entryVariants(ctx, entryId)) {
    await deleteVariantEverywhere(ctx, variant._id);
  }
}

/** Source segment ids → the target environment's segments of the same apiId. */
export async function segmentIdMap(
  ctx: QueryCtx | MutationCtx,
  sourceEnvironmentId: Id<"environments">,
  targetEnvironmentId: Id<"environments">,
): Promise<Map<string, Id<"segments">>> {
  const [source, target] = await Promise.all(
    [sourceEnvironmentId, targetEnvironmentId].map((environmentId) =>
      ctx.db
        .query("segments")
        .withIndex("by_env_apiId", (q) => q.eq("environmentId", environmentId))
        .collect(),
    ),
  );
  const byApiId = new Map((target ?? []).map((row) => [row.apiId, row._id]));
  const map = new Map<string, Id<"segments">>();
  for (const row of source ?? []) {
    const id = byApiId.get(row.apiId);
    if (id) map.set(row._id, id);
  }
  return map;
}

/**
 * Copies an entry's variants, with their documents in every stage and optionally their versions,
 * onto `target` (environment clones); `mapData` points what their rich text embeds at the
 * clone's entries and assets. Skipped when `target` has variants already, which keeps a retried
 * batch idempotent.
 */
export async function copyEntryVariants(
  ctx: MutationCtx,
  args: {
    sourceEntryId: Id<"entries">;
    target: Doc<"entries">;
    model: ModelDef;
    segments: Map<string, Id<"segments">>;
    mapData: (data: StoredData) => Promise<StoredData>;
    includeVersions: boolean;
  },
): Promise<{ variants: number; documents: number; versions: number }> {
  const { target, model, segments, mapData } = args;
  const counts = { variants: 0, documents: 0, versions: 0 };
  if ((await entryVariants(ctx, target._id)).length > 0) return counts;
  for (const { _id, _creationTime, ...variant } of await entryVariants(ctx, args.sourceEntryId)) {
    const variantId = await ctx.db.insert("entryVariants", {
      ...variant,
      projectId: target.projectId,
      environmentId: target.environmentId,
      entryId: target._id,
      segmentIds: variant.segmentIds.flatMap((id) => segments.get(id) ?? []),
    });
    counts.variants += 1;
    for (const { _id: _doc, _creationTime: _t, ...doc } of await allVariantDocs(ctx, _id)) {
      const copy = {
        ...doc,
        projectId: target.projectId,
        environmentId: target.environmentId,
        entryId: target._id,
        variantId,
        data: await mapData(doc.data),
      };
      await ctx.db.insert("variantDocuments", copy);
      await trackVariantAssets(ctx, copy, model);
      counts.documents += 1;
    }
    if (!args.includeVersions) continue;
    const versions = await ctx.db
      .query("variantVersions")
      .withIndex("by_variant_revision", (q) => q.eq("variantId", _id))
      .collect();
    for (const { _id: _version, _creationTime: _t, ...version } of versions) {
      await ctx.db.insert("variantVersions", {
        ...version,
        projectId: target.projectId,
        environmentId: target.environmentId,
        entryId: target._id,
        variantId,
        data: await mapData(version.data),
      });
      counts.versions += 1;
    }
  }
  return counts;
}
