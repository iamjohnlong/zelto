import type { FieldDef, ModelDef, SchemaSnapshot } from "@zelto/core";
import { type Infer, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type QueryCtx } from "./_generated/server";
import { requirePermission } from "./lib/access";
import { clearAssetUsage, insertAssetUsage, isShown } from "./lib/assetUsage";
import { allowedLocales, type ContentGuard, contentGuard } from "./lib/contentRules";
import { documentValues, fieldLivesIn, NEUTRAL_LOCALE } from "./lib/entryStore";
import { describeEntry, localeChain } from "./lib/entryView";
import { fail } from "./lib/errors";
import { query } from "./lib/functions";
import { loadSnapshot } from "./lib/snapshot";
import { trackVariantAssets } from "./lib/variantStore";

/**
 * "Where used" for assets (AST-04, docs/ASSETS.md): the entries whose asset fields (inside
 * components too) hold an asset, in which fields, stages and locales; plus entries that embed
 * one of those entries in rich text, where the asset shows as part of the embed.
 */

/** Usage rows read per asset. */
const MAX_ROWS = 1000;
/** Entries listed per asset. */
const MAX_ENTRIES = 50;
/** Entries whose rich text embeds are looked up. */
const MAX_EMBED_SOURCES = 20;

const entryRefV = v.object({
  entryId: v.id("entries"),
  modelApiId: v.string(),
  modelName: v.string(),
  title: v.union(v.string(), v.null()),
});

/** A field id path as display names: `Blocks › Image`. */
function pathLabel(model: ModelDef, snapshot: SchemaSnapshot, path: readonly string[]): string {
  const names: string[] = [];
  let fields: readonly FieldDef[] = model.fields;
  for (const fieldId of path) {
    const field =
      fields.find((candidate) => candidate.id === fieldId) ??
      snapshot.models
        .filter((candidate) => candidate.kind === "component")
        .flatMap((component) => component.fields)
        .find((candidate) => candidate.id === fieldId);
    names.push(field?.displayName ?? fieldId);
    fields = snapshot.models
      .filter((candidate) => field?.config?.allowedComponentIds?.includes(candidate.id))
      .flatMap((component) => component.fields);
  }
  return names.join(" › ");
}

/** Where a field of an entry holds something: the document (stage and locale) and the field. */
interface Use {
  stage: string;
  locale: string;
  fieldId: string | undefined;
}

/**
 * An entry and those of its `uses` that `guard` lets the caller read: in a stage and locale they
 * can read it in, in a field they see. Null when there are none. Its title is in the default
 * locale, from the DRAFT or else a stage of those uses.
 */
async function readUses<T extends Use>(
  ctx: QueryCtx,
  read: { environment: Doc<"environments">; snapshot: SchemaSnapshot; guard: ContentGuard },
  entryId: Id<"entries">,
  model: ModelDef,
  uses: readonly T[],
): Promise<{ ref: Infer<typeof entryRefV>; uses: T[] } | null> {
  const entry = await ctx.db.get(entryId);
  if (!entry) return null;
  const { guard, environment } = read;
  const limited = guard.fields(model.id);
  const localesIn = new Map<string, string[] | null>();
  for (const { stage } of uses) {
    if (localesIn.has(stage)) continue;
    localesIn.set(stage, await allowedLocales(ctx, guard, { entry, action: "read", stage }));
  }
  const shown = uses.filter(({ stage, locale, fieldId }) => {
    const field = model.fields.find((candidate) => candidate.id === fieldId);
    if (field && limited[field.apiId] === "hidden") return false;
    const locales = localesIn.get(stage);
    if (!locales) return true;
    return locale === NEUTRAL_LOCALE ? locales.length > 0 : locales.includes(locale);
  });
  if (shown.length === 0) return null;
  const titleField = model.fields.find((field) => field.id === model.titleFieldId);
  const chain = localeChain(environment, environment.defaultLocale);
  let title: string | null = null;
  for (const stage of new Set(["DRAFT", ...shown.map((use) => use.stage)])) {
    if (!titleField || title) break;
    const view = await describeEntry(ctx, { ...read, entry, stage, chain });
    const value = view?.data[titleField.apiId];
    if (typeof value === "string" && value.trim()) title = value;
  }
  const { apiId: modelApiId, displayName: modelName } = model;
  return { ref: { entryId, modelApiId, modelName, title }, uses: shown };
}

