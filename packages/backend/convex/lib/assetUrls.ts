import {
  checkTransform,
  IMAGE_FITS,
  IMAGE_FORMATS,
  type ImageTransform,
  type ImgproxyConfig,
  imgproxyPath,
  signImgproxyPath,
  type TransformSourceLimits,
  transformSourceProblem,
} from "@zelto/core";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { fileRefOf, fileUrl, r2PublicUrl } from "./assetStorage";
import { usedOutsideDraft } from "./assetUsage";
import { isInlineSafe, opensAsPage } from "./fileHeaders";
import { bucketOf, isPrivateKey } from "./s3Multipart";

/**
 * Asset URLs in API output and the Studio (docs/ASSETS.md).
 *
 * - Public assets: a stable URL, `{site}/assets/{assetId}/{fileName}`, that keeps working when
 *   the file is replaced (it redirects to the current file).
 * - Private assets: an expiring signed URL, `{site}/assets/signed/{assetId}/{fileName}?exp=…&sig=…`
 *   (`&t=…` for an image transform), HMAC-SHA256 under a deployment secret. Every private URL
 *   the APIs write contains `SIGNED_ASSET_PATH`, transforms included, and no public URL does.
 */

/** The path segment of every signed (expiring) asset URL, and of no public one. */
export const SIGNED_ASSET_PATH = "/assets/signed/";

/** Default lifetime of a signed URL; `ZELTO_ASSET_URL_TTL_SECONDS` changes it (60 to 7 days). */
export const DEFAULT_SIGNED_URL_TTL_SECONDS = 15 * 60;

/** What imgproxy fetches a private original through: a signed URL this short-lived. */
const SOURCE_URL_TTL_SECONDS = 120;

/** How long signed asset URLs stay valid, in seconds. */
export function signedUrlTtlSeconds(): number {
  const configured = Number(process.env.ZELTO_ASSET_URL_TTL_SECONDS);
  return Number.isInteger(configured) && configured >= 60 && configured <= 7 * 24 * 3600
    ? configured
    : DEFAULT_SIGNED_URL_TTL_SECONDS;
}

/** Whether an API response body holds a signed asset URL, so it mustn't be cached publicly. */
export function containsSignedAssetUrl(body: string): boolean {
  return body.includes(SIGNED_ASSET_PATH);
}

/** Where the deployment's HTTP actions answer. */
export const siteUrl = () =>
  (process.env.CONVEX_SITE_URL ?? "http://127.0.0.1:3211").replace(/\/+$/, "");

/** imgproxy settings from the deployment's environment variables, when all are set. */
export function imgproxySettings(): (ImgproxyConfig & { sourceUrl: string | undefined }) | null {
  const baseUrl = process.env.IMGPROXY_URL;
  const key = process.env.IMGPROXY_KEY;
  const salt = process.env.IMGPROXY_SALT;
  if (!baseUrl || !key || !salt) return null;
  return { baseUrl, key, salt, sourceUrl: process.env.IMGPROXY_SOURCE_URL };
}

const limitOf = (name: string, fallback: number) => {
  const configured = Number(process.env[name]);
  return process.env[name] !== undefined && Number.isFinite(configured) && configured >= 0
    ? configured
    : fallback;
};

/**
 * The largest originals image transforms take (AST-03): `ZELTO_TRANSFORM_MAX_MEGAPIXELS`
 * (default 50) and `ZELTO_TRANSFORM_MAX_BYTES` (default 50 MB); 0 turns a limit off.
 */
export function transformSourceLimits(): TransformSourceLimits {
  return {
    maxMegapixels: limitOf("ZELTO_TRANSFORM_MAX_MEGAPIXELS", 50),
    maxBytes: limitOf("ZELTO_TRANSFORM_MAX_BYTES", 50 * 1024 * 1024),
  };
}

/**
 * What a transform of an original over the limits gives: the original as it is (`original`,
 * the default) or an error (`refuse`), from `ZELTO_TRANSFORM_OVERSIZE`.
 */
export const oversizeTransforms = (): "original" | "refuse" =>
  process.env.ZELTO_TRANSFORM_OVERSIZE === "refuse" ? "refuse" : "original";

