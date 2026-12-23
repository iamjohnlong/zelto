import { type ApiData, toApi, variantFields, variantModel } from "@zelto/core";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx, type QueryCtx } from "./_generated/server";
import { requirePermission } from "./lib/access";
import { actorGuard } from "./lib/contentRules";
import { fieldLivesIn, NEUTRAL_LOCALE } from "./lib/entryStore";
import { localeChain } from "./lib/entryView";
import { DRAFT, PUBLISHED } from "./lib/entryWrites";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { loadModel, loadSnapshot } from "./lib/snapshot";
import {
  allVariantDocs,
  deleteVariantEverywhere,
  entryVariants,
  mergeVariantDocs,
  stagesOf,
  trackVariantAssets,
} from "./lib/variantStore";
import {
  configureVariant,
  createVariant,
  maxVariantsOf,
  publishVariant,
  removeVariant,
  segmentsById,
  unpublishVariant,
  updateVariantDraft,
  variantReader,
} from "./lib/variants";

/**
 * Entry variants in the Studio (PERS-01, docs/VARIANTS.md): list an entry's variants with their
 * draft values, add one for some segments, edit, publish, unpublish and delete it. Every write
 * goes through lib/variants.ts.
 */

async function loadEntry(ctx: QueryCtx | MutationCtx, entryId: Id<"entries">) {
  const entry = await ctx.db.get(entryId);
  if (!entry) fail("NOT_FOUND", "Entry not found");
  const environment = await ctx.db.get(entry.environmentId);
  if (!environment) fail("NOT_FOUND", "Environment not found");
  return { entry, environment };
}

async function loadVariant(ctx: MutationCtx, variantId: Id<"entryVariants">) {
  const variant = await ctx.db.get(variantId);
  if (!variant) fail("NOT_FOUND", "Variant not found");
  return { variant, ...(await loadEntry(ctx, variant.entryId)) };
}

const statusV = v.union(v.literal("draft"), v.literal("published"), v.literal("changed"));

/**
 * The entry's variants in order, each with its DRAFT values in `locale` (without fallbacks), the
 * stages it's in and its status: `published` when PUBLISHED holds its latest draft, `changed`
 * when the draft was edited since, `draft` when it isn't published. Empty when the caller can't
 * read the entry's draft in `locale`; stages they can't read there are left out.
 */
