/**
 * AWS Signature Version 4 (header-based) with Web Crypto, so S3-compatible storage (AWS S3,
 * Cloudflare R2, MinIO, Backblaze B2…) is written with plain requests and no AWS SDK. See
 * https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html.
 * Used by the warehouse export (convex/warehouseExports.ts, docs/DATA-EXPORT.md).
 */

export interface SigV4Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string | undefined;
}

export interface SignInput {
  method: string;
  url: string;
  /** Headers to sign and send; `host` and `x-amz-date` are added. */
  headers?: Record<string, string>;
  body?: string | Uint8Array<ArrayBuffer> | undefined;
  region: string;
  service: string;
  credentials: SigV4Credentials;
  /** The signing time; now by default. */
  date?: Date;
}

const encoder = new TextEncoder();

const hex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");

export async function sha256Hex(data: string | Uint8Array<ArrayBuffer>): Promise<string> {
  return hex(
    await crypto.subtle.digest("SHA-256", typeof data === "string" ? encoder.encode(data) : data),
  );
}

async function hmac(
  key: ArrayBuffer | Uint8Array<ArrayBuffer>,
  data: string,
): Promise<ArrayBuffer> {
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(data));
}

/** The key derived for one day, region and service (AWS4 + secret → date → region → service). */
export async function signingKey(
  secretAccessKey: string,
  dateStamp: string,
  region: string,
  service: string,
): Promise<ArrayBuffer> {
  const date = await hmac(encoder.encode(`AWS4${secretAccessKey}`), dateStamp);
  const regionKey = await hmac(date, region);
  const serviceKey = await hmac(regionKey, service);
  return await hmac(serviceKey, "aws4_request");
}

/** RFC 3986 encoding as SigV4 wants it: only A–Z a–z 0–9 - _ . ~ stay as they are. */
const uriEncode = (text: string) =>
  encodeURIComponent(text).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/**
 * The canonical path: each segment percent-encoded once, as S3 wants it (S3 doesn't normalize
 * paths; other services' double encoding isn't needed here).
 */
function canonicalPath(pathname: string): string {
  const path = pathname
    .split("/")
    .map((segment) => uriEncode(decodeURIComponent(segment)))
    .join("/");
  return path || "/";
}

function canonicalQuery(params: URLSearchParams): string {
  return [...params.entries()]
    .map(([key, value]) => [uriEncode(key), uriEncode(value)] as const)
    .sort(([keyA, valueA], [keyB, valueB]) =>
      keyA === keyB ? (valueA < valueB ? -1 : 1) : keyA < keyB ? -1 : 1,
    )
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
}

/** `20150830T123600Z` and `20150830`. */
export function amzDates(date: Date): { amzDate: string; dateStamp: string } {
  const amzDate = date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
  return { amzDate, dateStamp: amzDate.slice(0, 8) };
}

/**
 * Signs a request: returns the headers to send (the given ones, plus `host`, `x-amz-date`,
 * `x-amz-security-token` with a session token, `x-amz-content-sha256` for S3, and
 * `authorization`).
 */
export async function signRequest(input: SignInput): Promise<Record<string, string>> {
  const url = new URL(input.url);
  const { amzDate, dateStamp } = amzDates(input.date ?? new Date());
  const payloadHash = await sha256Hex(input.body ?? "");
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.headers ?? {})) {
    headers[name.toLowerCase()] = value;
  }
  headers.host = url.host;
  headers["x-amz-date"] = amzDate;
  if (input.service === "s3") headers["x-amz-content-sha256"] ??= payloadHash;
  if (input.credentials.sessionToken) {
    headers["x-amz-security-token"] = input.credentials.sessionToken;
  }
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names
    .map((name) => `${name}:${(headers[name] ?? "").trim().replace(/\s+/g, " ")}\n`)
    .join("");
  const signedHeaders = names.join(";");
  const canonicalRequest = [
    input.method.toUpperCase(),
    canonicalPath(url.pathname),
    canonicalQuery(url.searchParams),
    canonicalHeaders,
    signedHeaders,
    headers["x-amz-content-sha256"] ?? payloadHash,
  ].join("\n");
  const scope = `${dateStamp}/${input.region}/${input.service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, await sha256Hex(canonicalRequest)].join(
    "\n",
  );
  const key = await signingKey(
    input.credentials.secretAccessKey,
    dateStamp,
    input.region,
    input.service,
  );
  const signature = hex(await hmac(key, stringToSign));
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return headers;
}

export interface S3Target {
  /** `https://s3.eu-west-1.amazonaws.com`, `http://localhost:9000`… */
  endpoint: string;
  region: string;
  bucket: string;
  /** `endpoint/bucket/key` instead of `bucket.endpoint-host/key`. */
  pathStyle: boolean;
  credentials: SigV4Credentials;
}

/**
 * An object's URL: path style, or virtual-hosted (the bucket as a subdomain). Keys with a `.`
 * or `..` segment are refused: URLs resolve those (encoded or not), so the request would go to,
 * and be signed for, another key, or another bucket in path style.
 */
export function objectUrl(target: S3Target, key: string): string {
  const endpoint = new URL(target.endpoint);
  const segments = key.split("/");
  if (segments.some((segment) => segment === "." || segment === "..")) {
    throw new Error(`Object keys can't have "." or ".." segments: ${key}`);
  }
  const path = segments.map(uriEncode).join("/");
  const base = endpoint.pathname.replace(/\/+$/, "");
  return target.pathStyle
    ? `${endpoint.protocol}//${endpoint.host}${base}/${uriEncode(target.bucket)}/${path}`
    : `${endpoint.protocol}//${target.bucket}.${endpoint.host}${base}/${path}`;
}

/**
 * Makes a signed request. The storage's address is one someone typed, so this has to go through
 * the guarded fetch (`safeFetch`, lib/remoteFetch.ts), without following redirects.
 */
export type SendSigned = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: ArrayBuffer },
) => Promise<{ status: number; text: string }>;

/** Writes one object with `send`; throws with S3's error code and message when it isn't stored. */
export async function putObject(
  send: SendSigned,
  target: S3Target,
  key: string,
  body: ArrayBuffer,
  contentType: string,
): Promise<void> {
  const url = objectUrl(target, key);
  const headers = await signRequest({
    method: "PUT",
    url,
    headers: { "content-type": contentType },
    body: new Uint8Array(body),
    region: target.region,
    service: "s3",
    credentials: target.credentials,
  });
  // `host` is set by the HTTP client itself.
  const { host: _host, ...sent } = headers;
  const { status, text } = await send(url, { method: "PUT", headers: sent, body });
  if (status < 200 || status >= 300) {
    const code = /<Code>([^<]*)<\/Code>/.exec(text)?.[1];
    const message = /<Message>([^<]*)<\/Message>/.exec(text)?.[1];
    throw new Error(
      `Storage answered ${status}${code ? ` ${code}` : ""}${message ? `: ${message}` : ""}`,
    );
  }
}
