"use node";

import { blockedHostReason, isIpLiteral } from "@zelto/core";
import { v } from "convex/values";
import { internalAction } from "./_generated/server";
import { storedFileV, storeFile } from "./lib/assetStorage";
import { resolveHost, send } from "./lib/outboundNet";
import {
  allowPrivateTargets,
  CONNECTION_HEADERS,
  checkRemoteUrl,
  RemoteFetchError,
} from "./lib/remoteFetch";

/**
 * Every outbound request to an address someone typed goes through here (lib/remoteFetch.ts,
 * docs/SECURITY.md "Outbound requests"). Each hop: the URL is checked, its host name resolved,
 * every address it resolves to checked, and the connection made to the checked address.
 */

const MAX_REDIRECTS = 3;

/**
 * All that a redirect to another origin gets of the caller's headers: any other one can be a
 * credential. (Content-Type isn't here since a body never crosses origins.)
 */
const CROSS_ORIGIN_HEADERS = ["accept", "accept-language", "user-agent"];

export interface GuardedRequest {
  url: string;
  method: string;
  headers: { name: string; value: string }[];
  body?: string | ArrayBuffer;
  timeoutMs: number;
  maxBytes: number;
  followRedirects: boolean;
  truncate: boolean;
}

export interface GuardedResponse {
  status: number;
  url: string;
  contentType: string | null;
  body: Uint8Array<ArrayBuffer>;
}

/**
 * The address to connect to for `hostname`: itself when it's an address, else its checked lookup.
 * A name that leads to a private address fails exactly like one that doesn't exist, so the
 * answer (which people see, and logs keep) says nothing about names inside the network.
 */
async function vettedAddress(hostname: string) {
  const host = hostname.replace(/^\[|\]$/g, "");
  if (isIpLiteral(host)) return { address: host, family: host.includes(":") ? 6 : 4 };
  const allowPrivate = allowPrivateTargets();
  const answers = await resolveHost(host).catch(() => []);
  const [first] = answers;
  if (!first || (!allowPrivate && answers.some(({ address }) => blockedHostReason(address)))) {
    throw new RemoteFetchError(
      "REMOTE_UNREACHABLE",
      allowPrivate
        ? `${host} doesn't lead to an address`
        : `${host} doesn't lead to a public address. For local development, set ZELTO_REMOTE_ALLOW_PRIVATE=1 on the deployment`,
    );
  }
  return first;
}

