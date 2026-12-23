import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  ListPartsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
  UploadPartCopyCommand,
} from "@aws-sdk/client-s3";
import { vi } from "vitest";
import { objectHeaders } from "../convex/lib/fileHeaders";

/**
 * An in-memory S3 bucket for tests of R2 storage (lib/assetStorage.ts): the R2 component's and
 * Zelto's S3 commands go to `S3Client.prototype.send`, and presigned URLs (GET with Range,
 * PUT of objects and parts) to `fetch`. Both are stubbed; other fetches go through.
 */

export const FAKE_R2_ENV = {
  R2_BUCKET: "zelto-test",
  R2_ENDPOINT: "http://127.0.0.1:9000",
  R2_ACCESS_KEY_ID: "test-key",
  R2_SECRET_ACCESS_KEY: "test-secret",
};
/** The bucket for files that aren't public, for tests that set `R2_PRIVATE_BUCKET`. */
export const FAKE_PRIVATE_BUCKET = "zelto-test-private";

interface StoredObject {
  bytes: Uint8Array;
  contentType: string;
  /** The `Content-Disposition` it was stored with. */
  disposition: string | undefined;
  cacheControl?: string | undefined;
}

const noSuchUpload = () => Object.assign(new Error("NoSuchUpload"), { name: "NoSuchUpload" });

const concat = (chunks: Uint8Array[]) => {
  const out = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.length;
  }
  return out;
};

async function bytesOf(body: unknown): Promise<Uint8Array> {
  if (body instanceof Uint8Array) return new Uint8Array(body);
  if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  throw new Error("Unsupported body");
}

