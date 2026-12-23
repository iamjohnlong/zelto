import { ConvexError, type Infer, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  type ActionCtx,
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
} from "./_generated/server";
import {
  type AssetFileRef,
  assetFileRefV,
  backendOf,
  CONVEX_MAX_ASSET_BYTES,
  copyFile,
  deleteFile,
  deleteFileIfUnused,
  fileRefOf,
  inRightBucket,
  r2Configured,
  refFields,
  requirePrivateBucket,
  sameRef,
} from "./lib/assetStorage";
import { type StorageBackend, storageBackendV } from "./lib/assetStorageSchema";
import { assetVisibilityV } from "./lib/assetsSchema";
import { recordAssetChange } from "./lib/changes";
import { fail } from "./lib/errors";
import { isInlineSafe } from "./lib/fileHeaders";
import { isPrivateKey, storeAsDownload } from "./lib/s3Multipart";

/**
 * Moving asset files between Convex storage and R2 (AST-01, docs/ASSETS.md):
 *
 *     npx convex run assetMigration:start '{"to":"r2"}'
 *     npx convex run assetMigration:start '{"to":"r2","assetIds":["…"]}'
 *     npx convex run assetMigration:status
 *     npx convex run assetMigration:stop '{"migrationId":"…"}'
 *     npx convex run assetMigration:resume '{"migrationId":"…"}'
 *
 * A move runs in batches (an action per batch), saving its cursor after each, so it can stop and
 * resume. Each file is copied, the row is pointed at the copy only if it still points at the
 * original, and the original is deleted unless another row (a clone) still uses it. Moving a file
 * twice does nothing, so a batch that ran halfway is safe to run again. Instance owners and
 * admins can also start one in Settings → Assets.
 *
 * Files also move inside a storage: into the bucket their asset's visibility calls for (a move
 * to R2 does this for files already there), and to a new address when an asset stops being
 * public (`relocate`), or isn't public and has a file whose address may be known
 * (`retirePrivate`, for `maintenance:upgrade`; `retireShared`, for clones).
 */

const DEFAULT_BATCH = 10;
const MAX_BATCH = 50;
/** Failures kept on a migration row. */
const MAX_ERRORS = 20;
/** Times an asset's files are looked up again because one changed while it was copied. */
const MAX_ATTEMPTS = 3;
/** How long `relocate` waits after each failed attempt; after the last, the health page says so. */
const RELOCATE_RETRY_MS = [30_000, 2 * 60_000, 10 * 60_000, 60 * 60_000];
/** Assets `retirePrivate` starts moving at once, and how long until the next ones. */
const RETIRE_BATCH = 20;
const RETIRE_PAUSE_MS = 2000;
/** Assets whose objects `downloadHeaders` checks per run. */
const DOWNLOAD_BATCH = 50;
/** The largest object S3 copies in one request. */
const MAX_COPY_BYTES = 5 * 1024 ** 3;

/** Starts a move into `to`; only one runs at a time. Returns its id. */
export async function startMigration(
  ctx: MutationCtx,
  args: {
    to: StorageBackend;
    projectId?: Id<"projects"> | undefined;
    assetIds?: Id<"assets">[] | undefined;
    batchSize?: number | undefined;
    startedBy: string;
  },
): Promise<Id<"assetMigrations">> {
  if (args.to === "r2" && !r2Configured()) {
    fail("CONFLICT", "R2 isn't configured: set R2_BUCKET, R2_ENDPOINT and the access keys first");
  }
  const running = await ctx.db
    .query("assetMigrations")
    .withIndex("by_status", (q) => q.eq("status", "running"))
    .first();
  if (running) fail("CONFLICT", "A move is already running; stop it or wait for it to finish");
  const migrationId = await ctx.db.insert("assetMigrations", {
    to: args.to,
    status: "running",
    ...(args.assetIds ? { assetIds: args.assetIds } : {}),
    ...(args.projectId ? { projectId: args.projectId } : {}),
    cursor: null,
    batchSize: Math.min(Math.max(Math.floor(args.batchSize ?? DEFAULT_BATCH), 1), MAX_BATCH),
    moved: 0,
    skipped: 0,
    failed: 0,
    errors: [],
    startedBy: args.startedBy,
    updatedAt: Date.now(),
  });
  await ctx.scheduler.runAfter(0, internal.assetMigration.runBatch, { migrationId });
  return migrationId;
}

