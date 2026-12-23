import {
  hierarchySlugField,
  joinPath,
  MAX_HIERARCHY_DEPTH,
  MAX_INDEXED_STRING_LENGTH,
  type ModelDef,
  pathSegment,
} from "@zelto/core";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import type { QueryScope, SystemField } from "./contentQuery";
import { actorGuard, allowedLocales, assertCanActOnEntry } from "./contentRules";
import { fail } from "./errors";
import { assertWritable } from "./freezes";
import { assertEditable } from "./workflows";

/**
 * Hierarchies (MOD-16, docs/TAXONOMIES.md). An entry of a hierarchical model has an optional
 * parent (`entries.parentId`) and a position among its siblings. Structure isn't staged: a move
 * shows in every stage at once.
 *
 * Every document of such an entry gets extra `fieldIndex` rows under reserved field ids, so the
 * API's hierarchy filters are indexed equalities:
 * - `sys:parent` (neutral document): the parent's id, or null for a root;
 * - `sys:ancestor` (neutral document): one row per ancestor id, for `_descendants_of`;
 * - `sys:path` (the documents holding the slug field): `/a/b/c` from the slugs of the ancestors
 *   and the entry, read in the same stage and locale. An entry has a path in a stage only when
 *   it and every ancestor are in that stage with a slug. A templated slug that is itself a path
 *   (`guides/install`) gives its last segment, so the tree alone decides the path's depth.
 * When an entry's path changes or it moves, its descendants' rows are rebuilt in batches
 * (convex/hierarchy.ts `rebuildSubtree`), so their paths catch up within moments.
 */

export const PARENT_FIELD = "sys:parent";
export const ANCESTOR_FIELD = "sys:ancestor";
export const PATH_FIELD = "sys:path";
const HIERARCHY_FIELDS: Record<string, true> = {
  [PARENT_FIELD]: true,
  [ANCESTOR_FIELD]: true,
  [PATH_FIELD]: true,
};

type Ctx = QueryCtx | MutationCtx;

/** Where an entry of a hierarchical model sits, as an entry view shows it. */
export interface HierarchyInfo {
  parentId: Id<"entries"> | null;
  /** Root first. */
  ancestorIds: Id<"entries">[];
  /** In the stage read, from the first locale of the chain that has one; see the file comment. */
  path: string | null;
}

export async function describeHierarchy(
  ctx: Ctx,
  entry: Doc<"entries">,
  model: ModelDef,
  stage: string,
  chain: readonly string[],
): Promise<HierarchyInfo> {
  const ancestors = await entryAncestors(ctx, entry);
  const slugField = hierarchySlugField(model);
  let path: string | null = null;
  for (const locale of slugField?.localized ? chain : slugField ? ["*"] : []) {
    const row = await ctx.db
      .query("fieldIndex")
      .withIndex("by_entry", (q) =>
        q.eq("entryId", entry._id).eq("stage", stage).eq("locale", locale),
      )
      .filter((q) => q.eq(q.field("fieldId"), PATH_FIELD))
      .first();
    if (typeof row?.value === "string") {
      path = row.value;
      break;
    }
  }
  return {
    parentId: entry.parentId ?? null,
    ancestorIds: ancestors.map((ancestor) => ancestor._id),
    path,
  };
}

/** The entry's ancestors, root first. */
export async function entryAncestors(ctx: Ctx, entry: Doc<"entries">): Promise<Doc<"entries">[]> {
  const ancestors: Doc<"entries">[] = [];
  let parentId = entry.parentId;
  while (parentId !== undefined && ancestors.length < MAX_HIERARCHY_DEPTH) {
    const parent = await ctx.db.get(parentId);
    if (!parent) break;
    ancestors.unshift(parent);
    parentId = parent.parentId;
  }
  return ancestors;
}

/**
 * The children of an entry (or the roots, for undefined), trashed ones left out: positioned
 * ones in order, then the rest oldest first.
 */
export async function childEntries(
  ctx: Ctx,
  environmentId: Id<"environments">,
  modelId: string,
  parentId: Id<"entries"> | undefined,
  limit = 1000,
): Promise<Doc<"entries">[]> {
  const rows = await ctx.db
    .query("entries")
    .withIndex("by_env_parent", (q) =>
      q.eq("environmentId", environmentId).eq("modelId", modelId).eq("parentId", parentId),
    )
    .take(limit);
  return rows
    .filter((row) => row.deletedAt === undefined)
    .sort(
      (a, b) =>
        (a.position ?? Number.POSITIVE_INFINITY) - (b.position ?? Number.POSITIVE_INFINITY) ||
        a._creationTime - b._creationTime,
    );
}

