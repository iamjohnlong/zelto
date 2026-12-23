import { HEX_COLOR, PRODUCT_NAME_MAX_LENGTH } from "@zelto/core";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalQuery, type MutationCtx, type QueryCtx } from "./_generated/server";
import { permissionsOf, requirePermission } from "./lib/access";
import { deleteFilesIfUnused, requireUnusedFile } from "./lib/assetStorage";
import { themeImageUrl } from "./lib/assetUrls";
import { audit } from "./lib/audit";
import { currentUserId } from "./lib/auth";
import { instanceAudit, requireInstanceAdmin } from "./lib/directory";
import { mutation, query } from "./lib/functions";

/**
 * Studio theming (EXT-07, docs/THEMING.md): the install's product name, logo, favicon and
 * accent colour, set by instance owners and admins on the Organization page, and a project's,
 * set in its settings, which win inside the project. Unset values fall back to the install's,
 * then to Zelto's defaults. The install's theme is public: the sign-in page shows it.
 */

const MAX_IMAGE_BYTES = 1024 * 1024;
const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif", "image/svg+xml"];
const FAVICON_TYPES = [...IMAGE_TYPES, "image/x-icon", "image/vnd.microsoft.icon"];

const themeV = v.object({
  productName: v.union(v.string(), v.null()),
  accentColor: v.union(v.string(), v.null()),
  logoUrl: v.union(v.string(), v.null()),
  faviconUrl: v.union(v.string(), v.null()),
});

/** A stored image; its storage id only for those who can change the theme. */
const imageV = v.object({ storageId: v.optional(v.id("_storage")), url: v.string() });

const settingsV = v.object({
  productName: v.union(v.string(), v.null()),
  accentColor: v.union(v.string(), v.null()),
  logo: v.union(imageV, v.null()),
  favicon: v.union(imageV, v.null()),
  canEdit: v.boolean(),
  /** For a project: the install's theme, which its unset values fall back to. */
  inherited: themeV,
});

async function rowOf(ctx: QueryCtx, projectId: Id<"projects"> | undefined) {
  return await ctx.db
    .query("branding")
    .withIndex("by_project", (q) => q.eq("projectId", projectId))
    .unique();
}

/**
 * The file behind a theme image's route (lib/assetUrls.ts `themeImageUrl`): the theme's current
 * logo or favicon when `version` is its hash, which only those who were given the URL know.
 */
export const imageFile = internalQuery({
  args: { themeId: v.string(), kind: v.string(), version: v.string() },
  returns: v.union(v.id("_storage"), v.null()),
  handler: async (ctx, { themeId, kind, version }) => {
    const id = ctx.db.normalizeId("branding", themeId);
    const theme = id && (await ctx.db.get(id));
    const storageId =
      kind === "logo"
        ? theme?.logoStorageId
        : kind === "favicon"
          ? theme?.faviconStorageId
          : undefined;
    const file = storageId ? await ctx.db.system.get("_storage", storageId) : null;
    return file && file.sha256 === version ? file._id : null;
  },
});

/**
 * The theme in effect: the project's (by slug, for its members) over the install's. Anyone may
 * read the install's; a project's settings stay private to its members.
 */
export const current = query({
  args: { projectSlug: v.optional(v.string()) },
  returns: themeV,
  handler: async (ctx, { projectSlug }) => {
    const instance = await rowOf(ctx, undefined);
    let project: Doc<"branding"> | null = null;
    if (projectSlug !== undefined) {
      const [userId, row] = await Promise.all([
        currentUserId(ctx),
        ctx.db
          .query("projects")
          .withIndex("by_slug", (q) => q.eq("slug", projectSlug))
          .unique(),
      ]);
      if (userId && row && (await permissionsOf(ctx, row._id, userId))) {
        project = await rowOf(ctx, row._id);
      }
    }
    return {
      productName: project?.productName ?? instance?.productName ?? null,
      accentColor: project?.accentColor ?? instance?.accentColor ?? null,
      logoUrl: await themeImageUrl(ctx, project?.logoStorageId ? project : instance, "logo"),
      faviconUrl: await themeImageUrl(
        ctx,
        project?.faviconStorageId ? project : instance,
        "favicon",
      ),
    };
  },
});

/** Fails unless the caller may change the install's theme (no project) or the project's. */
async function requireEditor(ctx: QueryCtx, projectId: Id<"projects"> | undefined) {
  if (projectId === undefined)
    return (await requireInstanceAdmin(ctx, { allowAdmin: true })).userId;
  return (await requirePermission(ctx, projectId, "settings:write")).userId;
}

/** The stored theme of the install (no project) or of a project, for its settings form. */
export const settings = query({
  args: { projectId: v.optional(v.id("projects")) },
  returns: settingsV,
  handler: async (ctx, { projectId }) => {
    let canEdit: boolean;
    if (projectId === undefined) {
      canEdit = await requireInstanceAdmin(ctx, { allowAdmin: true }).then(
        () => true,
        () => false,
      );
    } else {
      const { permissions } = await requirePermission(ctx, projectId, "settings:read");
      canEdit = permissions.includes("settings:write");
    }
    const row = await rowOf(ctx, projectId);
    const instance = projectId === undefined ? null : await rowOf(ctx, undefined);
    const file = async (kind: "logo" | "favicon") => {
      const storageId = kind === "logo" ? row?.logoStorageId : row?.faviconStorageId;
      const url = await themeImageUrl(ctx, row, kind);
      if (!storageId || !url) return null;
      return canEdit ? { storageId, url } : { url };
    };
    return {
      productName: row?.productName ?? null,
      accentColor: row?.accentColor ?? null,
      logo: await file("logo"),
      favicon: await file("favicon"),
      canEdit,
      inherited: {
        productName: instance?.productName ?? null,
        accentColor: instance?.accentColor ?? null,
        logoUrl: await themeImageUrl(ctx, instance, "logo"),
        faviconUrl: await themeImageUrl(ctx, instance, "favicon"),
      },
    };
  },
});