export const start = internalMutation({
  args: {
    to: storageBackendV,
    projectId: v.optional(v.id("projects")),
    assetIds: v.optional(v.array(v.id("assets"))),
    batchSize: v.optional(v.number()),
  },
  returns: v.id("assetMigrations"),
  handler: async (ctx, args) => await startMigration(ctx, { ...args, startedBy: "cli" }),
});

export const migrationV = v.object({
  _id: v.id("assetMigrations"),
  _creationTime: v.number(),
  to: storageBackendV,
  status: v.union(
    v.literal("running"),
    v.literal("done"),
    v.literal("stopped"),
    v.literal("failed"),
  ),
  assetIds: v.optional(v.array(v.id("assets"))),
  projectId: v.optional(v.id("projects")),
  cursor: v.union(v.string(), v.null()),
  batchSize: v.number(),
  moved: v.number(),
  skipped: v.number(),
  failed: v.number(),
  errors: v.array(v.object({ assetId: v.string(), message: v.string() })),
  startedBy: v.string(),
  updatedAt: v.number(),
});

/** The latest moves, newest first. */
export const status = internalQuery({
  args: {},
  returns: v.array(migrationV),
  handler: async (ctx) => await ctx.db.query("assetMigrations").order("desc").take(5),
});

export const stop = internalMutation({
  args: { migrationId: v.id("assetMigrations") },
  returns: v.null(),
  handler: async (ctx, { migrationId }) => {
    const migration = await ctx.db.get(migrationId);
    if (migration?.status === "running") {
      await ctx.db.patch(migrationId, { status: "stopped", updatedAt: Date.now() });
    }
    return null;
  },
});

/** Continues a stopped or failed move from its saved cursor. */
export const resume = internalMutation({
  args: { migrationId: v.id("assetMigrations") },
  returns: v.null(),
  handler: async (ctx, { migrationId }) => {
    const migration = await ctx.db.get(migrationId);
    if (!migration) fail("NOT_FOUND", "No such move");
    if (migration.status !== "stopped" && migration.status !== "failed") {
      fail("CONFLICT", `The move is ${migration.status}`);
    }
    const running = await ctx.db
      .query("assetMigrations")
      .withIndex("by_status", (q) => q.eq("status", "running"))
      .first();
    if (running) fail("CONFLICT", "Another move is running");
    await ctx.db.patch(migrationId, { status: "running", updatedAt: Date.now() });
    await ctx.scheduler.runAfter(0, internal.assetMigration.runBatch, { migrationId });
    return null;
  },
});

const fileToMoveV = v.object({
  ref: assetFileRefV,
  size: v.number(),
  fileName: v.string(),
  mimeType: v.string(),
  visibility: v.optional(assetVisibilityV),
});
type FileToMove = Infer<typeof fileToMoveV>;

/** An asset's files: its current one and those it replaced. */
const allFiles = (asset: Doc<"assets">): FileToMove[] =>
  [asset, ...(asset.previousFiles ?? [])].map((file) => ({
    ref: fileRefOf(file),
    size: file.size,
    fileName: file.fileName,
    mimeType: file.mimeType,
    ...(asset.visibility ? { visibility: asset.visibility } : {}),
  }));

/** Whether a file still has the address it had while its asset was public. */
const isRetiring = (asset: Doc<"assets">, ref: AssetFileRef) =>
  asset.retiring?.files.some((file) => sameRef(file, ref)) ?? false;

/** An asset's files that aren't in `to` yet, are in the wrong bucket or need a new address. */
const filesToMove = (asset: Doc<"assets">, to: StorageBackend) =>
  allFiles(asset).filter(
    ({ ref }) =>
      backendOf(ref) !== to || !inRightBucket(ref, asset.visibility) || isRetiring(asset, ref),
  );