/** Whether imgproxy can transform the file: raster images (SVGs scale on their own). */
const transformable = (asset: Pick<Doc<"assets">, "kind" | "mimeType">) =>
  asset.kind === "image" && asset.mimeType !== "image/svg+xml";

/**
 * Why transforms of this asset serve or refuse the original (it's too large), or null. With a
 * megapixel limit, an image whose dimensions weren't read from its file (not analyzed yet, or a
 * header the reader doesn't know) counts as too large: its byte size says nothing about how
 * many pixels the image server would decode.
 */
export function transformSourceProblemOf(
  asset: Pick<Doc<"assets">, "kind" | "mimeType" | "width" | "height" | "size">,
): string | null {
  if (!transformable(asset)) return null;
  const limits = transformSourceLimits();
  if (limits.maxMegapixels > 0 && (asset.width === undefined || asset.height === undefined)) {
    return "The image's dimensions haven't been read from its file, so it isn't transformed";
  }
  return transformSourceProblem(asset, limits);
}

const encoder = new TextEncoder();

const base64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

/** The secret signing private URLs: `ZELTO_ASSET_URL_SECRET`, or the generated key row. */
async function signingSecret(ctx: QueryCtx): Promise<string | null> {
  const configured = process.env.ZELTO_ASSET_URL_SECRET ?? "";
  if (configured.length >= 32) return configured;
  return (await ctx.db.query("assetUrlKeys").first())?.secret ?? null;
}

/** Makes sure a signing key exists before an asset becomes private. */
export async function ensureSigningKey(ctx: MutationCtx): Promise<void> {
  if ((process.env.ZELTO_ASSET_URL_SECRET ?? "").length >= 32) return;
  if (await ctx.db.query("assetUrlKeys").first()) return;
  await ctx.db.insert("assetUrlKeys", {
    secret: base64Url(crypto.getRandomValues(new Uint8Array(32))),
  });
}

async function hmac(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return base64Url(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message))));
}

/** Compares two strings in time that doesn't depend on where they differ. */
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i += 1) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

const signedMessage = (assetId: string, expires: number, transform: string) =>
  `zelto-asset\n${assetId}\n${expires}\n${transform}`;

/** A transform as the compact `t` parameter of signed URLs: base64url JSON of its set keys. */
function encodeTransform(transform: ImageTransform): string {
  const set = Object.fromEntries(Object.entries(transform).filter(([, value]) => value != null));
  return base64Url(encoder.encode(JSON.stringify(set)));
}

const numberOf = (value: unknown) => (typeof value === "number" ? value : undefined);

/** The transform a `t` parameter holds, or null when it isn't one. */
export function decodeTransform(text: string): ImageTransform | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(atob(text.replace(/-/g, "+").replace(/_/g, "/")));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const input = Object.fromEntries(Object.entries(parsed));
  const transform: ImageTransform = {
    width: numberOf(input.width),
    height: numberOf(input.height),
    fit: IMAGE_FITS.find((fit) => fit === input.fit),
    format: IMAGE_FORMATS.find((format) => format === input.format),
    quality: numberOf(input.quality),
    dpr: numberOf(input.dpr),
    blur: numberOf(input.blur),
  };
  return checkTransform(transform) ? null : transform;
}

const filePath = (asset: Pick<Doc<"assets">, "_id" | "fileName">) =>
  `${asset._id}/${encodeURIComponent(asset.fileName)}`;

/** The stable URL of a public asset: it follows the asset when its file is replaced. */
export const stableAssetUrl = (asset: Pick<Doc<"assets">, "_id" | "fileName">) =>
  `${siteUrl()}/assets/${filePath(asset)}`;

/**
 * An expiring URL for any asset, private ones included; null when no signing key exists yet.
 * Expiry is rounded up to the minute, so reads within a minute give the same URL.
 */