export async function hasChildren(ctx: Ctx, entry: Doc<"entries">): Promise<boolean> {
  const child = await ctx.db
    .query("entries")
    .withIndex("by_env_parent", (q) =>
      q
        .eq("environmentId", entry.environmentId)
        .eq("modelId", entry.modelId)
        .eq("parentId", entry._id),
    )
    .filter((q) => q.eq(q.field("deletedAt"), undefined))
    .first();
  return child !== null;
}

/** Deleting an entry that has children is refused; they move or go first. */
export async function assertNoChildren(ctx: Ctx, entry: Doc<"entries">): Promise<void> {
  if (await hasChildren(ctx, entry)) {
    fail("CONFLICT", "This entry has child entries: move or delete them first");
  }
}

/** The document's path in its stage and locale, or null (see the file comment). */
async function documentPath(
  ctx: Ctx,
  doc: Doc<"entryDocuments">,
  ancestors: readonly Doc<"entries">[],
  slugFieldId: string,
): Promise<string | null> {
  const slugs: string[] = [];
  for (const ancestor of ancestors) {
    const ancestorDoc = await ctx.db
      .query("entryDocuments")
      .withIndex("by_entry_stage_locale", (q) =>
        q.eq("entryId", ancestor._id).eq("stage", doc.stage).eq("locale", doc.locale),
      )
      .unique();
    const slug = ancestorDoc?.data[slugFieldId];
    if (typeof slug !== "string" || slug === "") return null;
    slugs.push(pathSegment(slug));
  }
  const own = doc.data[slugFieldId];
  if (typeof own !== "string" || own === "") return null;
  const path = joinPath([...slugs, pathSegment(own)]);
  return path.length <= MAX_INDEXED_STRING_LENGTH ? path : null;
}

/** The document's current `sys:path` value, read before its rows are rebuilt. */
export async function indexedPath(ctx: Ctx, doc: Doc<"entryDocuments">): Promise<string | null> {
  const row = await ctx.db
    .query("fieldIndex")
    .withIndex("by_entry", (q) =>
      q.eq("entryId", doc.entryId).eq("stage", doc.stage).eq("locale", doc.locale),
    )
    .filter((q) => q.eq(q.field("fieldId"), PATH_FIELD))
    .first();
  return typeof row?.value === "string" ? row.value : null;
}

/**
 * Inserts the document's hierarchy rows (its other rows are already cleared or kept). Returns
 * its path, so callers can tell whether descendants need rebuilding.
 */
export async function insertHierarchyRows(
  ctx: MutationCtx,
  doc: Doc<"entryDocuments">,
  model: ModelDef,
): Promise<string | null> {
  const entry = await ctx.db.get(doc.entryId);
  if (!entry) return null;
  const ancestors = await entryAncestors(ctx, entry);
  const base = {
    environmentId: doc.environmentId,
    modelId: doc.modelId,
    stage: doc.stage,
    locale: doc.locale,
    entryId: doc.entryId,
  };
  if (doc.locale === "*") {
    await ctx.db.insert("fieldIndex", {
      ...base,
      fieldId: PARENT_FIELD,
      value: entry.parentId ?? null,
    });
    for (const ancestor of ancestors) {
      await ctx.db.insert("fieldIndex", { ...base, fieldId: ANCESTOR_FIELD, value: ancestor._id });
    }
  }
  const slugField = hierarchySlugField(model);
  if (!slugField || slugField.localized === (doc.locale === "*")) return null;
  const path = await documentPath(ctx, doc, ancestors, slugField.id);
  if (path !== null)
    await ctx.db.insert("fieldIndex", { ...base, fieldId: PATH_FIELD, value: path });
  return path;
}

/**
 * Rebuilds a document's hierarchy rows from scratch (moves, model-wide rebuilds); with
 * `hierarchical` false only removes them.
 */
export async function rebuildHierarchyRows(
  ctx: MutationCtx,
  doc: Doc<"entryDocuments">,
  model: ModelDef | null,
): Promise<void> {
  const rows = await ctx.db
    .query("fieldIndex")
    .withIndex("by_entry", (q) =>
      q.eq("entryId", doc.entryId).eq("stage", doc.stage).eq("locale", doc.locale),
    )
    .collect();
  for (const row of rows) if (HIERARCHY_FIELDS[row.fieldId]) await ctx.db.delete(row._id);
  if (model?.hierarchical) await insertHierarchyRows(ctx, doc, model);
}

/**
 * After a document's rows were rebuilt: when its path changed and the entry has children,
 * their paths are rebuilt in batches.
 */
export async function afterPathChange(
  ctx: MutationCtx,
  doc: Doc<"entryDocuments">,
  before: string | null,
  after: string | null,
): Promise<void> {
  if (before === after) return;
  const entry = await ctx.db.get(doc.entryId);
  if (entry && (await hasChildren(ctx, entry))) await scheduleSubtree(ctx, entry);
}