/** The next batch of a running move: assets with files to move, and where it continues. */
export const nextBatch = internalQuery({
  args: { migrationId: v.id("assetMigrations") },
  returns: v.union(
    v.null(),
    v.object({
      to: storageBackendV,
      assets: v.array(v.object({ assetId: v.id("assets"), files: v.array(fileToMoveV) })),
      scanned: v.number(),
      cursor: v.union(v.string(), v.null()),
      isDone: v.boolean(),
    }),
  ),
  handler: async (ctx, { migrationId }) => {
    const migration = await ctx.db.get(migrationId);
    if (migration?.status !== "running") return null;
    let rows: (Doc<"assets"> | null)[];
    let cursor: string | null;
    let isDone: boolean;
    if (migration.assetIds) {
      const start = Number(migration.cursor ?? "0");
      const ids = migration.assetIds.slice(start, start + migration.batchSize);
      rows = await Promise.all(ids.map((id) => ctx.db.get(id)));
      cursor = String(start + ids.length);
      isDone = start + ids.length >= migration.assetIds.length;
    } else {
      const projectId = migration.projectId;
      const query = ctx.db.query("assets");
      const page = await (projectId
        ? query.filter((q) => q.eq(q.field("projectId"), projectId))
        : query
      ).paginate({ cursor: migration.cursor, numItems: migration.batchSize });
      rows = page.page;
      cursor = page.continueCursor;
      isDone = page.isDone;
    }
    return {
      to: migration.to,
      assets: rows.flatMap((asset) =>
        asset ? [{ assetId: asset._id, files: filesToMove(asset, migration.to) }] : [],
      ),
      scanned: rows.length,
      cursor,
      isDone,
    };
  },
});

/**
 * Points a row at the copy `to` if it still uses `from` (as its file or a replaced one), then
 * deletes `from` unless a clone still uses it. False when the row moved on meanwhile, or its
 * visibility now calls for another bucket than the copy's.
 */
export const swap = internalMutation({
  args: { assetId: v.id("assets"), from: assetFileRefV, to: assetFileRefV },
  returns: v.boolean(),
  handler: async (ctx, { assetId, from, to }) => {
    const asset = await ctx.db.get(assetId);
    if (!asset || !inRightBucket(to, asset.visibility)) return false;
    const wasPublic = (asset.visibility ?? "public") === "public" || isRetiring(asset, from);
    const left = asset.retiring?.files.filter((file) => !sameRef(file, from)) ?? [];
    const retiring =
      asset.retiring && left.length > 0 ? { ...asset.retiring, files: left } : undefined;
    if (sameRef(fileRefOf(asset), from)) {
      await ctx.db.patch(asset._id, { ...refFields(to), retiring });
      // The stable URL now redirects elsewhere: caches of it purge (lib/changes.ts).
      await recordAssetChange(ctx, {
        environmentId: asset.environmentId,
        assetId: asset._id,
        action: "update",
      });
    } else {
      const previous = asset.previousFiles ?? [];
      const index = previous.findIndex((file) => sameRef(fileRefOf(file), from));
      const found = previous[index];
      if (!found) return false;
      await ctx.db.patch(asset._id, {
        previousFiles: previous.map((file, at) =>
          at === index ? { ...file, ...refFields(to) } : file,
        ),
        retiring,
      });
    }
    await deleteFileIfUnused(ctx, from, wasPublic);
    return true;
  },
});

type MoveResult =
  | { status: "moved" }
  | { status: "stale" }
  | { status: "gone" | "failed"; message: string };

