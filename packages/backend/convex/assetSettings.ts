import { v } from "convex/values";
import type { QueryCtx } from "./_generated/server";
import { migrationV, startMigration } from "./assetMigration";
import { getInstanceRole, requirePermission } from "./lib/access";
import {
  defaultBackend,
  maxAssetBytes,
  multipartThreshold,
  r2Configured,
} from "./lib/assetStorage";
import { storageBackendV } from "./lib/assetStorageSchema";
import { keepsLocation } from "./lib/assetStorageSettings";
import { oversizeTransforms, transformSourceLimits } from "./lib/assetUrls";
import { audit } from "./lib/audit";
import { requireUserId } from "./lib/auth";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";

/**
 * Settings → Assets (docs/ASSETS.md): where the deployment keeps files and its upload and
 * transform limits (from environment variables), the project's photo location setting, and,
 * for instance owners and admins, moving files between storages.
 */

async function isInstanceAdmin(ctx: QueryCtx): Promise<boolean> {
  const role = await getInstanceRole(ctx, await requireUserId(ctx));
  return role === "owner" || role === "admin";
}

export const get = query({
  args: { projectId: v.id("projects") },
  returns: v.object({
    storage: storageBackendV,
    /** `ZELTO_ASSET_STORAGE` asks for R2 but its credentials aren't all set. */
    r2Missing: v.boolean(),
    bucket: v.union(v.string(), v.null()),
    publicUrl: v.union(v.string(), v.null()),
    maxBytes: v.number(),
    multipartThresholdBytes: v.union(v.number(), v.null()),
    transformMaxMegapixels: v.number(),
    transformMaxBytes: v.number(),
    oversizeTransforms: v.union(v.literal("original"), v.literal("refuse")),
    keepLocation: v.boolean(),
    /** Instance owners and admins move files between storages. */
    canMigrate: v.boolean(),
    migrations: v.array(migrationV),
  }),
  handler: async (ctx, { projectId }) => {
    await requirePermission(ctx, projectId, "settings:read");
    const storage = defaultBackend();
    const limits = transformSourceLimits();
    const canMigrate = await isInstanceAdmin(ctx);
    return {
      storage,
      r2Missing: process.env.ZELTO_ASSET_STORAGE === "r2" && !r2Configured(),
      bucket: r2Configured() ? (process.env.R2_BUCKET ?? null) : null,
      publicUrl: process.env.R2_PUBLIC_URL || null,
      maxBytes: maxAssetBytes(storage),
      multipartThresholdBytes: storage === "r2" ? multipartThreshold() : null,
      transformMaxMegapixels: limits.maxMegapixels,
      transformMaxBytes: limits.maxBytes,
      oversizeTransforms: oversizeTransforms(),
      keepLocation: await keepsLocation(ctx, projectId),
      canMigrate,
      migrations: canMigrate ? await ctx.db.query("assetMigrations").order("desc").take(3) : [],
    };
  },
});

/** Whether uploaded photos keep their location (off: it's removed on upload). */
export const setKeepLocation = mutation({
  args: { projectId: v.id("projects"), keepLocation: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { projectId, keepLocation }) => {
    const { userId } = await requirePermission(ctx, projectId, "settings:write");
    const existing = await ctx.db
      .query("assetSettings")
      .withIndex("by_project", (q) => q.eq("projectId", projectId))
      .unique();
    if (existing) await ctx.db.patch(existing._id, { keepLocation, updatedBy: userId });
    else await ctx.db.insert("assetSettings", { projectId, keepLocation, updatedBy: userId });
    await audit(ctx, {
      projectId,
      actorId: userId,
      action: "assets.settings",
      targetType: "project",
      targetId: projectId,
      details: { keepLocation },
    });
    return null;
  },
});

/** Moves every asset file of the install into `to` (instance owners and admins). */
export const migrate = mutation({
  args: { projectId: v.id("projects"), to: storageBackendV },
  returns: v.id("assetMigrations"),
  handler: async (ctx, { projectId, to }) => {
    const { userId } = await requirePermission(ctx, projectId, "settings:read");
    if (!(await isInstanceAdmin(ctx))) {
      fail("FORBIDDEN", "Only instance owners and admins move files between storages");
    }
    const migrationId = await startMigration(ctx, { to, startedBy: userId });
    await audit(ctx, {
      projectId,
      actorId: userId,
      action: "assets.migrate",
      targetType: "project",
      targetId: projectId,
      details: { to },
    });
    return migrationId;
  },
});