export async function signedAssetUrl(
  ctx: QueryCtx,
  asset: Pick<Doc<"assets">, "_id" | "fileName">,
  options: { transform?: ImageTransform; ttlSeconds?: number; now?: number } = {},
): Promise<string | null> {
  const secret = await signingSecret(ctx);
  if (!secret) return null;
  const now = Math.floor((options.now ?? Date.now()) / 1000);
  const expires = Math.ceil((now + (options.ttlSeconds ?? signedUrlTtlSeconds())) / 60) * 60;
  const transform = options.transform ? encodeTransform(options.transform) : "";
  const sig = await hmac(secret, signedMessage(asset._id, expires, transform));
  const query = new URLSearchParams({ exp: String(expires), sig });
  if (transform) query.set("t", transform);
  return `${siteUrl()}${SIGNED_ASSET_PATH}${filePath(asset)}?${query}`;
}

/** The asset a signed request is for, when its signature holds and it hasn't expired. */
export async function verifySignedRequest(
  ctx: QueryCtx,
  args: { assetId: string; expires: string; sig: string; transform: string; now: number },
): Promise<Doc<"assets"> | null> {
  const expires = Number(args.expires);
  if (!Number.isInteger(expires) || expires * 1000 < args.now) return null;
  const secret = await signingSecret(ctx);
  if (!secret) return null;
  const expected = await hmac(secret, signedMessage(args.assetId, expires, args.transform));
  if (!sameText(expected, args.sig)) return null;
  const assetId = ctx.db.normalizeId("assets", args.assetId);
  return assetId ? await ctx.db.get(assetId) : null;
}

/**
 * Whether anyone may fetch the asset through its stable URL: public assets, and "private until
 * published" assets once an entry outside DRAFT uses them.
 */
export async function isPubliclyServable(
  ctx: QueryCtx,
  asset: Pick<Doc<"assets">, "_id" | "visibility">,
): Promise<boolean> {
  if (asset.visibility === undefined || asset.visibility === "public") return true;
  if (asset.visibility === "private") return false;
  return await usedOutsideDraft(ctx, asset._id);
}

/**
 * The URL APIs give for an asset's file, optionally transformed. Public assets get the stable
 * URL (transforms: a signed imgproxy URL when configured, else the stable URL). Private assets
 * get a signed, expiring URL, or null in tokenless (`publicRead`) reads. A transform of an
 * original over the size limits (`transformSourceProblemOf`) gives the original: callers that
 * refuse instead (`oversizeTransforms`) check before.
 */
export async function assetFileUrl(
  ctx: QueryCtx,
  asset: Doc<"assets">,
  options: { publicRead: boolean; transform?: ImageTransform | undefined },
): Promise<string | null> {
  if (fileWithheld(asset)) return null;
  const settings = imgproxySettings();
  const transform =
    options.transform && settings && transformable(asset) && !transformSourceProblemOf(asset)
      ? options.transform
      : undefined;
  if (!(await isPubliclyServable(ctx, asset))) {
    if (options.publicRead) return null;
    return await signedAssetUrl(ctx, asset, transform ? { transform } : {});
  }
  const stable = stableAssetUrl(asset);
  if (!transform || !settings) return stable;
  const source = await imgproxySource(ctx, asset, settings.sourceUrl);
  return await signImgproxyPath(settings, imgproxyPath(source, transform, asset.focalPoint));
}

/**
 * The URL the Studio shows an asset's file from, or null while it's withheld: a public asset's
 * storage URL (its stable URL for a type that must arrive as a download), a signed URL for any
 * other. A storage URL never expires, so an asset that isn't public never gets one, even while
 * published content makes its file public. The stable URL is cached for minutes: `v`, the start
 * of the file's hash, makes a new URL when the file is replaced.
 */
export async function studioFileUrl(ctx: QueryCtx, asset: Doc<"assets">): Promise<string | null> {
  if (fileWithheld(asset)) return null;
  if ((asset.visibility ?? "public") !== "public") return await signedAssetUrl(ctx, asset);
  if (!isInlineSafe(asset.mimeType)) {
    return `${stableAssetUrl(asset)}?v=${encodeURIComponent(asset.sha256.slice(0, 12))}`;
  }
  return await fileUrl(ctx, fileRefOf(asset), { public: true });
}

/**
 * The URL of a theme's logo or favicon, or null without one. An SVG goes through a route that
 * sends the headers keeping it from running as a page (lib/assetsHttp.ts); `v`, its hash, is
 * what lets the route serve it.
 */
