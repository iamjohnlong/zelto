import { v } from "convex/values";
import { internalQuery } from "./_generated/server";
import { fileRefOf, fileUrl } from "./lib/assetStorage";
import {
  decodeTransform,
  fileWithheld,
  isPubliclyServable,
  oversizeTransforms,
  privateTransformUrl,
  transformSourceProblemOf,
  verifySignedRequest,
} from "./lib/assetUrls";
import { isInlineSafe } from "./lib/fileHeaders";

/**
 * What the asset file routes serve (lib/assetsHttp.ts, docs/ASSETS.md): the current file of a
 * public asset behind its stable URL, and any asset's file behind a valid signed URL. Files in
 * R2 are served by the bucket. Convex storage files are streamed when they're private or must
 * arrive as a download, and served by storage otherwise.
 */

/** How long the presigned URL a signed request redirects to lives, at most (seconds). */
const SIGNED_REDIRECT_SECONDS = 300;

/**
 * A Convex storage file the route streams itself. Convex's largest HTTP action response is
 * 100 MiB, which is also the largest file kept in Convex storage (`CONVEX_MAX_ASSET_BYTES`).
 */
const streamedV = v.object({
  kind: v.literal("stream"),
  storageId: v.id("_storage"),
  mimeType: v.string(),
  fileName: v.string(),
  projectId: v.id("projects"),
  note: v.optional(v.string()),
});

/**
 * Where a publicly served asset's current file is: a URL to redirect to (its storage URL, or a
 * presigned R2 URL that lives an hour; the redirect is cached five minutes), or a file to
 * stream. Null for others. `projectId` and `size` meter the bandwidth (convex/usage.ts).
 *
 * Convex storage URLs carry no headers of ours and never expire, so the route streams the files
 * of types that must arrive as a download, and those of "private until published" assets.
 */
export const publicFile = internalQuery({
  args: { assetId: v.string() },
  returns: v.union(
    v.object({
      kind: v.literal("file"),
      url: v.string(),
      projectId: v.id("projects"),
      size: v.number(),
    }),
    /** An image whose location check hasn't finished (or failed): not served yet. */
    v.object({ kind: v.literal("withheld"), failed: v.boolean() }),
    streamedV,
    v.null(),
  ),
  handler: async (ctx, args) => {
    const assetId = ctx.db.normalizeId("assets", args.assetId);
    const asset = assetId ? await ctx.db.get(assetId) : null;
    if (!asset || !(await isPubliclyServable(ctx, asset))) return null;
    if (fileWithheld(asset)) {
      return { kind: "withheld" as const, failed: asset.locationCheck === "failed" };
    }
    const ref = fileRefOf(asset);
    if ("storageId" in ref && (asset.visibility === "draft" || !isInlineSafe(asset.mimeType))) {
      return {
        kind: "stream" as const,
        storageId: ref.storageId,
        mimeType: asset.mimeType,
        fileName: asset.fileName,
        projectId: asset.projectId,
      };
    }
    const url = await fileUrl(ctx, ref, {
      public: true,
      inline: { fileName: asset.fileName, mimeType: asset.mimeType },
    });
    return url
      ? { kind: "file" as const, url, projectId: asset.projectId, size: asset.size }
      : null;
  },
});

/**
 * The file a signed URL grants: a Convex storage file to stream, an image to fetch from imgproxy
 * for a transform (`url` stays on the server, lib/assetUrls.ts `privateTransformUrl`), or a
 * presigned URL to redirect to for an R2 file, which lives at most five minutes and never past
 * the link's expiry; null if invalid. A transform of an original over the size limits gives the
 * original with `note` saying why, or `refused`. `now` comes from the request, so a cached
 * result can't outlive the expiry.
 */
export const signedFile = internalQuery({
  args: {
    assetId: v.string(),
    expires: v.string(),
    sig: v.string(),
    transform: v.string(),
    now: v.number(),
  },
  returns: v.union(
    v.null(),
    streamedV,
    v.object({
      kind: v.literal("transform"),
      url: v.string(),
      fileName: v.string(),
      projectId: v.id("projects"),
    }),
    v.object({
      kind: v.literal("redirect"),
      url: v.string(),
      projectId: v.id("projects"),
      size: v.number(),
      note: v.optional(v.string()),
    }),
    v.object({ kind: v.literal("refused"), message: v.string() }),
    v.object({ kind: v.literal("withheld"), failed: v.boolean() }),
  ),
  handler: async (ctx, args) => {
    const asset = await verifySignedRequest(ctx, args);
    if (!asset) return null;
    if (fileWithheld(asset)) {
      return { kind: "withheld" as const, failed: asset.locationCheck === "failed" };
    }
    let note: string | undefined;
    if (args.transform) {
      const transform = decodeTransform(args.transform);
      if (!transform) return null;
      const tooLarge = transformSourceProblemOf(asset);
      if (tooLarge && oversizeTransforms() === "refuse") {
        return { kind: "refused" as const, message: tooLarge };
      }
      if (tooLarge) note = tooLarge;
      const url = await privateTransformUrl(ctx, asset, transform);
      if (url) {
        return {
          kind: "transform" as const,
          url,
          fileName: asset.fileName,
          projectId: asset.projectId,
        };
      }
    }
    const ref = fileRefOf(asset);
    if ("objectKey" in ref) {
      const remaining = Math.floor(Number(args.expires) - args.now / 1000);
      // Presigned URLs live whole seconds: in its last one, the link has expired.
      if (remaining < 1) return null;
      const url = await fileUrl(ctx, ref, {
        ttlSeconds: Math.min(remaining, SIGNED_REDIRECT_SECONDS),
        signedAt: args.now,
        inline: { fileName: asset.fileName, mimeType: asset.mimeType },
      });
      if (!url) return null;
      return {
        kind: "redirect" as const,
        url,
        projectId: asset.projectId,
        size: asset.size,
        ...(note ? { note } : {}),
      };
    }
    return {
      kind: "stream" as const,
      storageId: ref.storageId,
      mimeType: asset.mimeType,
      fileName: asset.fileName,
      projectId: asset.projectId,
      ...(note ? { note } : {}),
    };
  },
});