/** An upload URL for a logo or favicon; `update` checks the file. */
export const generateUploadUrl = mutation({
  args: { projectId: v.optional(v.id("projects")) },
  returns: v.string(),
  handler: async (ctx, { projectId }) => {
    await requireEditor(ctx, projectId);
    return await ctx.storage.generateUploadUrl();
  },
});

/** What's wrong with an uploaded image, or null when it will do. */
async function imageProblem(
  ctx: MutationCtx,
  storageId: Id<"_storage">,
  types: string[],
): Promise<string | null> {
  const file = await ctx.db.system.get(storageId);
  if (!file) return "The upload wasn't found; try again";
  return types.includes(file.contentType ?? "") && file.size <= MAX_IMAGE_BYTES
    ? null
    : "Upload a PNG, JPEG, WebP, GIF or SVG image of up to 1 MB";
}

/** A setting that can't be saved: the field and why. */
const updateErrorV = v.object({ field: v.string(), message: v.string() });

/**
 * Replaces the theme of the install (no project) or a project. Null clears a setting, so it
 * falls back again; replaced and cleared images are deleted. New images must be fresh uploads: a
 * file that's in use anywhere fails the save, and stays.
 *
 * Invalid values don't throw: the mutation answers `{ error }` after deleting the images
 * uploaded for this save, so a rejected upload never stays in storage (a thrown error would
 * roll the deletion back).
 */
export const update = mutation({
  args: {
    projectId: v.optional(v.id("projects")),
    productName: v.union(v.string(), v.null()),
    accentColor: v.union(v.string(), v.null()),
    logoStorageId: v.union(v.id("_storage"), v.null()),
    faviconStorageId: v.union(v.id("_storage"), v.null()),
  },
  returns: v.union(v.null(), v.object({ error: updateErrorV })),
  handler: async (ctx, { projectId, ...args }) => {
    const userId = await requireEditor(ctx, projectId);
    const row = await rowOf(ctx, projectId);
    // Images uploaded for this save: not stored in the theme yet.
    const uploads = [
      { id: args.logoStorageId, current: row?.logoStorageId, field: "logo", types: IMAGE_TYPES },
      {
        id: args.faviconStorageId,
        current: row?.faviconStorageId,
        field: "favicon",
        types: FAVICON_TYPES,
      },
    ].flatMap(({ id, current, ...rest }) => (id && id !== current ? [{ id, ...rest }] : []));
    for (const { id, field } of uploads) {
      await requireUnusedFile(ctx, { storageId: id }, { field });
    }
    const productName = args.productName?.trim() || null;
    const accentColor = args.accentColor?.trim().toLowerCase() || null;
    let error: { field: string; message: string } | null = null;
    if (productName && productName.length > PRODUCT_NAME_MAX_LENGTH) {
      error = {
        field: "productName",
        message: `Keep the name to ${PRODUCT_NAME_MAX_LENGTH} characters`,
      };
    } else if (accentColor && !HEX_COLOR.test(accentColor)) {
      error = { field: "accentColor", message: "Enter a colour as #rrggbb" };
    }
    for (const upload of uploads) {
      if (error) break;
      const problem = await imageProblem(ctx, upload.id, upload.types);
      if (problem) error = { field: upload.field, message: problem };
    }
    if (error) {
      await deleteFilesIfUnused(
        ctx,
        uploads.map(({ id }) => ({ storageId: id })),
      );
      return { error };
    }
    const values = {
      productName: productName ?? undefined,
      accentColor: accentColor ?? undefined,
      logoStorageId: args.logoStorageId ?? undefined,
      faviconStorageId: args.faviconStorageId ?? undefined,
    };
    const reset = Object.values(values).every((value) => value === undefined);
    if (reset) {
      if (row) await ctx.db.delete(row._id);
    } else if (row) {
      await ctx.db.patch(row._id, { ...values, updatedBy: userId });
    } else {
      await ctx.db.insert("branding", {
        ...(projectId ? { projectId } : {}),
        ...values,
        updatedBy: userId,
      });
    }
    await deleteFilesIfUnused(
      ctx,
      [row?.logoStorageId, row?.faviconStorageId].flatMap((storageId) =>
        storageId ? [{ storageId }] : [],
      ),
    );
    const details = { productName, accentColor, reset };
    if (projectId) {
      await audit(ctx, {
        projectId,
        actorId: userId,
        action: "branding.update",
        targetType: "branding",
        targetId: projectId,
        details,
      });
    } else {
      await instanceAudit(ctx, {
        actorId: userId,
        action: "branding.update",
        targetType: "branding",
        targetId: "instance",
        details,
      });
    }
    return null;
  },
});