/** Copies one file into `to` and swaps the row over to the copy. */
async function moveFile(
  ctx: ActionCtx,
  assetId: Id<"assets">,
  file: FileToMove,
  to: StorageBackend,
): Promise<MoveResult> {
  if (to === "convex" && file.size > CONVEX_MAX_ASSET_BYTES) {
    return { status: "failed", message: `${file.fileName} is too large for Convex storage` };
  }
  try {
    const copy = await copyFile(ctx, file.ref, to, file);
    if (!copy) return { status: "gone", message: `${file.fileName}: the file is gone` };
    const swapped = await ctx.runMutation(internal.assetMigration.swap, {
      assetId,
      from: file.ref,
      to: copy,
    });
    if (swapped) return { status: "moved" };
    await deleteFile(ctx, copy);
    return { status: "stale" };
  } catch (error) {
    return { status: "failed", message: `${file.fileName}: ${messageOf(error)}` };
  }
}

/** An error's text: the message of the ones `fail` throws, not their JSON. */
function messageOf(error: unknown): string {
  if (error instanceof ConvexError) {
    const { data } = error;
    return typeof data === "object" && data !== null && "message" in data
      ? String(data.message)
      : String(data);
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * Moves `files` of an asset into `to`. When one changed while it was copied, what's left to move
 * is looked up again, a few times. `errors` are why files are still where they were.
 */
async function moveAsset(
  ctx: ActionCtx,
  assetId: Id<"assets">,
  files: FileToMove[],
  to: StorageBackend,
): Promise<{ moved: number; stale: number; errors: string[] }> {
  let moved = 0;
  let left = files;
  for (let attempt = 1; ; attempt += 1) {
    let stale = 0;
    const errors: string[] = [];
    for (const file of left) {
      const result = await moveFile(ctx, assetId, file, to);
      if (result.status === "moved") moved += 1;
      else if (result.status === "stale") stale += 1;
      else errors.push(result.message);
    }
    if (stale === 0 || attempt === MAX_ATTEMPTS) return { moved, stale, errors };
    left = await ctx.runQuery(internal.assetMigration.filesOf, { assetId, to });
  }
}

/** Moves one batch of a running move, saves its progress and schedules the next. */
export const runBatch = internalAction({
  args: { migrationId: v.id("assetMigrations") },
  returns: v.null(),
  handler: async (ctx, { migrationId }): Promise<null> => {
    const batch = await ctx.runQuery(internal.assetMigration.nextBatch, { migrationId });
    if (!batch) return null;
    let moved = 0;
    let skipped = 0;
    const errors: { assetId: string; message: string }[] = [];
    for (const asset of batch.assets) {
      if (asset.files.length === 0) skipped += 1;
      const result = await moveAsset(ctx, asset.assetId, asset.files, batch.to);
      moved += result.moved;
      skipped += result.stale;
      errors.push(...result.errors.map((message) => ({ assetId: asset.assetId, message })));
    }
    skipped += batch.scanned - batch.assets.length;
    await ctx.runMutation(internal.assetMigration.advance, {
      migrationId,
      cursor: batch.cursor,
      isDone: batch.isDone,
      moved,
      skipped,
      errors,
    });
    return null;
  },
});

export const advance = internalMutation({
  args: {
    migrationId: v.id("assetMigrations"),
    cursor: v.union(v.string(), v.null()),
    isDone: v.boolean(),
    moved: v.number(),
    skipped: v.number(),
    errors: v.array(v.object({ assetId: v.string(), message: v.string() })),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const migration = await ctx.db.get(args.migrationId);
    if (!migration) return null;
    const running = migration.status === "running";
    await ctx.db.patch(migration._id, {
      cursor: args.cursor,
      moved: migration.moved + args.moved,
      skipped: migration.skipped + args.skipped,
      failed: migration.failed + args.errors.length,
      errors: [...migration.errors, ...args.errors].slice(-MAX_ERRORS),
      updatedAt: Date.now(),
      ...(running && args.isDone ? { status: "done" as const } : {}),
    });
    if (running && !args.isDone) {
      await ctx.scheduler.runAfter(0, internal.assetMigration.runBatch, {
        migrationId: migration._id,
      });
    }
    return null;
  },
});

export const filesOf = internalQuery({
  args: { assetId: v.id("assets"), to: storageBackendV },
  returns: v.array(fileToMoveV),
  handler: async (ctx, { assetId, to }) => {
    const asset = await ctx.db.get(assetId);
    return asset ? filesToMove(asset, to) : [];
  },
});

/** Has files of an asset that isn't public move to a new address, unless they're about to. */
async function retire(ctx: MutationCtx, asset: Doc<"assets">, files: AssetFileRef[]) {
  const added = files.filter((ref) => !isRetiring(asset, ref));
  if (added.length === 0) return;
  await ctx.db.patch(asset._id, {
    retiring: {
      files: [...(asset.retiring?.files ?? []), ...added],
      since: asset.retiring?.since ?? Date.now(),
    },
  });
  await ctx.scheduler.runAfter(0, internal.assetMigration.relocate, { assetId: asset._id });
}

/**
 * Has every asset that isn't public but uses `ref`, a file with a public address, move to a file
 * of its own: clones share files, whatever their visibility. For internal functions, which see
 * every project's rows.
 */
export async function retireShared(ctx: MutationCtx, ref: AssetFileRef): Promise<void> {
  const assets = await ("objectKey" in ref
    ? ctx.db
        .query("assets")
        .withIndex("by_object", (q) => q.eq("objectKey", ref.objectKey))
        .collect()
    : ctx.db
        .query("assets")
        .withIndex("by_storage", (q) => q.eq("storageId", ref.storageId))
        .collect());
  for (const asset of assets) {
    if ((asset.visibility ?? "public") !== "public") await retire(ctx, asset, [ref]);
  }
}

/**
 * Gives the files of every asset that isn't public an address that was never public, unless they
 * have one (`ownAddress`). One of the jobs of `maintenance:upgrade`, for assets whose files are
 * where they were while the asset was public. Goes on in batches until none is left, so it can
 * be started again at any time. Files in the private bucket never had a public address.
 */
export const retirePrivate = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx): Promise<null> => {
    let budget = RETIRE_BATCH;
    for (const visibility of ["private", "draft"] as const) {
      if (budget === 0) break;
      const assets = await ctx.db
        .query("assets")
        .withIndex("by_visibility_address", (q) =>
          q.eq("visibility", visibility).eq("ownAddress", undefined),
        )
        .take(budget);
      budget -= assets.length;
      for (const asset of assets) {
        const files = allFiles(asset)
          .map(({ ref }) => ref)
          .filter((ref) => !("objectKey" in ref && isPrivateKey(ref.objectKey)));
        if (files.some((ref) => backendOf(ref) === "r2")) requirePrivateBucket();
        await ctx.db.patch(asset._id, { ownAddress: true });
        await retire(ctx, asset, files);
      }
    }
    if (budget === 0) {
      await ctx.scheduler.runAfter(RETIRE_PAUSE_MS, internal.assetMigration.retirePrivate, {});
    }
    return null;
  },
});

