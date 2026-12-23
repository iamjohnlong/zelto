import { photoFile, readExif, removeGps } from "@zelto/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FAKE_PRIVATE_BUCKET, FAKE_R2_ENV, fakeS3 } from "../test/fakeS3";
import { addMember, errorCode, newBackend, setupProject } from "../test/setup";
import { api, internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { ActionCtx } from "./_generated/server";
import { editFile, openFile } from "./lib/assetStorage";
import { assetFileUrl, signedAssetUrl } from "./lib/assetUrls";

/**
 * Asset storage (AST-01/02/03, docs/ASSETS.md): R2 uploads in one PUT and in parts (resumed),
 * presigned URLs, moving files between storages, photo metadata and location removal, and the
 * transform source cap. The bucket is faked (test/fakeS3.ts).
 */

const MiB = 1024 * 1024;

/** A JPEG with EXIF (camera, lens, time) and a location in EXIF and XMP. */
const PHOTO = Uint8Array.from(
  atob(
    "/9j/4QiSRXhpZgAASUkqAAgAAAAFAA8BAgAJAAAAAAgAABABAgAFAAAACggAABIBAwABAAAAAQAAAGmHBAABAAAAAAIAACWIBAABAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHAJqCBQABAAAAEAgAAJ2CBQABAAAAGAgAACeIAwABAAAAkAEAAAOQAgAUAAAAIAgAABGQAgAHAAAANAgAAAqSBQABAAAAPAgAADSkAgANAAAARAgAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAYAAQACAAIAAABOAAAAAgAFAAMAAABSCAAAAwACAAIAAABFAAAABAAFAAMAAABqCAAABQABAAEAAAAAAAAABgAFAAEAAACCCAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABGVUpJRklMTQAAWC1UNQAAAQAAAPoAAAAcAAAACgAAADIwMjY6MDU6MDEgMTM6NDU6MTAAKzAyOjAwAAAjAAAAAQAAAFhGMzVtbUYxLjQgUgAANAAAAAEAAAAfAAAAAQAAANIEAABkAAAADQAAAAEAAAAYAAAAAQAAABAOAABkAAAAWQEAAAoAAAD/4QDpaHR0cDovL25zLmFkb2JlLmNvbS94YXAvMS4wLwA8eDp4bXBtZXRhIHhtbG5zOng9ImFkb2JlOm5zOm1ldGEvIj48cmRmOlJERj48cmRmOkRlc2NyaXB0aW9uIGV4aWY6R1BTTGF0aXR1ZGU9IjUyLDMxLjJOIiBleGlmOkdQU0xvbmdpdHVkZT0iMTMsMjQuNkUiPjxleGlmOkdQU0FsdGl0dWRlPjM0NS8xMDwvZXhpZjpHUFNBbHRpdHVkZT48L3JkZjpEZXNjcmlwdGlvbj48L3JkZjpSREY+PC94OnhtcG1ldGE+/8AAEQgB4AKAAwERAAIRAQMRAf/aAAgBAQAAPwASNFb/2Q==",
  ),
  (c) => c.charCodeAt(0),
);

let s3: ReturnType<typeof fakeS3>;

beforeEach(() => {
  for (const [name, value] of Object.entries(FAKE_R2_ENV)) vi.stubEnv(name, value);
  s3 = fakeS3();
});

afterEach(() => {
  s3.restore();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

/** Bytes of a file: a pattern, so parts in the wrong order would show. */
const fileOf = (size: number) =>
  Uint8Array.from({ length: size }, (_, i) => (i * 7 + (i >> 12)) % 251);

/** `toEqual` for megabytes: it compares element by element, which takes long. */
const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

const photoOf = (bytes: Uint8Array) =>
  photoFile(bytes.length, async (start, end) => bytes.slice(start, end));
const gpsOf = async (bytes: Uint8Array) => (await readExif(photoOf(bytes)))?.gps;

/** An asset row that must exist. */
async function rowOf(
  ctx: { db: { get(id: Id<"assets">): Promise<Doc<"assets"> | null> } },
  id: Id<"assets">,
) {
  const row = await ctx.db.get(id);
  if (!row) throw new Error(`asset ${id} is gone`);
  return row;
}

const sha256 = async (bytes: Uint8Array<ArrayBuffer>) =>
  btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))));

async function setup(storage: "r2" | "convex" = "r2") {
  vi.useFakeTimers();
  if (storage === "r2") vi.stubEnv("ZELTO_ASSET_STORAGE", "r2");
  const t = newBackend();
  const project = await setupProject(t);
  return { t, ...project };
}

