import { assetKindV } from "@zelto/core";
import { defineTable } from "convex/server";
import { type Infer, v } from "convex/values";

/**
 * Asset organisation, usage and private delivery (docs/ASSETS.md): folders, tag links, saved
 * searches, where assets are used, and the key that signs private asset URLs. `schema.ts`
 * spreads the tables in; the `assets` table itself keeps its place there.
 */

/**
 * Who may fetch an asset's file. `public`: anyone with its URL (the stable URL). `private`: only
 * through expiring signed URLs, never in tokenless reads. `draft`: private until an entry in a
 * stage other than DRAFT uses it.
 */
export const assetVisibilityV = v.union(
  v.literal("public"),
  v.literal("private"),
  v.literal("draft"),
);
export type AssetVisibility = Infer<typeof assetVisibilityV>;

/** A file an asset held before it was replaced; kept so old URLs and transforms keep working. */
export const previousFileV = v.object({
  /** Where it's kept: Convex file storage or an R2 object (lib/assetStorage.ts). */
  storageId: v.optional(v.id("_storage")),
  objectKey: v.optional(v.string()),
  fileName: v.string(),
  mimeType: v.string(),
  size: v.number(),
  sha256: v.string(),
  replacedAt: v.number(),
  replacedBy: v.string(),
});

/** Files waiting to move to a new address, because the one they have was public. */
export const retiringFilesV = v.object({
  files: v.array(
    v.union(v.object({ storageId: v.id("_storage") }), v.object({ objectKey: v.string() })),
  ),
  since: v.number(),
  /** Why the last attempt failed. */
  error: v.optional(v.string()),
});

/** The filter state of a saved search over the asset library. */
export const assetFiltersV = v.object({
  /** A folder's id, "root" for files outside folders; absent: every folder. */
  folderId: v.optional(v.union(v.id("assetFolders"), v.literal("root"))),
  /** Assets with at least one of these tags. */
  tags: v.optional(v.array(v.string())),
  kind: v.optional(assetKindV),
  text: v.optional(v.string()),
  /** Uploaded at or after / before these times (ms). */
  from: v.optional(v.number()),
  to: v.optional(v.number()),
});
export type AssetFilters = Infer<typeof assetFiltersV>;

export const assetTables = {
  /** Folders of an environment's asset library: a tree; an asset lives in one or in the root. */
  assetFolders: defineTable({
    projectId: v.id("projects"),
    environmentId: v.id("environments"),
    name: v.string(),
    /** Absent for top-level folders. */
    parentId: v.optional(v.id("assetFolders")),
    createdBy: v.string(),
  }).index("by_env_parent", ["environmentId", "parentId", "name"]),

  /** One row per (asset, tag): filters by tag and tag autocomplete. Tags live on the asset too. */
  assetTagLinks: defineTable({
    environmentId: v.id("environments"),
    tag: v.string(),
    assetId: v.id("assets"),
  })
    .index("by_env_tag", ["environmentId", "tag"])
    .index("by_asset", ["assetId"]),

  /** Named filter states of the asset library, a person's own or shared with the project. */
  assetSearches: defineTable({
    projectId: v.id("projects"),
    environmentId: v.id("environments"),
    name: v.string(),
    ownerId: v.string(),
    shared: v.boolean(),
    filters: assetFiltersV,
  }).index("by_env", ["environmentId"]),

  /**
   * Where assets are used: one row per (entry document, asset, field path). Maintained with the
   * entry's index rows (lib/entryStore.ts `reindexDocument`), inside components too. A variant's
   * documents have rows of their own, for the assets its rich text embeds.
   */
  assetUsages: defineTable({
    environmentId: v.id("environments"),
    assetId: v.id("assets"),
    entryId: v.id("entries"),
    /** The variant of the entry that uses it; absent for the entry itself. */
    variantId: v.optional(v.id("entryVariants")),
    modelId: v.string(),
    stage: v.string(),
    locale: v.string(),
    /** The document field the asset is in (for purging one field's rows). */
    fieldId: v.string(),
    /** Field ids from the document down to the asset field, through components. */
    path: v.array(v.string()),
  })
    .index("by_asset", ["assetId", "stage"])
    .index("by_doc", ["entryId", "stage", "locale"]),

  /** The deployment's key for signing private asset URLs, unless ZELTO_ASSET_URL_SECRET is set. */
  assetUrlKeys: defineTable({ secret: v.string() }),
};