export async function themeImageUrl(
  ctx: QueryCtx,
  theme: Doc<"branding"> | null,
  kind: "logo" | "favicon",
): Promise<string | null> {
  const storageId = kind === "logo" ? theme?.logoStorageId : theme?.faviconStorageId;
  const file = storageId ? await ctx.db.system.get("_storage", storageId) : null;
  if (!theme || !file) return null;
  if (!opensAsPage(file.contentType)) return await ctx.storage.getUrl(file._id);
  return `${siteUrl()}/branding/${theme._id}/${kind}?v=${encodeURIComponent(file.sha256)}`;
}

/**
 * Whether an asset's file is held back: an image whose location check (AST-02) hasn't finished
 * or failed. Its file may still carry a location, so no URL to it is given or served.
 */
export const fileWithheld = (asset: Pick<Doc<"assets">, "locationCheck">) =>
  asset.locationCheck !== undefined;

/**
 * Where imgproxy fetches a publicly served original. Convex storage: the storage URL, its origin
 * replaced by `IMGPROXY_SOURCE_URL` when set. R2: the bucket's public URL (`R2_PUBLIC_URL`) for
 * files in the main bucket, else `s3://bucket/key` when imgproxy reads the buckets itself
 * (`IMGPROXY_USE_S3=true`, set on both). Anything else, and every asset that isn't public but is
 * served while published content uses it: the stable URL, which stops working when that ends,
 * where the imgproxy URL itself never expires.
 */
async function imgproxySource(
  ctx: QueryCtx,
  asset: Doc<"assets">,
  sourceUrl: string | undefined,
): Promise<string> {
  const ref = fileRefOf(asset);
  const viaSite = () => {
    const origin = process.env.IMGPROXY_SITE_SOURCE_URL?.replace(/\/$/, "");
    const stable = stableAssetUrl(asset);
    return origin ? `${origin}${stable.slice(siteUrl().length)}` : stable;
  };
  if ((asset.visibility ?? "public") !== "public") return viaSite();
  if ("storageId" in ref) {
    const original = await ctx.storage.getUrl(ref.storageId);
    if (!original) return viaSite();
    return sourceUrl ? `${sourceUrl.replace(/\/$/, "")}${new URL(original).pathname}` : original;
  }
  if (r2PublicUrl() && !isPrivateKey(ref.objectKey)) {
    return (await fileUrl(ctx, ref, { public: true })) ?? viaSite();
  }
  if (process.env.IMGPROXY_USE_S3 === "true") {
    return `s3://${bucketOf(ref.objectKey)}/${ref.objectKey}`;
  }
  return viaSite();
}

/**
 * Where the asset route fetches the image of a verified signed request with a transform:
 * imgproxy (at `IMGPROXY_INTERNAL_URL` when the deployment reaches it under another name), which
 * reads the original through a short-lived signed URL (`IMGPROXY_SITE_SOURCE_URL` replaces the
 * site's origin, for an imgproxy that reaches the deployment under another name). The URL holds
 * that signed URL, so it never leaves the server. Null without imgproxy, or when the original is
 * over the transform limits.
 */
export async function privateTransformUrl(
  ctx: QueryCtx,
  asset: Doc<"assets">,
  transform: ImageTransform,
): Promise<string | null> {
  const settings = imgproxySettings();
  // A signed URL outlives replacements of the asset's file: only a transformable image within
  // the limits goes to imgproxy, whatever the URL was signed for.
  if (!settings || !transformable(asset) || transformSourceProblemOf(asset)) return null;
  const source = await signedAssetUrl(ctx, asset, { ttlSeconds: SOURCE_URL_TTL_SECONDS });
  if (!source) return null;
  const origin = process.env.IMGPROXY_SITE_SOURCE_URL?.replace(/\/$/, "");
  const fetched = origin ? `${origin}${source.slice(siteUrl().length)}` : source;
  return await signImgproxyPath(
    { ...settings, baseUrl: process.env.IMGPROXY_INTERNAL_URL || settings.baseUrl },
    imgproxyPath(fetched, transform, asset.focalPoint),
  );
}
