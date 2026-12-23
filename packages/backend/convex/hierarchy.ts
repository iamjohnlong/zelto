import { MAX_HIERARCHY_DEPTH } from "@zelto/core";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type QueryCtx } from "./_generated/server";
import { requirePermission } from "./lib/access";
import { audit } from "./lib/audit";
import { actorGuard, allowedLocales, type ContentGuard, canReadEntry } from "./lib/contentRules";
import { describeEntry, entryReadable, localeChain, readsWholeModel } from "./lib/entryView";
import { DRAFT } from "./lib/entryWrites";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import {
  ANCESTOR_FIELD,
  assertCanMove,
  childEntries,
  entryAncestors,
  failParent,
  hasChildren,
  rebuildHierarchyRows,
  scheduleSubtree,
} from "./lib/hierarchy";
import { getModelByApiId, loadModel, loadSnapshot } from "./lib/snapshot";

/**
 * Hierarchies (MOD-16, docs/TAXONOMIES.md): moving entries under a parent, the tree the Studio
 * shows, breadcrumbs, and the batched jobs that keep the hierarchy index rows current.
 */

/** Entries per run of a job that rebuilds every document of an entry. */
const ENTRY_BATCH = 50;
/** Documents per run of a job that rebuilds one document at a time. */
const DOCUMENT_BATCH = 200;
/** Children one level of the tree reads to count those a role with conditional rules can see. */
const COUNT_READS = 500;

const nodeV = v.object({
  id: v.id("entries"),
  title: v.union(v.string(), v.null()),
  documentInStages: v.array(v.string()),
  updatedAt: v.number(),
  hasChildren: v.boolean(),
  /**
   * How many children the caller can read (counted up to 1000): the tree view's count. Null when
   * telling would take reading too many; `hasChildren` is then true, and opening it shows them.
   */
  childCount: v.union(v.number(), v.null()),
  /** The path in DRAFT, when the model has a slug field. */
  path: v.union(v.string(), v.null()),
});

/** The tree nodes of `entries`, read in DRAFT; entries the caller can't read are left out. */
async function nodesOf(
  ctx: QueryCtx,
  environment: Doc<"environments">,
  userId: string,
  entries: readonly Doc<"entries">[],
  locale: string,
) {
  const snapshot = await loadSnapshot(ctx, environment._id);
  const guard = await actorGuard(ctx, environment, userId, snapshot);
  const chain = localeChain(environment, locale);
  const read = { snapshot, stage: DRAFT, chain, guard };
  let reads = COUNT_READS;
  const countReadable = async (modelId: string, children: readonly Doc<"entries">[]) => {
    if (children.length === 0 || readsWholeModel(read, modelId)) return children.length;
    if (children.length > reads) return null;
    reads -= children.length;
    const readable = await Promise.all(
      children.map((child) => entryReadable(ctx, read, child._id)),
    );
    return readable.filter(Boolean).length;
  };
  const nodes = await Promise.all(
    entries.map(async (entry) => {
      const view = await describeEntry(ctx, { ...read, entry });
      if (!view) return null;
      const model = snapshot.models.find((candidate) => candidate.id === entry.modelId);
      const titleField = model?.fields.find((field) => field.id === model.titleFieldId);
      const title = titleField ? view.data[titleField.apiId] : undefined;
      const childCount = await countReadable(
        entry.modelId,
        await childEntries(ctx, environment._id, entry.modelId, entry._id),
      );
      return {
        id: view.id,
        title: typeof title === "string" && title !== "" ? title : null,
        documentInStages: view.documentInStages,
        updatedAt: view.updatedAt,
        hasChildren: childCount !== 0,
        childCount,
        path: view.hierarchy?.path ?? null,
      };
    }),
  );
  return nodes.filter((node) => node !== null);
}

/** Those of `ids` (entries of one model) the guard can read in some locale of their draft. */
async function readableIds(
  ctx: QueryCtx,
  guard: ContentGuard,
  modelId: string,
  ids: readonly Id<"entries">[],
): Promise<Id<"entries">[]> {
  if (!guard.limitsRead) return [...ids];
  const readable = await Promise.all(
    ids.map(async (id) => {
      const entry = { _id: id, modelId };
      return (await allowedLocales(ctx, guard, { entry, action: "read", stage: DRAFT }))?.length;
    }),
  );
  return ids.filter((_, index) => readable[index] !== 0);
}

