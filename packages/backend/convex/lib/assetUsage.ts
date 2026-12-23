import {
  type FieldDef,
  isComponentValue,
  type ModelDef,
  parseRichText,
  richTextAssetIds,
  richTextComponents,
  type StoredData,
} from "@zelto/core";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { NEUTRAL_LOCALE } from "./entryStore";
import { modelFromRow } from "./snapshot";

/**
 * Where assets are used (docs/ASSETS.md): one `assetUsages` row per (entry document, asset,
 * field path). `reindexDocument` in lib/entryStore.ts rebuilds a document's rows with its other
 * index rows, so every content write keeps them current; asset fields inside components (at
 * any depth) count too. lib/variantStore.ts does the same for the documents of variants.
 */

/** A document with usage rows: an entry's, or one of its variants' (`variantId`). */
type UsingDocument = Pick<
  Doc<"assetUsages">,
  "environmentId" | "entryId" | "variantId" | "modelId" | "stage" | "locale"
>;

const MAX_COMPONENT_DEPTH = 8;

/** Component models by id, loaded once per document. */
type ComponentLoader = (modelId: string) => Promise<ModelDef | null>;

function componentLoader(ctx: MutationCtx, environmentId: Id<"environments">): ComponentLoader {
  const cache = new Map<string, Promise<ModelDef | null>>();
  return (modelId) => {
    let model = cache.get(modelId);
    if (!model) {
      model = ctx.db
        .query("models")
        .withIndex("by_env_modelId", (q) =>
          q.eq("environmentId", environmentId).eq("modelId", modelId),
        )
        .unique()
        .then((row) => (row && row.kind === "component" ? modelFromRow(row) : null));
      cache.set(modelId, model);
    }
    return model;
  };
}

/**
 * The asset ids in a field's value with the field-id path to each, inside components too, and
 * the assets rich text embeds, directly or in its embedded component items (docs/RICH-TEXT.md).
 */
async function collectAssets(
  ctx: MutationCtx,
  field: FieldDef,
  value: unknown,
  path: string[],
  load: ComponentLoader,
  depth: number,
  found: { assetId: Id<"assets">; path: string[] }[],
): Promise<void> {
  if (value === null || value === undefined) return;
  const items = field.list && Array.isArray(value) ? value : [value];
  const add = (id: unknown) => {
    const assetId = typeof id === "string" ? ctx.db.normalizeId("assets", id) : null;
    const known = found.some(
      (hit) => hit.assetId === assetId && hit.path.join("/") === path.join("/"),
    );
    if (assetId && !known) found.push({ assetId, path });
  };
  if (field.type === "asset") {
    for (const item of items) add(item);
    return;
  }
  if (depth >= MAX_COMPONENT_DEPTH) return;
  if (field.type === "richText") {
    for (const item of items) {
      const parsed = parseRichText(item);
      if (!("document" in parsed)) continue;
      for (const id of richTextAssetIds(parsed.document)) add(id);
      for (const embedded of richTextComponents(parsed.document)) {
        await collectItemAssets(ctx, embedded, path, load, depth, found);
      }
    }
    return;
  }
  if (field.type !== "component") return;
  for (const item of items) {
    if (isComponentValue(item)) await collectItemAssets(ctx, item, path, load, depth, found);
  }
}

/** The assets of a component item's fields (stored data). */
async function collectItemAssets(
  ctx: MutationCtx,
  item: { component: string; data: Record<string, unknown> },
  path: string[],
  load: ComponentLoader,
  depth: number,
  found: { assetId: Id<"assets">; path: string[] }[],
): Promise<void> {
  const model = await load(item.component);
  if (!model) return;
  for (const nested of model.fields) {
    await collectAssets(
      ctx,
      nested,
      item.data[nested.id],
      [...path, nested.id],
      load,
      depth + 1,
      found,
    );
  }
}