/** One page of assets' R2 objects of types that must arrive as a download. */
export const downloadObjects = internalQuery({
  args: { cursor: v.union(v.string(), v.null()) },
  returns: v.object({
    objects: v.array(v.object({ key: v.string(), size: v.number() })),
    cursor: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, { cursor }) => {
    const page = await ctx.db.query("assets").paginate({ cursor, numItems: DOWNLOAD_BATCH });
    return {
      objects: page.page
        .flatMap(allFiles)
        .flatMap(({ ref, size, mimeType }) =>
          "objectKey" in ref && !isInlineSafe(mimeType) ? [{ key: ref.objectKey, size }] : [],
        ),
      cursor: page.isDone ? null : page.continueCursor,
    };
  },
});

/**
 * Makes R2 objects of types that must arrive as a download say so themselves (lib/fileHeaders.ts
 * `objectHeaders`), current and replaced files alike. One of the jobs of `maintenance:upgrade`,
 * for objects stored without the header. An object that fails is logged and left as it is; so is
 * one too large to copy at once. Running it again only changes what still lacks the header.
 */
export const downloadHeaders = internalAction({
  args: { cursor: v.optional(v.union(v.string(), v.null())) },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    if (!r2Configured()) return null;
    const { objects, cursor } = await ctx.runQuery(internal.assetMigration.downloadObjects, {
      cursor: args.cursor ?? null,
    });
    for (const { key, size } of objects) {
      try {
        if (size > MAX_COPY_BYTES) throw new Error("it's over 5 GB, too large to rewrite in place");
        await storeAsDownload(key);
      } catch (error) {
        console.warn(`Storing ${key} as a download: ${messageOf(error)}`);
      }
    }
    if (cursor) {
      await ctx.scheduler.runAfter(0, internal.assetMigration.downloadHeaders, { cursor });
    }
    return null;
  },
});

