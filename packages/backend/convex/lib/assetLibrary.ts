import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { deleteFilesIfUnused, fileRefOf, hasPublicAddress } from "./assetStorage";
import { fail } from "./errors";

/**
 * Asset library organisation (docs/ASSETS.md): tags, folder paths, the search text, and
 * cleaning up an asset's files and an environment's library rows.
 */

/** Most tags one asset carries. */
export const MAX_TAGS = 32;
const MAX_TAG_LENGTH = 48;
/** Folders nest at most this deep. */
export const MAX_FOLDER_DEPTH = 8;
/** Files kept from before replacements, per asset. */
export const MAX_PREVIOUS_FILES = 10;

/** Hex from the base64 SHA-256 Convex storage keeps (exports, webhooks). */
export const sha256Hex = (base64: string) =>
  Array.from(atob(base64), (char) => char.charCodeAt(0).toString(16).padStart(2, "0")).join("");

/** A tag as stored: trimmed, single-spaced, lower case. Fails for empty or overlong tags. */
export function normalizeTag(tag: string): string {
  const normalized = tag.trim().replace(/\s+/g, " ").toLowerCase();
  if (!normalized || normalized.length > MAX_TAG_LENGTH || normalized.includes(",")) {
    fail(
      "VALIDATION_FAILED",
      `A tag has 1 to ${MAX_TAG_LENGTH} characters and no commas: "${tag}"`,
      { field: "tags" },
    );
  }
  return normalized;
}

/** File name, titles, alt texts and tags, for the library's search. */
export const searchTextOf = (asset: Pick<Doc<"assets">, "fileName" | "alt" | "title" | "tags">) =>
  [
    asset.fileName,
    ...Object.values(asset.title),
    ...Object.values(asset.alt),
    ...(asset.tags ?? []),
  ].join("\n");

/**
 * Makes a query that searches an environment's assets run again when any of them is written,
 * the asset twin of `watchSearchScope` (lib/entryStore.ts): the local Convex backend invalidates
 * neither the subscription nor the cached result of a search when a document starts to match it.
 * Every write moves its asset to the newest `updatedAt`, which the range read here covers.
 */
export async function watchAssetSearch(ctx: QueryCtx, environmentId: Id<"environments">) {
  await ctx.db
    .query("assets")
    .withIndex("by_env_updated", (q) => q.eq("environmentId", environmentId))
    .order("desc")
    .first();
}

/** Gives an asset exactly `tags` (normalized, deduplicated), with its tag links and search text. */
export async function setAssetTags(
  ctx: MutationCtx,
  asset: Doc<"assets">,
  tags: readonly string[],
): Promise<void> {
  const next = [...new Set(tags.map(normalizeTag))].sort();
  if (next.length > MAX_TAGS) {
    fail("VALIDATION_FAILED", `An asset has at most ${MAX_TAGS} tags`, { field: "tags" });
  }
  const links = await ctx.db
    .query("assetTagLinks")
    .withIndex("by_asset", (q) => q.eq("assetId", asset._id))
    .collect();
  for (const link of links) {
    if (!next.includes(link.tag)) await ctx.db.delete(link._id);
  }
  for (const tag of next) {
    if (!links.some((link) => link.tag === tag)) {
      await ctx.db.insert("assetTagLinks", {
        environmentId: asset.environmentId,
        tag,
        assetId: asset._id,
      });
    }
  }
  await ctx.db.patch(asset._id, {
    tags: next,
    searchText: searchTextOf({ ...asset, tags: next }),
    updatedAt: Date.now(),
  });
}

/** A folder's path from the root, like `Marketing/Banners`; null for the root. */
export async function folderPath(
  ctx: QueryCtx,
  folderId: Id<"assetFolders"> | undefined,
): Promise<string | null> {
  const names: string[] = [];
  let current = folderId;
  while (current && names.length < MAX_FOLDER_DEPTH + 1) {
    const folder: Doc<"assetFolders"> | null = await ctx.db.get(current);
    if (!folder) break;
    names.unshift(folder.name);
    current = folder.parentId;
  }
  return names.length > 0 ? names.join("/") : null;
}

/** The folder a path names (`Marketing/Banners`): its id, undefined for the root, null if none. */
export async function folderIdByPath(
  ctx: QueryCtx,
  environmentId: Id<"environments">,
  path: string,
): Promise<Id<"assetFolders"> | undefined | null> {
  let folderId: Id<"assetFolders"> | undefined;
  for (const name of path
    .split("/")
    .map((part) => part.trim())
    .filter(Boolean)) {
    const parentId = folderId;
    const folder = await ctx.db
      .query("assetFolders")
      .withIndex("by_env_parent", (q) =>
        q.eq("environmentId", environmentId).eq("parentId", parentId).eq("name", name),
      )
      .first();
    if (!folder) return null;
    folderId = folder._id;
  }
  return folderId;
}

