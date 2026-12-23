import {
  assetExifV,
  assetKind,
  assetKindV,
  canPublishToStage,
  focalPointV,
  imageSize,
  readExif,
  removeGps,
} from "@zelto/core";
import { paginationOptsValidator, paginationResultValidator } from "convex/server";
import { type Infer, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  action,
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { retireShared } from "./assetMigration";
import { requirePermission } from "./lib/access";
import {
  deleteAssetFiles,
  deleteAssetRows,
  MAX_PREVIOUS_FILES,
  normalizeTag,
  searchTextOf,
  setAssetTags,
  sha256Hex,
  watchAssetSearch,
} from "./lib/assetLibrary";
import {
  type AssetFileRef,
  assetFileRefV,
  backendOf,
  CONVEX_MAX_ASSET_BYTES,
  convexUpload,
  defaultBackend,
  deleteFile,
  deleteFileIfUnused,
  deleteFilesIfUnused,
  editFile,
  fileRefOf,
  hasPublicAddress,
  inRightBucket,
  maxAssetBytes,
  openFile,
  refFields,
  requirePrivateBucket,
  requireUnusedFile,
  type StoredFile,
  sameRef,
  storedFileV,
} from "./lib/assetStorage";
import { storageBackendV } from "./lib/assetStorageSchema";
import { keepsLocation } from "./lib/assetStorageSettings";
import { type AssetVisibility, assetVisibilityV } from "./lib/assetsSchema";
import {
  ensureSigningKey,
  fileWithheld,
  isPubliclyServable,
  signedAssetUrl,
  stableAssetUrl,
  studioFileUrl,
  transformSourceProblemOf,
} from "./lib/assetUrls";
import { isShown, liveStages } from "./lib/assetUsage";
import { audit } from "./lib/audit";
import { recordAssetChange } from "./lib/changes";
import { actorGuard, canActOnEntry, principalOf, restrictionsOf } from "./lib/contentRules";
import { NEUTRAL_LOCALE } from "./lib/entryStore";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import type { Outbound } from "./lib/remoteFetch";
import { publishStagesOf } from "./lib/stages";
import { variantStageDocs } from "./lib/variantStore";
import { canPublishVariant } from "./lib/variants";
import { emitWebhookEvent } from "./lib/webhooks";

/**
 * The asset library: files uploaded to an environment, kept in Convex file storage or an R2
 * bucket (lib/assetStorage.ts). Uploading a file that's already there (same SHA-256) returns
 * the existing asset. Image sizes and photo metadata are read from the file after upload, and
 * locations removed unless the project keeps them; the Studio sends a tiny preview, the
 * dominant color and a suggested focal point. Folders, tags, privacy and replacing files:
 * docs/ASSETS.md.
 */

const formatMb = (bytes: number) => `${Math.round((bytes / 1024 / 1024) * 10) / 10} MB`;
/** Image headers are read from at most this many bytes. */
const HEADER_BYTES = 2 * 1024 * 1024;
const LQIP_PATTERN = /^data:image\/(webp|png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/;
const MAX_LQIP_LENGTH = 4096;
const COLOR_PATTERN = /^#[0-9a-f]{6}$/;
/** Most assets one bulk action changes. */
const MAX_BULK = 100;

export const assetV = v.object({
  _id: v.id("assets"),
  _creationTime: v.number(),
  fileName: v.string(),
  mimeType: v.string(),
  kind: assetKindV,
  size: v.number(),
  width: v.optional(v.number()),
  height: v.optional(v.number()),
  lqip: v.optional(v.string()),
  dominantColor: v.optional(v.string()),
  focalPoint: v.optional(focalPointV),
  /** True while the focal point is a computed suggestion. */
  focalPointAuto: v.boolean(),
  alt: v.record(v.string(), v.string()),
  title: v.record(v.string(), v.string()),
  folderId: v.optional(v.id("assetFolders")),
  tags: v.array(v.string()),
  visibility: assetVisibilityV,
  /** For showing the file: a public asset's file, or a signed URL for any other. */
  url: v.union(v.string(), v.null()),
  /** The stable URL the APIs give; null while the asset isn't served publicly. */
  publicUrl: v.union(v.string(), v.null()),
  /** Files it held before being replaced, newest first. */
  previousFiles: v.array(
    v.object({
      fileName: v.string(),
      mimeType: v.string(),
      size: v.number(),
      replacedAt: v.number(),
    }),
  ),
  /** Photo metadata: camera, lens, exposure, when and (unless removed) where it was taken. */
  exif: v.optional(assetExifV),
  /** The location check (AST-02): `pending` or `failed` while the file isn't served. */
  locationCheck: v.optional(v.union(v.literal("pending"), v.literal("failed"))),
  locationCheckError: v.optional(v.string()),
  /** Where the file is kept. */
  storage: storageBackendV,
  /** Why image transforms serve this original as it is (it's over the size limit), or null. */
  transformLimit: v.union(v.string(), v.null()),
  updatedAt: v.number(),
});

async function environmentOf(ctx: QueryCtx, environmentId: Id<"environments">) {
  const environment = await ctx.db.get(environmentId);
  if (!environment) fail("NOT_FOUND", "Environment not found");
  return environment;
}

async function assetOf(ctx: QueryCtx, assetId: Id<"assets">) {
  const asset = await ctx.db.get(assetId);
  if (!asset) fail("NOT_FOUND", "Asset not found");
  return asset;
}

/** An asset as the Studio sees it, with URLs to show and to share its file. */
async function toView(ctx: QueryCtx, asset: Doc<"assets">) {
  const {
    projectId: _p,
    environmentId: _e,
    storageId: _storage,
    objectKey: _object,
    sha256: _s,
    searchText: _t,
    createdBy: _c,
    retiring: _r,
    ownAddress: _o,
    focalPointAuto,
    tags,
    visibility,
    previousFiles,
    ...view
  } = asset;
  const servable = await isPubliclyServable(ctx, asset);
  // An image whose location check hasn't cleared it isn't shown or shared (AST-02).
  const withheld = fileWithheld(asset);
  return {
    ...view,
    focalPointAuto: focalPointAuto ?? false,
    tags: tags ?? [],
    visibility: visibility ?? "public",
    url: await studioFileUrl(ctx, asset),
    publicUrl: servable && !withheld ? stableAssetUrl(asset) : null,
    previousFiles: (previousFiles ?? []).map(({ fileName, mimeType, size, replacedAt }) => ({
      fileName,
      mimeType,
      size,
      replacedAt,
    })),
    storage: backendOf(fileRefOf(asset)),
    transformLimit: transformSourceProblemOf(asset),
  };
}

/** A focal point given with an upload: within the image, or the upload fails. */
function checkFocalPoint(point: { x: number; y: number } | null | undefined) {
  if (point && !(point.x >= 0 && point.x <= 1 && point.y >= 0 && point.y <= 1)) {
    fail("VALIDATION_FAILED", "A focal point lies between 0 and 1 on both axes");
  }
}

/** The preview and color the Studio computed for an upload, checked. */
function checkPreview(args: { lqip?: string | undefined; dominantColor?: string | undefined }) {
  if (
    args.lqip !== undefined &&
    (args.lqip.length > MAX_LQIP_LENGTH || !LQIP_PATTERN.test(args.lqip))
  ) {
    fail("VALIDATION_FAILED", "The preview must be a small base64 image data URL");
  }
  if (args.dominantColor !== undefined && !COLOR_PATTERN.test(args.dominantColor)) {
    fail("VALIDATION_FAILED", "The dominant color must look like #1e293b");
  }
}

/** A folder of the environment, or a failure. */
async function folderIn(
  ctx: QueryCtx,
  environmentId: Id<"environments">,
  folderId: Id<"assetFolders">,
) {
  const folder = await ctx.db.get(folderId);
  if (!folder || folder.environmentId !== environmentId) fail("NOT_FOUND", "Folder not found");
  return folder;
}

const mimeTypeOf = (contentType: string | undefined) =>
  (contentType ?? "application/octet-stream").split(";")[0]?.trim().toLowerCase() ||
  "application/octet-stream";

/**
 * A URL to upload one file to Convex storage; the upload answers with a storage id for
 * `create`. Uploads straight to R2 start with `assetUploads.start` instead.
 */
export const generateUploadUrl = mutation({
  args: { environmentId: v.id("environments") },
  returns: v.string(),
  handler: async (ctx, { environmentId }) => {
    const environment = await environmentOf(ctx, environmentId);
    await requirePermission(ctx, environment.projectId, "content:create");
    return await ctx.storage.generateUploadUrl();
  },
});

export interface NewAsset {
  /** The stored file: from Convex storage (`convexUpload`) or R2 (`storeFile`, uploads). */
  file: StoredFile;
  fileName: string;
  lqip?: string | undefined;
  dominantColor?: string | undefined;
  focalPoint?: { x: number; y: number } | undefined;
  folderId?: Id<"assetFolders"> | undefined;
}

/**
 * Adds an uploaded file to the library as `actorId` (a member, or `token:<id>` for the MCP
 * server), or returns the asset that already holds it; adding the same upload again returns the
 * asset it became. The caller checks content:create.
 */
export async function insertAsset(
  ctx: MutationCtx,
  environment: Doc<"environments">,
  actorId: string,
  args: NewAsset,
): Promise<{ assetId: Id<"assets">; duplicate: boolean }> {
  const { file } = args;
  const maxBytes = maxAssetBytes(backendOf(file.ref));
  if (file.size > maxBytes) {
    fail("VALIDATION_FAILED", `Files can be up to ${formatMb(maxBytes)}`);
  }
  const existing = await ctx.db
    .query("assets")
    .withIndex("by_env_sha", (q) =>
      q.eq("environmentId", environment._id).eq("sha256", file.sha256),
    )
    .first();
  if (existing && sameRef(fileRefOf(existing), file.ref)) {
    return { assetId: existing._id, duplicate: true };
  }
  await requireUnusedFile(ctx, file.ref);
  if (existing) {
    await deleteFile(ctx, file.ref);
    return { assetId: existing._id, duplicate: true };
  }
  const fileName = args.fileName.trim().slice(0, 255) || "file";
  checkPreview(args);
  checkFocalPoint(args.focalPoint);
  if (args.folderId) await folderIn(ctx, environment._id, args.folderId);
  const mimeType = mimeTypeOf(file.contentType);
  const kind = assetKind(mimeType);
  // Images aren't served until the server has looked for a location in them (`analyze`).
  const removesLocation = !(await keepsLocation(ctx, environment.projectId));
  const assetId = await ctx.db.insert("assets", {
    projectId: environment.projectId,
    environmentId: environment._id,
    ...refFields(file.ref),
    fileName,
    mimeType,
    kind,
    size: file.size,
    sha256: file.sha256,
    ...(args.lqip !== undefined ? { lqip: args.lqip } : {}),
    ...(args.dominantColor !== undefined ? { dominantColor: args.dominantColor } : {}),
    ...(args.focalPoint && kind === "image"
      ? { focalPoint: args.focalPoint, focalPointAuto: true }
      : {}),
    ...(args.folderId ? { folderId: args.folderId } : {}),
    ...(kind === "image" && removesLocation ? { locationCheck: "pending" as const } : {}),
    alt: {},
    title: {},
    searchText: fileName,
    createdBy: actorId,
    updatedAt: Date.now(),
  });
  // Files of other types are looked at too: a photo may be uploaded as one.
  if (kind === "image" || removesLocation) {
    await ctx.scheduler.runAfter(0, internal.assets.analyze, { assetId });
  }
  // A file that landed in Convex storage on an R2 deployment (an import, an old client) moves.
  if (backendOf(file.ref) !== defaultBackend()) {
    await ctx.scheduler.runAfter(0, internal.assetMigration.moveOne, {
      assetId,
      to: defaultBackend(),
    });
  }
  await audit(ctx, {
    projectId: environment.projectId,
    environmentId: environment._id,
    actorId,
    action: "asset.create",
    targetType: "asset",
    targetId: assetId,
    details: { fileName, mimeType, size: file.size },
  });
  await emitWebhookEvent(ctx, {
    environment,
    event: "asset.create",
    actorId,
    asset: { id: assetId, fileName, mimeType },
  });
  // Change feed (lib/changes.ts).
  await recordAssetChange(ctx, { environmentId: environment._id, assetId, action: "create" });
  return { assetId, duplicate: false };
}

/** Adds a file uploaded to Convex storage to the library, or returns the asset that holds it. */
export const create = mutation({
  args: {
    environmentId: v.id("environments"),
    storageId: v.id("_storage"),
    fileName: v.string(),
    lqip: v.optional(v.string()),
    dominantColor: v.optional(v.string()),
    /** A computed focal point suggestion (the Studio's saliency estimate). */
    focalPoint: v.optional(focalPointV),
    /** The folder to put it in; the root without. */
    folderId: v.optional(v.id("assetFolders")),
  },
  returns: v.object({ assetId: v.id("assets"), duplicate: v.boolean() }),
  handler: async (ctx, { environmentId, storageId, ...args }) => {
    const environment = await environmentOf(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:create");
    const file = await convexUpload(ctx, storageId);
    if (!file) fail("NOT_FOUND", "The upload wasn't found; upload the file again");
    return await insertAsset(ctx, environment, userId, { ...args, file });
  },
});

/** Adds a file an action stored (`storeFile`) to the library, as the calling member. */
export const createStored = internalMutation({
  args: {
    environmentId: v.id("environments"),
    file: storedFileV,
    fileName: v.string(),
    folderId: v.optional(v.id("assetFolders")),
  },
  returns: v.object({ assetId: v.id("assets"), duplicate: v.boolean() }),
  handler: async (ctx, { environmentId, ...args }) => {
    const environment = await environmentOf(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:create");
    return await insertAsset(ctx, environment, userId, args);
  },
});

export interface FileReplacement {
  file: StoredFile;
  fileName?: string | undefined;
  lqip?: string | undefined;
  dominantColor?: string | undefined;
  focalPoint?: { x: number; y: number } | undefined;
}

/**
 * Gives an asset a new file of the same kind as `userId`, keeping its id, texts, tags, folder
 * and stable URL. Size, hash, preview and photo metadata follow the new file; a computed focal
 * point is replaced, a chosen one kept. The old file stays as history (the newest ten), so URLs
 * already handed out keep working until caches refresh. The caller checks `requireReplace`.
 */
export async function replaceAssetFile(
  ctx: MutationCtx,
  asset: Doc<"assets">,
  userId: string,
  args: FileReplacement,
): Promise<void> {
  const { file } = args;
  const maxBytes = maxAssetBytes(backendOf(file.ref));
  if (file.size > maxBytes) {
    fail("VALIDATION_FAILED", `Files can be up to ${formatMb(maxBytes)}`);
  }
  if (file.sha256 === asset.sha256) {
    fail("VALIDATION_FAILED", "That's the file the asset already has");
  }
  if (asset.previousFiles?.some((previous) => sameRef(fileRefOf(previous), file.ref))) {
    fail("CONFLICT", "The asset had that file before; upload it again to go back to it");
  }
  await requireUnusedFile(ctx, file.ref);
  const mimeType = mimeTypeOf(file.contentType);
  const kind = assetKind(mimeType);
  if (kind !== asset.kind) {
    fail(
      "VALIDATION_FAILED",
      `Replace it with another ${asset.kind} file, so entries using it still fit`,
    );
  }
  checkPreview(args);
  checkFocalPoint(args.focalPoint);
  const removesLocation = !(await keepsLocation(ctx, asset.projectId));
  const now = Date.now();
  const history = [
    {
      ...refFields(fileRefOf(asset)),
      fileName: asset.fileName,
      mimeType: asset.mimeType,
      size: asset.size,
      sha256: asset.sha256,
      replacedAt: now,
      replacedBy: userId,
    },
    ...(asset.previousFiles ?? []),
  ];
  const kept = history.slice(0, MAX_PREVIOUS_FILES);
  const keepManualPoint = asset.focalPoint && !asset.focalPointAuto;
  const fileName = args.fileName?.trim().slice(0, 255) || asset.fileName;
  await ctx.db.patch(asset._id, {
    ...refFields(file.ref),
    fileName,
    mimeType,
    size: file.size,
    sha256: file.sha256,
    width: undefined,
    height: undefined,
    exif: undefined,
    // The new file isn't served until it's checked for a location (`analyze`).
    locationCheck: kind === "image" && removesLocation ? "pending" : undefined,
    locationCheckError: undefined,
    lqip: args.lqip,
    dominantColor: args.dominantColor,
    ...(keepManualPoint
      ? {}
      : {
          focalPoint: kind === "image" ? args.focalPoint : undefined,
          focalPointAuto: kind === "image" && args.focalPoint ? true : undefined,
        }),
    previousFiles: kept,
    searchText: searchTextOf({ ...asset, fileName }),
    updatedAt: now,
  });
  await deleteFilesIfUnused(
    ctx,
    history.slice(MAX_PREVIOUS_FILES).map(fileRefOf),
    hasPublicAddress(asset),
  );
  if (kind === "image" || removesLocation) {
    await ctx.scheduler.runAfter(0, internal.assets.analyze, { assetId: asset._id });
  }
  if (backendOf(file.ref) !== defaultBackend() || !inRightBucket(file.ref, asset.visibility)) {
    await ctx.scheduler.runAfter(0, internal.assetMigration.moveOne, {
      assetId: asset._id,
      to: defaultBackend(),
    });
  }
  await audit(ctx, {
    projectId: asset.projectId,
    environmentId: asset.environmentId,
    actorId: userId,
    action: "asset.replace",
    targetType: "asset",
    targetId: asset._id,
    details: { fileName, previousFileName: asset.fileName, mimeType, size: file.size },
  });
  await emitWebhookEvent(ctx, {
    environment: await environmentOf(ctx, asset.environmentId),
    event: "asset.replace",
    actorId: userId,
    asset: {
      id: asset._id,
      fileName,
      mimeType,
      sha256: sha256Hex(file.sha256),
      previousSha256: sha256Hex(asset.sha256),
      previousFileName: asset.fileName,
    },
  });
  // Change feed (lib/changes.ts): caches of the asset's URL and responses embedding it purge.
  await recordAssetChange(ctx, {
    environmentId: asset.environmentId,
    assetId: asset._id,
    action: "update",
  });
}

/** Most live uses of an asset (an entry in a stage) checked against a limited role. */
const MAX_JUDGED_USES = 200;
/** Usage rows read for that: an entry has one per field and locale. */
const MAX_USAGE_ROWS = 1000;

/**
 * Whether someone who holds content:update may change what the asset shows where it's live, by
 * replacing its file or changing who can fetch it. That happens at once, so it takes what
 * publishing there takes: content:publish, for each stage, and for each entry when their role has
 * rules or limited fields. Such a role can't change an asset used in more entries than are
 * checked.
 */
async function mayChangeLive(
  ctx: QueryCtx,
  asset: Doc<"assets">,
  { userId, permissions }: { userId: string; permissions: readonly string[] },
): Promise<boolean> {
  const stages = await liveStages(ctx, asset._id);
  if (stages.length === 0) return true;
  if (!permissions.includes("content:publish")) return false;
  const publishable = await publishStagesOf(ctx, asset.projectId, userId);
  if (!stages.every((stage) => canPublishToStage(publishable, stage))) return false;

  const environment = await environmentOf(ctx, asset.environmentId);
  if (!(await actorGuard(ctx, environment, userId)).restricted) return true;
  const uses = new Map<
    string,
    {
      entryId: Id<"entries">;
      variantId: Id<"entryVariants"> | undefined;
      stage: string;
      locales: string[];
    }
  >();
  let budget = MAX_USAGE_ROWS;
  for (const stage of stages) {
    const rows = await ctx.db
      .query("assetUsages")
      .withIndex("by_asset", (q) => q.eq("assetId", asset._id).eq("stage", stage))
      .take(budget + 1);
    budget -= rows.length;
    if (budget < 0) return false;
    for (const row of rows) {
      if (!(await isShown(ctx, row))) continue;
      const { entryId, variantId, locale } = row;
      const key = `${variantId ?? entryId}|${stage}`;
      const use = uses.get(key) ?? { entryId, variantId, stage, locales: [] };
      use.locales.push(locale);
      uses.set(key, use);
    }
  }
  if (uses.size > MAX_JUDGED_USES) return false;
  for (const { entryId, variantId, stage, locales } of uses.values()) {
    const entry = await ctx.db.get(entryId);
    if (!entry) return false;
    // A field the locales share shows in all of them.
    const shared = locales.includes(NEUTRAL_LOCALE);
    const target = {
      entry,
      environment,
      userId,
      stage,
      locales: shared ? undefined : locales,
    };
    if (variantId) {
      const docs = await variantStageDocs(ctx, variantId, stage);
      if (!(await canPublishVariant(ctx, { ...target, docs }))) return false;
    }
    if (!variantId || shared) {
      if (!(await canActOnEntry(ctx, { ...target, action: "publish" }))) return false;
    }
  }
  return true;
}

/**
 * Fails unless the caller may replace the asset's file (`mayChangeLive`). The error doesn't say
 * which entry stands in the way: the caller may not be able to read it.
 */
export async function requireReplace(
  ctx: QueryCtx,
  asset: Doc<"assets">,
): Promise<{ userId: string }> {
  const access = await requirePermission(ctx, asset.projectId, "content:update");
  if (!(await mayChangeLive(ctx, asset, access))) {
    fail(
      "FORBIDDEN",
      access.permissions.includes("content:publish")
        ? "This file is live in content your role can't publish, so you can't replace it"
        : "Published entries use this file, so replacing it needs content:publish",
    );
  }
  return { userId: access.userId };
}

/** Whether the caller may replace the asset's file, for offering it. */
export const canReplace = query({
  args: { assetId: v.id("assets") },
  returns: v.boolean(),
  handler: async (ctx, { assetId }) => {
    const asset = await ctx.db.get(assetId);
    if (!asset) return false;
    const access = await requirePermission(ctx, asset.projectId, "content:read");
    return (
      access.permissions.includes("content:update") && (await mayChangeLive(ctx, asset, access))
    );
  },
});

/** The visibilities, each opening the file to more people than the one before. */
const VISIBILITIES = ["private", "draft", "public"] as const satisfies AssetVisibility[];

/**
 * The visibilities someone who holds content:update may give the asset, its own included. A change
 * needs content:publish and `mayChangeLive`. A role with content rules or limited fields can only
 * close a file, not open it to more people: nothing says whether the file is among what it covers.
 */
async function visibilitiesFor(
  ctx: QueryCtx,
  asset: Doc<"assets">,
  actor: { userId: string; permissions: readonly string[] },
): Promise<AssetVisibility[]> {
  const current = asset.visibility ?? "public";
  if (!actor.permissions.includes("content:publish") || !(await mayChangeLive(ctx, asset, actor))) {
    return [current];
  }
  const limited = await restrictionsOf(ctx, asset.projectId, principalOf(actor.userId));
  return limited ? VISIBILITIES.slice(0, VISIBILITIES.indexOf(current) + 1) : [...VISIBILITIES];
}

/** The visibilities the caller may give the asset, for offering them. */
export const allowedVisibilities = query({
  args: { assetId: v.id("assets") },
  returns: v.array(assetVisibilityV),
  handler: async (ctx, { assetId }) => {
    const asset = await ctx.db.get(assetId);
    if (!asset) return [];
    const access = await requirePermission(ctx, asset.projectId, "content:read");
    return access.permissions.includes("content:update")
      ? await visibilitiesFor(ctx, asset, access)
      : [asset.visibility ?? "public"];
  },
});

/** Replaces an asset's file with one uploaded to Convex storage (see `replaceAssetFile`). */
export const replaceFile = mutation({
  args: {
    assetId: v.id("assets"),
    storageId: v.id("_storage"),
    fileName: v.optional(v.string()),
    lqip: v.optional(v.string()),
    dominantColor: v.optional(v.string()),
    focalPoint: v.optional(focalPointV),
  },
  returns: v.null(),
  handler: async (ctx, { assetId, storageId, ...args }) => {
    const asset = await assetOf(ctx, assetId);
    const { userId } = await requireReplace(ctx, asset);
    const file = await convexUpload(ctx, storageId);
    if (!file) fail("NOT_FOUND", "The upload wasn't found; upload the file again");
    await replaceAssetFile(ctx, asset, userId, { ...args, file });
    return null;
  },
});

/** What `analyze` reads: the asset's current file, and whether its project keeps locations. */
export const analysisTarget = internalQuery({
  args: { assetId: v.id("assets") },
  returns: v.union(
    v.null(),
    v.object({
      ref: assetFileRefV,
      size: v.number(),
      mimeType: v.string(),
      kind: assetKindV,
      fileName: v.string(),
      visibility: v.optional(assetVisibilityV),
      keepLocation: v.boolean(),
    }),
  ),
  handler: async (ctx, { assetId }) => {
    const asset = await ctx.db.get(assetId);
    if (!asset) return null;
    return {
      ref: fileRefOf(asset),
      size: asset.size,
      mimeType: asset.mimeType,
      kind: asset.kind,
      fileName: asset.fileName,
      ...(asset.visibility ? { visibility: asset.visibility } : {}),
      keepLocation: await keepsLocation(ctx, asset.projectId),
    };
  },
});

/**
 * Records what `analyze` read from `ref`, and the file without its location when one was
 * written. When the asset has another file by now, the copy is dropped and that file analyzed.
 */
export const setAnalysis = internalMutation({
  args: {
    assetId: v.id("assets"),
    ref: assetFileRefV,
    width: v.optional(v.number()),
    height: v.optional(v.number()),
    exif: v.optional(assetExifV),
    withoutLocation: v.optional(storedFileV),
    /** Why the location check failed; the file then stays unserved. */
    locationCheckError: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const asset = await ctx.db.get(args.assetId);
    if (!asset || !sameRef(fileRefOf(asset), args.ref)) {
      if (args.withoutLocation) await deleteFileIfUnused(ctx, args.withoutLocation.ref);
      if (asset) await ctx.scheduler.runAfter(0, internal.assets.analyze, { assetId: asset._id });
      return null;
    }
    const replacement = args.withoutLocation;
    await ctx.db.patch(asset._id, {
      ...(args.width !== undefined && args.height !== undefined
        ? { width: args.width, height: args.height }
        : {}),
      ...(args.exif ? { exif: args.exif } : {}),
      locationCheck: args.locationCheckError ? ("failed" as const) : undefined,
      locationCheckError: args.locationCheckError,
      ...(replacement
        ? { ...refFields(replacement.ref), size: replacement.size, sha256: replacement.sha256 }
        : {}),
    });
    // Clones sharing the old file keep it; it goes with the last of them.
    if (replacement) await deleteFileIfUnused(ctx, args.ref, hasPublicAddress(asset));
    // The visibility changed while the copy was made.
    if (replacement && !inRightBucket(replacement.ref, asset.visibility)) {
      await ctx.scheduler.runAfter(0, internal.assetMigration.moveOne, {
        assetId: asset._id,
        to: "r2",
      });
    }
    // A new file, or one now served after its check: caches of the asset's URL purge.
    if (replacement || (asset.locationCheck && !args.locationCheckError)) {
      await recordAssetChange(ctx, {
        environmentId: asset.environmentId,
        assetId: asset._id,
        action: "update",
      });
    }
    return null;
  },
});

/**
 * Reads an image's width, height and photo metadata from the stored file, and removes the
 * location from it unless the project keeps locations (AST-02). The Studio removes it before
 * uploading; this is the check for files that arrive any other way (APIs, imports, MCP). Whether
 * a file is a photo is read from the file itself, whatever type it was uploaded as. A file
 * without its location is a new file, so clones sharing the original keep theirs.
 */
export const analyze = internalAction({
  args: { assetId: v.id("assets") },
  returns: v.null(),
  handler: async (ctx, { assetId }): Promise<null> => {
    const target = await ctx.runQuery(internal.assets.analysisTarget, { assetId });
    if (!target) return null;
    const { ref } = target;
    try {
      const file = openFile(ctx, ref, target.size);
      const size = imageSize(await file.read(0, HEADER_BYTES));
      const edits = target.keepLocation ? [] : await removeGps(file);
      if (target.kind !== "image" && edits?.length === 0) return null;
      const exif = (await readExif(file)) ?? {};
      let withoutLocation: StoredFile | null = null;
      let problem: string | undefined;
      if (!target.keepLocation) {
        if (edits && edits.length > 0) {
          withoutLocation = await editFile(
            ctx,
            ref,
            { ...target, contentType: target.mimeType },
            edits,
          );
        }
        delete exif.gps;
        if (withoutLocation) exif.gpsRemoved = true;
        else if (edits?.length !== 0) {
          exif.gpsInFile = true;
          problem = "The photo's location couldn't be removed, so the file isn't served";
        }
      }
      await ctx.runMutation(internal.assets.setAnalysis, {
        assetId,
        ref,
        ...(size ? size : {}),
        ...(Object.keys(exif).length > 0 ? { exif } : {}),
        ...(withoutLocation ? { withoutLocation } : {}),
        ...(problem ? { locationCheckError: problem } : {}),
      });
    } catch (error) {
      const message = `Checking the file for a location failed: ${error instanceof Error ? error.message : String(error)}`;
      if (target.kind !== "image") console.warn(`Asset ${assetId}: ${message}`);
      // An image stays unserved, with the reason shown in the asset sheet.
      await ctx.runMutation(internal.assets.setAnalysis, {
        assetId,
        ref,
        ...(target.kind === "image" ? { locationCheckError: message } : {}),
      });
    }
    return null;
  },
});

/** Assets `recheckLocations` looks at per run, and the time between two of them. */
const RECHECK_BATCH = 20;
const RECHECK_PAUSE_MS = 2000;

/**
 * Checks the files of assets that are there already for a location again, in one project or all
 * (docs/ASSETS.md): for photos checked by a version that found fewer. Started by hand, since it
 * reads every file: `npx convex run assets:recheckLocations`. Each asset is checked by an action of
 * its own, so one that fails stops nothing. Every run logs the `cursor` it started at, to go on
 * from there.
 */
export const recheckLocations = internalMutation({
  args: {
    projectId: v.optional(v.id("projects")),
    cursor: v.optional(v.union(v.string(), v.null())),
  },
  returns: v.null(),
  handler: async (ctx, { projectId, cursor = null }) => {
    if (projectId && !(await ctx.db.get(projectId))) fail("NOT_FOUND", "Project not found");
    const page = await ctx.db.query("assets").paginate({ cursor, numItems: RECHECK_BATCH });
    let started = 0;
    for (const asset of page.page) {
      if (projectId && asset.projectId !== projectId) continue;
      // A new upload's own check is on its way.
      if (asset.locationCheck === "pending" || (await keepsLocation(ctx, asset.projectId)))
        continue;
      const args = { assetId: asset._id };
      const delay = started * RECHECK_PAUSE_MS;
      // A file held back after a failed check isn't served: it gets the check of new uploads.
      if (asset.locationCheck === "failed") {
        await ctx.scheduler.runAfter(delay, internal.assets.analyze, args);
      } else {
        await ctx.scheduler.runAfter(delay, internal.assets.recheckLocation, args);
      }
      started += 1;
    }
    console.log(
      `recheckLocations: checking ${started} assets from cursor ${JSON.stringify(cursor)}`,
    );
    if (!page.isDone) {
      await ctx.scheduler.runAfter(started * RECHECK_PAUSE_MS, internal.assets.recheckLocations, {
        ...(projectId ? { projectId } : {}),
        cursor: page.continueCursor,
      });
    }
    return null;
  },
});

/** The files of a served asset, current and replaced, to check again; none when it needs no check. */
export const recheckTarget = internalQuery({
  args: { assetId: v.id("assets") },
  returns: v.array(
    v.object({
      ref: assetFileRefV,
      size: v.number(),
      contentType: v.string(),
      fileName: v.string(),
      visibility: v.optional(assetVisibilityV),
    }),
  ),
  handler: async (ctx, { assetId }) => {
    const asset = await ctx.db.get(assetId);
    if (!asset || asset.locationCheck || (await keepsLocation(ctx, asset.projectId))) return [];
    return [asset, ...(asset.previousFiles ?? [])].map((file) => ({
      ref: fileRefOf(file),
      size: file.size,
      contentType: file.mimeType,
      fileName: file.fileName,
      ...(asset.visibility ? { visibility: asset.visibility } : {}),
    }));
  },
});

/**
 * Checks one asset's files for a location while they stay served: a file that has one is swapped
 * for a copy without it, one that can't be checked is left as it is and logged.
 */
export const recheckLocation = internalAction({
  args: { assetId: v.id("assets") },
  returns: v.null(),
  handler: async (ctx, { assetId }): Promise<null> => {
    const files = await ctx.runQuery(internal.assets.recheckTarget, { assetId });
    for (const { ref, ...file } of files) {
      const leave = (reason: string) =>
        console.warn(
          `recheckLocations: asset ${assetId} (${file.fileName}) left as it is: ${reason}`,
        );
      try {
        const edits = await removeGps(openFile(ctx, ref, file.size));
        if (edits?.length === 0) continue;
        const cleaned = edits && (await editFile(ctx, ref, file, edits));
        if (!cleaned) {
          leave("its metadata couldn't be checked");
          continue;
        }
        const swapped = await ctx.runMutation(internal.assets.swapCleaned, {
          assetId,
          from: ref,
          file: cleaned,
        });
        if (!swapped) leave("it changed meanwhile; run the check again");
      } catch (error) {
        leave(error instanceof Error ? error.message : String(error));
      }
    }
    return null;
  },
});

/** Points an asset at the copy of `from` without its location; false when it moved on meanwhile. */
export const swapCleaned = internalMutation({
  args: { assetId: v.id("assets"), from: assetFileRefV, file: storedFileV },
  returns: v.boolean(),
  handler: async (ctx, { assetId, from, file }): Promise<boolean> => {
    const { ref, size, sha256 } = file;
    const swapped = await ctx.runMutation(internal.assetMigration.swap, { assetId, from, to: ref });
    const asset = swapped ? await ctx.db.get(assetId) : null;
    if (!asset) {
      await deleteFileIfUnused(ctx, ref);
      return false;
    }
    if (sameRef(fileRefOf(asset), ref)) {
      const { gps: _gps, gpsInFile: _inFile, ...exif } = asset.exif ?? {};
      await ctx.db.patch(assetId, { size, sha256, exif: { ...exif, gpsRemoved: true } });
    } else {
      await ctx.db.patch(assetId, {
        previousFiles: (asset.previousFiles ?? []).map((previous) =>
          sameRef(fileRefOf(previous), ref) ? { ...previous, size, sha256 } : previous,
        ),
      });
    }
    return true;
  },
});

/** Fails unless the caller may add assets to the environment. */
export const checkUploadAccess = internalQuery({
  args: { environmentId: v.id("environments") },
  returns: v.null(),
  handler: async (ctx, { environmentId }) => {
    const environment = await environmentOf(ctx, environmentId);
    await requirePermission(ctx, environment.projectId, "content:create");
    return null;
  },
});

/** The file name in a URL's path, or a fallback. */
function fileNameFromUrl(url: URL): string {
  const last = url.pathname.split("/").filter(Boolean).at(-1);
  try {
    return last ? decodeURIComponent(last) : "download";
  } catch {
    return last ?? "download";
  }
}

/**
 * Downloads a file from a public http(s) URL through the SSRF guard (convex/outbound.ts) into
 * the deployment's storage. Capped at Convex storage's limit whatever the storage.
 */
export async function fetchAssetFromUrl(
  ctx: Outbound,
  input: string,
): Promise<{ file: StoredFile; fileName: string }> {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    fail("VALIDATION_FAILED", "Enter a full URL, like https://example.com/photo.jpg");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    fail("VALIDATION_FAILED", "Only http and https URLs can be imported");
  }
  const fileName = fileNameFromUrl(url);
  const result = await ctx.runAction(internal.outbound.download, {
    url: url.toString(),
    maxBytes: CONVEX_MAX_ASSET_BYTES,
    timeoutMs: 30_000,
    fileName,
  });
  if (!result.ok) {
    fail(
      "VALIDATION_FAILED",
      result.code === "REMOTE_TOO_LARGE"
        ? `Files from a URL can be up to ${formatMb(CONVEX_MAX_ASSET_BYTES)}`
        : result.code === "REMOTE_URL_REFUSED"
          ? result.message
          : `The file couldn't be downloaded: ${result.message}`,
    );
  }
  if (!result.file) fail("VALIDATION_FAILED", `The server answered ${result.status}`);
  return { file: result.file, fileName };
}

/** Downloads a file from a public URL into the library, in the deployment's storage. */
export const importFromUrl = action({
  args: {
    environmentId: v.id("environments"),
    url: v.string(),
    folderId: v.optional(v.id("assetFolders")),
  },
  returns: v.object({ assetId: v.id("assets"), duplicate: v.boolean() }),
  handler: async (ctx, args): Promise<{ assetId: Id<"assets">; duplicate: boolean }> => {
    await ctx.runQuery(internal.assets.checkUploadAccess, { environmentId: args.environmentId });
    const { file, fileName } = await fetchAssetFromUrl(ctx, args.url);
    return await ctx.runMutation(internal.assets.createStored, {
      environmentId: args.environmentId,
      file,
      fileName,
      ...(args.folderId ? { folderId: args.folderId } : {}),
    });
  },
});

/**
 * The library, newest first. Filters: kind, folder ("root": outside folders), tags (any of
 * them), upload time, and a search over names, titles, alt texts and tags. Searches and tag
 * filters return their best matches in one page.
 */
export const list = query({
  args: {
    environmentId: v.id("environments"),
    kind: v.optional(assetKindV),
    search: v.optional(v.string()),
    folderId: v.optional(v.union(v.id("assetFolders"), v.literal("root"))),
    tags: v.optional(v.array(v.string())),
    from: v.optional(v.number()),
    to: v.optional(v.number()),
    paginationOpts: paginationOptsValidator,
  },
  returns: paginationResultValidator(assetV),
  handler: async (ctx, args) => {
    const environment = await environmentOf(ctx, args.environmentId);
    await requirePermission(ctx, environment.projectId, "content:read");
    const folder = args.folderId === "root" ? undefined : args.folderId;
    const tags = (args.tags ?? []).map(normalizeTag);
    const from = args.from ?? 0;
    const to = args.to ?? Number.MAX_SAFE_INTEGER;
    const matches = (asset: Doc<"assets">) =>
      (!args.kind || asset.kind === args.kind) &&
      (args.folderId === undefined || asset.folderId === folder) &&
      asset._creationTime >= from &&
      asset._creationTime <= to &&
      (tags.length === 0 || tags.some((tag) => asset.tags?.includes(tag)));
    const onePage = async (rows: Doc<"assets">[]) => ({
      page: await Promise.all(rows.filter(matches).map((asset) => toView(ctx, asset))),
      isDone: true,
      continueCursor: "",
    });

    const search = args.search?.trim();
    if (search) {
      await watchAssetSearch(ctx, environment._id);
      const hits = await ctx.db
        .query("assets")
        .withSearchIndex("search_text", (q) => {
          const base = q.search("searchText", search).eq("environmentId", environment._id);
          return args.kind ? base.eq("kind", args.kind) : base;
        })
        .take(100);
      return await onePage(hits);
    }
    if (tags.length > 0) {
      const ids = new Set<Id<"assets">>();
      for (const tag of tags) {
        const links = await ctx.db
          .query("assetTagLinks")
          .withIndex("by_env_tag", (q) => q.eq("environmentId", environment._id).eq("tag", tag))
          .take(500);
        for (const link of links) ids.add(link.assetId);
      }
      const rows = (await Promise.all([...ids].map((id) => ctx.db.get(id)))).filter(
        (asset): asset is Doc<"assets"> => asset !== null,
      );
      rows.sort((a, b) => b._creationTime - a._creationTime);
      return await onePage(rows.slice(0, 200));
    }
    const numItems = Math.min(args.paginationOpts.numItems, 100);
    const kind = args.kind;
    const inFolder = () =>
      ctx.db
        .query("assets")
        .withIndex("by_env_folder", (q) =>
          q
            .eq("environmentId", environment._id)
            .eq("folderId", folder)
            .gte("_creationTime", from)
            .lte("_creationTime", to),
        );
    const base =
      args.folderId !== undefined
        ? kind
          ? inFolder().filter((q) => q.eq(q.field("kind"), kind))
          : inFolder()
        : kind
          ? ctx.db
              .query("assets")
              .withIndex("by_env_kind", (q) =>
                q
                  .eq("environmentId", environment._id)
                  .eq("kind", kind)
                  .gte("_creationTime", from)
                  .lte("_creationTime", to),
              )
          : ctx.db
              .query("assets")
              .withIndex("by_env", (q) =>
                q
                  .eq("environmentId", environment._id)
                  .gte("_creationTime", from)
                  .lte("_creationTime", to),
              );
    const result = await base.order("desc").paginate({ ...args.paginationOpts, numItems });
    return { ...result, page: await Promise.all(result.page.map((asset) => toView(ctx, asset))) };
  },
});

export const get = query({
  args: { assetId: v.id("assets") },
  returns: v.union(assetV, v.null()),
  handler: async (ctx, { assetId }) => {
    const asset = await ctx.db.get(assetId);
    if (!asset) return null;
    await requirePermission(ctx, asset.projectId, "content:read");
    return await toView(ctx, asset);
  },
});

/** Assets by id, in order; null for ids that aren't assets of the environment. */
export const getMany = query({
  args: { environmentId: v.id("environments"), assetIds: v.array(v.string()) },
  returns: v.array(v.union(assetV, v.null())),
  handler: async (ctx, args) => {
    const environment = await environmentOf(ctx, args.environmentId);
    await requirePermission(ctx, environment.projectId, "content:read");
    if (args.assetIds.length > 100) fail("VALIDATION_FAILED", "Ask for at most 100 assets at once");
    return await Promise.all(
      args.assetIds.map(async (id) => {
        const assetId = ctx.db.normalizeId("assets", id);
        const asset = assetId ? await ctx.db.get(assetId) : null;
        return asset && asset.environmentId === environment._id ? await toView(ctx, asset) : null;
      }),
    );
  },
});

/** A fresh expiring URL for an asset's file, private or not (Copy link, curl). */
export const createSignedUrl = mutation({
  args: { assetId: v.id("assets") },
  returns: v.object({ url: v.string(), expiresAt: v.number() }),
  handler: async (ctx, { assetId }) => {
    const asset = await assetOf(ctx, assetId);
    await requirePermission(ctx, asset.projectId, "content:read");
    await ensureSigningKey(ctx);
    const url = await signedAssetUrl(ctx, asset);
    if (!url) fail("CONFLICT", "No key to sign URLs with");
    return { url, expiresAt: Number(new URL(url).searchParams.get("exp")) * 1000 };
  },
});

const setLocaleText = (texts: Record<string, string>, locale: string, value: string) => {
  const { [locale]: _previous, ...rest } = texts;
  const trimmed = value.trim();
  return trimmed ? { ...rest, [locale]: trimmed.slice(0, 1000) } : rest;
};

const assetChangeArgs = {
  fileName: v.optional(v.string()),
  locale: v.optional(v.string()),
  alt: v.optional(v.string()),
  title: v.optional(v.string()),
  focalPoint: v.optional(v.union(focalPointV, v.null())),
  /** A folder of the environment, or null for the root. */
  folderId: v.optional(v.union(v.id("assetFolders"), v.null())),
  tags: v.optional(v.array(v.string())),
  visibility: v.optional(assetVisibilityV),
};
const assetChangeV = v.object(assetChangeArgs);
export type AssetChange = Infer<typeof assetChangeV>;

/**
 * What a new visibility means for where an asset's files are, as fields to patch. An asset that
 * stops being public gets its files copied to new addresses in the background, since the old
 * ones may be known: they answer until then. One made public again keeps its files, moved back
 * to the main bucket when they're in the private one.
 */
async function moveForVisibility(
  ctx: MutationCtx,
  asset: Doc<"assets">,
  visibility: Infer<typeof assetVisibilityV>,
): Promise<Partial<Doc<"assets">>> {
  const files = [asset, ...(asset.previousFiles ?? [])].map(fileRefOf);
  if (visibility === "public") {
    if (files.some((ref) => !inRightBucket(ref, "public"))) {
      await ctx.scheduler.runAfter(0, internal.assetMigration.moveOne, {
        assetId: asset._id,
        to: "r2",
      });
    }
    return { visibility: undefined, retiring: undefined, ownAddress: undefined };
  }
  if (defaultBackend() === "r2" || files.some((ref) => backendOf(ref) === "r2")) {
    requirePrivateBucket();
  }
  await ensureSigningKey(ctx);
  // Nothing to move when a private asset's files are where they should be, at their own address.
  if (
    asset.visibility === "private" &&
    asset.ownAddress &&
    files.every((ref) => inRightBucket(ref, visibility))
  ) {
    return { visibility };
  }
  await ctx.scheduler.runAfter(0, internal.assetMigration.relocate, { assetId: asset._id });
  return { visibility, ownAddress: true, retiring: { files, since: Date.now() } };
}

/**
 * Changes an asset as `actor` (a member, or the MCP server's token), who holds content:update;
 * changing visibility also needs content:publish and more (`visibilitiesFor`).
 */
export async function updateAsset(
  ctx: MutationCtx,
  asset: Doc<"assets">,
  actor: { userId: string; permissions: readonly string[] },
  args: AssetChange,
): Promise<null> {
  const environment = await environmentOf(ctx, asset.environmentId);
  const patch: Partial<Doc<"assets">> = { updatedAt: Date.now() };
  if (args.fileName !== undefined) {
    const fileName = args.fileName.trim();
    if (!fileName || fileName.length > 255) {
      fail("VALIDATION_FAILED", "A file name has 1 to 255 characters", { field: "fileName" });
    }
    patch.fileName = fileName;
  }
  if (args.alt !== undefined || args.title !== undefined) {
    const locale = args.locale ?? environment.defaultLocale;
    if (!environment.locales.some((candidate) => candidate.code === locale)) {
      fail("VALIDATION_FAILED", `Locale "${locale}" isn't configured`);
    }
    if (args.alt !== undefined) patch.alt = setLocaleText(asset.alt, locale, args.alt);
    if (args.title !== undefined) patch.title = setLocaleText(asset.title, locale, args.title);
  }
  if (args.focalPoint !== undefined) {
    checkFocalPoint(args.focalPoint);
    // Someone chose it (or cleared it): computed suggestions no longer replace it.
    patch.focalPoint = args.focalPoint ?? undefined;
    patch.focalPointAuto = undefined;
  }
  if (args.folderId !== undefined) {
    if (args.folderId) await folderIn(ctx, asset.environmentId, args.folderId);
    patch.folderId = args.folderId ?? undefined;
  }
  if (args.visibility !== undefined && args.visibility !== (asset.visibility ?? "public")) {
    if (!actor.permissions.includes("content:publish")) {
      fail("FORBIDDEN", "Changing who can fetch an asset needs content:publish");
    }
    if (!(await visibilitiesFor(ctx, asset, actor)).includes(args.visibility)) {
      fail(
        "FORBIDDEN",
        "Your role is limited, so it can't open this file to more people, or change who can fetch it while it's live in content the role can't publish",
      );
    }
    Object.assign(patch, await moveForVisibility(ctx, asset, args.visibility));
    await audit(ctx, {
      projectId: asset.projectId,
      environmentId: asset.environmentId,
      actorId: actor.userId,
      action: "asset.visibility",
      targetType: "asset",
      targetId: asset._id,
      details: { fileName: asset.fileName, visibility: args.visibility },
    });
  }
  const next = { ...asset, ...patch };
  await ctx.db.patch(asset._id, { ...patch, searchText: searchTextOf(next) });
  if (args.tags !== undefined) await setAssetTags(ctx, { ...next }, args.tags);
  // Change feed (lib/changes.ts).
  await recordAssetChange(ctx, {
    environmentId: asset.environmentId,
    assetId: asset._id,
    action: "update",
  });
  return null;
}

/**
 * Changes an asset: its file name, alt text and title in one locale, focal point, folder, tags
 * or visibility. Changing visibility decides who can fetch the file (`visibilitiesFor`).
 */
export const update = mutation({
  args: { assetId: v.id("assets"), ...assetChangeArgs },
  returns: v.null(),
  handler: async (ctx: MutationCtx, { assetId, ...args }) => {
    const asset = await assetOf(ctx, assetId);
    const access = await requirePermission(ctx, asset.projectId, "content:update");
    return await updateAsset(ctx, asset, access, args);
  },
});

/** Assets of one environment by id, for bulk actions; fails for others. */
async function bulkAssets(ctx: QueryCtx, assetIds: readonly Id<"assets">[]) {
  if (assetIds.length === 0 || assetIds.length > MAX_BULK) {
    fail("VALIDATION_FAILED", `Choose 1 to ${MAX_BULK} assets`);
  }
  const assets = await Promise.all(assetIds.map((assetId) => assetOf(ctx, assetId)));
  const first = assets[0];
  if (!first || assets.some((asset) => asset.environmentId !== first.environmentId)) {
    fail("VALIDATION_FAILED", "Bulk actions work on assets of one environment");
  }
  return { assets, first };
}

/** Moves assets into a folder, or to the root with null. */
export const moveMany = mutation({
  args: {
    assetIds: v.array(v.id("assets")),
    folderId: v.union(v.id("assetFolders"), v.null()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const { assets, first } = await bulkAssets(ctx, args.assetIds);
    await requirePermission(ctx, first.projectId, "content:update");
    if (args.folderId) await folderIn(ctx, first.environmentId, args.folderId);
    const now = Date.now();
    for (const asset of assets) {
      await ctx.db.patch(asset._id, { folderId: args.folderId ?? undefined, updatedAt: now });
      await recordAssetChange(ctx, {
        environmentId: asset.environmentId,
        assetId: asset._id,
        action: "update",
      });
    }
    return null;
  },
});

/** Adds and removes tags on several assets at once. */
export const tagMany = mutation({
  args: {
    assetIds: v.array(v.id("assets")),
    add: v.optional(v.array(v.string())),
    remove: v.optional(v.array(v.string())),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const { assets, first } = await bulkAssets(ctx, args.assetIds);
    await requirePermission(ctx, first.projectId, "content:update");
    const add = (args.add ?? []).map(normalizeTag);
    const remove = (args.remove ?? []).map(normalizeTag);
    for (const asset of assets) {
      const tags = [...(asset.tags ?? []), ...add].filter((tag) => !remove.includes(tag));
      await setAssetTags(ctx, asset, tags);
      await recordAssetChange(ctx, {
        environmentId: asset.environmentId,
        assetId: asset._id,
        action: "update",
      });
    }
    return null;
  },
});

/** Deletes an asset row with its tag links, audited and announced; its files come after. */
async function deleteAsset(ctx: MutationCtx, asset: Doc<"assets">, userId: string) {
  await ctx.db.delete(asset._id);
  await deleteAssetRows(ctx, asset._id);
  await audit(ctx, {
    projectId: asset.projectId,
    environmentId: asset.environmentId,
    actorId: userId,
    action: "asset.delete",
    targetType: "asset",
    targetId: asset._id,
    details: { fileName: asset.fileName },
  });
  await emitWebhookEvent(ctx, {
    environment: await environmentOf(ctx, asset.environmentId),
    event: "asset.delete",
    actorId: userId,
    asset: { id: asset._id, fileName: asset.fileName, mimeType: asset.mimeType },
  });
  // Change feed (lib/changes.ts).
  await recordAssetChange(ctx, {
    environmentId: asset.environmentId,
    assetId: asset._id,
    action: "delete",
  });
}

/** Deletes an asset and its files. Entries that used it show nothing in its place. */
export const remove = mutation({
  args: { assetId: v.id("assets") },
  returns: v.null(),
  handler: async (ctx, { assetId }) => {
    const asset = await assetOf(ctx, assetId);
    const { userId } = await requirePermission(ctx, asset.projectId, "content:delete");
    await deleteAsset(ctx, asset, userId);
    await deleteAssetFiles(ctx, [asset]);
    return null;
  },
});

/** Deletes several assets. */
export const removeMany = mutation({
  args: { assetIds: v.array(v.id("assets")) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const { assets, first } = await bulkAssets(ctx, args.assetIds);
    const { userId } = await requirePermission(ctx, first.projectId, "content:delete");
    for (const asset of assets) await deleteAsset(ctx, asset, userId);
    await deleteAssetFiles(ctx, assets);
    return null;
  },
});

/**
 * Whether an asset of any project or a theme uses a file. Runs in internal functions only, which
 * see every project's rows. A file that's only in another asset's `previousFiles` counts as
 * unused: there's no index for those, and what it costs is an old version, not a current file.
 */
async function isFileUsed(ctx: QueryCtx, ref: AssetFileRef): Promise<boolean> {
  if ("objectKey" in ref) {
    const asset = await ctx.db
      .query("assets")
      .withIndex("by_object", (q) => q.eq("objectKey", ref.objectKey))
      .first();
    return asset !== null;
  }
  const { storageId } = ref;
  const row =
    (await ctx.db
      .query("assets")
      .withIndex("by_storage", (q) => q.eq("storageId", storageId))
      .first()) ??
    (await ctx.db
      .query("branding")
      .withIndex("by_logo", (q) => q.eq("logoStorageId", storageId))
      .first()) ??
    (await ctx.db
      .query("branding")
      .withIndex("by_favicon", (q) => q.eq("faviconStorageId", storageId))
      .first());
  return row !== null;
}

/** `isFileUsed` for callers under row-level security (`requireUnusedFile`). */
export const fileInUse = internalQuery({
  args: { ref: assetFileRefV },
  returns: v.boolean(),
  handler: async (ctx, { ref }): Promise<boolean> => await isFileUsed(ctx, ref),
});

/**
 * Deletes the files nothing uses any more (`deleteFilesIfUnused`). Of the files that `wasPublic`
 * says had a public address, the assets left that aren't public move to one of their own.
 */
export const deleteUnusedFiles = internalMutation({
  args: { refs: v.array(assetFileRefV), wasPublic: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { refs, wasPublic }): Promise<null> => {
    const distinct = new Map(refs.map((ref) => [Object.values(ref)[0], ref]));
    for (const ref of distinct.values()) {
      if (await isFileUsed(ctx, ref)) {
        if (wasPublic) await retireShared(ctx, ref);
        continue;
      }
      // Deleting a Convex storage file that's already gone throws.
      if ("storageId" in ref && !(await ctx.db.system.get("_storage", ref.storageId))) continue;
      await deleteFile(ctx, ref);
    }
    return null;
  },
});
