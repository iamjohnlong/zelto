import type { HttpRouter } from "convex/server";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { type ActionCtx, httpAction } from "../_generated/server";
import { SIGNED_ASSET_PATH } from "./assetUrls";
import { contentDisposition, SAFE_FILE_HEADERS } from "./fileHeaders";
import { envNumber, limitIp, tooMany } from "./rateLimits";
import { clientIp } from "./tokenIp";

/**
 * Asset file routes (docs/ASSETS.md):
 * - `GET /assets/{assetId}/{fileName}`: a public asset's current file (a redirect to storage, or
 *   streamed, convex/assetFiles.ts `publicFile`), cacheable, with `Surrogate-Key: a:{assetId}` so
 *   a replacement can purge it;
 * - `GET /assets/signed/{assetId}/{fileName}?exp=…&sig=…[&t=…]`: any asset's file while the
 *   signature holds, never cached publicly: streamed, a redirect to a short-lived bucket URL, or
 *   for a transform the image fetched from imgproxy.
 * - `GET /branding/{themeId}/{logo|favicon}?v=…`: a theme's SVG image (docs/THEMING.md).
 */

/** How long imgproxy may take to answer. */
const TRANSFORM_TIMEOUT_MS = 30_000;

/** Requests per minute per client IP. */
const assetsPerMinute = () => envNumber("ZELTO_RATE_LIMIT_ASSETS", 600);

const text = (status: number, body: string) =>
  new Response(body, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });

/**
 * An image whose location check (AST-02) hasn't finished: 404 with a short `Retry-After`; one
 * whose check failed: a plain 404. Its file isn't served until the check clears it.
 */
const withheld = (failed: boolean) =>
  new Response(failed ? "This file isn't available" : "This file is being processed", {
    status: 404,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      ...(failed ? {} : { "Retry-After": "2" }),
    },
  });

/**
 * Counts the bytes served on the usage dashboard and takes the request from the client IP's
 * asset bucket, in one mutation (convex/usage.ts `recordBandwidth`). A 429 response once the
 * client's limit is used up, else null.
 */
async function meter(
  ctx: ActionCtx,
  request: Request,
  file: { projectId: Id<"projects">; bytes: number; exact: boolean },
): Promise<Response | null> {
  const limited = await ctx.runMutation(internal.usage.recordBandwidth, {
    ...file,
    ip: (await clientIp(ctx, request)) ?? "unknown",
    perMinute: assetsPerMinute(),
  });
  return limited ? tooMany(limited.retryAfterMs) : null;
}

/**
 * The headers of every file the route sends itself. Unsafe types go out as downloads
 * (lib/fileHeaders.ts); nosniff and the sandbox CSP keep a navigated-to file from running
 * script. `<img>` still shows SVGs.
 */
const fileHeaders = (contentType: string, fileName: string, bytes: number) => ({
  "Content-Type": contentType,
  "Content-Length": String(bytes),
  "Content-Disposition": contentDisposition(contentType, fileName),
  ...SAFE_FILE_HEADERS,
  "Access-Control-Allow-Origin": "*",
});

const PRIVATE_HEADERS = { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex" };

const publicHeaders = (assetId: string) => ({
  "Cache-Control": "public, max-age=300",
  "Surrogate-Key": `a:${assetId}`,
  "Access-Control-Allow-Origin": "*",
});

/** The bytes a `Range` header asks for (players need them to seek); null for the whole file. */
function byteRange(header: string | null, size: number): { start: number; end: number } | null {
  const [, from, to] = /^bytes=(\d*)-(\d*)$/.exec(header ?? "") ?? [];
  if (!from && !to) return null;
  const start = from ? Number(from) : Math.max(0, size - Number(to));
  const end = from && to ? Math.min(Number(to), size - 1) : size - 1;
  return start <= end ? { start, end } : null;
}

/**
 * Bytes `start` to `end` (inclusive) of a file. Its stream is read up to `end` and what comes
 * before `start` dropped as it arrives, so the file is never held: on Convex, `Blob.slice` keeps
 * everything after the slice in memory, of which an action has 64 MB.
 */
function streamRange(blob: Blob, { start, end }: { start: number; end: number }): ReadableStream {
  const reader = blob.stream().getReader();
  let at = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (at <= end) {
        const { done, value } = await reader.read();
        if (done) return controller.close();
        const from = Math.max(start - at, 0);
        const to = Math.min(end + 1 - at, value.length);
        at += value.length;
        if (from < to) {
          controller.enqueue(value.slice(from, to));
          break;
        }
      }
      if (at > end) {
        controller.close();
        await reader.cancel();
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
}

/** A Convex storage file (or the part of it asked for), metered at the bytes sent. */
async function streamFile(
  ctx: ActionCtx,
  request: Request,
  file: {
    storageId: Id<"_storage">;
    mimeType: string;
    fileName: string;
    projectId: Id<"projects">;
  },
  headers: Record<string, string>,
): Promise<Response> {
  const blob = await ctx.storage.get(file.storageId);
  if (!blob) return text(404, "The file is gone");
  const range = byteRange(request.headers.get("Range"), blob.size);
  const bytes = range ? range.end + 1 - range.start : blob.size;
  // Usage dashboard (convex/usage.ts): streamed here, so the bytes are exact.
  const limited = await meter(ctx, request, {
    projectId: file.projectId,
    bytes,
    exact: true,
  });
  if (limited) return limited;
  return new Response(range ? streamRange(blob, range) : blob, {
    status: range ? 206 : 200,
    headers: {
      ...fileHeaders(file.mimeType, file.fileName, bytes),
      "Accept-Ranges": "bytes",
      ...(range ? { "Content-Range": `bytes ${range.start}-${range.end}/${blob.size}` } : {}),
      ...headers,
    },
  });
}

/** The image imgproxy answers with, or null for anything else (an error, a redirect, a timeout). */
async function fetchTransform(
  url: string,
): Promise<{ bytes: ArrayBuffer; contentType: string } | null> {
  try {
    const response = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(TRANSFORM_TIMEOUT_MS),
    });
    const contentType = response.headers.get("Content-Type") ?? "";
    if (response.status !== 200 || !contentType.startsWith("image/")) return null;
    return { bytes: await response.arrayBuffer(), contentType };
  } catch {
    // The error can name the URL, which holds a signed link to the original.
    return null;
  }
}

