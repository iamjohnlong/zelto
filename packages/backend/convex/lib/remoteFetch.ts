import { blockedHostReason } from "@zelto/core";
import { internal } from "../_generated/api";
import type { ActionCtx } from "../_generated/server";

/**
 * Outbound requests to addresses someone typed (docs/SECURITY.md, "Outbound requests"): only
 * http(s); no private, loopback, link-local, carrier-grade NAT, unique-local, multicast or NAT64
 * addresses (unless `ZELTO_REMOTE_ALLOW_PRIVATE=1`, for local development); redirects followed
 * by hand and checked the same way; a timeout; and a cap on the response size.
 *
 * Host names are checked against the addresses they resolve to, and the connection goes to the
 * address that was checked (so a second lookup can't answer differently: DNS rebinding). The
 * default Convex runtime can't resolve names, so the request itself runs in a Node action
 * (convex/outbound.ts); `safeFetch` is how any action calls it.
 */

export class RemoteFetchError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** Headers the HTTP client sets itself, from the URL and the body. */
export const CONNECTION_HEADERS: readonly string[] = [
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
];

/** Headers Zelto sets itself: the ones someone adds to a webhook or a remote source can't. */
export const RESERVED_HEADERS: readonly string[] = [
  ...CONNECTION_HEADERS,
  "content-type",
  "user-agent",
];

/** Whether private targets are allowed (local development against a mock server). */
export const allowPrivateTargets = () => process.env.ZELTO_REMOTE_ALLOW_PRIVATE === "1";

/** The largest response read, in bytes: `ZELTO_REMOTE_MAX_BYTES`, 1 MB by default. */
export function maxResponseBytes(): number {
  const value = Number(process.env.ZELTO_REMOTE_MAX_BYTES ?? "");
  return Number.isInteger(value) && value > 0 ? value : 1_000_000;
}

/** The URL, once it's an http(s) URL to an allowed host; throws REMOTE_URL_REFUSED otherwise. */
export function checkRemoteUrl(text: string): URL {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new RemoteFetchError("REMOTE_URL_REFUSED", `"${text}" isn't a URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new RemoteFetchError("REMOTE_URL_REFUSED", "Remote sources must use http or https");
  }
  if (url.username || url.password) {
    throw new RemoteFetchError("REMOTE_URL_REFUSED", "Put credentials in a header, not in the URL");
  }
  const reason = allowPrivateTargets() ? undefined : blockedHostReason(url.hostname);
  if (reason) throw refused(reason);
  return url;
}

export const refused = (reason: string) =>
  new RemoteFetchError(
    "REMOTE_URL_REFUSED",
    `Refused: ${reason}. Set ZELTO_REMOTE_ALLOW_PRIVATE=1 on the deployment for local development`,
  );

export interface FetchedResponse {
  status: number;
  text: string;
  url: string;
  contentType: string | null;
}

/** What can make a guarded request: any action's ctx (HTTP actions and agent tools included). */
export type Outbound = Pick<ActionCtx, "runAction">;

export interface FetchOptions {
  timeoutMs: number;
  /** The largest body read; `maxResponseBytes()` by default. */
  maxBytes?: number;
  /** Follow redirects (at most 3, each target checked); otherwise the 3xx itself comes back. */
  followRedirects?: boolean;
  /** Keep the first `maxBytes` of a larger body instead of failing with REMOTE_TOO_LARGE. */
  truncate?: boolean;
}

/**
 * Fetches `url` with the SSRF checks above, in convex/outbound.ts. Throws RemoteFetchError:
 * REMOTE_URL_REFUSED, REMOTE_TIMEOUT, REMOTE_UNREACHABLE or REMOTE_TOO_LARGE.
 */
export async function safeFetch(
  ctx: Outbound,
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string | ArrayBuffer },
  options: FetchOptions,
): Promise<FetchedResponse> {
  const result = await ctx.runAction(internal.outbound.request, {
    url,
    method: init.method,
    headers: Object.entries(init.headers).map(([name, value]) => ({ name, value })),
    ...(init.body === undefined ? {} : { body: init.body }),
    timeoutMs: options.timeoutMs,
    maxBytes: options.maxBytes ?? maxResponseBytes(),
    followRedirects: options.followRedirects ?? true,
    truncate: options.truncate ?? false,
  });
  if (!result.ok) throw new RemoteFetchError(result.code, result.message);
  return {
    status: result.status,
    text: result.text,
    url: result.url,
    contentType: result.contentType,
  };
}
