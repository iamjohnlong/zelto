import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import type { Readable } from "node:stream";
import zlib from "node:zlib";
import { blockedHostReason } from "@zelto/core";

/**
 * Downloads of asset files from the addresses an export names. Only http(s), and only public
 * addresses unless `allowPrivate`: names are checked by what they resolve to, inside the lookup
 * the connection itself uses, so it can only go to an address that passed. Every redirect is
 * checked the same way.
 */

export interface DownloadOptions {
  /** Whether files may come from this machine or a private network. */
  allowPrivate: boolean;
  /** The largest file taken, in bytes; without it, any size. */
  maxBytes?: number;
  /** Every address of a host name; the system's resolver by default. */
  resolve?: (hostname: string) => Promise<{ address: string; family: number }[]>;
}

/** A download that failed; `refused` when its address isn't a public one. */
export class DownloadError extends Error {
  constructor(
    message: string,
    readonly refused = false,
  ) {
    super(message);
  }
}

const TIMEOUT_MS = 60_000;
const MAX_REDIRECTS = 5;

const systemResolver = (hostname: string) => lookup(hostname, { all: true, verbatim: true });

/** Servers may send a file compressed even when asked not to. */
const DECODERS: Record<string, () => zlib.Gunzip | zlib.Inflate | zlib.BrotliDecompress> = {
  gzip: zlib.createGunzip,
  "x-gzip": zlib.createGunzip,
  deflate: zlib.createInflate,
  br: zlib.createBrotliDecompress,
};

function checkedUrl(text: string, base: URL | undefined, allowPrivate: boolean): URL {
  if (!URL.canParse(text, base)) throw new DownloadError(`"${text}" isn't a URL`);
  const url = new URL(text, base);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new DownloadError(`${url.protocol} addresses aren't downloaded, only http and https`);
  }
  if (url.username || url.password) {
    throw new DownloadError("the address has a user name or password in it");
  }
  const reason = allowPrivate ? undefined : blockedHostReason(url.hostname);
  if (reason) throw new DownloadError(reason, true);
  return url;
}

/** One GET, without following redirects. */
function get(
  url: URL,
  options: DownloadOptions,
  signal: AbortSignal,
): Promise<http.IncomingMessage> {
  const resolve = options.resolve ?? systemResolver;
  const checkedLookup: LookupFunction = (hostname, { all }, callback) => {
    resolve(hostname).then(
      (answers) => {
        const [first] = answers;
        const blocked = options.allowPrivate
          ? undefined
          : answers.find(({ address }) => blockedHostReason(address));
        if (blocked) {
          const message = `${hostname} resolves to ${blocked.address}, a private address`;
          callback(new DownloadError(message, true), "", 0);
        } else if (!first) callback(new DownloadError(`${hostname} has no address`), "", 0);
        else if (all) callback(null, answers);
        else callback(null, first.address, first.family);
      },
      (error: NodeJS.ErrnoException) => callback(error, "", 0),
    );
  };
  return new Promise((resolveResponse, reject) => {
    (url.protocol === "https:" ? https : http)
      .get(
        url,
        { lookup: checkedLookup, signal, headers: { "Accept-Encoding": "identity" } },
        resolveResponse,
      )
      .on("error", reject);
  });
}

/** A response's file, read no further than `maxBytes`. */
async function readBody(response: http.IncomingMessage, maxBytes: number): Promise<Uint8Array> {
  const tooLarge = () => new DownloadError(`the file is over ${maxBytes / 1024 / 1024} MB`);
  if (Number(response.headers["content-length"] ?? 0) > maxBytes) throw tooLarge();
  const decoder = DECODERS[response.headers["content-encoding"]?.trim().toLowerCase() ?? ""]?.();
  // A connection that breaks off has to fail the decoder too, or reading it never ends.
  if (decoder) response.on("error", (error) => decoder.destroy(error));
  const body: Readable = decoder ? response.pipe(decoder) : response;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > maxBytes) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

/** The file at `address`; throws {@link DownloadError} when it can't be had. */
export async function download(address: string, options: DownloadOptions): Promise<Uint8Array> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  try {
    let url = checkedUrl(address, undefined, options.allowPrivate);
    for (let redirects = 0; ; redirects++) {
      const response = await get(url, options, signal);
      try {
        const status = response.statusCode ?? 0;
        const { location } = response.headers;
        if (status >= 300 && status < 400 && location) {
          if (redirects === MAX_REDIRECTS) throw new DownloadError("too many redirects");
          url = checkedUrl(location, url, options.allowPrivate);
          continue;
        }
        if (status < 200 || status >= 300) throw new DownloadError(`the server answered ${status}`);
        return await readBody(response, options.maxBytes ?? Number.POSITIVE_INFINITY);
      } finally {
        // Everything read: the connection stays open for the next file.
        if (!response.complete) response.destroy();
      }
    }
  } catch (error) {
    if (error instanceof DownloadError) throw error;
    if (signal.aborted) throw new DownloadError(`no answer within ${TIMEOUT_MS / 1000} seconds`);
    throw new DownloadError(error instanceof Error ? error.message : String(error));
  }
}
