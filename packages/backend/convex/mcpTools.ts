import { assetKindV, type Permission } from "@zelto/core";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type QueryCtx,
} from "./_generated/server";
import { fetchAssetFromUrl, insertAsset, updateAsset } from "./assets";
import { authenticateToken, requireStage } from "./lib/apiTokens";
import {
  folderIdByPath,
  folderPath,
  listLibraryAssets,
  watchAssetSearch,
} from "./lib/assetLibrary";
import { storedFileV } from "./lib/assetStorage";
import { assetFileUrl } from "./lib/assetUrls";
import { audit } from "./lib/audit";
import { actorGuard, type ContentGuard } from "./lib/contentRules";
import { tokenEnvironment } from "./lib/environments";
import { fail } from "./lib/errors";
import {
  type ListedItems,
  listReleaseItems,
  readableReleaseError,
  startRelease,
} from "./lib/publishing";
import { entryActionV } from "./lib/publishingSchema";
import { TOKEN_ACTOR } from "./lib/webhooks";
import { addReleaseItems, createRelease, scheduleRelease } from "./releases";

/**
 * The MCP server's release and asset tools (AI-04, lib/mcp.ts, docs/MCP.md), as the client's
 * token: API tokens and MCP OAuth tokens. Each checks the token's permission and acts as
 * `token:<id>` through the same functions the Studio uses, so validation, the audit log,
 * webhooks and the change feed are the same. Failures throw (the MCP server reports them to the
 * agent) so a write that fails changes nothing.
 */

/** The token's row and environment, when it holds `permission`. */
async function tokenCaller(ctx: QueryCtx, secret: string, permission: Permission) {
  const token = await authenticateToken(ctx, secret, "mcp");
  if (!token) fail("UNAUTHENTICATED", "Invalid or expired token");
  const environment = await tokenEnvironment(ctx, token);
  if (!environment) fail("NOT_FOUND", "Environment not found");
  if (!token.permissions.includes(permission)) {
    fail("FORBIDDEN", `This token can't do that: it needs ${permission}`);
  }
  return { token, environment, actorId: `${TOKEN_ACTOR}${token._id}` };
}
type Caller = Awaited<ReturnType<typeof tokenCaller>>;

/** `tokenCaller` for releases: they plan what happens to drafts, so the token must read DRAFT. */
async function releaseCaller(ctx: QueryCtx, secret: string, permission: Permission) {
  const caller = await tokenCaller(ctx, secret, permission);
  requireStage(caller.token, "DRAFT");
  return caller;
}

const readsContent = ({ token }: Caller) => token.permissions.includes("content:read");

/** A release of the token's environment, by id. */
async function releaseOf(ctx: QueryCtx, environment: Doc<"environments">, id: string) {
  const releaseId = ctx.db.normalizeId("releases", id);
  const release = releaseId ? await ctx.db.get(releaseId) : null;
  if (!release || release.environmentId !== environment._id) {
    fail("NOT_FOUND", "Release not found; list_releases has their ids");
  }
  return release;
}

/** The items of `releases` that `caller` may see, at most 500 of each. */
async function itemsFor(ctx: QueryCtx, caller: Caller, releases: Doc<"releases">[]) {
  const guard = await actorGuard(ctx, caller.environment, caller.actorId);
  return await listReleaseItems(ctx, { guard, stages: caller.token.stages, releases, limit: 500 });
}

/** A release as the tools return it to `caller`. Without content:read, only what names it. */
async function releaseJson(ctx: QueryCtx, caller: Caller, release: Doc<"releases">) {
  if (!readsContent(caller)) {
    return { id: release._id, name: release.name, status: release.status };
  }
  const guard = await actorGuard(ctx, caller.environment, caller.actorId);
  return releaseWithItems(guard, release, (await itemsFor(ctx, caller, [release]))(release));
}

/**
 * A release with its items: `hidden` counts the ones in stages and on entries the token can't
 * read, which are left out; `truncated` says there are more than the request looked at.
 */
function releaseWithItems(guard: ContentGuard, release: Doc<"releases">, listed: ListedItems) {
  return {
    id: release._id,
    name: release.name,
    description: release.description ?? null,
    status: release.status,
    runAt: release.runAt === undefined ? null : new Date(release.runAt).toISOString(),
    allowBatched: release.allowBatched,
    error: readableReleaseError(guard, release) ?? null,
    hidden: listed.hidden,
    truncated: listed.truncated,
    items: listed.items.map((item) => ({
      entryId: item.entryId,
      action: item.action,
      stage: item.stage,
      locales: item.locales ?? null,
      status: item.status,
      error: item.error ?? item.problem ?? null,
    })),
  };
}