/** Reads at most `maxBytes` of a body: past it, throws REMOTE_TOO_LARGE or (truncate) stops. */
async function readCapped(
  response: Response,
  maxBytes: number,
  truncate: boolean,
): Promise<Uint8Array<ArrayBuffer>> {
  const tooLarge = () =>
    new RemoteFetchError("REMOTE_TOO_LARGE", `The response is over ${maxBytes} bytes`);
  const declared = Number(response.headers.get("Content-Length") ?? "");
  if (!truncate && Number.isFinite(declared) && declared > maxBytes) throw tooLarge();
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > maxBytes) {
      await reader.cancel();
      if (!truncate) throw tooLarge();
      chunks.push(value.subarray(0, maxBytes - size));
      size = maxBytes;
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/**
 * Makes the request with the checks; redirects (when followed) are re-checked hop by hop, and
 * one to another origin gets neither the caller's credentials nor a body. Throws
 * RemoteFetchError for every refusal, timeout, network failure or oversized body.
 */
export async function guardedFetch(request: GuardedRequest): Promise<GuardedResponse> {
  const signal = AbortSignal.timeout(request.timeoutMs);
  let headers = Object.fromEntries(
    request.headers
      .filter(({ name }) => !CONNECTION_HEADERS.includes(name.toLowerCase()))
      .map(({ name, value }) => [name, value]),
  );
  let target = checkRemoteUrl(request.url);
  let method = request.method;
  let body = request.body;
  try {
    for (let hop = 0; ; hop++) {
      const pinned = await vettedAddress(target.hostname);
      const response = await send(
        target,
        { method, headers, ...(body === undefined ? {} : { body }), signal },
        pinned,
      );
      const location = response.headers.get("Location");
      if (request.followRedirects && response.status >= 300 && response.status < 400 && location) {
        await response.body?.cancel();
        if (hop >= MAX_REDIRECTS) {
          throw new RemoteFetchError("REMOTE_UNREACHABLE", "Too many redirects");
        }
        const from = target.origin;
        target = checkRemoteUrl(new URL(location, target).toString());
        // 303 (and 301/302 for POST, as browsers do) turn into a GET without a body.
        if (response.status === 303 || (method === "POST" && response.status < 307)) {
          method = "GET";
          body = undefined;
        }
        if (target.origin !== from) {
          if (body !== undefined) {
            throw new RemoteFetchError(
              "REMOTE_URL_REFUSED",
              `The address redirects to ${target.origin}, and what's sent to it can't go elsewhere: use that address instead`,
            );
          }
          headers = Object.fromEntries(
            Object.entries(headers).filter(([name]) =>
              CROSS_ORIGIN_HEADERS.includes(name.toLowerCase()),
            ),
          );
        }
        continue;
      }
      return {
        status: response.status,
        url: target.toString(),
        contentType: response.headers.get("Content-Type"),
        body: await readCapped(response, request.maxBytes, request.truncate),
      };
    }
  } catch (error) {
    if (error instanceof RemoteFetchError) throw error;
    if (signal.aborted) {
      throw new RemoteFetchError(
        "REMOTE_TIMEOUT",
        `The address didn't answer within ${request.timeoutMs} ms`,
      );
    }
    throw new RemoteFetchError(
      "REMOTE_UNREACHABLE",
      `Couldn't reach the address: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

const failureV = v.object({ ok: v.literal(false), code: v.string(), message: v.string() });

const failure = (error: unknown) => {
  if (error instanceof RemoteFetchError) {
    return { ok: false as const, code: error.code, message: error.message };
  }
  throw error;
};

/**
 * The `request` action's work: a guarded request whose body comes back as text, failures as
 * values (a thrown error loses its code crossing `runAction`).
 */
export async function guardedText(request: GuardedRequest) {
  try {
    const { body, ...response } = await guardedFetch(request);
    return { ok: true as const, ...response, text: new TextDecoder().decode(body) };
  } catch (error) {
    return failure(error);
  }
}

/** A guarded request whose body comes back as text (lib/remoteFetch.ts `safeFetch`). */
export const request = internalAction({
  args: {
    url: v.string(),
    method: v.string(),
    headers: v.array(v.object({ name: v.string(), value: v.string() })),
    body: v.optional(v.union(v.string(), v.bytes())),
    timeoutMs: v.number(),
    maxBytes: v.number(),
    followRedirects: v.boolean(),
    truncate: v.boolean(),
  },
  returns: v.union(
    v.object({
      ok: v.literal(true),
      status: v.number(),
      url: v.string(),
      contentType: v.union(v.string(), v.null()),
      text: v.string(),
    }),
    failureV,
  ),
  handler: (_ctx, args) => guardedText(args),
});

/**
 * Downloads a file through the guard and stores it in the deployment's storage (assets.ts
 * `importFromUrl`, MCP `upload_from_url`); the bytes never cross a function boundary, so files
 * up to `maxBytes` (Convex storage's limit) fit.
 */
export const download = internalAction({
  args: { url: v.string(), maxBytes: v.number(), timeoutMs: v.number(), fileName: v.string() },
  returns: v.union(
    v.object({
      ok: v.literal(true),
      status: v.number(),
      url: v.string(),
      contentType: v.string(),
      file: v.union(storedFileV, v.null()),
    }),
    failureV,
  ),
  handler: async (ctx, args) => {
    try {
      const response = await guardedFetch({
        url: args.url,
        method: "GET",
        headers: [],
        timeoutMs: args.timeoutMs,
        maxBytes: args.maxBytes,
        followRedirects: true,
        truncate: false,
      });
      const contentType = response.contentType ?? "application/octet-stream";
      const ok = response.status >= 200 && response.status < 300;
      return {
        ok: true as const,
        status: response.status,
        url: response.url,
        contentType,
        file: ok
          ? await storeFile(ctx, response.body, { fileName: args.fileName, contentType })
          : null,
      };
    } catch (error) {
      return failure(error);
    }
  },
});
