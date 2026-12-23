import { focalPointV, MULTIPART_MAX_PARTS, multipartPartCount } from "@zelto/core";
import { type Infer, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  action,
  internalAction,
  internalMutation,
  internalQuery,
  type QueryCtx,
} from "./_generated/server";
import { insertAsset, replaceAssetFile, requireReplace } from "./assets";
import { requirePermission } from "./lib/access";
import {
  abortMultipart,
  defaultBackend,
  deleteFileIfUnused,
  hashObject,
  listParts,
  maxAssetBytes,
  moveObject,
  multipartThreshold,
  newObjectKey,
  objectInfo,
  partSizeFor,
  presignParts,
  presignPut,
  r2,
  storedFileV,
  UPLOAD_URL_SECONDS,
} from "./lib/assetStorage";
import { keepsLocation } from "./lib/assetStorageSettings";
import { type AssetVisibility, assetVisibilityV } from "./lib/assetsSchema";
import { fail } from "./lib/errors";
import { objectHeaders } from "./lib/fileHeaders";
import { mutation } from "./lib/functions";
import { completeMultipartUpload, createMultipartUpload } from "./lib/s3Multipart";

/**
 * Uploads (AST-01, docs/ASSETS.md). `start` says where a file goes:
 *
 * - `post`: Convex storage, as before (`assets.create` / `assets.replaceFile` with the storage id);
 * - `put`: one presigned PUT straight to the R2 bucket, then `finish`;
 * - `multipart`: files over the multipart threshold, in parts sent in parallel to presigned part
 *   URLs (`partUrls`); `resume` lists the parts the bucket already has, so an interrupted upload
 *   continues where it stopped; `finish` completes it.
 *
 * `finish` checks the object (its size against the declared one), computes its SHA-256 itself
 * (the uploader's word isn't taken), and makes it an asset or a replacement file. Uploads left
 * unfinished are removed after a day.
 */

/** How long an unfinished upload is kept. */
const UPLOAD_LIFETIME_MS = 24 * 60 * 60 * 1000;
/** Part URLs signed per request. */
const MAX_PART_URLS = 100;
/** When a finished upload's key is emptied again: its URL has expired, and a late PUT is through. */
const SWEEP_AFTER_MS = 2 * UPLOAD_URL_SECONDS * 1000;

const startResultV = v.union(
  v.object({
    method: v.literal("post"),
    url: v.string(),
    /** Whether the project keeps photo locations; the Studio removes them before uploading. */
    keepLocation: v.boolean(),
  }),
  v.object({
    method: v.literal("put"),
    uploadId: v.id("assetUploads"),
    url: v.string(),
    /** The headers to send with the file: they're part of the URL's signature. */
    headers: v.record(v.string(), v.string()),
    keepLocation: v.boolean(),
  }),
  v.object({
    method: v.literal("multipart"),
    uploadId: v.id("assetUploads"),
    partSize: v.number(),
    partCount: v.number(),
    keepLocation: v.boolean(),
  }),
);