export const listReleases = internalQuery({
  args: { token: v.string(), status: v.optional(v.string()) },
  returns: v.any(),
  handler: async (ctx, args) => {
    const caller = await releaseCaller(ctx, args.token, "content:read");
    const rows = await ctx.db
      .query("releases")
      .withIndex("by_env_runAt", (q) => q.eq("environmentId", caller.environment._id))
      .take(200);
    const shown = rows
      .filter((release) => !args.status || release.status === args.status)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const itemsOf = await itemsFor(ctx, caller, shown);
    const guard = await actorGuard(ctx, caller.environment, caller.actorId);
    return {
      releases: shown.map((release) => releaseWithItems(guard, release, itemsOf(release))),
    };
  },
});

export const createReleaseAs = internalMutation({
  args: {
    token: v.string(),
    name: v.string(),
    description: v.optional(v.string()),
    allowBatched: v.optional(v.boolean()),
  },
  returns: v.any(),
  handler: async (ctx, { token, ...args }) => {
    const caller = await releaseCaller(ctx, token, "content:publish");
    const { environment, actorId } = caller;
    const releaseId = await createRelease(ctx, environment, actorId, args);
    const release = await ctx.db.get(releaseId);
    return release ? await releaseJson(ctx, caller, release) : null;
  },
});

export const addToRelease = internalMutation({
  args: {
    token: v.string(),
    releaseId: v.string(),
    entryIds: v.array(v.string()),
    action: entryActionV,
    stage: v.optional(v.string()),
    locales: v.optional(v.array(v.string())),
  },
  returns: v.any(),
  handler: async (ctx, { token: secret, releaseId, entryIds, ...plan }) => {
    const caller = await releaseCaller(ctx, secret, "content:publish");
    const { environment, actorId } = caller;
    const release = await releaseOf(ctx, environment, releaseId);
    const ids: Id<"entries">[] = entryIds.map((id) => {
      const entryId = ctx.db.normalizeId("entries", id);
      if (!entryId) fail("NOT_FOUND", `There's no entry ${id}`);
      return entryId;
    });
    const result = await addReleaseItems(ctx, release, environment, actorId, {
      entryIds: ids,
      ...plan,
    });
    const changed = (await ctx.db.get(release._id)) ?? release;
    return { ...result, release: await releaseJson(ctx, caller, changed) };
  },
});

export const scheduleReleaseAs = internalMutation({
  args: {
    token: v.string(),
    releaseId: v.string(),
    runAt: v.string(),
    timezone: v.optional(v.string()),
  },
  returns: v.any(),
  handler: async (ctx, args) => {
    const caller = await releaseCaller(ctx, args.token, "content:publish");
    const { environment, actorId } = caller;
    const release = await releaseOf(ctx, environment, args.releaseId);
    const runAt = Date.parse(args.runAt);
    if (Number.isNaN(runAt)) fail("VALIDATION_FAILED", "runAt must be an ISO 8601 date and time");
    await scheduleRelease(ctx, release, actorId, runAt, args.timezone);
    const scheduled = (await ctx.db.get(release._id)) ?? release;
    return await releaseJson(ctx, caller, scheduled);
  },
});

export const runReleaseAs = internalMutation({
  args: { token: v.string(), releaseId: v.string() },
  returns: v.any(),
  handler: async (ctx, args) => {
    const caller = await releaseCaller(ctx, args.token, "content:publish");
    const { environment, actorId } = caller;
    const release = await releaseOf(ctx, environment, args.releaseId);
    await startRelease(ctx, release, actorId);
    return { id: release._id, status: "running" };
  },
});

/** An asset a write made or changed, as its tool returns it: only its id without content:read. */
const writtenAsset = async (ctx: QueryCtx, caller: Caller, asset: Doc<"assets">) =>
  readsContent(caller) ? await assetJson(ctx, asset) : { id: asset._id };

/** An asset as the tools return it: its file URL (signed for private ones) and texts. */
async function assetJson(ctx: QueryCtx, asset: Doc<"assets">) {
  return {
    id: asset._id,
    fileName: asset.fileName,
    mimeType: asset.mimeType,
    kind: asset.kind,
    size: asset.size,
    width: asset.width ?? null,
    height: asset.height ?? null,
    alt: asset.alt,
    title: asset.title,
    folder: await folderPath(ctx, asset.folderId),
    tags: asset.tags ?? [],
    visibility: asset.visibility ?? "public",
    url: await assetFileUrl(ctx, asset, { publicRead: false }),
    createdAt: new Date(asset._creationTime).toISOString(),
  };
}

