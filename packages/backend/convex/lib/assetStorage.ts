import { GetObjectCommand, PutObjectCommand, UploadPartCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { R2 } from "@convex-dev/r2";
import { sha256 } from "@noble/hashes/sha2.js";
import {
  type FileEdit,
  MULTIPART_MIN_PART_BYTES,
  MULTIPART_PART_BYTES,
  MULTIPART_THRESHOLD_BYTES,
  multipartPartSize,
  type PhotoFile,
  photoFile,
} from "@zelto/core";
import { type Infer, v } from "convex/values";
import { components, internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { ActionCtx, MutationCtx, QueryCtx } from "../_generated/server";
import type { StorageBackend } from "./assetStorageSchema";
import type { AssetVisibility } from "./assetsSchema";
import { fail } from "./errors";
import { contentDisposition, isInlineSafe, objectHeaders } from "./fileHeaders";
import {
  abortMultipartUpload,
  bucketOf,
  completeMultipartUpload,
  copyObject,
  createMultipartUpload,
  isPrivateKey,
  listUploadParts,
  PRIVATE_KEY_PREFIX,
  privateBucket,
  uploadPart,
  uploadPartCopy,
} from "./s3Multipart";

/**
 * Where asset files live (AST-01, docs/ASSETS.md): Convex file storage, or a Cloudflare R2 (or
 * any S3-compatible) bucket through the R2 component. Every asset file operation goes through
 * here: upload, reading, URLs, replacing, deleting, moving between storages.
 *
 * - The deployment picks where new files go: `ZELTO_ASSET_STORAGE=r2` with the R2 component's
 *   `R2_BUCKET`, `R2_ENDPOINT`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`; Convex storage
 *   otherwise. Each file keeps a reference to where it is (`storageId` or `objectKey`), so both
 *   kinds are served side by side and `assetMigration` moves them.
 * - Files of assets that aren't public never stay in a bucket with a public address
 *   (`R2_PUBLIC_URL`): they go to `R2_PRIVATE_BUCKET`, under keys starting with `private/`
 *   (`bucketOf`, lib/s3Multipart.ts). `newObjectKey` refuses to make a key for one otherwise.
 * - Objects are never changed in place: a replaced file, a file without its location and a moved
 *   file are new objects. Rows that point at the same object (environment and project clones)
 *   share it; it's deleted with the last row using it.
 * - R2 URLs are presigned GETs. Their signing time is rounded down to a 10-minute window, so
 *   reactive queries give the same URL for a while instead of reloading images on every change.
 */

export const assetFileRefV = v.union(
  v.object({ storageId: v.id("_storage") }),
  v.object({ objectKey: v.string() }),
);
export type AssetFileRef = Infer<typeof assetFileRefV>;

/** A stored file with what the library records about it. `sha256` is base64, as Convex keeps it. */
export const storedFileV = v.object({
  ref: assetFileRefV,
  size: v.number(),
  sha256: v.string(),
  contentType: v.string(),
});
export type StoredFile = Infer<typeof storedFileV>;

const clients = new Map<string, R2>();

/**
 * The R2 component's client for the bucket `objectKey` lives in, made when first used:
 * deployments without R2 never build one, and a change of credentials gets a new one.
 */
export function r2(objectKey: string): R2 {
  const bucket = bucketOf(objectKey);
  const credentials = [
    bucket,
    process.env.R2_ENDPOINT,
    process.env.R2_ACCESS_KEY_ID,
    process.env.R2_SECRET_ACCESS_KEY,
  ].join("\n");
  let client = clients.get(credentials);
  if (!client) {
    client = new R2(components.r2, { bucket });
    clients.set(credentials, client);
  }
  return client;
}

const MiB = 1024 * 1024;
/** Largest file kept in Convex storage. */
export const CONVEX_MAX_ASSET_BYTES = 100 * MiB;
/** Largest file kept in R2 unless `ZELTO_ASSET_MAX_BYTES` says otherwise. */
const R2_DEFAULT_MAX_BYTES = 5 * 1024 * MiB;
/** Presigned URLs are signed as of the start of a window this long (seconds). */
const SIGNING_WINDOW_SECONDS = 600;
/** The longest a presigned URL may live (S3's limit). */
const MAX_PRESIGN_SECONDS = 7 * 24 * 3600;
/** Parts copied server-side when a file's start is rewritten. */
const COPY_PART_BYTES = 1024 * MiB;

/** Whether the R2 component's credentials are all set. */
export function r2Configured(): boolean {
  return Boolean(
    process.env.R2_BUCKET &&
      process.env.R2_ENDPOINT &&
      process.env.R2_ACCESS_KEY_ID &&
      process.env.R2_SECRET_ACCESS_KEY,
  );
}

/** Where new files go: R2 when chosen and configured, Convex storage otherwise. */
export function defaultBackend(): StorageBackend {
  return process.env.ZELTO_ASSET_STORAGE === "r2" && r2Configured() ? "r2" : "convex";
}

/** Largest file a storage takes. */
export function maxAssetBytes(backend: StorageBackend): number {
  if (backend === "convex") return CONVEX_MAX_ASSET_BYTES;
  const configured = Number(process.env.ZELTO_ASSET_MAX_BYTES);
  return Number.isInteger(configured) && configured > 0 ? configured : R2_DEFAULT_MAX_BYTES;
}

/** Files larger than this upload to R2 in parts. */
export function multipartThreshold(): number {
  const configured = Number(process.env.ZELTO_MULTIPART_THRESHOLD_BYTES);
  return Number.isInteger(configured) && configured >= MULTIPART_MIN_PART_BYTES
    ? configured
    : MULTIPART_THRESHOLD_BYTES;
}

/** The part size of a multipart upload of `size` bytes (`ZELTO_MULTIPART_PART_BYTES`, ≥ 5 MiB). */
export function partSizeFor(size: number): number {
  const configured = Number(process.env.ZELTO_MULTIPART_PART_BYTES);
  return multipartPartSize(
    size,
    Number.isInteger(configured) && configured >= MULTIPART_MIN_PART_BYTES
      ? configured
      : MULTIPART_PART_BYTES,
  );
}

/** The public base URL of the main bucket (an R2 custom domain), for public assets; optional. */
export const r2PublicUrl = () => process.env.R2_PUBLIC_URL?.replace(/\/+$/, "") || null;

/** Fails when a file of an asset that isn't public would have to stay in a public bucket. */
export function requirePrivateBucket(): void {
  if (r2PublicUrl() && !privateBucket()) {
    fail(
      "CONFLICT",
      "The asset bucket has a public address (R2_PUBLIC_URL), so files that aren't public need a second bucket: set R2_PRIVATE_BUCKET on the deployment",
    );
  }
}

/** Where new objects of an asset go: the private bucket for assets that aren't public. */
function keyPrefix(visibility: AssetVisibility | undefined): string {
  return (visibility ?? "public") !== "public" && privateBucket() ? PRIVATE_KEY_PREFIX : "assets/";
}

/** Whether a file is in the bucket its asset's visibility calls for; Convex storage always is. */
export const inRightBucket = (ref: AssetFileRef, visibility: AssetVisibility | undefined) =>
  !("objectKey" in ref) || ref.objectKey.startsWith(keyPrefix(visibility));

/** Whether an address of the asset's files may be known to anyone: it's public, or was until now. */
export const hasPublicAddress = (asset: Pick<Doc<"assets">, "visibility" | "retiring">) =>
  (asset.visibility ?? "public") === "public" || asset.retiring !== undefined;

/** A row's file: its R2 object, or its Convex storage file. */
export function fileRefOf(row: {
  storageId?: Id<"_storage"> | undefined;
  objectKey?: string | undefined;
}): AssetFileRef {
  if (row.objectKey !== undefined) return { objectKey: row.objectKey };
  if (row.storageId !== undefined) return { storageId: row.storageId };
  throw new Error("An asset file without a storage reference");
}

export const backendOf = (ref: AssetFileRef): StorageBackend =>
  "objectKey" in ref ? "r2" : "convex";

/** The row fields of a reference; the other kind is cleared. */
export const refFields = (ref: AssetFileRef) =>
  "objectKey" in ref
    ? { objectKey: ref.objectKey, storageId: undefined }
    : { storageId: ref.storageId, objectKey: undefined };

export const sameRef = (a: AssetFileRef, b: AssetFileRef) =>
  "objectKey" in a
    ? "objectKey" in b && a.objectKey === b.objectKey
    : "storageId" in b && a.storageId === b.storageId;

/**
 * A new object key for a file of an asset with this visibility, which decides the bucket: a
 * random folder with the file's name, so public URLs read well.
 */
export function newObjectKey(fileName: string, visibility: AssetVisibility | undefined): string {
  if ((visibility ?? "public") !== "public") requirePrivateBucket();
  const name =
    fileName
      .normalize("NFKD")
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^[-.]+|-+$/g, "")
      .slice(-100) || "file";
  return `${keyPrefix(visibility)}${crypto.randomUUID()}/${name}`;
}

/** Presign options: signed as of the current window, so repeated reads give the same URL. */
function presignOptions(ttlSeconds: number) {
  const window = SIGNING_WINDOW_SECONDS * 1000;
  return {
    expiresIn: Math.min(ttlSeconds + SIGNING_WINDOW_SECONDS, MAX_PRESIGN_SECONDS),
    signingDate: new Date(Math.floor(Date.now() / window) * window),
  };
}

/**
 * A presigned GET of an object, valid at least `ttlSeconds`, or exactly that long from
 * `signedAt` (ms) when given; `inline` names the file.
 */
async function objectUrl(
  objectKey: string,
  ttlSeconds: number,
  inline?: { fileName: string; mimeType: string },
  signedAt?: number,
): Promise<string> {
  return await getSignedUrl(
    r2(objectKey).client,
    new GetObjectCommand({
      Bucket: bucketOf(objectKey),
      Key: objectKey,
      // Inline (and typed) only for safe types; anything else downloads (lib/assetUrls.ts).
      ...(inline
        ? {
            ...(isInlineSafe(inline.mimeType) ? { ResponseContentType: inline.mimeType } : {}),
            ResponseContentDisposition: contentDisposition(inline.mimeType, inline.fileName),
          }
        : {}),
    }),
    signedAt === undefined
      ? presignOptions(ttlSeconds)
      : { expiresIn: ttlSeconds, signingDate: new Date(signedAt) },
  );
}

/**
 * A URL to read a file, valid at least `ttlSeconds`, or exactly that long from `signedAt` (R2;
 * Convex storage URLs don't expire). `inline` names the file for browsers. `public` uses the
 * main bucket's public URL when one is set, except for types that must arrive as a download:
 * only a presigned URL says so.
 */
export async function fileUrl(
  ctx: Pick<QueryCtx, "storage">,
  ref: AssetFileRef,
  options: {
    ttlSeconds?: number;
    signedAt?: number;
    inline?: { fileName: string; mimeType: string };
    public?: boolean;
  } = {},
): Promise<string | null> {
  if ("storageId" in ref) return await ctx.storage.getUrl(ref.storageId);
  const { objectKey } = ref;
  const base =
    options.public &&
    !isPrivateKey(objectKey) &&
    (!options.inline || isInlineSafe(options.inline.mimeType))
      ? r2PublicUrl()
      : null;
  if (base) return `${base}/${objectKey.split("/").map(encodeURIComponent).join("/")}`;
  return await objectUrl(objectKey, options.ttlSeconds ?? 3600, options.inline, options.signedAt);
}

/** How long a presigned upload URL (whole file or part) can be started: 5 minutes. */
export const UPLOAD_URL_SECONDS = 300;

/**
 * A presigned PUT for a whole file of exactly `file.size` bytes, valid 5 minutes. The size and
 * the type's `objectHeaders` are signed in: the client must send those headers. `finish` copies
 * the object to a key no URL points at (assetUploads.ts), so the URL can't change a committed file.
 */
export async function presignPut(
  objectKey: string,
  file: { size: number; contentType: string },
): Promise<string> {
  const disposition = objectHeaders(file.contentType)["Content-Disposition"];
  return await getSignedUrl(
    r2(objectKey).client,
    new PutObjectCommand({
      Bucket: bucketOf(objectKey),
      Key: objectKey,
      ContentLength: file.size,
      ContentType: file.contentType,
      ...(disposition ? { ContentDisposition: disposition } : {}),
    }),
    {
      expiresIn: UPLOAD_URL_SECONDS,
      signableHeaders: new Set(["content-length", "content-type", "content-disposition"]),
    },
  );
}

/**
 * Presigned URLs for parts of a multipart upload, each signed with its exact size, valid 5
 * minutes (the Studio asks for a part's URL right before sending it). Completing the upload
 * ends it, so part URLs can't change the finished object.
 */
export async function presignParts(
  objectKey: string,
  multipartId: string,
  parts: readonly { partNumber: number; size: number }[],
): Promise<{ partNumber: number; url: string }[]> {
  return await Promise.all(
    parts.map(async ({ partNumber, size }) => ({
      partNumber,
      url: await getSignedUrl(
        r2(objectKey).client,
        new UploadPartCommand({
          Bucket: bucketOf(objectKey),
          Key: objectKey,
          UploadId: multipartId,
          PartNumber: partNumber,
          ContentLength: size,
        }),
        { expiresIn: UPLOAD_URL_SECONDS, signableHeaders: new Set(["content-length"]) },
      ),
    })),
  );
}

/** Copies an object of type `contentType` to `destinationKey` (server-side) and deletes the source. */
export async function moveObject(
  ctx: ActionCtx,
  sourceKey: string,
  destinationKey: string,
  contentType: string,
): Promise<void> {
  await copyObject(sourceKey, destinationKey, contentType);
  await r2(sourceKey).deleteObject(ctx, sourceKey);
}

/** The parts a multipart upload has received so far, by number; null once it's gone. */
export async function listParts(
  objectKey: string,
  multipartId: string,
): Promise<{ partNumber: number; etag: string; size: number }[] | null> {
  try {
    return await listUploadParts(objectKey, multipartId);
  } catch (error) {
    if (error instanceof Error && error.name === "NoSuchUpload") return null;
    throw error;
  }
}

export async function abortMultipart(objectKey: string, multipartId: string): Promise<void> {
  try {
    await abortMultipartUpload(objectKey, multipartId);
  } catch (error) {
    if (!(error instanceof Error && error.name === "NoSuchUpload")) throw error;
  }
}

/** Size and type of an object that was uploaded straight to the bucket, via the component. */
export async function objectInfo(
  ctx: ActionCtx,
  objectKey: string,
): Promise<{ size: number; contentType: string } | null> {
  try {
    await r2(objectKey).syncMetadata(ctx, objectKey);
  } catch {
    return null;
  }
  const metadata = await r2(objectKey).getMetadata(ctx, objectKey);
  if (!metadata || metadata.size === undefined) return null;
  return { size: metadata.size, contentType: metadata.contentType ?? "application/octet-stream" };
}

const base64 = (bytes: Uint8Array) => {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(text);
};

/** Base64 SHA-256 of bytes in memory. */
export async function sha256Base64(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return base64(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

/**
 * Base64 SHA-256 and size of an R2 object, read as a stream (a file of gigabytes never sits in
 * memory). The server computes it rather than trusting the uploader's.
 */
export async function hashObject(objectKey: string): Promise<{ sha256: string; size: number }> {
  const response = await fetch(await objectUrl(objectKey, 3600));
  if (!response.ok || !response.body) {
    throw new Error(`Reading the object failed (${response.status})`);
  }
  const hash = sha256.create();
  let size = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    hash.update(value);
    size += value.length;
  }
  return { sha256: base64(hash.digest()), size };
}

/** The whole of a file; null when it's gone. */
export async function readFile(
  ctx: ActionCtx,
  ref: AssetFileRef,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if ("storageId" in ref) {
    const blob = await ctx.storage.get(ref.storageId);
    return blob && new Uint8Array(await blob.arrayBuffer());
  }
  const response = await fetch(await objectUrl(ref.objectKey, 3600));
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Reading the file failed (${response.status})`);
  return new Uint8Array(await response.arrayBuffer());
}

/** Bytes `start` up to `end` of an R2 object. */
async function readRange(
  objectKey: string,
  start: number,
  end: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const response = await fetch(await objectUrl(objectKey, 3600), {
    headers: { Range: `bytes=${start}-${end - 1}` },
  });
  if (response.status === 404) throw new Error("the file couldn't be read");
  if (!response.ok) throw new Error(`reading the file failed (${response.status})`);
  const data = new Uint8Array(await response.arrayBuffer());
  // A storage that ignores ranges answers 200 with the whole object.
  return response.status === 206 ? data : data.slice(start, end);
}

/**
 * Reads pieces of a Convex storage file by walking its stream, so only the piece is in memory:
 * the runtime keeps everything past a `slice` of the blob until the action ends, and its buffers
 * hold 64 MB. The stream goes on from one read to the next, and starts over to go back.
 */
function streamReader(ctx: Pick<ActionCtx, "storage">, storageId: Id<"_storage">) {
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  /** Bytes from `position` on that were read past the last piece. */
  let rest: Uint8Array = new Uint8Array();
  let position = 0;
  return async (start: number, end: number): Promise<Uint8Array> => {
    if (!reader || start < position) {
      await reader?.cancel();
      const blob = await ctx.storage.get(storageId);
      if (!blob) throw new Error("the file couldn't be read");
      reader = blob.stream().getReader();
      rest = new Uint8Array();
      position = 0;
    }
    const piece = new Uint8Array(end - start);
    while (position < end) {
      const { value, done } = rest.length > 0 ? { value: rest, done: false } : await reader.read();
      if (done || !value) throw new Error("the file couldn't be read to its end");
      const used = Math.min(value.length, end - position);
      if (position + used > start) {
        const skipped = Math.max(start - position, 0);
        piece.set(value.subarray(skipped, used), position + skipped - start);
      }
      rest = new Uint8Array(value.buffer, value.byteOffset + used, value.length - used);
      position += used;
    }
    return piece;
  };
}

/** A file of `size` bytes to read in pieces, without ever being held whole. */
export const openFile = (
  ctx: Pick<ActionCtx, "storage">,
  ref: AssetFileRef,
  size: number,
): PhotoFile =>
  photoFile(
    size,
    "objectKey" in ref
      ? (start, end) => readRange(ref.objectKey, start, end)
      : streamReader(ctx, ref.storageId),
  );

/**
 * Copies a file to a new place in `to` without holding it in memory (actions have 64 MB): a
 * Convex blob is PUT to a presigned URL or stored again, an object is copied inside R2 (into the
 * bucket its asset's `visibility` calls for) or its body stored in Convex. The bytes don't
 * change, so the file's size and SHA-256 stay as recorded. Null when it's gone.
 */
export async function copyFile(
  ctx: ActionCtx,
  ref: AssetFileRef,
  to: StorageBackend,
  file: {
    fileName: string;
    mimeType: string;
    size: number;
    visibility?: AssetVisibility | undefined;
  },
): Promise<AssetFileRef | null> {
  if ("storageId" in ref) {
    const blob = await ctx.storage.get(ref.storageId);
    if (!blob) return null;
    if (to === "convex") return { storageId: await ctx.storage.store(blob) };
    const objectKey = newObjectKey(file.fileName, file.visibility);
    const response = await fetch(
      await presignPut(objectKey, { size: blob.size, contentType: file.mimeType }),
      {
        method: "PUT",
        headers: objectHeaders(file.mimeType),
        body: blob,
      },
    );
    if (!response.ok) throw new Error(`The bucket answered ${response.status}`);
    await r2(objectKey).syncMetadata(ctx, objectKey);
    return { objectKey };
  }
  if (to === "r2") {
    const objectKey = newObjectKey(file.fileName, file.visibility);
    try {
      const contentType = file.mimeType;
      if (file.size <= COPY_PART_BYTES) await copyObject(ref.objectKey, objectKey, contentType);
      else await copyInParts(ref.objectKey, objectKey, { ...file, contentType });
    } catch (error) {
      if (error instanceof Error && error.name === "NoSuchKey") return null;
      throw error;
    }
    await r2(objectKey).syncMetadata(ctx, objectKey);
    return { objectKey };
  }
  const response = await fetch(await objectUrl(ref.objectKey, 3600));
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Reading the file failed (${response.status})`);
  return { storageId: await ctx.storage.store(await response.blob()) };
}

/**
 * Stores bytes as a new file in `backend` (the deployment's default without), for an asset with
 * `visibility` (a new, public one without).
 */
export async function storeFile(
  ctx: ActionCtx,
  data: Uint8Array<ArrayBuffer>,
  options: {
    fileName: string;
    contentType: string;
    backend?: StorageBackend;
    visibility?: AssetVisibility | undefined;
  },
): Promise<StoredFile> {
  const backend = options.backend ?? defaultBackend();
  const sha = await sha256Base64(data);
  const contentType = options.contentType || "application/octet-stream";
  if (backend === "convex") {
    const storageId = await ctx.storage.store(new Blob([data], { type: contentType }));
    return { ref: { storageId }, size: data.length, sha256: sha, contentType };
  }
  const objectKey = newObjectKey(options.fileName, options.visibility);
  const disposition = objectHeaders(contentType)["Content-Disposition"];
  await r2(objectKey).store(ctx, data, {
    key: objectKey,
    type: contentType,
    ...(disposition ? { disposition } : {}),
  });
  return { ref: { objectKey }, size: data.length, sha256: sha, contentType };
}

/** What Convex storage knows of an uploaded file; null when there's no such upload. */
export async function convexUpload(
  ctx: QueryCtx,
  storageId: Id<"_storage">,
): Promise<StoredFile | null> {
  const file = await ctx.db.system.get("_storage", storageId);
  if (!file) return null;
  return {
    ref: { storageId },
    size: file.size,
    sha256: file.sha256,
    contentType: file.contentType ?? "application/octet-stream",
  };
}

/**
 * Fails when an asset or a theme already uses `ref`. A reference that comes from a caller proves
 * nothing about who uploaded the file, so it's claimed only while nobody uses it. Checked before
 * anything that deletes the file. `details` go with the error.
 */
export async function requireUnusedFile(
  ctx: MutationCtx,
  ref: AssetFileRef,
  details?: { field: string },
): Promise<void> {
  if (await ctx.runQuery(internal.assets.fileInUse, { ref })) {
    fail("CONFLICT", "That uploaded file is already in use; upload the file again", details);
  }
}

/** Deletes a file now (Convex) or through the component's retried deletion (R2). */
export async function deleteFile(ctx: MutationCtx | ActionCtx, ref: AssetFileRef): Promise<void> {
  if ("storageId" in ref) await ctx.storage.delete(ref.storageId);
  else await r2(ref.objectKey).deleteObject(ctx, ref.objectKey);
}

/**
 * Deletes the files no asset of any project and no theme uses: cloned environments and projects
 * share their source's files (convex/environmentClones.ts, convex/projectClones.ts). Call it once
 * the rows that held them are gone or changed. An internal mutation does the work, because in a
 * public function row-level security hides other projects' rows.
 *
 * `wasPublic` when a row that let go of them `hasPublicAddress`: assets that aren't public and
 * share such a file then move to a file of their own, since only a public asset may keep it.
 */
export async function deleteFilesIfUnused(
  ctx: MutationCtx | ActionCtx,
  refs: AssetFileRef[],
  wasPublic = false,
): Promise<void> {
  if (refs.length > 0) {
    await ctx.runMutation(internal.assets.deleteUnusedFiles, { refs, wasPublic });
  }
}

export const deleteFileIfUnused = (
  ctx: MutationCtx | ActionCtx,
  ref: AssetFileRef,
  wasPublic = false,
) => deleteFilesIfUnused(ctx, [ref], wasPublic);

/** Writes the `edits` that reach into `bytes`, which start at `start` in their file. */
function applyEdits(bytes: Uint8Array, start: number, edits: readonly FileEdit[]): void {
  for (const { at, bytes: written } of edits) {
    const from = Math.max(start - at, 0);
    if (from >= written.length || at >= start + bytes.length) continue;
    bytes.set(written.subarray(from, start + bytes.length - at), at + from - start);
  }
}

/** Stores a Convex storage file again with `edits`, as it's read; null when it's gone. */
async function editStoredFile(
  ctx: Pick<ActionCtx, "storage">,
  storageId: Id<"_storage">,
  contentType: string,
  edits: readonly FileEdit[],
): Promise<StoredFile | null> {
  const blob = await ctx.storage.get(storageId);
  if (!blob) return null;
  const reader = blob.stream().getReader();
  const hash = sha256.create();
  let size = 0;
  const edited = new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      const { value, done } = await reader.read();
      if (done) return controller.close();
      applyEdits(value, size, edits);
      hash.update(value);
      size += value.length;
      controller.enqueue(value);
    },
  });
  // With its length known, the runtime passes a response's body on without collecting it.
  const response = new Response(edited, {
    headers: { "Content-Type": contentType, "Content-Length": String(blob.size) },
  });
  const copy = await ctx.storage.store(await response.blob());
  return { ref: { storageId: copy }, size, sha256: base64(hash.digest()), contentType };
}