/** The children of an entry (or the roots, for null), in order: one level of the tree view. */
export const children = query({
  args: {
    environmentId: v.id("environments"),
    modelApiId: v.string(),
    parentId: v.union(v.id("entries"), v.null()),
    locale: v.string(),
  },
  returns: v.array(nodeV),
  handler: async (ctx, args) => {
    const environment = await ctx.db.get(args.environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    const snapshot = await loadSnapshot(ctx, environment._id);
    const model = getModelByApiId(snapshot, args.modelApiId);
    const entries = await childEntries(ctx, environment._id, model.id, args.parentId ?? undefined);
    return await nodesOf(ctx, environment, userId, entries, args.locale);
  },
});

/**
 * An entry's ancestors (root first) for breadcrumbs, with its parent's id. Null for an entry the
 * caller can't read; ancestors they can't read are left out, a parent's id included.
 */
export const breadcrumbs = query({
  args: { entryId: v.id("entries"), locale: v.string() },
  returns: v.union(
    v.null(),
    v.object({ parentId: v.union(v.id("entries"), v.null()), ancestors: v.array(nodeV) }),
  ),
  handler: async (ctx, args) => {
    const entry = await ctx.db.get(args.entryId);
    if (!entry) return null;
    const environment = await ctx.db.get(entry.environmentId);
    if (!environment) return null;
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    const guard = await actorGuard(ctx, environment, userId);
    if (!(await canReadEntry(ctx, guard, { entry }))) return null;
    const nodes = await nodesOf(
      ctx,
      environment,
      userId,
      await entryAncestors(ctx, entry),
      args.locale,
    );
    const parent = nodes.find((node) => node.id === entry.parentId);
    return { parentId: parent?.id ?? null, ancestors: nodes };
  },
});

/**
 * The ids of the entries below an entry (read from the DRAFT index rows) that the caller can
 * read, up to 1000 looked at: the Studio's parent picker leaves them out, since an entry can't
 * move under its descendants.
 */
export const descendants = query({
  args: { entryId: v.id("entries") },
  returns: v.array(v.id("entries")),
  handler: async (ctx, args) => {
    const entry = await ctx.db.get(args.entryId);
    if (!entry) return [];
    const environment = await ctx.db.get(entry.environmentId);
    if (!environment) return [];
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    const guard = await actorGuard(ctx, environment, userId);
    if (!(await canReadEntry(ctx, guard, { entry }))) return [];
    const rows = await ctx.db
      .query("fieldIndex")
      .withIndex("by_value", (q) =>
        q
          .eq("environmentId", environment._id)
          .eq("modelId", entry.modelId)
          .eq("stage", DRAFT)
          .eq("locale", "*")
          .eq("fieldId", ANCESTOR_FIELD)
          .eq("value", entry._id),
      )
      .take(1000);
    return await readableIds(ctx, guard, entry.modelId, [
      ...new Set(rows.map((row) => row.entryId)),
    ]);
  },
});

/**
 * Moves an entry under `parentId` (null: to the top level) at `index` among its new siblings.
 * Refused when the parent is the entry itself or one of its descendants, or too deep. Every
 * locale and stage shares the structure, so the caller must be allowed to update the entry in
 * every locale, and no workflow step may lock it; the new parent only has to be readable.
 */
export const move = mutation({
  args: {
    entryId: v.id("entries"),
    parentId: v.union(v.id("entries"), v.null()),
    index: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const entry = await ctx.db.get(args.entryId);
    if (!entry || entry.deletedAt !== undefined) fail("NOT_FOUND", "Entry not found");
    const environment = await ctx.db.get(entry.environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    const { userId } = await requirePermission(ctx, environment.projectId, "content:update");
    const model = await loadModel(ctx, environment._id, entry.modelId);
    if (!model?.hierarchical) fail("VALIDATION_FAILED", "This model isn't hierarchical");
    const parentId = args.parentId ?? undefined;
    await assertCanMove(ctx, { entry, environment, userId, model, parentId });

    let depth = 0;
    if (args.parentId !== null) {
      const parent = await ctx.db.get(args.parentId);
      if (
        !parent ||
        parent.deletedAt !== undefined ||
        parent.environmentId !== entry.environmentId ||
        parent.modelId !== entry.modelId
      ) {
        failParent(model);
      }
      const ancestors = await entryAncestors(ctx, parent);
      if (parent._id === entry._id || ancestors.some((ancestor) => ancestor._id === entry._id)) {
        fail("VALIDATION_FAILED", "An entry can't move under itself or one of its descendants");
      }
      depth = ancestors.length + 1;
    }
    if (depth >= MAX_HIERARCHY_DEPTH) {
      fail("VALIDATION_FAILED", `Entries nest at most ${MAX_HIERARCHY_DEPTH} levels deep`);
    }

    // Number the new siblings in order, with the entry at `index`.
    const siblings = (await childEntries(ctx, environment._id, model.id, parentId)).filter(
      (sibling) => sibling._id !== entry._id,
    );
    const index = Math.min(Math.max(Math.round(args.index), 0), siblings.length);
    siblings.splice(index, 0, entry);
    const moved = entry.parentId !== parentId;
    for (const [position, sibling] of siblings.entries()) {
      if (sibling._id === entry._id) {
        await ctx.db.patch(entry._id, { parentId, position });
      } else if (sibling.position !== position) {
        await ctx.db.patch(sibling._id, { position });
      }
    }
    if (!moved) return null;

    // The entry's rows now, its descendants' in batches.
    const docs = await ctx.db
      .query("entryDocuments")
      .withIndex("by_entry_stage_locale", (q) => q.eq("entryId", entry._id))
      .collect();
    for (const doc of docs) await rebuildHierarchyRows(ctx, doc, model);
    if (await hasChildren(ctx, entry)) await scheduleSubtree(ctx, entry);
    await audit(ctx, {
      projectId: environment.projectId,
      environmentId: environment._id,
      actorId: userId,
      action: "entry.move",
      targetType: "entry",
      targetId: entry._id,
      details: { model: model.apiId, parentId: args.parentId },
    });
    return null;
  },
});

/**
 * Rebuilds the hierarchy rows of the descendants of the entries in `queue`, level by level:
 * each run takes queued entries, rebuilds their children's documents and queues the children.
 */
export const rebuildSubtree = internalMutation({
  args: {
    environmentId: v.id("environments"),
    modelId: v.string(),
    queue: v.array(v.id("entries")),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const model = await loadModel(ctx, args.environmentId, args.modelId);
    if (!model?.hierarchical) return null;
    const queue = [...args.queue];
    let entries = 0;
    while (queue.length > 0 && entries < ENTRY_BATCH) {
      const parentId = queue.shift() as Id<"entries">;
      for (const child of await childEntries(ctx, args.environmentId, model.id, parentId)) {
        const docs = await ctx.db
          .query("entryDocuments")
          .withIndex("by_entry_stage_locale", (q) => q.eq("entryId", child._id))
          .collect();
        for (const doc of docs) await rebuildHierarchyRows(ctx, doc, model);
        queue.push(child._id);
        entries++;
      }
    }
    if (queue.length > 0) {
      await ctx.scheduler.runAfter(0, internal.hierarchy.rebuildSubtree, { ...args, queue });
    }
    return null;
  },
});

/**
 * Rebuilds (or, when the model is no longer hierarchical, removes) the hierarchy rows of every
 * document of a model: after the hierarchy was turned on or off, or its slug field changed.
 */
export const rebuildModel = internalMutation({
  args: {
    environmentId: v.id("environments"),
    modelId: v.string(),
    cursor: v.union(v.string(), v.null()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const model = await loadModel(ctx, args.environmentId, args.modelId);
    const page = await ctx.db
      .query("entryDocuments")
      .withIndex("by_list", (q) =>
        q.eq("environmentId", args.environmentId).eq("modelId", args.modelId),
      )
      .paginate({ numItems: DOCUMENT_BATCH, cursor: args.cursor });
    for (const doc of page.page) await rebuildHierarchyRows(ctx, doc, model);
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.hierarchy.rebuildModel, {
        ...args,
        cursor: page.continueCursor,
      });
    } else if (!model?.hierarchical) {
      await ctx.scheduler.runAfter(0, internal.hierarchy.clearParents, { ...args, cursor: null });
    }
    return null;
  },
});

/** After a hierarchy was turned off: every entry of the model goes back to the top level. */
export const clearParents = internalMutation({
  args: {
    environmentId: v.id("environments"),
    modelId: v.string(),
    cursor: v.union(v.string(), v.null()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const model = await loadModel(ctx, args.environmentId, args.modelId);
    if (model?.hierarchical) return null;
    const page = await ctx.db
      .query("entries")
      .withIndex("by_env_model", (q) =>
        q.eq("environmentId", args.environmentId).eq("modelId", args.modelId),
      )
      .paginate({ numItems: DOCUMENT_BATCH, cursor: args.cursor });
    for (const entry of page.page) {
      if (entry.parentId !== undefined || entry.position !== undefined) {
        await ctx.db.patch(entry._id, { parentId: undefined, position: undefined });
      }
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.hierarchy.clearParents, {
        ...args,
        cursor: page.continueCursor,
      });
    }
    return null;
  },
});