/**
 * The newest `limit` assets of an environment for the content APIs, optionally of one kind, in
 * one folder (by path; "" for the root) and carrying at least one of `tags`.
 */
export async function listLibraryAssets(
  ctx: QueryCtx,
  environmentId: Id<"environments">,
  filters: {
    kind?: Doc<"assets">["kind"];
    folderPath?: string;
    tags?: readonly string[];
    limit: number;
  },
): Promise<Doc<"assets">[]> {
  const { kind, limit } = filters;
  const folderId =
    filters.folderPath === undefined
      ? undefined
      : await folderIdByPath(ctx, environmentId, filters.folderPath);
  if (folderId === null) return [];
  const inFolder = (asset: Doc<"assets">) =>
    filters.folderPath === undefined || asset.folderId === folderId;
  const tags = (filters.tags ?? []).map((tag) => tag.trim().toLowerCase()).filter(Boolean);
  if (tags.length > 0) {
    const ids = new Set<Id<"assets">>();
    for (const tag of tags) {
      const links = await ctx.db
        .query("assetTagLinks")
        .withIndex("by_env_tag", (q) => q.eq("environmentId", environmentId).eq("tag", tag))
        .take(1000);
      for (const link of links) ids.add(link.assetId);
    }
    const assets = (await Promise.all([...ids].map((id) => ctx.db.get(id)))).filter(
      (asset): asset is Doc<"assets"> =>
        asset !== null && (!kind || asset.kind === kind) && inFolder(asset),
    );
    return assets.sort((a, b) => b._creationTime - a._creationTime).slice(0, limit);
  }
  if (filters.folderPath !== undefined) {
    const query = ctx.db
      .query("assets")
      .withIndex("by_env_folder", (q) =>
        q.eq("environmentId", environmentId).eq("folderId", folderId),
      )
      .order("desc");
    return await (kind ? query.filter((q) => q.eq(q.field("kind"), kind)) : query).take(limit);
  }
  return await (kind
    ? ctx.db
        .query("assets")
        .withIndex("by_env_kind", (q) => q.eq("environmentId", environmentId).eq("kind", kind))
    : ctx.db.query("assets").withIndex("by_env", (q) => q.eq("environmentId", environmentId))
  )
    .order("desc")
    .take(limit);
}

/** Deletes the files of deleted assets (current and replaced ones) unless still in use. */
export async function deleteAssetFiles(
  ctx: MutationCtx,
  assets: readonly Doc<"assets">[],
): Promise<void> {
  for (const wasPublic of [true, false]) {
    await deleteFilesIfUnused(
      ctx,
      assets
        .filter((asset) => hasPublicAddress(asset) === wasPublic)
        .flatMap((asset) => [asset, ...(asset.previousFiles ?? [])].map(fileRefOf)),
      wasPublic,
    );
  }
}

/** Deletes an asset's tag links; its usage rows go with the entries that hold them. */
export async function deleteAssetRows(ctx: MutationCtx, assetId: Id<"assets">): Promise<void> {
  const links = await ctx.db
    .query("assetTagLinks")
    .withIndex("by_asset", (q) => q.eq("assetId", assetId))
    .collect();
  for (const link of links) await ctx.db.delete(link._id);
}

/**
 * Deletes up to `budget` folders, tag links and saved searches of an environment being
 * deleted (convex/maintenance.ts `purgeEnvironment`); returns how many it deleted.
 */
export async function purgeAssetLibraryRows(
  ctx: MutationCtx,
  environmentId: Id<"environments">,
  budget: number,
): Promise<number> {
  const [folders, links, searches] = await Promise.all([
    ctx.db
      .query("assetFolders")
      .withIndex("by_env_parent", (q) => q.eq("environmentId", environmentId))
      .take(budget),
    ctx.db
      .query("assetTagLinks")
      .withIndex("by_env_tag", (q) => q.eq("environmentId", environmentId))
      .take(budget),
    ctx.db
      .query("assetSearches")
      .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
      .take(budget),
  ]);
  const rows = [...folders, ...links, ...searches].slice(0, budget);
  for (const row of rows) await ctx.db.delete(row._id);
  return rows.length;
}