export function registerAssetRoutes(http: HttpRouter) {
  http.route({
    pathPrefix: "/assets/",
    method: "GET",
    handler: httpAction(async (ctx, request) => {
      const url = new URL(request.url);
      if (url.pathname.startsWith(SIGNED_ASSET_PATH)) {
        const assetId = url.pathname.slice(SIGNED_ASSET_PATH.length).split("/")[0] ?? "";
        const file = await ctx.runQuery(internal.assetFiles.signedFile, {
          assetId,
          expires: url.searchParams.get("exp") ?? "",
          sig: url.searchParams.get("sig") ?? "",
          transform: url.searchParams.get("t") ?? "",
          now: Date.now(),
        });
        if (!file) return text(403, "This link has expired or isn't valid");
        // An original over the transform limits, refused (ZELTO_TRANSFORM_OVERSIZE=refuse).
        if (file.kind === "refused") return text(422, file.message);
        if (file.kind === "withheld") return withheld(file.failed);
        if (file.kind === "transform") {
          const image = await fetchTransform(file.url);
          // Failures count too, so they're limited like any other request.
          const limited = await meter(ctx, request, {
            projectId: file.projectId,
            bytes: image?.bytes.byteLength ?? 0,
            exact: true,
          });
          if (limited) return limited;
          if (!image) return text(502, "The image couldn't be transformed");
          return new Response(image.bytes, {
            headers: {
              ...fileHeaders(image.contentType, file.fileName, image.bytes.byteLength),
              ...PRIVATE_HEADERS,
            },
          });
        }
        // Says why a transform gives the original (AST-03, docs/ASSETS.md).
        const note: Record<string, string> = file.note
          ? { "X-Zelto-Transform": `original; ${file.note}` }
          : {};
        if (file.kind === "redirect") {
          // R2 files: the bucket serves them; metered at the file's size.
          const limited = await meter(ctx, request, {
            projectId: file.projectId,
            bytes: file.size,
            exact: false,
          });
          if (limited) return limited;
          return new Response(null, {
            status: 302,
            headers: { Location: file.url, "Cache-Control": "private, no-store", ...note },
          });
        }
        return await streamFile(ctx, request, file, { ...PRIVATE_HEADERS, ...note });
      }
      const assetId = url.pathname.slice("/assets/".length).split("/")[0] ?? "";
      const file = await ctx.runQuery(internal.assetFiles.publicFile, { assetId });
      if (!file) return text(404, "No such asset");
      if (file.kind === "withheld") return withheld(file.failed);
      if (file.kind === "stream") {
        return await streamFile(ctx, request, file, publicHeaders(assetId));
      }
      // Served by storage after the redirect: estimated at the file's size.
      const limited = await meter(ctx, request, {
        projectId: file.projectId,
        bytes: file.size,
        exact: false,
      });
      if (limited) return limited;
      return new Response(null, {
        status: 302,
        headers: { Location: file.url, ...publicHeaders(assetId) },
      });
    }),
  });

  http.route({
    pathPrefix: "/branding/",
    method: "GET",
    handler: httpAction(async (ctx, request) => {
      const limited = await limitIp(ctx, request, "assets", assetsPerMinute());
      if (limited) return limited;
      const url = new URL(request.url);
      const [themeId = "", kind = ""] = url.pathname.slice("/branding/".length).split("/");
      const storageId = await ctx.runQuery(internal.branding.imageFile, {
        themeId,
        kind,
        version: url.searchParams.get("v") ?? "",
      });
      const blob = storageId ? await ctx.storage.get(storageId) : null;
      if (!blob) return text(404, "No such image");
      return new Response(blob, {
        headers: {
          ...fileHeaders(blob.type, kind, blob.size),
          "Cache-Control": "public, max-age=86400",
        },
      });
    }),
  });
}