export const list = query({
  args: { entryId: v.id("entries"), locale: v.string() },
  returns: v.object({
    max: v.number(),
    fields: v.array(v.string()),
    variants: v.array(
      v.object({
        id: v.id("entryVariants"),
        name: v.union(v.string(), v.null()),
        segments: v.array(v.object({ id: v.id("segments"), apiId: v.string(), name: v.string() })),
        documentInStages: v.array(v.string()),
        status: statusV,
        updatedAt: v.number(),
        publishedAt: v.union(v.number(), v.null()),
        data: v.record(v.string(), v.any()),
      }),
    ),
  }),
  handler: async (ctx, args) => {
    const { entry, environment } = await loadEntry(ctx, args.entryId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    const snapshot = await loadSnapshot(ctx, environment._id);
    const model = snapshot.models.find((candidate) => candidate.id === entry.modelId);
    const max = await maxVariantsOf(ctx, environment._id);
    if (!model) return { max, fields: [], variants: [] };
    const guard = await actorGuard(ctx, environment, userId, snapshot);
    const chain = localeChain(environment, args.locale);
    const values = variantModel(model, new Set());
    const readers = new Map<string, Promise<(data: ApiData) => boolean>>();
    /** Whether the caller may read a variant's documents of one stage. */
    const readable = async (stage: string, docs: Doc<"variantDocuments">[]) => {
      let reader = readers.get(stage);
      if (!reader) {
        reader = variantReader(ctx, { entryId: entry._id, model, snapshot, stage, chain, guard });
        readers.set(stage, reader);
      }
      const stageDocs = docs.filter((doc) => doc.stage === stage);
      return (await reader)(toApi(values, snapshot, mergeVariantDocs(model, stageDocs, chain)));
    };
    const segments = await segmentsById(ctx, environment._id);
    const variants = [];
    for (const variant of await entryVariants(ctx, entry._id)) {
      const all = await allVariantDocs(ctx, variant._id);
      if (!(await readable(DRAFT, all))) continue;
      const stages: string[] = [];
      for (const stage of stagesOf(all)) if (await readable(stage, all)) stages.push(stage);
      const docs = all.filter((doc) => stages.includes(doc.stage));
      const drafts = docs.filter((doc) => doc.stage === DRAFT);
      const published = docs.find(
        (doc) => doc.stage === PUBLISHED && doc.locale === NEUTRAL_LOCALE,
      );
      const draftUpdatedAt = Math.max(0, ...drafts.map((doc) => doc.updatedAt));
      const data = toApi(values, snapshot, mergeVariantDocs(model, drafts, [args.locale]));
      variants.push({
        id: variant._id,
        name: variant.name ?? null,
        segments: variant.segmentIds.flatMap((id) => {
          const segment = segments.get(id);
          return segment ? [{ id: segment._id, apiId: segment.apiId, name: segment.name }] : [];
        }),
        documentInStages: stages,
        status: !published
          ? ("draft" as const)
          : draftUpdatedAt > (published.publishedAt ?? 0)
            ? ("changed" as const)
            : ("published" as const),
        updatedAt: variant.updatedAt,
        publishedAt: published?.publishedAt ?? null,
        data: guard.strip(model.id, data),
      });
    }
    return {
      max,
      fields: variantFields(model).map((field) => field.apiId),
      variants,
    };
  },
});

export const create = mutation({
  args: {
    entryId: v.id("entries"),
    segmentIds: v.array(v.id("segments")),
    name: v.optional(v.string()),
    locale: v.optional(v.string()),
    data: v.optional(v.record(v.string(), v.any())),
  },
  returns: v.id("entryVariants"),
  handler: async (ctx, args) => {
    const { entry, environment } = await loadEntry(ctx, args.entryId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:update");
    return await createVariant(ctx, {
      entry,
      environment,
      userId,
      segmentIds: args.segmentIds,
      name: args.name,
      locale: args.locale,
      data: args.data ?? {},
    });
  },
});

/** Merges `data` into the variant's draft in `locale`; null removes a value. */
export const update = mutation({
  args: {
    variantId: v.id("entryVariants"),
    locale: v.string(),
    data: v.record(v.string(), v.any()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const target = await loadVariant(ctx, args.variantId);
    const { userId } = await requirePermission(ctx, target.environment.projectId, "content:update");
    await updateVariantDraft(ctx, { ...target, userId, locale: args.locale, data: args.data });
    return null;
  },
});

/** Renames the variant (null clears the name) or changes its segments. */
export const configure = mutation({
  args: {
    variantId: v.id("entryVariants"),
    name: v.optional(v.union(v.string(), v.null())),
    segmentIds: v.optional(v.array(v.id("segments"))),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const target = await loadVariant(ctx, args.variantId);
    const { userId } = await requirePermission(ctx, target.environment.projectId, "content:update");
    await configureVariant(ctx, {
      ...target,
      userId,
      name: args.name,
      ...(args.segmentIds ? { segmentIds: args.segmentIds } : {}),
    });
    return null;
  },
});

export const publish = mutation({
  args: {
    variantId: v.id("entryVariants"),
    locales: v.optional(v.array(v.string())),
    toStage: v.optional(v.string()),
  },
  returns: v.object({ revision: v.number() }),
  handler: async (ctx, args) => {
    const target = await loadVariant(ctx, args.variantId);
    const { userId } = await requirePermission(
      ctx,
      target.environment.projectId,
      "content:publish",
    );
    const revision = await publishVariant(ctx, {
      ...target,
      userId,
      locales: args.locales,
      toStage: args.toStage,
    });
    return { revision };
  },
});

export const unpublish = mutation({
  args: {
    variantId: v.id("entryVariants"),
    fromStage: v.optional(v.string()),
    locales: v.optional(v.array(v.string())),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const target = await loadVariant(ctx, args.variantId);
    const { userId } = await requirePermission(
      ctx,
      target.environment.projectId,
      "content:publish",
    );
    await unpublishVariant(ctx, {
      ...target,
      userId,
      fromStage: args.fromStage,
      locales: args.locales,
    });
    return null;
  },
});

/** Deletes the variant; a published one needs the publish permission too. */
export const remove = mutation({
  args: { variantId: v.id("entryVariants") },
  returns: v.null(),
  handler: async (ctx, args) => {
    const target = await loadVariant(ctx, args.variantId);
    const { projectId } = target.environment;
    const { userId } = await requirePermission(ctx, projectId, "content:update");
    const stages = stagesOf(await allVariantDocs(ctx, target.variant._id));
    if (stages.some((stage) => stage !== DRAFT)) {
      await requirePermission(ctx, projectId, "content:publish");
    }
    await removeVariant(ctx, { ...target, userId });
    return null;
  },
});

/** Variants cleaned up per run of `cleanModel`. */
const CLEAN_BATCH = 50;

/**
 * After a schema change (lib/changesets.ts): deletes every variant of a model that no longer
 * has variants, and otherwise drops the values of fields that stopped varying (or whose
 * localization changed) from its variants' documents. Batched and idempotent.
 */
export const cleanModel = internalMutation({
  args: {
    environmentId: v.id("environments"),
    modelId: v.string(),
    cursor: v.union(v.string(), v.null()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const model = await loadModel(ctx, args.environmentId, args.modelId);
    const fields = model ? variantFields(model) : [];
    const page = await ctx.db
      .query("entryVariants")
      .withIndex("by_env_model", (q) =>
        q.eq("environmentId", args.environmentId).eq("modelId", args.modelId),
      )
      .paginate({ numItems: CLEAN_BATCH, cursor: args.cursor });
    for (const variant of page.page) {
      if (fields.length === 0) {
        await deleteVariantEverywhere(ctx, variant._id);
        continue;
      }
      for (const doc of await allVariantDocs(ctx, variant._id)) {
        const data = Object.fromEntries(
          Object.entries(doc.data).filter(([fieldId]) =>
            fields.some((field) => field.id === fieldId && fieldLivesIn(field, doc.locale)),
          ),
        );
        if (model && Object.keys(data).length !== Object.keys(doc.data).length) {
          await ctx.db.patch(doc._id, { data });
          await trackVariantAssets(ctx, { ...doc, data }, model);
        }
      }
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.variants.cleanModel, {
        ...args,
        cursor: page.continueCursor,
      });
    }
    return null;
  },
});