export function fakeS3() {
  const objects = new Map<string, StoredObject>();
  const privateObjects = new Map<string, StoredObject>();
  const bucketNamed = (name: string | undefined) => {
    if (name === FAKE_R2_ENV.R2_BUCKET) return objects;
    if (name === FAKE_PRIVATE_BUCKET) return privateObjects;
    throw new Error(`fakeS3: no bucket ${name}`);
  };
  /** The object an `x-amz-copy-source` header (`/bucket/key`) names. */
  const sourceOf = (copySource: string) => {
    const [, bucket, ...key] = copySource.split("/");
    return bucketNamed(bucket).get(decodeURIComponent(key.join("/")));
  };
  const uploads = new Map<
    string,
    {
      bucket: string;
      key: string;
      contentType: string;
      disposition: string | undefined;
      parts: Map<number, Uint8Array>;
    }
  >();
  let nextUpload = 1;
  const etag = (bytes: Uint8Array) => `"${bytes.length}-${bytes[0] ?? 0}"`;

  const send = vi
    .spyOn(S3Client.prototype, "send")
    .mockImplementation(async (command: unknown): Promise<unknown> => {
      if (command instanceof PutObjectCommand) {
        const input = command.input;
        bucketNamed(input.Bucket).set(input.Key ?? "", {
          bytes: await bytesOf(input.Body),
          contentType: input.ContentType ?? "application/octet-stream",
          disposition: input.ContentDisposition,
        });
        return {};
      }
      if (command instanceof HeadObjectCommand) {
        const object = bucketNamed(command.input.Bucket).get(command.input.Key ?? "");
        if (!object) throw Object.assign(new Error("NotFound"), { name: "NotFound" });
        return {
          ContentLength: object.bytes.length,
          ContentType: object.contentType,
          LastModified: new Date(0),
        };
      }
      if (command instanceof DeleteObjectCommand) {
        bucketNamed(command.input.Bucket).delete(command.input.Key ?? "");
        return {};
      }
      if (command instanceof CreateMultipartUploadCommand) {
        const id = `upload-${nextUpload++}`;
        uploads.set(id, {
          bucket: command.input.Bucket ?? "",
          key: command.input.Key ?? "",
          contentType: command.input.ContentType ?? "application/octet-stream",
          disposition: command.input.ContentDisposition,
          parts: new Map(),
        });
        return { UploadId: id };
      }
      if (command instanceof UploadPartCommand) {
        const upload = uploads.get(command.input.UploadId ?? "");
        if (!upload) throw noSuchUpload();
        const bytes = await bytesOf(command.input.Body);
        upload.parts.set(command.input.PartNumber ?? 0, bytes);
        return { ETag: etag(bytes) };
      }
      if (command instanceof UploadPartCopyCommand) {
        const upload = uploads.get(command.input.UploadId ?? "");
        if (!upload) throw noSuchUpload();
        const source = sourceOf(command.input.CopySource ?? "");
        const [start = 0, end = 0] = (command.input.CopySourceRange ?? "")
          .replace("bytes=", "")
          .split("-")
          .map(Number);
        if (!source) throw new Error("NoSuchKey");
        const bytes = source.bytes.slice(start, end + 1);
        upload.parts.set(command.input.PartNumber ?? 0, bytes);
        return { CopyPartResult: { ETag: etag(bytes) } };
      }
      if (command instanceof ListPartsCommand) {
        const upload = uploads.get(command.input.UploadId ?? "");
        if (!upload) throw noSuchUpload();
        return {
          Parts: [...upload.parts]
            .sort(([a], [b]) => a - b)
            .map(([number, bytes]) => ({
              PartNumber: number,
              ETag: etag(bytes),
              Size: bytes.length,
            })),
          IsTruncated: false,
        };
      }
      if (command instanceof CompleteMultipartUploadCommand) {
        const upload = uploads.get(command.input.UploadId ?? "");
        if (!upload) throw noSuchUpload();
        const numbers = (command.input.MultipartUpload?.Parts ?? []).map(
          (part) => part.PartNumber ?? 0,
        );
        bucketNamed(upload.bucket).set(upload.key, {
          bytes: concat(numbers.map((number) => upload.parts.get(number) ?? new Uint8Array())),
          contentType: upload.contentType,
          disposition: upload.disposition,
        });
        uploads.delete(command.input.UploadId ?? "");
        return {};
      }
      if (command instanceof AbortMultipartUploadCommand) {
        if (!uploads.delete(command.input.UploadId ?? "")) throw noSuchUpload();
        return {};
      }
      throw new Error(`fakeS3: unsupported command ${String(command)}`);
    });

  const realFetch = globalThis.fetch;
  const prefix = `${FAKE_R2_ENV.R2_ENDPOINT}/`;
  const fetchSpy = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input : input.url,
      );
      if (!url.href.startsWith(prefix)) return await realFetch(input, init);
      const headers = new Headers(init?.headers);
      if (!url.searchParams.get("X-Amz-Signature") && !headers.get("authorization")) {
        return new Response(null, { status: 403 });
      }
      const [, bucket = "", ...segments] = url.pathname.split("/");
      const stored = bucketNamed(bucket);
      const key = decodeURIComponent(segments.join("/"));
      const method = init?.method ?? "GET";
      const uploadId = url.searchParams.get("uploadId");
      const xml = (body: string, status = 200) =>
        new Response(body, { status, headers: { "Content-Type": "application/xml" } });
      const missing = () => xml("<Error><Code>NoSuchUpload</Code></Error>", 404);
      if (method === "POST" && url.searchParams.has("uploads")) {
        const id = `upload-${nextUpload++}`;
        uploads.set(id, {
          bucket,
          key,
          contentType: headers.get("content-type") ?? "application/octet-stream",
          disposition: headers.get("content-disposition") ?? undefined,
          parts: new Map(),
        });
        return xml(
          `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
        );
      }
      if (uploadId) {
        const upload = uploads.get(uploadId);
        if (!upload) return missing();
        if (method === "GET") {
          const parts = [...upload.parts]
            .sort(([a], [b]) => a - b)
            .map(
              ([number, bytes]) =>
                `<Part><PartNumber>${number}</PartNumber><ETag>${etag(bytes)}</ETag><Size>${bytes.length}</Size></Part>`,
            );
          return xml(
            `<ListPartsResult><IsTruncated>false</IsTruncated>${parts.join("")}</ListPartsResult>`,
          );
        }
        if (method === "DELETE") {
          uploads.delete(uploadId);
          return new Response(null, { status: 204 });
        }
        if (method === "POST") {
          const body = new TextDecoder().decode(await bytesOf(init?.body));
          const numbers = [...body.matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((m) =>
            Number(m[1]),
          );
          bucketNamed(upload.bucket).set(upload.key, {
            bytes: concat(numbers.map((number) => upload.parts.get(number) ?? new Uint8Array())),
            contentType: upload.contentType,
            disposition: upload.disposition,
          });
          uploads.delete(uploadId);
          return xml("<CompleteMultipartUploadResult></CompleteMultipartUploadResult>");
        }
        const partNumber = Number(url.searchParams.get("partNumber"));
        const copySource = headers.get("x-amz-copy-source");
        if (copySource) {
          const source = sourceOf(copySource);
          const [start = 0, end = 0] = (headers.get("x-amz-copy-source-range") ?? "")
            .replace("bytes=", "")
            .split("-")
            .map(Number);
          if (!source) return xml("<Error><Code>NoSuchKey</Code></Error>", 404);
          const bytes = source.bytes.slice(start, end + 1);
          upload.parts.set(partNumber, bytes);
          return xml(`<CopyPartResult><ETag>${etag(bytes)}</ETag></CopyPartResult>`);
        }
        const bytes = await bytesOf(init?.body);
        upload.parts.set(partNumber, bytes);
        return new Response(null, { status: 200, headers: { ETag: etag(bytes) } });
      }
      if (method === "PUT" && headers.get("x-amz-copy-source")) {
        const source = sourceOf(headers.get("x-amz-copy-source") ?? "");
        if (!source) return xml("<Error><Code>NoSuchKey</Code></Error>", 404);
        const replaces = headers.get("x-amz-metadata-directive") === "REPLACE";
        stored.set(key, {
          bytes: source.bytes.slice(),
          contentType: replaces
            ? (headers.get("content-type") ?? "application/octet-stream")
            : source.contentType,
          disposition: replaces
            ? (headers.get("content-disposition") ?? undefined)
            : source.disposition,
          cacheControl: replaces
            ? (headers.get("cache-control") ?? undefined)
            : source.cacheControl,
        });
        return xml("<CopyObjectResult></CopyObjectResult>");
      }
      if (method === "PUT") {
        // Presigned PUTs are refused with another size, or without a header, than they sign.
        const signed = url.searchParams.get("X-Amz-SignedHeaders")?.split(";") ?? [];
        const sent = await bytesOf(init?.body);
        const declared = headers.get("content-length");
        if (
          (signed.includes("content-length") &&
            declared !== null &&
            Number(declared) !== sent.length) ||
          (signed.includes("content-disposition") && !headers.has("content-disposition"))
        ) {
          return xml("<Error><Code>SignatureDoesNotMatch</Code></Error>", 403);
        }
        stored.set(key, {
          bytes: sent,
          contentType: headers.get("Content-Type") ?? "application/octet-stream",
          disposition: headers.get("Content-Disposition") ?? undefined,
        });
        return new Response(null, { status: 200 });
      }
      const object = stored.get(key);
      if (!object) return new Response(null, { status: 404 });
      const range = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get("Range") ?? "");
      const bytes = range
        ? object.bytes.slice(Number(range[1]), Number(range[2]) + 1)
        : object.bytes;
      return new Response(method === "HEAD" ? null : new Uint8Array(bytes), {
        status: range ? 206 : 200,
        headers: {
          "Content-Type": object.contentType,
          ...(object.disposition ? { "Content-Disposition": object.disposition } : {}),
          ...(object.cacheControl ? { "Cache-Control": object.cacheControl } : {}),
        },
      });
    });

  return {
    /** The main bucket's objects by key, and the private bucket's. */
    objects,
    privateObjects,
    uploads,
    /** Sends bytes to a presigned URL, as a browser would. */
    put: async (url: string, bytes: Uint8Array, contentType = "application/octet-stream") =>
      await fetch(url, {
        method: "PUT",
        body: new Uint8Array(bytes),
        headers: objectHeaders(contentType),
      }),
    restore: () => {
      send.mockRestore();
      fetchSpy.mockRestore();
    },
  };
}