/** Rebuilds the rows of every descendant of `entry`, in batches. */
export async function scheduleSubtree(ctx: MutationCtx, entry: Doc<"entries">): Promise<void> {
  await ctx.scheduler.runAfter(0, internal.hierarchy.rebuildSubtree, {
    environmentId: entry.environmentId,
    modelId: entry.modelId,
    queue: [entry._id],
  });
}

/**
 * What changing an entry's place in the tree needs, before anything is written. Every locale and
 * stage shares the structure, so the rules must allow updating the entry in every locale, no
 * freeze blocks editing and no workflow step locks it. The new parent (when there's one) only
 * has to be readable; one that isn't answers like one that doesn't exist.
 */
export async function assertCanMove(
  ctx: MutationCtx,
  args: {
    entry: Doc<"entries">;
    environment: Doc<"environments">;
    userId: string;
    model: ModelDef;
    parentId: Id<"entries"> | undefined;
  },
): Promise<void> {
  const { entry, environment, userId, model, parentId } = args;
  await assertCanActOnEntry(ctx, { entry, environment, userId, action: "update" });
  await assertWritable(ctx, {
    environment,
    modelId: model.id,
    action: "edit",
    userId,
    entryId: entry._id,
  });
  await assertEditable(ctx, { entry, environment });
  const parent = parentId && (await ctx.db.get(parentId));
  if (!parent || parent.environmentId !== environment._id) return;
  const guard = await actorGuard(ctx, environment, userId);
  const read = { entry: parent, action: "read" as const, stage: "DRAFT" };
  if ((await allowedLocales(ctx, guard, read))?.length === 0) failParent(model);
}

/** The refusal of a parent that isn't an entry of the model, or that the caller can't read. */
export function failParent(model: ModelDef): never {
  fail("VALIDATION_FAILED", `The parent must be an entry of ${model.displayName}`);
}

/**
 * Puts an entry where it sat in a bundle (imports): under `parentId` (undefined: the top level)
 * at its `position` as it was, siblings untouched. A parent that isn't an entry of the same
 * model, would make a cycle or would nest too deep is left out. The caller has checked that it
 * may (`assertCanMove`). Rebuilds the entry's rows; its descendants follow in batches.
 */
export async function placeEntry(
  ctx: MutationCtx,
  entry: Doc<"entries">,
  model: ModelDef,
  parentId: Id<"entries"> | undefined,
  position: number | undefined,
): Promise<void> {
  let parent = parentId;
  if (parent !== undefined) {
    const row = await ctx.db.get(parent);
    const ancestors = row ? await entryAncestors(ctx, row) : [];
    if (
      !row ||
      row.deletedAt !== undefined ||
      row.environmentId !== entry.environmentId ||
      row.modelId !== entry.modelId ||
      row._id === entry._id ||
      ancestors.some((ancestor) => ancestor._id === entry._id) ||
      ancestors.length + 1 >= MAX_HIERARCHY_DEPTH
    ) {
      parent = undefined;
    }
  }
  await ctx.db.patch(entry._id, { parentId: parent, position });
  const docs = await ctx.db
    .query("entryDocuments")
    .withIndex("by_entry_stage_locale", (q) => q.eq("entryId", entry._id))
    .collect();
  for (const doc of docs) await rebuildHierarchyRows(ctx, doc, model);
  if (await hasChildren(ctx, entry)) await scheduleSubtree(ctx, entry);
}

/**
 * When a removed document (an unpublish, a deleted locale) belonged to a parent, its children's
 * paths in that stage go away too.
 */
export async function afterDocumentRemoved(
  ctx: MutationCtx,
  doc: Doc<"entryDocuments">,
): Promise<void> {
  const entry = await ctx.db.get(doc.entryId);
  if (entry && (await hasChildren(ctx, entry))) await scheduleSubtree(ctx, entry);
}

/**
 * Entry ids (up to `limit`) a hierarchy filter's index rows name, in the scope's stage: by
 * parent (null: the top level), by ancestor (`_descendants_of`), or by path.
 */
export async function hierarchyDriverIds(
  scope: QueryScope,
  model: ModelDef,
  name: SystemField,
  value: unknown,
  limit: number,
): Promise<string[]> {
  const fieldId = name === "parent" ? PARENT_FIELD : name === "path" ? PATH_FIELD : ANCESTOR_FIELD;
  const lookup = typeof value === "string" ? value : null;
  const locales = name === "path" && hierarchySlugField(model)?.localized ? scope.chain : ["*"];
  const ids = new Set<string>();
  for (const locale of locales) {
    const rows = await scope.ctx.db
      .query("fieldIndex")
      .withIndex("by_value", (q) =>
        q
          .eq("environmentId", scope.environment._id)
          .eq("modelId", model.id)
          .eq("stage", scope.stage)
          .eq("locale", locale)
          .eq("fieldId", fieldId)
          .eq("value", lookup),
      )
      .take(limit);
    for (const row of rows) ids.add(row.entryId);
  }
  return [...ids];
}