describe("uploads to R2", () => {
  it("uploads a large file in parts, resumes after an interruption and hashes it itself", async () => {
    vi.stubEnv("ZELTO_MULTIPART_THRESHOLD_BYTES", String(8 * MiB));
    vi.stubEnv("ZELTO_MULTIPART_PART_BYTES", String(5 * MiB));
    const { t, owner, environmentId } = await setup();
    const bytes = fileOf(12 * MiB);
    const started = await owner.action(api.assetUploads.start, {
      environmentId,
      fileName: "Big Film.mov",
      contentType: "video/quicktime",
      size: bytes.length,
    });
    if (started.method !== "multipart") throw new Error("expected a multipart upload");
    expect(started).toMatchObject({ partSize: 5 * MiB, partCount: 3, keepLocation: false });
    const send = async (numbers: number[]) => {
      const urls = await owner.mutation(api.assetUploads.partUrls, {
        uploadId: started.uploadId,
        partNumbers: numbers,
      });
      for (const { partNumber, url } of urls) {
        const start = (partNumber - 1) * started.partSize;
        const response = await s3.put(url, bytes.slice(start, start + started.partSize));
        expect(response.ok).toBe(true);
      }
    };
    await send([1, 2]);
    // Interrupted: finishing now fails and nothing becomes an asset.
    expect(
      await errorCode(owner.action(api.assetUploads.finish, { uploadId: started.uploadId })),
    ).toBe("VALIDATION_FAILED");
    // Resumed: the bucket's parts are listed, the missing one is sent.
    const resumed = await owner.action(api.assetUploads.resume, { uploadId: started.uploadId });
    expect(resumed?.parts.map((part) => part.partNumber)).toEqual([1, 2]);
    await send([3]);
    const { assetId, duplicate } = await owner.action(api.assetUploads.finish, {
      uploadId: started.uploadId,
    });
    expect(duplicate).toBe(false);
    const asset = await owner.query(api.assets.get, { assetId });
    expect(asset).toMatchObject({ storage: "r2", size: bytes.length, kind: "video" });
    const row = await t.run(async (ctx) => await ctx.db.get(assetId));
    expect(row?.objectKey).toMatch(/^assets\/[0-9a-f-]+\/Big-Film\.mov$/);
    expect(row?.sha256).toBe(await sha256(bytes));
    expect(sameBytes(s3.objects.get(row?.objectKey ?? "")?.bytes ?? new Uint8Array(), bytes)).toBe(
      true,
    );
    // The upload is used up.
    expect(await owner.action(api.assetUploads.resume, { uploadId: started.uploadId })).toBeNull();
    expect(await t.run(async (ctx) => await ctx.db.query("assetUploads").collect())).toEqual([]);
  }, 30_000);

  it("stops a replacement by someone who can't publish once the asset is live", async () => {
    vi.stubEnv("ZELTO_MULTIPART_THRESHOLD_BYTES", String(8 * MiB));
    vi.stubEnv("ZELTO_MULTIPART_PART_BYTES", String(5 * MiB));
    const project = await setup();
    const { t, projectId, environmentId } = project;
    const contributor = await addMember(t, projectId, "contributor", "contributor");
    const assetId = await uploadToR2(project, fileOf(100), "a.zip", "application/zip");
    const bytes = fileOf(9 * MiB);
    const begin = async () => {
      const started = await contributor.action(api.assetUploads.start, {
        environmentId,
        fileName: "b.zip",
        contentType: "application/zip",
        size: bytes.length,
        replaceAssetId: assetId,
      });
      if (started.method !== "multipart") throw new Error("expected a multipart upload");
      const { uploadId } = started;
      const urls = await contributor.mutation(api.assetUploads.partUrls, {
        uploadId,
        partNumbers: [1, 2],
      });
      for (const { partNumber, url } of urls) {
        await s3.put(url, bytes.slice((partNumber - 1) * 5 * MiB, partNumber * 5 * MiB));
      }
      return uploadId;
    };
    // Only drafts can use it: the replacement goes through.
    await contributor.action(api.assetUploads.finish, { uploadId: await begin() });
    const replaced = await keyOf(t, assetId);
    expect(s3.objects.get(replaced)?.bytes.length).toBe(bytes.length);

    bytes[0] = 1;
    const uploadId = await begin();
    await t.run(async (ctx) => {
      const entryId = await ctx.db.insert("entries", {
        projectId,
        environmentId,
        modelId: "mdl_x",
        createdBy: "test",
        updatedBy: "test",
        updatedAt: 0,
        revision: 1,
      });
      await ctx.db.insert("assetUsages", {
        environmentId,
        assetId,
        entryId,
        modelId: "mdl_x",
        stage: "PUBLISHED",
        locale: "en",
        fieldId: "fld_x",
        path: ["fld_x"],
      });
    });
    expect(
      await errorCode(
        contributor.mutation(api.assetUploads.partUrls, { uploadId, partNumbers: [1] }),
      ),
    ).toBe("FORBIDDEN");
    expect(await contributor.action(api.assetUploads.resume, { uploadId })).toBeNull();
    expect(await errorCode(contributor.action(api.assetUploads.finish, { uploadId }))).toBe(
      "FORBIDDEN",
    );
    expect(await keyOf(t, assetId)).toBe(replaced);
  }, 30_000);

  it("leaves no object behind when the finished upload is refused", async () => {
    const project = await setup();
    const { t } = project;
    const assetId = await uploadToR2(project, fileOf(100), "a.pdf", "application/pdf");
    const kept = await keyOf(t, assetId);
    // Another kind of file can't take its place.
    expect(await errorCode(uploadToR2(project, fileOf(200), "b.mp4", "video/mp4", assetId))).toBe(
      "VALIDATION_FAILED",
    );
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect([...s3.objects.keys()]).toEqual([kept]);
    expect(await t.run((ctx) => ctx.db.query("assetUploads").collect())).toEqual([]);
  });

  it("removes what's sent to the upload URL again after the upload is finished", async () => {
    const { t, owner, environmentId } = await setup();
    const started = await owner.action(api.assetUploads.start, {
      environmentId,
      fileName: "a.pdf",
      contentType: "application/pdf",
      size: 100,
    });
    if (started.method !== "put") throw new Error("expected one PUT");
    await s3.put(started.url, fileOf(100), "application/pdf");
    const { assetId } = await owner.action(api.assetUploads.finish, { uploadId: started.uploadId });
    const kept = await keyOf(t, assetId);
    await s3.put(started.url, fileOf(100), "application/pdf");
    expect(s3.objects.size).toBe(2);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect([...s3.objects.keys()]).toEqual([kept]);
  });

  it("refuses part numbers outside the upload", async () => {
    vi.stubEnv("ZELTO_MULTIPART_THRESHOLD_BYTES", String(8 * MiB));
    const { owner, environmentId } = await setup();
    const started = await owner.action(api.assetUploads.start, {
      environmentId,
      fileName: "a.bin",
      contentType: "application/octet-stream",
      size: 20 * MiB,
    });
    if (started.method !== "multipart") throw new Error("expected a multipart upload");
    expect(
      await errorCode(
        owner.mutation(api.assetUploads.partUrls, { uploadId: started.uploadId, partNumbers: [3] }),
      ),
    ).toBe("VALIDATION_FAILED");
  });

  it("uploads a small file in one PUT and refuses one that isn't the announced size", async () => {
    const { t, owner, environmentId } = await setup();
    const bytes = fileOf(1000);
    const started = await owner.action(api.assetUploads.start, {
      environmentId,
      fileName: "notes.txt",
      contentType: "text/plain",
      size: bytes.length,
    });
    if (started.method !== "put") throw new Error("expected one PUT");
    await s3.put(started.url, bytes, "text/plain");
    const { assetId } = await owner.action(api.assetUploads.finish, { uploadId: started.uploadId });
    expect(await owner.query(api.assets.get, { assetId })).toMatchObject({
      storage: "r2",
      mimeType: "text/plain",
      size: 1000,
    });

    const lying = await owner.action(api.assetUploads.start, {
      environmentId,
      fileName: "small.txt",
      contentType: "text/plain",
      size: 10,
    });
    if (lying.method !== "put") throw new Error("expected one PUT");
    await s3.put(lying.url, fileOf(5000), "text/plain");
    expect(
      await errorCode(owner.action(api.assetUploads.finish, { uploadId: lying.uploadId })),
    ).toBe("VALIDATION_FAILED");
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(s3.objects.size).toBe(1);
  });

  it("signs size, type and a short expiry into upload URLs, and commits a copy", async () => {
    const { t, owner, environmentId } = await setup();
    const started = await owner.action(api.assetUploads.start, {
      environmentId,
      fileName: "note.txt",
      contentType: "text/plain",
      size: 100,
    });
    if (started.method !== "put") throw new Error("expected one PUT");
    const url = new URL(started.url);
    expect(url.searchParams.get("X-Amz-Expires")).toBe("300");
    expect(url.searchParams.get("X-Amz-SignedHeaders")?.split(";")).toEqual(
      expect.arrayContaining(["content-length", "content-type"]),
    );
    await s3.put(started.url, fileOf(100), "text/plain");
    const { assetId } = await owner.action(api.assetUploads.finish, { uploadId: started.uploadId });
    const row = await owner.query(api.assets.get, { assetId });
    const committedKey = (await t.run(async (ctx) => await ctx.db.get(assetId)))?.objectKey ?? "";
    expect(committedKey).toMatch(/note\.txt$/);
    expect(new URL(started.url).pathname).not.toContain(committedKey);
    // Writing to the old URL afterwards doesn't touch the committed file.
    await s3.put(started.url, fileOf(5000), "text/plain");
    expect(s3.objects.get(committedKey)?.bytes.length).toBe(100);
    expect(row?.size).toBe(100);

    vi.stubEnv("ZELTO_MULTIPART_THRESHOLD_BYTES", String(8 * MiB));
    vi.stubEnv("ZELTO_MULTIPART_PART_BYTES", String(5 * MiB));
    const big = await owner.action(api.assetUploads.start, {
      environmentId,
      fileName: "big.bin",
      contentType: "application/octet-stream",
      size: 12 * 1024 * 1024,
    });
    if (big.method !== "multipart") throw new Error("expected parts");
    const [part] = await owner.mutation(api.assetUploads.partUrls, {
      uploadId: big.uploadId,
      partNumbers: [1],
    });
    const partUrl = new URL(part?.url ?? "");
    expect(partUrl.searchParams.get("X-Amz-Expires")).toBe("300");
    expect(partUrl.searchParams.get("X-Amz-SignedHeaders")?.split(";")).toContain("content-length");
  });

  it("presigns unsafe R2 files as downloads without forcing their type", async () => {
    const { t, owner, environmentId } = await setup();
    const started = await owner.action(api.assetUploads.start, {
      environmentId,
      fileName: "page.html",
      contentType: "text/html",
      size: 100,
    });
    if (started.method !== "put") throw new Error("expected one PUT");
    await s3.put(started.url, fileOf(100), "text/html");
    const { assetId } = await owner.action(api.assetUploads.finish, { uploadId: started.uploadId });
    const stable = await t.query(internal.assetFiles.publicFile, { assetId });
    const url = new URL(stable?.url ?? "");
    expect(url.searchParams.get("response-content-disposition")).toBe(
      "attachment; filename*=UTF-8''page.html",
    );
    expect(url.searchParams.get("response-content-type")).toBeNull();
  });

  it("serves R2 files through presigned URLs that stay the same for a while", async () => {
    // URLs are signed per 10-minute window: start mid-window, before any write, so the
    // one-second step below can't cross a window boundary.
    vi.setSystemTime(Date.UTC(2026, 11, 9, 12, 5));
    const { t, owner, environmentId } = await setup();
    const started = await owner.action(api.assetUploads.start, {
      environmentId,
      fileName: "doc.pdf",
      contentType: "application/pdf",
      size: 2000,
    });
    if (started.method !== "put") throw new Error("expected one PUT");
    await s3.put(started.url, fileOf(2000), "application/pdf");
    const { assetId } = await owner.action(api.assetUploads.finish, { uploadId: started.uploadId });
    const first = await owner.query(api.assets.get, { assetId });
    const url = new URL(first?.url ?? "");
    expect(url.origin + url.pathname).toMatch(/^http:\/\/127\.0\.0\.1:9000\/zelto-test\/assets\//);
    expect(url.searchParams.get("X-Amz-Signature")).toBeTruthy();
    vi.advanceTimersByTime(1000);
    expect((await owner.query(api.assets.get, { assetId }))?.url).toBe(first?.url);

    // The stable URL redirects to a presigned URL that names the file.
    const stable = await t.query(internal.assetFiles.publicFile, { assetId });
    expect(new URL(stable?.url ?? "").searchParams.get("response-content-disposition")).toBe(
      "inline; filename*=UTF-8''doc.pdf",
    );

    // A signed (private) URL redirects to a presigned URL that lives minutes, not hours.
    const signed = await owner.mutation(api.assets.createSignedUrl, { assetId });
    const params = new URL(signed.url).searchParams;
    const file = await t.query(internal.assetFiles.signedFile, {
      assetId,
      expires: params.get("exp") ?? "",
      sig: params.get("sig") ?? "",
      transform: "",
      now: Date.now(),
    });
    if (file?.kind !== "redirect") throw new Error("expected a redirect");
    const presigned = new URL(file.url);
    expect(presigned.searchParams.get("response-content-disposition")).toMatch(/^inline;/);
    expect(presigned.searchParams.get("response-content-type")).toBe("application/pdf");
    expect(presigned.searchParams.get("X-Amz-Expires")).toBe("300");
    const response = await fetch(file.url);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(fileOf(2000));

    // With a public bucket URL, public assets use it.
    vi.stubEnv("R2_PUBLIC_URL", "https://cdn.example.com/");
    const row = await t.run(async (ctx) => await ctx.db.get(assetId));
    expect((await owner.query(api.assets.get, { assetId }))?.url).toBe(
      `https://cdn.example.com/${row?.objectKey}`,
    );
  });

  it("deletes the object with the last asset using it", async () => {
    const { t, owner, environmentId } = await setup();
    const started = await owner.action(api.assetUploads.start, {
      environmentId,
      fileName: "a.txt",
      contentType: "text/plain",
      size: 10,
    });
    if (started.method !== "put") throw new Error("expected one PUT");
    await s3.put(started.url, fileOf(10), "text/plain");
    const { assetId } = await owner.action(api.assetUploads.finish, { uploadId: started.uploadId });
    // A clone shares the object.
    const cloneId = await t.run(async (ctx) => {
      const { _id, _creationTime, ...row } = await rowOf(ctx, assetId);
      return await ctx.db.insert("assets", row);
    });
    await owner.mutation(api.assets.remove, { assetId });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(s3.objects.size).toBe(1);
    await owner.mutation(api.assets.remove, { assetId: cloneId });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(s3.objects.size).toBe(0);
  });
});

describe("moving files between storages", () => {
  async function convexAsset(
    t: Awaited<ReturnType<typeof setup>>["t"],
    owner: Awaited<ReturnType<typeof setup>>["owner"],
    environmentId: Id<"environments">,
    bytes: Uint8Array<ArrayBuffer>,
    fileName: string,
  ) {
    const storageId = await t.run((ctx) =>
      ctx.storage.store(new Blob([bytes], { type: "text/plain" })),
    );
    return (await owner.mutation(api.assets.create, { environmentId, storageId, fileName }))
      .assetId;
  }

  it("moves Convex storage files to R2 in batches, keeping files clones still use", async () => {
    const { t, owner, environmentId } = await setup("convex");
    const first = await convexAsset(t, owner, environmentId, fileOf(100), "one.txt");
    const second = await convexAsset(t, owner, environmentId, fileOf(200), "two.txt");
    const original = await t.run(async (ctx) => (await ctx.db.get(first))?.storageId);
    // A clone of the first shares its file.
    await t.run(async (ctx) => {
      const { _id, _creationTime, ...row } = await rowOf(ctx, first);
      await ctx.db.insert("assets", { ...row, sha256: "clone" });
    });
    await t.mutation(internal.assetMigration.start, {
      to: "r2",
      assetIds: [first, second],
      batchSize: 1,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const [migration] = await t.query(internal.assetMigration.status, {});
    expect(migration).toMatchObject({ status: "done", moved: 2, failed: 0 });
    for (const [assetId, size] of [
      [first, 100],
      [second, 200],
    ] as const) {
      const row = await t.run(async (ctx) => await ctx.db.get(assetId));
      expect(row?.storageId).toBeUndefined();
      expect(s3.objects.get(row?.objectKey ?? "")?.bytes).toEqual(fileOf(size));
    }
    // The clone still points at the Convex file, which is kept for it.
    expect(await t.run(async (ctx) => original && (await ctx.storage.get(original)) !== null)).toBe(
      true,
    );
  });

  it("resumes a stopped move from its cursor and refuses a second running one", async () => {
    const { t, owner, environmentId } = await setup("convex");
    const first = await convexAsset(t, owner, environmentId, fileOf(10), "a.txt");
    const second = await convexAsset(t, owner, environmentId, fileOf(20), "b.txt");
    const migrationId = await t.run(async (ctx) =>
      ctx.db.insert("assetMigrations", {
        to: "r2",
        status: "stopped",
        assetIds: [first, second],
        cursor: "1",
        batchSize: 1,
        moved: 1,
        skipped: 0,
        failed: 0,
        errors: [],
        startedBy: "cli",
        updatedAt: 0,
      }),
    );
    await t.mutation(internal.assetMigration.resume, { migrationId });
    expect(await errorCode(t.mutation(internal.assetMigration.start, { to: "r2" }))).toBe(
      "CONFLICT",
    );
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const rows = await t.run(async (ctx) => [await ctx.db.get(first), await ctx.db.get(second)]);
    expect(rows[0]?.storageId).toBeDefined();
    expect(rows[1]?.objectKey).toBeDefined();
    expect((await t.query(internal.assetMigration.status, {}))[0]).toMatchObject({
      status: "done",
      moved: 2,
    });
  });

  it("moves files that land in Convex storage on an R2 deployment", async () => {
    const { t, owner, environmentId } = await setup("r2");
    const assetId = await convexAsset(t, owner, environmentId, fileOf(30), "legacy.txt");
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const row = await t.run(async (ctx) => await ctx.db.get(assetId));
    expect(row?.objectKey).toBeDefined();
    expect(row?.storageId).toBeUndefined();
  });
});

describe("photo metadata", () => {
  it("reads EXIF and removes the location from the stored file by default", async () => {
    const { t, owner, environmentId } = await setup("r2");
    const started = await owner.action(api.assetUploads.start, {
      environmentId,
      fileName: "trip.jpg",
      contentType: "image/jpeg",
      size: PHOTO.length,
    });
    if (started.method !== "put") throw new Error("expected one PUT");
    await s3.put(started.url, PHOTO, "image/jpeg");
    const { assetId } = await owner.action(api.assetUploads.finish, { uploadId: started.uploadId });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const asset = await owner.query(api.assets.get, { assetId });
    expect(asset).toMatchObject({ width: 640, height: 480 });
    expect(asset?.exif).toMatchObject({
      make: "FUJIFILM",
      model: "X-T5",
      lens: "XF35mmF1.4 R",
      takenAt: "2026-05-01T13:45:10+02:00",
      gpsRemoved: true,
    });
    expect(asset?.exif?.gps).toBeUndefined();
    const row = await t.run(async (ctx) => await ctx.db.get(assetId));
    const stored = s3.objects.get(row?.objectKey ?? "")?.bytes ?? new Uint8Array();
    expect(await gpsOf(stored)).toBeUndefined();
    expect(await removeGps(photoOf(stored))).toEqual([]);
    expect(row?.sha256).toBe(await sha256(new Uint8Array(stored)));
    // The original with the location is gone.
    expect(s3.objects.size).toBe(1);
  });

  it("removes the location from a large R2 photo by copying the parts without one", async () => {
    vi.stubEnv("ZELTO_MULTIPART_PART_BYTES", String(5 * MiB));
    const project = await setup("r2");
    const { t } = project;
    const large = new Uint8Array(PHOTO.length + 6 * MiB);
    large.set(PHOTO, 0);
    large.set(fileOf(6 * MiB), PHOTO.length);
    const assetId = await uploadToR2(project, large, "large.jpg", "image/jpeg");
    const copied = vi.spyOn(globalThis, "fetch");
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const parts = copied.mock.calls.flatMap(([input, init]) => {
      const partNumber = new URL(String(input)).searchParams.get("partNumber");
      const source = new Headers(init?.headers).has("x-amz-copy-source");
      return partNumber ? [`${partNumber} ${source ? "copied" : "sent"}`] : [];
    });
    expect(parts).toEqual(["1 sent", "2 copied"]);
    const row = await t.run(async (ctx) => await rowOf(ctx, assetId));
    const stored = s3.objects.get(row.objectKey ?? "")?.bytes ?? new Uint8Array();
    expect(stored.length).toBe(large.length);
    expect(await gpsOf(stored)).toBeUndefined();
    expect(sameBytes(stored.subarray(PHOTO.length), large.subarray(PHOTO.length))).toBe(true);
    expect(row.exif?.gpsRemoved).toBe(true);
  }, 30_000);

  it("removes a location that comes after the image data, far into the file", async () => {
    vi.stubEnv("ZELTO_MULTIPART_PART_BYTES", String(5 * MiB));
    const project = await setup("r2");
    const { t } = project;
    // A WebP with 5 MB of image data, then the photo's EXIF. It crosses a part's end.
    const exif = PHOTO.subarray(12, 6 + ((PHOTO[4] ?? 0) << 8) + (PHOTO[5] ?? 0) - 2);
    const image = 5 * MiB - 200;
    const webp = new Uint8Array(12 + 8 + image + 8 + exif.length);
    const view = new DataView(webp.buffer);
    const text = (at: number, value: string) => webp.set(new TextEncoder().encode(value), at);
    text(0, "RIFF");
    view.setUint32(4, webp.length - 8, true);
    text(8, "WEBPVP8 ");
    view.setUint32(16, image, true);
    webp.set(fileOf(image), 20);
    text(20 + image, "EXIF");
    view.setUint32(24 + image, exif.length, true);
    webp.set(exif, 28 + image);
    expect(await gpsOf(webp)).toBeDefined();
    const assetId = await uploadToR2(project, webp, "late.webp", "image/webp");
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const row = await t.run(async (ctx) => await rowOf(ctx, assetId));
    expect(row.locationCheck).toBeUndefined();
    const stored = s3.objects.get(row.objectKey ?? "")?.bytes ?? new Uint8Array();
    expect(stored.length).toBe(webp.length);
    expect(await gpsOf(stored)).toBeUndefined();
    expect((await readExif(photoOf(stored)))?.make).toBe("FUJIFILM");
    expect(sameBytes(stored.subarray(0, 28 + image), webp.subarray(0, 28 + image))).toBe(true);
  }, 30_000);

  it("removes the location from a photo uploaded as another type", async () => {
    for (const storage of ["r2", "convex"] as const) {
      const { t, owner, environmentId } = await setup(storage);
      const store = (bytes: Uint8Array<ArrayBuffer>, type: string) =>
        t.run((ctx) => ctx.storage.store(new Blob([bytes], { type })));
      const { assetId } = await owner.mutation(api.assets.create, {
        environmentId,
        storageId: await store(PHOTO, "application/octet-stream"),
        fileName: "photo.bin",
      });
      const pdf = await owner.mutation(api.assets.create, {
        environmentId,
        storageId: await store(fileOf(50), "application/pdf"),
        fileName: "a.pdf",
      });
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      const row = await t.run(async (ctx) => await rowOf(ctx, assetId));
      const stored = row.objectKey
        ? s3.objects.get(row.objectKey)?.bytes
        : await t.run(async (ctx) => {
            const blob = row.storageId && (await ctx.storage.get(row.storageId));
            return blob ? new Uint8Array(await blob.arrayBuffer()) : undefined;
          });
      if (!stored) throw new Error("the photo is gone");
      expect(stored.length).toBe(PHOTO.length);
      expect(await gpsOf(stored)).toBeUndefined();
      expect(row.locationCheck).toBeUndefined();
      // A file that isn't a photo stays as it was.
      const other = await t.run(async (ctx) => await rowOf(ctx, pdf.assetId));
      expect(other.sha256).toBe(await sha256(fileOf(50)));
      expect(other.locationCheck).toBeUndefined();
    }
  });

  it("keeps the location when the project chooses to", async () => {
    const { t, owner, projectId, environmentId } = await setup("convex");
    await owner.mutation(api.assetSettings.setKeepLocation, { projectId, keepLocation: true });
    const storageId = await t.run((ctx) =>
      ctx.storage.store(new Blob([PHOTO], { type: "image/jpeg" })),
    );
    const { assetId } = await owner.mutation(api.assets.create, {
      environmentId,
      storageId,
      fileName: "trip.jpg",
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const asset = await owner.query(api.assets.get, { assetId });
    expect(asset?.exif?.gps).toEqual({ lat: 52.5200944, lng: 13.41, altitude: 34.5 });
    expect(asset?.storage).toBe("convex");
  });
});

describe("files in Convex storage", () => {
  /** Storage whose blobs, like the runtime's, are streams: read once, and never sliced. */
  function streamed(bytes: Uint8Array<ArrayBuffer>) {
    const stored: Blob[] = [];
    let gets = 0;
    const storage = {
      get: async () => {
        gets += 1;
        return Object.assign(new Blob([bytes], { type: "image/webp" }), {
          slice: () => {
            throw new Error("sliced");
          },
          arrayBuffer: () => {
            throw new Error("read whole");
          },
        });
      },
      store: async (blob: Blob) => {
        stored.push(blob);
        return "copy" as Id<"_storage">;
      },
    } as unknown as ActionCtx["storage"];
    return { ctx: { storage } as ActionCtx, stored, gets: () => gets };
  }
  const ref = { storageId: "original" as Id<"_storage"> };

  it("are read in pieces along one stream, starting over only to go back", async () => {
    const bytes = fileOf(5 * MiB);
    const { ctx, gets } = streamed(bytes);
    const file = openFile(ctx, ref, bytes.length);
    for (const [start, end] of [
      [0, 10],
      [2 * MiB - 5, 2 * MiB + 5],
      [4 * MiB, 4 * MiB + 100],
      [5 * MiB - 3, 6 * MiB],
    ] as const) {
      expect(sameBytes(await file.read(start, end), bytes.subarray(start, end))).toBe(true);
    }
    expect(gets()).toBe(1);
    expect(sameBytes(await file.read(1, 9), bytes.subarray(1, 9))).toBe(true);
    expect(gets()).toBe(2);
    await expect(openFile(ctx, ref, bytes.length + 9).read(5 * MiB, 6 * MiB)).rejects.toThrow(
      "couldn't be read",
    );
  });

  it("are changed as they stream into a new file", async () => {
    const bytes = fileOf(3 * MiB);
    const { ctx, stored } = streamed(bytes);
    const edits = [0, 64 * 1024 - 2, 3 * MiB - 4].map((at) => ({ at, bytes: new Uint8Array(4) }));
    const expected = bytes.slice();
    for (const edit of edits) expected.set(edit.bytes, edit.at);
    const file = { size: bytes.length, contentType: "image/webp", fileName: "a.webp" };
    expect(await editFile(ctx, ref, file, edits)).toEqual({
      ref: { storageId: "copy" },
      size: bytes.length,
      sha256: await sha256(expected),
      contentType: "image/webp",
    });
    const written = new Uint8Array((await stored[0]?.arrayBuffer()) ?? new ArrayBuffer());
    expect(sameBytes(written, expected)).toBe(true);
    expect(stored[0]?.type).toBe("image/webp");
  });

  it("aren't served when a photo's location can't be told", async () => {
    const { t, owner, environmentId } = await setup("convex");
    const text = new TextEncoder().encode("http://ns.adobe.com/xap/1.0/\0<exif:GPSLatitude>52.5");
    const broken = new Uint8Array(6 + text.length + 2);
    broken.set([0xff, 0xd8, 0xff, 0xe1, 0, text.length + 2]);
    broken.set(text, 6);
    broken.set([0xff, 0xd9], 6 + text.length);
    const storageId = await t.run((ctx) =>
      ctx.storage.store(new Blob([broken], { type: "image/jpeg" })),
    );
    const { assetId } = await owner.mutation(api.assets.create, {
      environmentId,
      storageId,
      fileName: "broken.jpg",
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const asset = await owner.query(api.assets.get, { assetId });
    expect(asset).toMatchObject({ locationCheck: "failed", url: null });
    expect(asset?.exif?.gpsRemoved).toBeUndefined();
    expect(asset?.exif?.gpsInFile).toBe(true);
  });
});

describe("checking earlier uploads for a location again", () => {
  /** Puts `bytes` in the place of an asset's file, as if an earlier check had cleared them. */
  async function served(
    { t, owner, environmentId }: Awaited<ReturnType<typeof setup>>,
    environment: Id<"environments"> | null,
    bytes: Uint8Array<ArrayBuffer>,
    name: string,
  ) {
    const store = (data: Uint8Array<ArrayBuffer>) =>
      t.run((ctx) => ctx.storage.store(new Blob([data], { type: "image/jpeg" })));
    const { assetId } = await owner.mutation(api.assets.create, {
      environmentId: environment ?? environmentId,
      storageId: await store(new TextEncoder().encode(name)),
      fileName: name,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const storageId = await store(bytes);
    const hash = await sha256(bytes);
    await t.run((ctx) =>
      ctx.db.patch(assetId, {
        storageId,
        objectKey: undefined,
        size: bytes.length,
        sha256: hash,
        locationCheck: undefined,
        exif: { make: "FUJIFILM", gpsInFile: true },
      }),
    );
    return { assetId, storageId };
  }

  it("cleans photos while they stay served, and leaves every other file as it is", async () => {
    const project = await setup("convex");
    const { t, owner } = project;
    const keepingId = await owner.mutation(api.projects.create, { name: "Keep", slug: "keep" });
    await owner.mutation(api.assetSettings.setKeepLocation, {
      projectId: keepingId,
      keepLocation: true,
    });
    const [keeping] = await owner.query(api.environments.listByProject, { projectId: keepingId });
    if (!keeping) throw new Error("no environment");
    const edits = await removeGps(photoOf(PHOTO));
    const without = PHOTO.slice();
    for (const edit of edits ?? []) without.set(edit.bytes, edit.at);

    // The unreadable one comes first: the rest are checked all the same.
    const gone = await served(project, null, fileOf(70), "gone.jpg");
    await t.run((ctx) => ctx.storage.delete(gone.storageId));
    const photo = await served(project, null, PHOTO, "photo.jpg");
    const plain = await served(project, null, without, "plain.jpg");
    const kept = await served(project, keeping._id, PHOTO, "kept.jpg");
    const old = await t.run((ctx) => ctx.storage.store(new Blob([PHOTO], { type: "image/jpeg" })));
    await t.run((ctx) =>
      ctx.db.patch(plain.assetId, {
        previousFiles: [
          {
            storageId: old,
            fileName: "old.jpg",
            mimeType: "image/jpeg",
            size: PHOTO.length,
            sha256: "old",
            replacedAt: 0,
            replacedBy: "test",
          },
        ],
      }),
    );
    const rows = () =>
      t.run(async (ctx) =>
        Promise.all([gone, photo, plain, kept].map(({ assetId }) => rowOf(ctx, assetId))),
      );
    const before = await rows();
    const logged = vi.spyOn(console, "warn").mockImplementation(() => {});
    const progress = vi.spyOn(console, "log").mockImplementation(() => {});
    const bytesOf = async (id: Id<"_storage"> | undefined) =>
      new Uint8Array(
        await t.run(async (ctx) => {
          const blob = id && (await ctx.storage.get(id));
          return blob ? await blob.arrayBuffer() : new ArrayBuffer();
        }),
      );
    const reachable = async () => {
      expect((await rows()).every((row) => row.locationCheck === undefined)).toBe(true);
      const { storageId } = await t.run((ctx) => rowOf(ctx, photo.assetId));
      expect((await bytesOf(storageId)).length).toBe(PHOTO.length);
      expect(
        await t.query(internal.assetFiles.publicFile, { assetId: photo.assetId }),
      ).toMatchObject({ kind: "file" });
    };

    await t.mutation(internal.assets.recheckLocations, {});
    while (vi.getTimerCount() > 0) {
      await reachable();
      vi.advanceTimersToNextTimer();
      await t.finishInProgressScheduledFunctions();
    }
    await reachable();

    const [goneRow, photoRow, plainRow, keptRow] = await rows();
    expect(goneRow).toEqual(before[0]);
    expect(keptRow).toEqual(before[3]);
    const warnings = logged.mock.calls.map(([line]) => String(line));
    expect(warnings).toEqual([
      expect.stringMatching(
        new RegExp(`asset ${gone.assetId} .*left as it is: .*couldn't be read`),
      ),
    ]);
    expect(photoRow?.storageId).not.toBe(photo.storageId);
    expect(await bytesOf(photoRow?.storageId)).toEqual(without);
    expect(photoRow).toMatchObject({
      sha256: await sha256(without),
      exif: { make: "FUJIFILM", gpsRemoved: true },
    });
    expect(photoRow?.exif?.gpsInFile).toBeUndefined();
    expect((await bytesOf(photo.storageId)).length).toBe(0);
    // Its current file has no location; the one it replaced had.
    expect(plainRow?.storageId).toBe(plain.storageId);
    expect(plainRow?.exif).toEqual(before[2]?.exif);
    expect(await bytesOf(plainRow?.previousFiles?.[0]?.storageId)).toEqual(without);

    // Again: nothing left to do.
    const after = await rows();
    await t.mutation(internal.assets.recheckLocations, { projectId: project.projectId });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await rows()).toEqual(after);
    logged.mockRestore();
    progress.mockRestore();
  });

  it("checks files in R2 too, over several batches, in the project asked for", async () => {
    const project = await setup();
    const { t, projectId } = project;
    const ids: Id<"assets">[] = [];
    await t.run(async (ctx) => {
      for (let i = 0; i < 45; i++) {
        const objectKey = `assets/${i}/a.jpg`;
        s3.objects.set(objectKey, {
          bytes: PHOTO.slice(),
          contentType: "image/jpeg",
          disposition: undefined,
        });
        ids.push(
          await ctx.db.insert("assets", {
            projectId,
            environmentId: project.environmentId,
            objectKey,
            fileName: "a.jpg",
            mimeType: "image/jpeg",
            kind: "image",
            size: PHOTO.length,
            sha256: String(i),
            alt: {},
            title: {},
            searchText: "a.jpg",
            createdBy: "test",
            updatedAt: 0,
          }),
        );
      }
    });
    const progress = vi.spyOn(console, "log").mockImplementation(() => {});
    const otherId = await project.owner.mutation(api.projects.create, { name: "B", slug: "b" });
    await t.mutation(internal.assets.recheckLocations, { projectId: otherId });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await keyOf(t, ids[0] as Id<"assets">)).toBe("assets/0/a.jpg");
    await t.mutation(internal.assets.recheckLocations, { projectId });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(s3.objects.size).toBe(ids.length);
    for (const { bytes } of s3.objects.values()) expect(await gpsOf(bytes)).toBeUndefined();
    expect(progress.mock.calls.filter(([line]) => /from cursor/.test(String(line)))).toHaveLength(
      6,
    );
    progress.mockRestore();
  });
});

describe("location check before serving", () => {
  async function uploadPhoto(storage: "r2" | "convex" = "r2") {
    const backend = await setup(storage);
    const started = await backend.owner.action(api.assetUploads.start, {
      environmentId: backend.environmentId,
      fileName: "api-photo.jpg",
      contentType: "image/jpeg",
      size: PHOTO.length,
    });
    if (started.method !== "put") throw new Error("expected one PUT");
    await s3.put(started.url, PHOTO, "image/jpeg");
    const { assetId } = await backend.owner.action(api.assetUploads.finish, {
      uploadId: started.uploadId,
    });
    return { ...backend, assetId };
  }

  it("serves an image arriving outside the Studio only once its location is removed", async () => {
    const { t, owner, assetId } = await uploadPhoto();
    const before = await owner.query(api.assets.get, { assetId });
    expect(before).toMatchObject({ locationCheck: "pending", url: null, publicUrl: null });
    expect(await t.query(internal.assetFiles.publicFile, { assetId })).toEqual({
      kind: "withheld",
      failed: false,
    });
    expect(
      await t.run(async (ctx) =>
        assetFileUrl(ctx, await rowOf(ctx, assetId), { publicRead: false }),
      ),
    ).toBeNull();
    const signed = new URL((await owner.mutation(api.assets.createSignedUrl, { assetId })).url);
    expect(
      await t.query(internal.assetFiles.signedFile, {
        assetId,
        expires: signed.searchParams.get("exp") ?? "",
        sig: signed.searchParams.get("sig") ?? "",
        transform: "",
        now: Date.now(),
      }),
    ).toEqual({ kind: "withheld", failed: false });

    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const after = await owner.query(api.assets.get, { assetId });
    expect(after?.locationCheck).toBeUndefined();
    expect(after?.url).toBeTruthy();
    expect(after?.publicUrl).toBeTruthy();
    const file = await t.query(internal.assetFiles.publicFile, { assetId });
    if (file?.kind !== "file") throw new Error("expected the file");
    const served = new Uint8Array(await (await fetch(file.url)).arrayBuffer());
    expect(await gpsOf(served)).toBeUndefined();
  });

  it("keeps the file unserved, with the reason, when the check fails", async () => {
    const { t, owner, assetId } = await uploadPhoto();
    // The object vanishes before the check reads it.
    s3.objects.clear();
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const asset = await owner.query(api.assets.get, { assetId });
    expect(asset).toMatchObject({ locationCheck: "failed", url: null, publicUrl: null });
    expect(asset?.locationCheckError).toMatch(/couldn't be read/);
    expect(await t.query(internal.assetFiles.publicFile, { assetId })).toEqual({
      kind: "withheld",
      failed: true,
    });
  });

  it("holds back Convex storage images too, but not other files or kept locations", async () => {
    const { t, owner, projectId, environmentId } = await setup("convex");
    const store = (bytes: Uint8Array<ArrayBuffer>, type: string) =>
      t.run((ctx) => ctx.storage.store(new Blob([bytes], { type })));
    const photo = await owner.mutation(api.assets.create, {
      environmentId,
      storageId: await store(PHOTO, "image/jpeg"),
      fileName: "a.jpg",
    });
    expect((await owner.query(api.assets.get, { assetId: photo.assetId }))?.url).toBeNull();
    const pdf = await owner.mutation(api.assets.create, {
      environmentId,
      storageId: await store(fileOf(50), "application/pdf"),
      fileName: "a.pdf",
    });
    expect((await owner.query(api.assets.get, { assetId: pdf.assetId }))?.url).toBeTruthy();
    await owner.mutation(api.assetSettings.setKeepLocation, { projectId, keepLocation: true });
    const kept = await owner.mutation(api.assets.create, {
      environmentId,
      storageId: await store(fileOf(60), "image/png"),
      fileName: "b.png",
    });
    expect((await owner.query(api.assets.get, { assetId: kept.assetId }))?.url).toBeTruthy();
  });
});

describe("transform source cap", () => {
  it("serves the original, or refuses, for images over the limits", async () => {
    const { t, owner, environmentId } = await setup("convex");
    vi.stubEnv("IMGPROXY_URL", "https://img.example.com");
    vi.stubEnv("IMGPROXY_KEY", "00");
    vi.stubEnv("IMGPROXY_SALT", "00");
    vi.stubEnv("ZELTO_TRANSFORM_MAX_MEGAPIXELS", "20");
    const storageId = await t.run((ctx) =>
      ctx.storage.store(new Blob([fileOf(100)], { type: "image/png" })),
    );
    const { assetId } = await owner.mutation(api.assets.create, {
      environmentId,
      storageId,
      fileName: "a.png",
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const urlFor = async (width: number, height: number) => {
      await t.run(async (ctx) => await ctx.db.patch(assetId, { width, height }));
      return await t.run(async (ctx) => {
        const asset = await rowOf(ctx, assetId);
        return await assetFileUrl(ctx, asset, { publicRead: true, transform: { width: 400 } });
      });
    };
    expect(await urlFor(4000, 3000)).toMatch(/^https:\/\/img\.example\.com\//);
    const huge = await urlFor(8000, 6000);
    expect(huge).toMatch(/\/assets\/[^/]+\/a\.png$/);
    expect((await owner.query(api.assets.get, { assetId }))?.transformLimit).toBe(
      "The image is 48 megapixels; transforms take originals up to 20",
    );

    // A private image: its signed transform URL serves the original, or is refused.
    await owner.mutation(api.assets.update, { assetId, visibility: "private" });
    const signedFor = async () => {
      const url = await t.run(async (ctx) =>
        signedAssetUrl(ctx, await rowOf(ctx, assetId), { transform: { width: 400 } }),
      );
      const params = new URL(url ?? "").searchParams;
      return await t.query(internal.assetFiles.signedFile, {
        assetId,
        expires: params.get("exp") ?? "",
        sig: params.get("sig") ?? "",
        transform: params.get("t") ?? "",
        now: Date.now(),
      });
    };
    expect(await signedFor()).toMatchObject({
      kind: "stream",
      note: "The image is 48 megapixels; transforms take originals up to 20",
    });
    vi.stubEnv("ZELTO_TRANSFORM_OVERSIZE", "refuse");
    expect(await signedFor()).toEqual({
      kind: "refused",
      message: "The image is 48 megapixels; transforms take originals up to 20",
    });
  });

  it("doesn't send images of unknown size, or files no longer images, to imgproxy", async () => {
    const { t, owner, environmentId } = await setup("convex");
    vi.stubEnv("IMGPROXY_URL", "https://img.example.com");
    vi.stubEnv("IMGPROXY_KEY", "00");
    vi.stubEnv("IMGPROXY_SALT", "00");
    // Bytes no image reader knows: the analysis can't read a width and height.
    const storageId = await t.run((ctx) =>
      ctx.storage.store(new Blob([fileOf(100)], { type: "image/png" })),
    );
    const { assetId } = await owner.mutation(api.assets.create, {
      environmentId,
      storageId,
      fileName: "a.png",
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const row = await t.run(async (ctx) => await rowOf(ctx, assetId));
    expect(row.width).toBeUndefined();
    const publicUrl = await t.run(async (ctx) =>
      assetFileUrl(ctx, await rowOf(ctx, assetId), { publicRead: true, transform: { width: 400 } }),
    );
    expect(publicUrl).toMatch(/\/assets\/[^/]+\/a\.png$/);

    await owner.mutation(api.assets.update, { assetId, visibility: "private" });
    const signed = async () => {
      const url = await t.run(async (ctx) =>
        signedAssetUrl(ctx, await rowOf(ctx, assetId), { transform: { width: 400 } }),
      );
      const params = new URL(url ?? "").searchParams;
      return await t.query(internal.assetFiles.signedFile, {
        assetId,
        expires: params.get("exp") ?? "",
        sig: params.get("sig") ?? "",
        transform: params.get("t") ?? "",
        now: Date.now(),
      });
    };
    expect(await signed()).toMatchObject({ kind: "stream" });

    // Measured, it transforms; once its file is a video, the same signed transform doesn't.
    await t.run(async (ctx) => await ctx.db.patch(assetId, { width: 640, height: 480 }));
    expect(await signed()).toMatchObject({
      kind: "transform",
      url: expect.stringMatching(/^https:\/\/img\.example\.com\//),
    });
    await t.run(
      async (ctx) =>
        await ctx.db.patch(assetId, { kind: "video", mimeType: "video/mp4", size: 4 * 1024 * MiB }),
    );
    expect(await signed()).toMatchObject({ kind: "stream" });
  });
});

/** Uploads a file to R2 through the presigned PUT, as the Studio does. */
async function uploadToR2(
  { owner, environmentId }: Awaited<ReturnType<typeof setup>>,
  bytes: Uint8Array,
  fileName: string,
  contentType: string,
  replaceAssetId?: Id<"assets">,
) {
  const started = await owner.action(api.assetUploads.start, {
    environmentId,
    fileName,
    contentType,
    size: bytes.length,
    ...(replaceAssetId ? { replaceAssetId } : {}),
  });
  if (started.method !== "put") throw new Error("expected one PUT");
  await s3.put(started.url, bytes, contentType);
  return (await owner.action(api.assetUploads.finish, { uploadId: started.uploadId })).assetId;
}

const keyOf = async (t: Awaited<ReturnType<typeof setup>>["t"], assetId: Id<"assets">) =>
  (await t.run(async (ctx) => await rowOf(ctx, assetId))).objectKey ?? "";

/** The path and query of a fresh signed link. */
async function signedPath(
  owner: Awaited<ReturnType<typeof setup>>["owner"],
  assetId: Id<"assets">,
) {
  const url = new URL((await owner.mutation(api.assets.createSignedUrl, { assetId })).url);
  return url.pathname + url.search;
}

describe("the private bucket", () => {
  const withBuckets = () => {
    vi.stubEnv("R2_PUBLIC_URL", "https://cdn.example.com");
    vi.stubEnv("R2_PRIVATE_BUCKET", FAKE_PRIVATE_BUCKET);
  };

  it("holds the files of assets that aren't public, replacements included", async () => {
    withBuckets();
    const project = await setup();
    const { t, owner } = project;
    const assetId = await uploadToR2(project, fileOf(100), "a.pdf", "application/pdf");
    expect(await keyOf(t, assetId)).toMatch(/^assets\//);
    await owner.mutation(api.assets.update, { assetId, visibility: "private" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const key = await keyOf(t, assetId);
    expect(key).toMatch(/^private\/[0-9a-f-]+\/a\.pdf$/);
    expect([...s3.objects.keys()]).toEqual([]);
    expect(s3.privateObjects.get(key)?.bytes).toEqual(fileOf(100));

    const response = await t.fetch(await signedPath(owner, assetId), { redirect: "manual" });
    const location = new URL(response.headers.get("Location") ?? "");
    expect(location.pathname).toBe(`/${FAKE_PRIVATE_BUCKET}/${key}`);
    expect((await fetch(location)).status).toBe(200);

    await uploadToR2(project, fileOf(200), "b.pdf", "application/pdf", assetId);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await keyOf(t, assetId)).toMatch(/^private\//);
    expect(s3.objects.size).toBe(0);
    expect(s3.privateObjects.size).toBe(2);

    await owner.mutation(api.assets.remove, { assetId });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(s3.privateObjects.size).toBe(0);
  });

  it("uploads a large replacement of a private asset in parts straight to it", async () => {
    withBuckets();
    vi.stubEnv("ZELTO_MULTIPART_THRESHOLD_BYTES", String(8 * MiB));
    vi.stubEnv("ZELTO_MULTIPART_PART_BYTES", String(5 * MiB));
    const project = await setup();
    const { t, owner, environmentId } = project;
    const assetId = await uploadToR2(project, fileOf(100), "a.bin", "application/zip");
    await owner.mutation(api.assets.update, { assetId, visibility: "private" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const bytes = fileOf(9 * MiB);
    const started = await owner.action(api.assetUploads.start, {
      environmentId,
      fileName: "big.zip",
      contentType: "application/zip",
      size: bytes.length,
      replaceAssetId: assetId,
    });
    if (started.method !== "multipart") throw new Error("expected parts");
    const urls = await owner.mutation(api.assetUploads.partUrls, {
      uploadId: started.uploadId,
      partNumbers: [1, 2],
    });
    for (const { partNumber, url } of urls) {
      expect(new URL(url).pathname).toMatch(new RegExp(`^/${FAKE_PRIVATE_BUCKET}/private/`));
      await s3.put(url, bytes.slice((partNumber - 1) * 5 * MiB, partNumber * 5 * MiB));
    }
    await owner.action(api.assetUploads.finish, { uploadId: started.uploadId });
    expect(s3.objects.size).toBe(0);
    expect(s3.privateObjects.get(await keyOf(t, assetId))?.bytes.length).toBe(bytes.length);
  }, 30_000);

  it("never gets a public address, even while published content makes the file public", async () => {
    withBuckets();
    const project = await setup();
    const { t, owner, environmentId } = project;
    const assetId = await uploadToR2(project, fileOf(100), "a.pdf", "application/pdf");
    await owner.mutation(api.assets.update, { assetId, visibility: "draft" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.query(internal.assetFiles.publicFile, { assetId })).toBeNull();
    await t.run(async (ctx) => {
      const row = await rowOf(ctx, assetId);
      const entryId = await ctx.db.insert("entries", {
        projectId: row.projectId,
        environmentId,
        modelId: "mdl_x",
        createdBy: "test",
        updatedBy: "test",
        updatedAt: 0,
        revision: 1,
      });
      await ctx.db.insert("assetUsages", {
        environmentId,
        assetId,
        entryId,
        modelId: "mdl_x",
        stage: "PUBLISHED",
        locale: "en",
        fieldId: "fld_x",
        path: ["fld_x"],
      });
    });
    const file = await t.query(internal.assetFiles.publicFile, { assetId });
    if (file?.kind !== "file") throw new Error("expected a URL");
    expect(file.url).not.toContain("cdn.example.com");
    expect((await fetch(file.url)).status).toBe(200);
  });

  it("isn't named to imgproxy: a file that's public for now goes through its stable URL", async () => {
    withBuckets();
    vi.stubEnv("R2_PUBLIC_URL", "");
    vi.stubEnv("IMGPROXY_URL", "https://img.example.com");
    vi.stubEnv("IMGPROXY_KEY", "00");
    vi.stubEnv("IMGPROXY_SALT", "00");
    vi.stubEnv("IMGPROXY_USE_S3", "true");
    const { t, projectId, environmentId } = await setup();
    const sourceOf = async (visibility: "public" | "draft", objectKey: string) =>
      await t.run(async (ctx) => {
        const id = await ctx.db.insert("assets", {
          projectId,
          environmentId,
          objectKey,
          visibility,
          fileName: "a.png",
          mimeType: "image/png",
          kind: "image",
          size: 10,
          sha256: objectKey,
          width: 10,
          height: 10,
          alt: {},
          title: {},
          searchText: "a.png",
          createdBy: "test",
          updatedAt: 0,
        });
        const entryId = await ctx.db.insert("entries", {
          projectId,
          environmentId,
          modelId: "mdl_x",
          createdBy: "test",
          updatedBy: "test",
          updatedAt: 0,
          revision: 1,
        });
        await ctx.db.insert("assetUsages", {
          environmentId,
          assetId: id,
          entryId,
          modelId: "mdl_x",
          stage: "PUBLISHED",
          locale: "en",
          fieldId: "fld_x",
          path: ["fld_x"],
        });
        const url = await assetFileUrl(ctx, await rowOf(ctx, id), {
          publicRead: true,
          transform: { width: 5 },
        });
        const source = (url?.split("/").at(-1) ?? "").replace(/-/g, "+").replace(/_/g, "/");
        return { id, source: atob(source) };
      });
    const live = await sourceOf("draft", "private/x/a.png");
    expect(live.source).toBe(`https://zelto-test.convex.site/assets/${live.id}/a.png`);
    expect((await sourceOf("public", "assets/x/a.png")).source).toBe(
      `s3://${FAKE_R2_ENV.R2_BUCKET}/assets/x/a.png`,
    );
  });

  it("is needed to make an asset private when the bucket has a public address", async () => {
    vi.stubEnv("R2_PUBLIC_URL", "https://cdn.example.com");
    const project = await setup();
    const { t, owner } = project;
    const assetId = await uploadToR2(project, fileOf(100), "a.pdf", "application/pdf");
    for (const visibility of ["private", "draft"] as const) {
      await expect(owner.mutation(api.assets.update, { assetId, visibility })).rejects.toThrow(
        /R2_PRIVATE_BUCKET/,
      );
    }
    // The main bucket under a second name isn't one.
    vi.stubEnv("R2_PRIVATE_BUCKET", FAKE_R2_ENV.R2_BUCKET);
    expect(
      await errorCode(owner.mutation(api.assets.update, { assetId, visibility: "private" })),
    ).toBe("CONFLICT");
    // An asset that's private already takes no new file there, and can be made public.
    await t.run((ctx) => ctx.db.patch(assetId, { visibility: "private" }));
    await expect(
      uploadToR2(project, fileOf(200), "b.pdf", "application/pdf", assetId),
    ).rejects.toThrow(/R2_PRIVATE_BUCKET/);
    await owner.mutation(api.assets.update, { assetId, visibility: "public" });
    expect((await owner.query(api.assets.get, { assetId }))?.visibility).toBe("public");
  });

  it("isn't needed without a public address, nor for Convex storage", async () => {
    const project = await setup();
    const { t, owner } = project;
    const assetId = await uploadToR2(project, fileOf(100), "a.pdf", "application/pdf");
    const before = await keyOf(t, assetId);
    await owner.mutation(api.assets.update, { assetId, visibility: "private" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await keyOf(t, assetId)).toMatch(/^assets\//);
    expect(await keyOf(t, assetId)).not.toBe(before);
    expect(s3.objects.size).toBe(1);

    vi.stubEnv("ZELTO_ASSET_STORAGE", "");
    vi.stubEnv("R2_PUBLIC_URL", "https://cdn.example.com");
    const storageId = await t.run((ctx) => ctx.storage.store(new Blob(["x"])));
    const stored = await owner.mutation(api.assets.create, {
      environmentId: project.environmentId,
      storageId,
      fileName: "x.bin",
    });
    await owner.mutation(api.assets.update, { assetId: stored.assetId, visibility: "private" });
  });

  it("gives the file back to the main bucket when the asset is made public", async () => {
    withBuckets();
    const project = await setup();
    const { t, owner } = project;
    const assetId = await uploadToR2(project, fileOf(100), "a.pdf", "application/pdf");
    await owner.mutation(api.assets.update, { assetId, visibility: "private" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    await owner.mutation(api.assets.update, { assetId, visibility: "public" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const key = await keyOf(t, assetId);
    expect(s3.objects.has(key)).toBe(true);
    expect(s3.privateObjects.size).toBe(0);
    expect((await owner.query(api.assets.get, { assetId }))?.url).toBe(
      `https://cdn.example.com/${key}`,
    );
  });

  it("gets existing private files from a move, which the health page asks for until then", async () => {
    vi.stubEnv("R2_PUBLIC_URL", "https://cdn.example.com");
    const project = await setup();
    const { t, owner, projectId } = project;
    const assetId = await uploadToR2(project, fileOf(100), "a.pdf", "application/pdf");
    const publicId = await uploadToR2(project, fileOf(50), "b.pdf", "application/pdf");
    const check = async () =>
      (await owner.query(api.health.details, { projectId })).checks.find(
        (candidate) => candidate.id === "privateFiles",
      );
    expect((await check())?.status).toBe("ok");
    await t.run((ctx) => ctx.db.patch(assetId, { visibility: "private", ownAddress: true }));
    expect(await check()).toMatchObject({
      status: "error",
      summary: expect.stringContaining("set R2_PRIVATE_BUCKET"),
      issues: [{ environment: "Main", message: "1 asset in the public bucket" }],
    });
    vi.stubEnv("R2_PRIVATE_BUCKET", FAKE_PRIVATE_BUCKET);
    expect((await check())?.status).toBe("error");
    const kept = await keyOf(t, publicId);
    await t.mutation(internal.assetMigration.start, { to: "r2" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await keyOf(t, assetId)).toMatch(/^private\//);
    expect(await keyOf(t, publicId)).toBe(kept);
    expect((await check())?.status).toBe("ok");
    expect((await t.query(internal.assetMigration.status, {}))[0]).toMatchObject({
      moved: 1,
      skipped: 1,
      failed: 0,
    });
  });
});

describe("files of private assets from before they had an address of their own", () => {
  it("move once, in Convex storage and in R2, and the health page asks for it until then", async () => {
    vi.stubEnv("R2_PRIVATE_BUCKET", FAKE_PRIVATE_BUCKET);
    const project = await setup();
    const { t, owner, projectId, environmentId } = project;
    const inBucket = await uploadToR2(project, fileOf(100), "a.pdf", "application/pdf");
    const open = await uploadToR2(project, fileOf(50), "b.pdf", "application/pdf");
    vi.stubEnv("ZELTO_ASSET_STORAGE", "");
    const storageId = await t.run((ctx) => ctx.storage.store(new Blob([fileOf(30)])));
    const { assetId: inConvex } = await owner.mutation(api.assets.create, {
      environmentId,
      storageId,
      fileName: "c.bin",
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    await t.run(async (ctx) => {
      await ctx.db.patch(inBucket, { visibility: "draft" });
      await ctx.db.patch(inConvex, { visibility: "private" });
    });
    const check = async () =>
      (await owner.query(api.health.details, { projectId })).checks.find(
        (candidate) => candidate.id === "privateFiles",
      );
    expect(await check()).toMatchObject({
      status: "error",
      summary: expect.stringContaining("maintenance:upgrade"),
      issues: [{ message: "2 assets not moved to a new address yet" }],
    });
    const openKey = await keyOf(t, open);
    await t.mutation(internal.assetMigration.retirePrivate, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const rows = await t.run(async (ctx) => [
      await rowOf(ctx, inBucket),
      await rowOf(ctx, inConvex),
    ]);
    expect(rows[0]?.objectKey).toMatch(/^private\//);
    expect(rows[1]?.storageId).not.toBe(storageId);
    expect(await t.run((ctx) => ctx.db.system.get(storageId))).toBeNull();
    expect(await keyOf(t, open)).toBe(openKey);
    expect((await check())?.status).toBe("ok");
    // Again, it finds nothing to do.
    await t.mutation(internal.assetMigration.retirePrivate, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await keyOf(t, inBucket)).toBe(rows[0]?.objectKey);
  });

  it("aren't moved while the only bucket has a public address", async () => {
    vi.stubEnv("R2_PUBLIC_URL", "https://cdn.example.com");
    const project = await setup();
    const { t } = project;
    const assetId = await uploadToR2(project, fileOf(100), "a.pdf", "application/pdf");
    await t.run((ctx) => ctx.db.patch(assetId, { visibility: "private" }));
    await expect(t.mutation(internal.assetMigration.retirePrivate, {})).rejects.toThrow(
      /R2_PRIVATE_BUCKET/,
    );
  });

  it("move in batches until none is left", async () => {
    const { t, projectId, environmentId } = await setup("convex");
    const before = await t.run(async (ctx) => {
      const ids: Id<"_storage">[] = [];
      for (let i = 0; i < 25; i += 1) {
        const storageId = await ctx.storage.store(new Blob([`file ${i}`]));
        ids.push(storageId);
        await ctx.db.insert("assets", {
          projectId,
          environmentId,
          storageId,
          visibility: "private",
          fileName: `${i}.bin`,
          mimeType: "application/octet-stream",
          kind: "other",
          size: 10,
          sha256: String(i),
          alt: {},
          title: {},
          searchText: "",
          createdBy: "test",
          updatedAt: 0,
        });
      }
      return ids;
    });
    await t.mutation(internal.assetMigration.retirePrivate, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const left = await t.run(async (ctx) =>
      (await ctx.db.system.query("_storage").collect()).map((file) => file._id),
    );
    expect(left).toHaveLength(25);
    expect(left.filter((id) => before.includes(id))).toEqual([]);
  });
});

describe("presigned URLs behind signed links", () => {
  it("live five minutes, or as long as the link has left when that's less", async () => {
    vi.setSystemTime(Date.UTC(2026, 11, 9, 12, 5));
    const project = await setup();
    const { t, owner } = project;
    const assetId = await uploadToR2(project, fileOf(100), "a.pdf", "application/pdf");
    const { url, expiresAt } = await owner.mutation(api.assets.createSignedUrl, { assetId });
    const link = new URL(url);
    const lifetime = async (now: number) => {
      vi.setSystemTime(now);
      const response = await t.fetch(link.pathname + link.search, { redirect: "manual" });
      if (response.status !== 302) return response.status;
      const query = new URL(response.headers.get("Location") ?? "").searchParams;
      const signed = (query.get("X-Amz-Date") ?? "").replace(
        /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/,
        "$1-$2-$3T$4:$5:$6Z",
      );
      return { signedAt: Date.parse(signed), seconds: Number(query.get("X-Amz-Expires")) };
    };
    const early = expiresAt - 600_000;
    expect(await lifetime(early)).toEqual({ signedAt: early, seconds: 300 });
    const late = expiresAt - 40_000;
    expect(await lifetime(late)).toEqual({ signedAt: late, seconds: 40 });
    expect(await lifetime(expiresAt - 500)).toBe(403);
  });
});

describe("types that arrive as a download", () => {
  const html = new TextEncoder().encode("<script>1</script>");
  const svg = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>");

  async function convexFile(
    { t, owner, environmentId }: Awaited<ReturnType<typeof setup>>,
    bytes: Uint8Array<ArrayBuffer>,
    fileName: string,
    type: string,
  ) {
    const storageId = await t.run((ctx) => ctx.storage.store(new Blob([bytes], { type })));
    const { assetId } = await owner.mutation(api.assets.create, {
      environmentId,
      storageId,
      fileName,
    });
    await t.run((ctx) => ctx.db.patch(assetId, { locationCheck: undefined }));
    return assetId;
  }

  it("come through the route from Convex storage, with headers that keep them from running", async () => {
    const project = await setup("convex");
    const { t, owner } = project;
    for (const [bytes, name, type] of [
      [html, "page.html", "text/html"],
      [svg, "logo.svg", "image/svg+xml"],
    ] as const) {
      const assetId = await convexFile(project, bytes, name, type);
      const response = await t.fetch(`/assets/${assetId}/${name}`, { redirect: "manual" });
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe(type);
      expect(response.headers.get("Content-Disposition")).toBe(
        `attachment; filename*=UTF-8''${name}`,
      );
      expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(response.headers.get("Content-Security-Policy")).toMatch(
        /^sandbox; default-src 'none'/,
      );
      expect(response.headers.get("Cache-Control")).toBe("public, max-age=300");
      expect(response.headers.get("Surrogate-Key")).toBe(`a:${assetId}`);
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
      // The Studio shows them from there too.
      expect((await owner.query(api.assets.get, { assetId }))?.url).toMatch(
        new RegExp(`/assets/${assetId}/`),
      );
    }
    const pdf = await convexFile(project, fileOf(10), "a.pdf", "application/pdf");
    expect((await t.fetch(`/assets/${pdf}/a.pdf`, { redirect: "manual" })).status).toBe(302);
  });

  it("come through the route up to the largest file Convex storage keeps", async () => {
    const project = await setup("convex");
    const { t } = project;
    for (const [name, type] of [
      ["a.zip", "application/zip"],
      ["a.html", "text/html"],
    ] as const) {
      const assetId = await convexFile(project, new TextEncoder().encode(name), name, type);
      await t.run((ctx) => ctx.db.patch(assetId, { size: 100 * MiB }));
      const response = await t.fetch(`/assets/${assetId}/${name}`, { redirect: "manual" });
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Disposition")).toMatch(/^attachment;/);
    }
  });

  it("are shown in the Studio at a URL that changes with the file", async () => {
    const project = await setup("convex");
    const { t, owner } = project;
    const assetId = await convexFile(project, svg, "logo.svg", "image/svg+xml");
    const urlNow = async () => (await owner.query(api.assets.get, { assetId }))?.url ?? "";
    const first = await urlNow();
    expect(await urlNow()).toBe(first);
    const next = new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg' id='b'/>");
    const storageId = await t.run((ctx) =>
      ctx.storage.store(new Blob([next], { type: "image/svg+xml" })),
    );
    await owner.mutation(api.assets.replaceFile, { assetId, storageId });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const second = new URL(await urlNow());
    expect(second.href).not.toBe(first);
    const shown = await t.fetch(second.pathname + second.search);
    expect(new Uint8Array(await shown.arrayBuffer())).toEqual(next);
    // The URL the APIs give stays the same.
    expect((await owner.query(api.assets.get, { assetId }))?.publicUrl).toBe(
      first.replace(/\?.*/, ""),
    );
  });

  it("are stored in the bucket as downloads, however they get there", async () => {
    vi.stubEnv("R2_PRIVATE_BUCKET", FAKE_PRIVATE_BUCKET);
    const project = await setup();
    const { t, owner, environmentId } = project;
    const dispositionOf = async (assetId: Id<"assets">) => {
      const key = await keyOf(t, assetId);
      return (s3.objects.get(key) ?? s3.privateObjects.get(key))?.disposition;
    };
    // One PUT: the headers are part of the URL's signature, and the client is told them.
    const started = await owner.action(api.assetUploads.start, {
      environmentId,
      fileName: "page.html",
      contentType: "text/html",
      size: html.length,
    });
    if (started.method !== "put") throw new Error("expected one PUT");
    expect(started.headers).toEqual({
      "Content-Type": "text/html",
      "Content-Disposition": "attachment",
    });
    const send = (headers: Record<string, string>) =>
      fetch(started.url, { method: "PUT", body: html, headers });
    expect((await send({ "Content-Type": "text/html" })).status).toBe(403);
    expect((await send(started.headers)).status).toBe(200);
    expect([...s3.objects.values()].map((object) => object.disposition)).toEqual(["attachment"]);
    const { assetId: page } = await owner.action(api.assetUploads.finish, {
      uploadId: started.uploadId,
    });
    expect(await dispositionOf(page)).toBe("attachment");
    // A move stores objects from before as downloads too.
    for (const object of s3.objects.values()) object.disposition = undefined;
    await owner.mutation(api.assets.update, { assetId: page, visibility: "private" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await dispositionOf(page)).toBe("attachment");
    // From Convex storage, and written by the server.
    const imported = await convexFile(project, svg, "a.svg", "image/svg+xml");
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await dispositionOf(imported)).toBe("attachment");
    // Types a browser shows have none.
    const pdf = await uploadToR2(project, fileOf(10), "a.pdf", "application/pdf");
    expect(await dispositionOf(pdf)).toBeUndefined();
  });

  it("come from R2 through a presigned URL rather than the bucket's public address", async () => {
    vi.stubEnv("R2_PUBLIC_URL", "https://cdn.example.com");
    const project = await setup();
    const { t } = project;
    const page = await uploadToR2(project, html, "page.html", "text/html");
    const response = await t.fetch(`/assets/${page}/page.html`, { redirect: "manual" });
    const location = new URL(response.headers.get("Location") ?? "");
    expect(location.origin).toBe(FAKE_R2_ENV.R2_ENDPOINT);
    expect(location.searchParams.get("response-content-disposition")).toMatch(/^attachment;/);
    const pdf = await uploadToR2(project, fileOf(10), "a.pdf", "application/pdf");
    const inline = await t.fetch(`/assets/${pdf}/a.pdf`, { redirect: "manual" });
    expect(inline.headers.get("Location")).toMatch(/^https:\/\/cdn\.example\.com\//);
  });
});

describe("objects stored without the header of a download", () => {
  it("get it in place, previous files included, and only where the type calls for it", async () => {
    const project = await setup();
    const { t, owner } = project;
    const pageId = await uploadToR2(project, fileOf(10), "old.html", "text/html");
    const previousKey = await keyOf(t, pageId);
    await uploadToR2(project, fileOf(20), "new.html", "text/html", pageId);
    const key = await keyOf(t, pageId);
    const pdfKey = await keyOf(
      t,
      await uploadToR2(project, fileOf(30), "a.pdf", "application/pdf"),
    );
    const largeId = await uploadToR2(project, fileOf(40), "large.zip", "application/zip");
    const largeKey = await keyOf(t, largeId);
    const goneId = await uploadToR2(project, fileOf(50), "gone.zip", "application/zip");
    s3.objects.delete(await keyOf(t, goneId));
    await t.run((ctx) => ctx.db.patch(largeId, { size: 5 * 1024 ** 3 + 1 }));
    // More assets than one run checks: the last one is reached too.
    const last = await uploadToR2(project, fileOf(60), "last.svg", "image/svg+xml");
    const lastKey = await keyOf(t, last);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    await t.run(async (ctx) => {
      const { _id, _creationTime, ...row } = await rowOf(ctx, goneId);
      for (let i = 0; i < 60; i += 1) await ctx.db.insert("assets", { ...row, sha256: `s${i}` });
      const { _id: _l, _creationTime: _c, ...lastRow } = await rowOf(ctx, last);
      await ctx.db.delete(last);
      await ctx.db.insert("assets", lastRow);
    });
    for (const object of s3.objects.values()) {
      object.disposition = undefined;
      object.contentType = object.contentType.replace("text/html", "text/html; charset=utf-8");
      object.cacheControl = "max-age=60";
    }
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await t.mutation(internal.maintenance.upgrade, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(largeKey));
    warn.mockRestore();
    const dispositions = () =>
      Object.fromEntries([...s3.objects].map(([name, object]) => [name, object.disposition]));
    const expected = {
      [previousKey]: "attachment",
      [key]: "attachment",
      [lastKey]: "attachment",
      [pdfKey]: undefined,
      [largeKey]: undefined,
    };
    expect(dispositions()).toEqual(expected);
    expect(s3.objects.get(key)).toMatchObject({
      bytes: fileOf(20),
      contentType: "text/html; charset=utf-8",
      cacheControl: "max-age=60",
    });

    // Again: nothing lacks the header, so nothing is written.
    const written = s3.objects.get(key);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await t.action(internal.assetMigration.downloadHeaders, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    vi.mocked(console.warn).mockRestore();
    expect(dispositions()).toEqual(expected);
    expect(s3.objects.get(key)).toBe(written);
    expect((await owner.query(api.assets.get, { assetId: pageId }))?.storage).toBe("r2");
  });

  it("are left alone on a deployment without R2", async () => {
    const { t } = await setup("convex");
    vi.stubEnv("R2_BUCKET", "");
    await t.action(internal.assetMigration.downloadHeaders, {});
    expect(await t.run((ctx) => ctx.db.system.query("_scheduled_functions").collect())).toEqual([]);
  });
});

describe("transforms of private images", () => {
  async function privateImage() {
    const project = await setup("convex");
    const { t, owner, environmentId } = project;
    vi.stubEnv("IMGPROXY_URL", "https://img.example.com");
    vi.stubEnv("IMGPROXY_INTERNAL_URL", "http://imgproxy:8080");
    vi.stubEnv("IMGPROXY_KEY", "00");
    vi.stubEnv("IMGPROXY_SALT", "00");
    const storageId = await t.run((ctx) =>
      ctx.storage.store(new Blob(["ORIGINAL BYTES"], { type: "image/png" })),
    );
    const { assetId } = await owner.mutation(api.assets.create, {
      environmentId,
      storageId,
      fileName: "a.png",
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    await t.run((ctx) =>
      ctx.db.patch(assetId, { width: 640, height: 480, locationCheck: undefined }),
    );
    await owner.mutation(api.assets.update, { assetId, visibility: "private" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const thumbnail = await t.run(async (ctx) =>
      signedAssetUrl(ctx, await rowOf(ctx, assetId), { transform: { width: 20, blur: 40 } }),
    );
    const link = new URL(thumbnail ?? "");
    /** Opens the link with imgproxy answering `answer`; also gives what imgproxy was asked. */
    const open = async (answer: () => Response | Promise<Response>) => {
      const asked: { url: string; init: RequestInit | undefined }[] = [];
      const fetched = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        asked.push({ url: String(input), init });
        return await answer();
      });
      const response = await t.fetch(link.pathname + link.search, { redirect: "manual" });
      fetched.mockRestore();
      return { response, asked };
    };
    return { ...project, assetId, open };
  }

  it("come through the route, without a link to the original", async () => {
    const { t, assetId, open } = await privateImage();
    const { response, asked } = await open(
      () => new Response("SMALL", { headers: { "Content-Type": "image/webp", "X-Origin": "x" } }),
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("SMALL");
    expect(Object.fromEntries(response.headers)).toMatchObject({
      "content-type": "image/webp",
      "content-length": "5",
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "x-robots-tag": "noindex",
    });
    expect(response.headers.get("Location")).toBeNull();
    expect(JSON.stringify([...response.headers])).not.toContain("/assets/signed/");
    expect(asked).toHaveLength(1);
    expect(asked[0]?.url).toMatch(/^http:\/\/imgproxy:8080\//);
    expect(asked[0]?.init?.redirect).toBe("error");
    // The bytes sent are what's counted.
    const { projectId } = await t.run(async (ctx) => await rowOf(ctx, assetId));
    const counted = await t.run(async (ctx) =>
      (await ctx.db.query("usageCounters").collect())
        .filter((row) => row.projectId === projectId && row.metric === "bandwidth.bytes")
        .reduce((sum, row) => sum + row.value, 0),
    );
    expect(counted).toBe(5);
  });

  it("answer 502 with a text of ours when imgproxy fails", async () => {
    const { open } = await privateImage();
    const leak = "Can't download https://example.com/assets/signed/x/a.png?exp=1&sig=2";
    for (const answer of [
      () => new Response(leak, { status: 500, headers: { "Content-Type": "text/plain" } }),
      () => new Response(leak, { status: 200, headers: { "Content-Type": "text/plain" } }),
      () => Promise.reject(new Error(leak)),
    ]) {
      const { response } = await open(answer);
      expect(response.status).toBe(502);
      expect(await response.text()).toBe("The image couldn't be transformed");
    }
  });
});