export const usage = query({
  args: { assetId: v.id("assets") },
  returns: v.object({
    entries: v.array(
      v.object({
        ...entryRefV.fields,
        stages: v.array(v.string()),
        /** Locale codes of the documents using it; "*" for non-localized fields. */
        locales: v.array(v.string()),
        fields: v.array(v.string()),
      }),
    ),
    embeddedIn: v.array(v.object({ ...entryRefV.fields, via: entryRefV, field: v.string() })),
    /** Entries using it that the caller may not read, or beyond the listed ones. */
    hidden: v.number(),
  }),
  handler: async (ctx, { assetId }) => {
    const asset = await ctx.db.get(assetId);
    if (!asset) fail("NOT_FOUND", "Asset not found");
    const { userId } = await requirePermission(ctx, asset.projectId, "content:read");
    const environment = await ctx.db.get(asset.environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    const snapshot = await loadSnapshot(ctx, environment._id);
    const guard = await contentGuard(ctx, {
      environment,
      principal: { kind: "user", userId },
      snapshot,
    });
    const rows = await ctx.db
      .query("assetUsages")
      .withIndex("by_asset", (q) => q.eq("assetId", asset._id))
      .take(MAX_ROWS);
    const byEntry = new Map<Id<"entries">, Doc<"assetUsages">[]>();
    for (const row of rows) {
      if (!(await isShown(ctx, row))) continue;
      byEntry.set(row.entryId, [...(byEntry.get(row.entryId) ?? []), row]);
    }

    const read = { environment, snapshot, guard };
    let hidden = 0;
    const entries = [];
    const refs: Infer<typeof entryRefV>[] = [];
    for (const [entryId, entryRows] of byEntry) {
      const model = snapshot.models.find((candidate) => candidate.id === entryRows[0]?.modelId);
      const uses = entryRows.map((row) => ({ ...row, fieldId: row.path[0] }));
      const found =
        model && refs.length < MAX_ENTRIES ? await readUses(ctx, read, entryId, model, uses) : null;
      if (!model || !found) {
        hidden += 1;
        continue;
      }
      refs.push(found.ref);
      entries.push({
        ...found.ref,
        stages: [...new Set(found.uses.map((use) => use.stage))],
        locales: [...new Set(found.uses.map((use) => use.locale))].sort(),
        fields: [...new Set(found.uses.map((use) => pathLabel(model, snapshot, use.path)))],
      });
    }

    // Rich text embeds of the entries above: the asset appears where they're embedded.
    const embeddedIn = [];
    for (const via of refs.slice(0, MAX_EMBED_SOURCES)) {
      const references = await ctx.db
        .query("entryReferences")
        .withIndex("by_to", (q) => q.eq("toEntryId", via.entryId))
        .take(100);
      const byField = new Map<string, Doc<"entryReferences">[]>();
      for (const reference of references) {
        const key = `${reference.fromEntryId}:${reference.fieldId}`;
        byField.set(key, [...(byField.get(key) ?? []), reference]);
      }
      for (const uses of byField.values()) {
        const [first] = uses;
        const model = snapshot.models.find((candidate) => candidate.id === first?.fromModelId);
        const field = model?.fields.find((candidate) => candidate.id === first?.fieldId);
        if (!first || !model || field?.type !== "richText") continue;
        const found = await readUses(ctx, read, first.fromEntryId, model, uses);
        if (found) embeddedIn.push({ ...found.ref, via, field: field.displayName });
        else hidden += 1;
      }
    }
    return { entries, embeddedIn, hidden };
  },
});

/**
 * Rebuilds the usage rows of every entry document and then every variant's, 200 per run,
 * rescheduling itself: for documents written before their usage was tracked. Idempotent; one of
 * the jobs of `maintenance:upgrade`.
 */
export const backfill = internalMutation({
  args: {
    cursor: v.optional(v.union(v.string(), v.null())),
    /** Set once it's at the variants. */
    variants: v.optional(v.boolean()),
  },
  returns: v.null(),
  handler: async (ctx, { cursor, variants }) => {
    const paging = { cursor: cursor ?? null, numItems: 200 };
    const page = variants
      ? await ctx.db.query("variantDocuments").paginate(paging)
      : await ctx.db.query("entryDocuments").paginate(paging);
    const snapshots = new Map<string, SchemaSnapshot>();
    for (const doc of page.page) {
      let snapshot = snapshots.get(doc.environmentId);
      if (!snapshot) {
        snapshot = await loadSnapshot(ctx, doc.environmentId);
        snapshots.set(doc.environmentId, snapshot);
      }
      const model = snapshot.models.find((candidate) => candidate.id === doc.modelId);
      if (!model) continue;
      if ("variantId" in doc) {
        await trackVariantAssets(ctx, doc, model);
        continue;
      }
      await clearAssetUsage(ctx, doc);
      // A locale document's overlays are read against its stage's structure (lib/entryStore.ts).
      const data = await documentValues(ctx, doc, model, snapshot);
      await insertAssetUsage(ctx, { ...doc, data }, model, (field) =>
        fieldLivesIn(field, doc.locale),
      );
    }
    if (!page.isDone || !variants) {
      await ctx.scheduler.runAfter(0, internal.assetUsages.backfill, {
        cursor: page.isDone ? null : page.continueCursor,
        variants: page.isDone || variants === true,
      });
    }
    return null;
  },
});