/**
 * Copies an object to `objectKey` in parts, inside R2. Parts that `edits` touch are read,
 * changed and uploaded instead. All parts but the last have one size, as R2 requires.
 */
async function copyInParts(
  sourceKey: string,
  objectKey: string,
  file: { size: number; contentType: string },
  edits: readonly FileEdit[] = [],
): Promise<void> {
  const partSize = edits.length > 0 ? partSizeFor(file.size) : COPY_PART_BYTES;
  const multipartId = await createMultipartUpload(objectKey, file.contentType);
  try {
    const parts: { partNumber: number; etag: string }[] = [];
    for (let start = 0; start < file.size; start += partSize) {
      const end = Math.min(start + partSize, file.size);
      const partNumber = parts.length + 1;
      let etag: string;
      if (edits.some((edit) => edit.at < end && edit.at + edit.bytes.length > start)) {
        const part = await readRange(sourceKey, start, end);
        applyEdits(part, start, edits);
        etag = await uploadPart(objectKey, multipartId, partNumber, part);
      } else {
        const range = { key: sourceKey, start, end: end - 1 };
        etag = await uploadPartCopy(objectKey, multipartId, partNumber, range);
      }
      parts.push({ partNumber, etag });
    }
    await completeMultipartUpload(objectKey, multipartId, parts);
  } catch (error) {
    await abortMultipart(objectKey, multipartId);
    throw error;
  }
}