export const listAssets = internalQuery({
  args: {
    token: v.string(),
    search: v.optional(v.string()),
    kind: v.optional(assetKindV),
    folder: v.optional(v.string()),
    tags: v.optional(v.array(v.string())),
    first: v.optional(v.number()),
  },
  returns: v.any(),
  handler: async (ctx, args) => {
    const { environment } = await tokenCaller(ctx, args.token, "content:read");
    const limit = Math.max(1, Math.min(Math.floor(args.first ?? 25), 100));
    const search = args.search?.trim();
    if (search) await watchAssetSearch(ctx, environment._id);
    const rows = search
      ? await ctx.db
          .query("assets")
          .withSearchIndex("search_text", (q) => {
            const base = q.search("searchText", search).eq("environmentId", environment._id);
            return args.kind ? base.eq("kind", args.kind) : base;
          })
          .take(limit)
      : await listLibraryAssets(ctx, environment._id, {
          ...(args.kind ? { kind: args.kind } : {}),
          ...(args.folder !== undefined ? { folderPath: args.folder } : {}),
          ...(args.tags ? { tags: args.tags } : {}),
          limit,
        });
    return { assets: await Promise.all(rows.map((asset) => assetJson(ctx, asset))) };
  },
});

/** An asset of the token's environment, by id. */
async function assetIn(ctx: QueryCtx, environment: Doc<"environments">, id: string) {
  const assetId = ctx.db.normalizeId("assets", id);
  const asset = assetId ? await ctx.db.get(assetId) : null;
  if (!asset || asset.environmentId !== environment._id) fail("NOT_FOUND", "Asset not found");
  return asset;
}

export const getAsset = internalQuery({
  args: { token: v.string(), id: v.string() },
  returns: v.any(),
  handler: async (ctx, args) => {
    const { environment } = await tokenCaller(ctx, args.token, "content:read");
    return await assetJson(ctx, await assetIn(ctx, environment, args.id));
  },
});

/** Whether the token may upload, and the folder a path names; checked before downloading. */
export const checkUpload = internalQuery({
  args: { token: v.string(), folder: v.optional(v.string()) },
  returns: v.union(v.id("assetFolders"), v.null()),
  handler: async (ctx, args) => {
    const { environment } = await tokenCaller(ctx, args.token, "content:create");
    if (!args.folder) return null;
    const folderId = await folderIdByPath(ctx, environment._id, args.folder);
    if (folderId === null) fail("NOT_FOUND", `There's no folder "${args.folder}"`);
    return folderId ?? null;
  },
});

export const insertUploaded = internalMutation({
  args: {
    token: v.string(),
    file: storedFileV,
    fileName: v.string(),
    folderId: v.optional(v.id("assetFolders")),
  },
  returns: v.any(),
  handler: async (ctx, args) => {
    const caller = await tokenCaller(ctx, args.token, "content:create");
    const { environment, actorId } = caller;
    const { assetId, duplicate } = await insertAsset(ctx, environment, actorId, {
      file: args.file,
      fileName: args.fileName,
      ...(args.folderId ? { folderId: args.folderId } : {}),
    });
    const asset = await ctx.db.get(assetId);
    return { duplicate, asset: asset ? await writtenAsset(ctx, caller, asset) : null };
  },
});

/** Downloads a file from a URL into the asset library, as the token. */
export const uploadFromUrl = internalAction({
  args: { token: v.string(), url: v.string(), folder: v.optional(v.string()) },
  returns: v.any(),
  handler: async (ctx, args): Promise<unknown> => {
    const folderId = await ctx.runQuery(internal.mcpTools.checkUpload, {
      token: args.token,
      ...(args.folder ? { folder: args.folder } : {}),
    });
    // Through the SSRF guard, into the deployment's storage (Convex, or R2 when configured).
    const { file, fileName } = await fetchAssetFromUrl(ctx, args.url);
    return await ctx.runMutation(internal.mcpTools.insertUploaded, {
      token: args.token,
      file,
      fileName,
      ...(folderId ? { folderId } : {}),
    });
  },
});

export const updateAssetAs = internalMutation({
  args: {
    token: v.string(),
    id: v.string(),
    fileName: v.optional(v.string()),
    locale: v.optional(v.string()),
    alt: v.optional(v.string()),
    title: v.optional(v.string()),
    tags: v.optional(v.array(v.string())),
    folder: v.optional(v.string()),
  },
  returns: v.any(),
  handler: async (ctx, { token: secret, id, folder, ...change }) => {
    const caller = await tokenCaller(ctx, secret, "content:update");
    const { token, environment, actorId } = caller;
    const asset = await assetIn(ctx, environment, id);
    const folderId =
      folder === undefined ? undefined : await folderIdByPath(ctx, environment._id, folder);
    if (folderId === null) fail("NOT_FOUND", `There's no folder "${folder}"`);
    await updateAsset(
      ctx,
      asset,
      { userId: actorId, permissions: token.permissions },
      { ...change, ...(folder !== undefined ? { folderId: folderId ?? null } : {}) },
    );
    await audit(ctx, {
      projectId: asset.projectId,
      environmentId: asset.environmentId,
      actorId,
      action: "asset.update",
      targetType: "asset",
      targetId: asset._id,
      details: {
        fileName: asset.fileName,
        changed: [...Object.keys(change), ...(folder !== undefined ? ["folder"] : [])],
      },
    });
    const updated = await ctx.db.get(asset._id);
    return updated ? await writtenAsset(ctx, caller, updated) : null;
  },
});