/** Checks the caller may upload into the environment (or replace the asset's file). */
export const uploadAccess = internalQuery({
  args: { environmentId: v.id("environments"), replaceAssetId: v.optional(v.id("assets")) },
  returns: v.object({ keepLocation: v.boolean(), visibility: v.optional(assetVisibilityV) }),
  handler: async (ctx, args) => {
    const environment = await ctx.db.get(args.environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    let visibility: AssetVisibility | undefined;
    if (args.replaceAssetId) {
      const asset = await ctx.db.get(args.replaceAssetId);
      if (!asset || asset.environmentId !== environment._id) fail("NOT_FOUND", "Asset not found");
      visibility = asset.visibility;
      await requireReplace(ctx, asset);
    } else {
      await requirePermission(ctx, environment.projectId, "content:create");
    }
    return {
      keepLocation: await keepsLocation(ctx, environment.projectId),
      ...(visibility ? { visibility } : {}),
    };
  },
});

/**
 * Fails unless the caller may add assets to the project or, with `replaceAssetId`, replace that
 * asset's file. Checked again at every step: the asset may be published while a file uploads.
 */
async function requireUpload(
  ctx: QueryCtx,
  projectId: Id<"projects">,
  replaceAssetId: Id<"assets"> | undefined,
): Promise<{ userId: string; replaced: Doc<"assets"> | null }> {
  if (!replaceAssetId) {
    const { userId } = await requirePermission(ctx, projectId, "content:create");
    return { userId, replaced: null };
  }
  const replaced = await ctx.db.get(replaceAssetId);
  if (!replaced) fail("NOT_FOUND", "Asset not found");
  const { userId } = await requireReplace(ctx, replaced);
  return { userId, replaced };
}

export const record = internalMutation({
  args: {
    environmentId: v.id("environments"),
    objectKey: v.string(),
    fileName: v.string(),
    contentType: v.string(),
    size: v.number(),
    multipartId: v.optional(v.string()),
    partSize: v.optional(v.number()),
    replaceAssetId: v.optional(v.id("assets")),
  },
  returns: v.id("assetUploads"),
  handler: async (ctx, args) => {
    const environment = await ctx.db.get(args.environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    const { userId } = await requireUpload(ctx, environment.projectId, args.replaceAssetId);
    const expiresAt = Date.now() + UPLOAD_LIFETIME_MS;
    const uploadId = await ctx.db.insert("assetUploads", {
      ...args,
      projectId: environment.projectId,
      createdBy: userId,
      expiresAt,
    });
    await ctx.scheduler.runAt(expiresAt, internal.assetUploads.expire, { uploadId });
    return uploadId;
  },
});

/** Where to send a file of `size` bytes: Convex storage, one PUT, or parts (see above). */
export const start = action({
  args: {
    environmentId: v.id("environments"),
    fileName: v.string(),
    contentType: v.string(),
    size: v.number(),
    /** The asset whose file this replaces; a new asset without. */
    replaceAssetId: v.optional(v.id("assets")),
  },
  returns: startResultV,
  handler: async (ctx, args): Promise<Infer<typeof startResultV>> => {
    const { keepLocation, visibility } = await ctx.runQuery(internal.assetUploads.uploadAccess, {
      environmentId: args.environmentId,
      ...(args.replaceAssetId ? { replaceAssetId: args.replaceAssetId } : {}),
    });
    const backend = defaultBackend();
    const maxBytes = maxAssetBytes(backend);
    if (!(Number.isInteger(args.size) && args.size > 0)) {
      fail("VALIDATION_FAILED", "The file is empty");
    }
    if (args.size > maxBytes) {
      fail("VALIDATION_FAILED", `Files can be up to ${Math.round(maxBytes / 1024 / 1024)} MB`);
    }
    if (backend === "convex") {
      return { method: "post" as const, url: await ctx.storage.generateUploadUrl(), keepLocation };
    }
    const fileName = args.fileName.trim().slice(0, 255) || "file";
    const contentType = args.contentType.trim() || "application/octet-stream";
    const objectKey = newObjectKey(fileName, visibility);
    const recorded = {
      environmentId: args.environmentId,
      objectKey,
      fileName,
      contentType,
      size: args.size,
      ...(args.replaceAssetId ? { replaceAssetId: args.replaceAssetId } : {}),
    };
    if (args.size <= multipartThreshold()) {
      const uploadId = await ctx.runMutation(internal.assetUploads.record, recorded);
      const url = await presignPut(objectKey, { size: args.size, contentType });
      const headers = objectHeaders(contentType);
      return { method: "put" as const, uploadId, url, headers, keepLocation };
    }
    const partSize = partSizeFor(args.size);
    const multipartId = await createMultipartUpload(objectKey, contentType);
    const uploadId = await ctx.runMutation(internal.assetUploads.record, {
      ...recorded,
      multipartId,
      partSize,
    });
    return {
      method: "multipart" as const,
      uploadId,
      partSize,
      partCount: multipartPartCount(args.size, partSize),
      keepLocation,
    };
  },
});

/** The caller's own unfinished upload, or a failure. */
async function ownUpload(ctx: QueryCtx, uploadId: Id<"assetUploads">) {
  const upload = await ctx.db.get(uploadId);
  if (!upload) fail("NOT_FOUND", "The upload has expired; upload the file again");
  const { userId, replaced } = await requireUpload(ctx, upload.projectId, upload.replaceAssetId);
  if (upload.createdBy !== userId)
    fail("NOT_FOUND", "The upload has expired; upload the file again");
  return { upload, userId, replaced };
}

const partCountOf = (upload: Doc<"assetUploads">) =>
  multipartPartCount(upload.size, upload.partSize ?? upload.size);

/** Presigned URLs (5 minutes, each signed with its size) for parts of the caller's multipart upload. */
export const partUrls = mutation({
  args: { uploadId: v.id("assetUploads"), partNumbers: v.array(v.number()) },
  returns: v.array(v.object({ partNumber: v.number(), url: v.string() })),
  handler: async (ctx, args) => {
    const { upload } = await ownUpload(ctx, args.uploadId);
    if (!upload.multipartId) fail("CONFLICT", "This upload isn't sent in parts");
    const count = partCountOf(upload);
    if (args.partNumbers.length === 0 || args.partNumbers.length > MAX_PART_URLS) {
      fail("VALIDATION_FAILED", `Ask for 1 to ${MAX_PART_URLS} parts at once`);
    }
    for (const partNumber of args.partNumbers) {
      if (!Number.isInteger(partNumber) || partNumber < 1 || partNumber > count) {
        fail("VALIDATION_FAILED", `Parts are numbered 1 to ${count}`);
      }
    }
    const partSize = upload.partSize ?? upload.size;
    return await presignParts(
      upload.objectKey,
      upload.multipartId,
      args.partNumbers.map((partNumber) => ({
        partNumber,
        size: partNumber === count ? upload.size - partSize * (count - 1) : partSize,
      })),
    );
  },
});

export const uploadOf = internalQuery({
  args: { uploadId: v.id("assetUploads") },
  returns: v.object({
    objectKey: v.string(),
    size: v.number(),
    contentType: v.string(),
    multipartId: v.optional(v.string()),
    partSize: v.optional(v.number()),
    keepLocation: v.boolean(),
    /** Who may fetch the asset whose file this replaces, which decides the bucket. */
    visibility: v.optional(assetVisibilityV),
  }),
  handler: async (ctx, { uploadId }) => {
    const { upload, replaced } = await ownUpload(ctx, uploadId);
    return {
      ...(replaced?.visibility ? { visibility: replaced.visibility } : {}),
      objectKey: upload.objectKey,
      size: upload.size,
      keepLocation: await keepsLocation(ctx, upload.projectId),
      contentType: upload.contentType,
      ...(upload.multipartId
        ? { multipartId: upload.multipartId, partSize: upload.partSize ?? upload.size }
        : {}),
    };
  },
});

/**
 * The parts the bucket already has of the caller's multipart upload, to continue it; null when
 * the upload is gone (expired or finished), so the file starts over.
 */
export const resume = action({
  args: { uploadId: v.id("assetUploads") },
  returns: v.union(
    v.null(),
    v.object({
      partSize: v.number(),
      partCount: v.number(),
      parts: v.array(v.object({ partNumber: v.number(), size: v.number() })),
      /** As `start` said: the parts were sent with or without the location. */
      keepLocation: v.boolean(),
    }),
  ),
  handler: async (ctx, { uploadId }) => {
    let upload: {
      objectKey: string;
      size: number;
      multipartId?: string;
      partSize?: number;
      keepLocation: boolean;
    };
    try {
      upload = await ctx.runQuery(internal.assetUploads.uploadOf, { uploadId });
    } catch {
      return null;
    }
    if (!upload.multipartId || !upload.partSize) return null;
    const parts = await listParts(upload.objectKey, upload.multipartId);
    if (!parts) return null;
    return {
      partSize: upload.partSize,
      partCount: multipartPartCount(upload.size, upload.partSize),
      parts: parts.map(({ partNumber, size }) => ({ partNumber, size })),
      keepLocation: upload.keepLocation,
    };
  },
});

/**
 * Completes the caller's upload and makes it an asset (or the asset's new file). Every part
 * must be there with its full size; the server lists them itself rather than trusting a list.
 */
export const finish = action({
  args: {
    uploadId: v.id("assetUploads"),
    lqip: v.optional(v.string()),
    dominantColor: v.optional(v.string()),
    focalPoint: v.optional(focalPointV),
    folderId: v.optional(v.id("assetFolders")),
  },
  returns: v.object({ assetId: v.id("assets"), duplicate: v.boolean() }),
  handler: async (
    ctx,
    { uploadId, ...rest },
  ): Promise<{ assetId: Id<"assets">; duplicate: boolean }> => {
    const upload = await ctx.runQuery(internal.assetUploads.uploadOf, { uploadId });
    if (upload.multipartId && upload.partSize) {
      const parts = await listParts(upload.objectKey, upload.multipartId);
      if (!parts) fail("NOT_FOUND", "The upload has expired; upload the file again");
      const count = multipartPartCount(upload.size, upload.partSize);
      const lastSize = upload.size - upload.partSize * (count - 1);
      const complete =
        parts.length === count &&
        count <= MULTIPART_MAX_PARTS &&
        parts.every(
          (part, index) =>
            part.partNumber === index + 1 &&
            part.size === (index + 1 === count ? lastSize : upload.partSize),
        );
      if (!complete) {
        fail("VALIDATION_FAILED", "Some parts are missing; resume the upload", {
          received: parts.length,
          expected: count,
        });
      }
      await completeMultipartUpload(upload.objectKey, upload.multipartId, parts);
    }
    const info = await objectInfo(ctx, upload.objectKey);
    if (!info) fail("NOT_FOUND", "The upload wasn't found; upload the file again");
    // The URL of a single PUT outlives this: what's sent to it again belongs to no asset.
    if (!upload.multipartId) {
      await ctx.scheduler.runAfter(SWEEP_AFTER_MS, internal.assetUploads.sweep, {
        objectKey: upload.objectKey,
      });
    }
    if (info.size !== upload.size) {
      await r2(upload.objectKey).deleteObject(ctx, upload.objectKey);
      await ctx.runMutation(internal.assetUploads.drop, { uploadId });
      fail("VALIDATION_FAILED", "The uploaded file isn't the size it was announced with");
    }
    // A single PUT's URL stays valid for minutes: the committed file is a server-side copy at a
    // key no URL points at, so nothing written to the upload key afterwards reaches it. (A
    // completed multipart upload can't take more parts, so its key stays.) Hashed after the
    // copy: the hash and size are the committed object's own.
    let objectKey = upload.objectKey;
    if (!upload.multipartId) {
      objectKey = newObjectKey(upload.objectKey.split("/").at(-1) ?? "file", upload.visibility);
      await moveObject(ctx, upload.objectKey, objectKey, upload.contentType);
    }
    const ref = { objectKey };
    try {
      if (!upload.multipartId) await r2(objectKey).syncMetadata(ctx, objectKey);
      const { sha256, size } = await hashObject(objectKey);
      if (size !== upload.size) {
        fail("VALIDATION_FAILED", "The uploaded file isn't the size it was announced with");
      }
      return await ctx.runMutation(internal.assetUploads.commit, {
        uploadId,
        file: { ref, size, sha256, contentType: upload.contentType },
        ...rest,
      });
    } catch (error) {
      // The upload is used up, so an object that didn't become an asset's file goes.
      await deleteFileIfUnused(ctx, ref);
      await ctx.runMutation(internal.assetUploads.drop, { uploadId });
      throw error;
    }
  },
});

export const commit = internalMutation({
  args: {
    uploadId: v.id("assetUploads"),
    file: storedFileV,
    lqip: v.optional(v.string()),
    dominantColor: v.optional(v.string()),
    focalPoint: v.optional(focalPointV),
    folderId: v.optional(v.id("assetFolders")),
  },
  returns: v.object({ assetId: v.id("assets"), duplicate: v.boolean() }),
  handler: async (ctx, { uploadId, file, folderId, ...preview }) => {
    const { upload, userId, replaced } = await ownUpload(ctx, uploadId);
    await ctx.db.delete(upload._id);
    if (replaced) {
      await replaceAssetFile(ctx, replaced, userId, {
        ...preview,
        file,
        fileName: upload.fileName,
      });
      return { assetId: replaced._id, duplicate: false };
    }
    const environment = await ctx.db.get(upload.environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    return await insertAsset(ctx, environment, userId, {
      ...preview,
      file,
      fileName: upload.fileName,
      ...(folderId ? { folderId } : {}),
    });
  },
});

export const drop = internalMutation({
  args: { uploadId: v.id("assetUploads") },
  returns: v.null(),
  handler: async (ctx, { uploadId }) => {
    if (await ctx.db.get(uploadId)) await ctx.db.delete(uploadId);
    return null;
  },
});

export const expiring = internalQuery({
  args: { uploadId: v.id("assetUploads") },
  returns: v.union(
    v.null(),
    v.object({ objectKey: v.string(), multipartId: v.optional(v.string()) }),
  ),
  handler: async (ctx, { uploadId }) => {
    const upload = await ctx.db.get(uploadId);
    if (!upload) return null;
    return {
      objectKey: upload.objectKey,
      ...(upload.multipartId ? { multipartId: upload.multipartId } : {}),
    };
  },
});

/** Deletes whatever is at the key of a finished upload; the asset's file is at another one. */
export const sweep = internalAction({
  args: { objectKey: v.string() },
  returns: v.null(),
  handler: async (ctx, { objectKey }): Promise<null> => {
    await r2(objectKey).deleteObject(ctx, objectKey);
    return null;
  },
});

/** Removes an upload that wasn't finished within a day: its parts, or its object. */
export const expire = internalAction({
  args: { uploadId: v.id("assetUploads") },
  returns: v.null(),
  handler: async (ctx, { uploadId }): Promise<null> => {
    const upload = await ctx.runQuery(internal.assetUploads.expiring, { uploadId });
    if (!upload) return null;
    if (upload.multipartId) await abortMultipart(upload.objectKey, upload.multipartId);
    else await r2(upload.objectKey).deleteObject(ctx, upload.objectKey);
    await ctx.runMutation(internal.assetUploads.drop, { uploadId });
    return null;
  },
});