/**
 * A copy of a file with `edits` written over it (the location removed from a photo): a new file,
 * so rows sharing the old one keep it. A Convex storage file is changed as it streams from the
 * old file into the new one. Of a large R2 object only the parts that change are downloaded; the
 * rest is copied inside the bucket.
 */
export async function editFile(
  ctx: ActionCtx,
  ref: AssetFileRef,
  file: {
    size: number;
    contentType: string;
    fileName: string;
    visibility?: AssetVisibility | undefined;
  },
  edits: readonly FileEdit[],
): Promise<StoredFile | null> {
  if ("storageId" in ref) return await editStoredFile(ctx, ref.storageId, file.contentType, edits);
  if (file.size <= MULTIPART_MIN_PART_BYTES) {
    const whole = await readFile(ctx, ref);
    if (!whole) return null;
    applyEdits(whole, 0, edits);
    return await storeFile(ctx, whole, { ...file, backend: "r2" });
  }
  const objectKey = newObjectKey(file.fileName, file.visibility);
  await copyInParts(ref.objectKey, objectKey, file, edits);
  await r2(objectKey).syncMetadata(ctx, objectKey);
  const { sha256: sha, size } = await hashObject(objectKey);
  return { ref: { objectKey }, size, sha256: sha, contentType: file.contentType };
}