/**
 * Writes the usage rows of one document; its old rows must be gone (`clearAssetUsage`). Only
 * assets of the document's own environment have uses: others don't show in it.
 */
export async function insertAssetUsage(
  ctx: MutationCtx,
  doc: UsingDocument & { data: StoredData },
  model: ModelDef,
  fieldIsHere: (field: FieldDef) => boolean,
): Promise<void> {
  const load = componentLoader(ctx, doc.environmentId);
  for (const field of model.fields) {
    const tracked =
      field.type === "asset" || field.type === "component" || field.type === "richText";
    if (!fieldIsHere(field) || !tracked) continue;
    const found: { assetId: Id<"assets">; path: string[] }[] = [];
    await collectAssets(ctx, field, doc.data[field.id], [field.id], load, 0, found);
    for (const hit of found) {
      const asset = await ctx.db.get(hit.assetId);
      if (asset?.environmentId !== doc.environmentId) continue;
      await ctx.db.insert("assetUsages", {
        environmentId: doc.environmentId,
        assetId: hit.assetId,
        entryId: doc.entryId,
        ...(doc.variantId ? { variantId: doc.variantId } : {}),
        modelId: doc.modelId,
        stage: doc.stage,
        locale: doc.locale,
        fieldId: field.id,
        path: hit.path,
      });
    }
  }
}

/**
 * Whether a use shows: an entry's own always does, a variant's only while the entry is in the
 * same stage (docs/VARIANTS.md).
 */
export async function isShown(
  ctx: QueryCtx,
  use: Pick<UsingDocument, "entryId" | "variantId" | "stage">,
): Promise<boolean> {
  if (!use.variantId) return true;
  const entryDocument = await ctx.db
    .query("entryDocuments")
    .withIndex("by_entry_stage_locale", (q) =>
      q.eq("entryId", use.entryId).eq("stage", use.stage).eq("locale", NEUTRAL_LOCALE),
    )
    .unique();
  return entryDocument !== null;
}

/** The stages other than DRAFT in which entries show the asset, in their variants too. */
async function* stagesShowing(ctx: QueryCtx, assetId: Id<"assets">): AsyncGenerator<string> {
  const uses = () => ctx.db.query("assetUsages");
  let stage = "";
  for (;;) {
    const next = await uses()
      .withIndex("by_asset", (q) => q.eq("assetId", assetId).gt("stage", stage))
      .first();
    if (!next) return;
    stage = next.stage;
    if (stage === "DRAFT") continue;
    for await (const use of uses().withIndex("by_asset", (q) =>
      q.eq("assetId", assetId).eq("stage", stage),
    )) {
      if (!(await isShown(ctx, use))) continue;
      yield stage;
      break;
    }
  }
}

/** Whether an entry shows the asset in a stage other than DRAFT. */
export async function usedOutsideDraft(ctx: QueryCtx, assetId: Id<"assets">): Promise<boolean> {
  return !(await stagesShowing(ctx, assetId).next()).done;
}

/** Every stage other than DRAFT in which entries show the asset. */
export async function liveStages(ctx: QueryCtx, assetId: Id<"assets">): Promise<string[]> {
  const stages: string[] = [];
  for await (const stage of stagesShowing(ctx, assetId)) stages.push(stage);
  return stages;
}

/** Deletes a document's usage rows, or only those of `fieldId`. */
export async function clearAssetUsage(
  ctx: MutationCtx,
  doc: Pick<UsingDocument, "entryId" | "variantId" | "stage" | "locale">,
  fieldId?: string,
): Promise<void> {
  const rows = await ctx.db
    .query("assetUsages")
    .withIndex("by_doc", (q) =>
      q.eq("entryId", doc.entryId).eq("stage", doc.stage).eq("locale", doc.locale),
    )
    .collect();
  for (const row of rows) {
    if (row.variantId !== doc.variantId) continue;
    if (fieldId === undefined || row.fieldId === fieldId) await ctx.db.delete(row._id);
  }
}