/** The files of an asset that still need a new address (`relocate`). */
export const retiringFiles = internalQuery({
  args: { assetId: v.id("assets") },
  returns: v.array(fileToMoveV),
  handler: async (ctx, { assetId }) => {
    const asset = await ctx.db.get(assetId);
    return asset ? allFiles(asset).filter(({ ref }) => isRetiring(asset, ref)) : [];
  },
});

/**
 * Gives the files of an asset that stopped being public (`retiring`) a new address, in the
 * bucket for files that aren't public when they're in R2, so the addresses handed out before
 * stop answering. Failed files are tried again a few times; then they wait on the row, where the
 * health page reports them, for a move started by hand (`start` takes them too).
 */
export const relocate = internalAction({
  args: { assetId: v.id("assets"), attempt: v.optional(v.number()) },
  returns: v.null(),
  handler: async (ctx, { assetId, attempt = 1 }): Promise<null> => {
    const files = await ctx.runQuery(internal.assetMigration.retiringFiles, { assetId });
    const gone: AssetFileRef[] = [];
    let error: string | undefined;
    for (const file of files) {
      const result = await moveFile(ctx, assetId, file, backendOf(file.ref));
      if (result.status === "gone") gone.push(file.ref);
      if (result.status === "failed") error = result.message;
    }
    await ctx.runMutation(internal.assetMigration.relocated, {
      assetId,
      attempt,
      gone,
      ...(error ? { error } : {}),
    });
    return null;
  },
});

/** Records what a `relocate` attempt left to do, and schedules the next one. */
export const relocated = internalMutation({
  args: {
    assetId: v.id("assets"),
    attempt: v.number(),
    /** Files that no longer exist, so neither does their address. */
    gone: v.array(assetFileRefV),
    error: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { assetId, attempt, gone, error }) => {
    const asset = await ctx.db.get(assetId);
    if (!asset?.retiring) return null;
    const files = allFiles(asset)
      .map(({ ref }) => ref)
      .filter((ref) => isRetiring(asset, ref) && !gone.some((file) => sameRef(file, ref)));
    if (files.length === 0) {
      await ctx.db.patch(assetId, { retiring: undefined });
      return null;
    }
    await ctx.db.patch(assetId, {
      retiring: { files, since: asset.retiring.since, ...(error ? { error } : {}) },
    });
    const delay = RELOCATE_RETRY_MS[attempt - 1];
    if (delay !== undefined) {
      await ctx.scheduler.runAfter(delay, internal.assetMigration.relocate, {
        assetId,
        attempt: attempt + 1,
      });
    }
    return null;
  },
});

/**
 * Moves one asset's files into `to`: a file that arrived in Convex storage on an R2 deployment
 * (bundle imports, the Convex upload path), or in the bucket for another visibility.
 */
export const moveOne = internalAction({
  args: { assetId: v.id("assets"), to: storageBackendV },
  returns: v.null(),
  handler: async (ctx, { assetId, to }): Promise<null> => {
    if (to === "r2" && !r2Configured()) return null;
    const files = await ctx.runQuery(internal.assetMigration.filesOf, { assetId, to });
    const { errors } = await moveAsset(ctx, assetId, files, to);
    for (const message of errors) console.warn(`Moving asset ${assetId}: ${message}`);
    return null;
  },
});
