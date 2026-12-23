/**
 * The Zelto edge cache (CDN-02, docs/CACHING.md): a Worker in front of a Zelto deployment's
 * HTTP actions that keeps Content API reads in the Cache API.
 *
 * - It stores GET responses the origin marks cacheable: `Cache-Control: public` with
 *   `s-maxage`, or, for requests with a token, the `Zelto-Edge-Cache` header (the
 *   environment opted in to caching token reads). Token reads are keyed by the token's hash.
 * - Fresh for `s-maxage`; then served while it refreshes in the background for
 *   `stale-while-revalidate`; and served when the origin fails (5xx, timeout) for
 *   `stale-if-error` (24 h by default).
 * - `POST /__zelto/purge` with `Authorization: Bearer <PURGE_SECRET>` and `{ "tags": [...] }`
 *   purges every response carrying one of the surrogate keys. The Cache API lives in one data
 *   center, so purges are recorded in KV (`PURGE_TAGS`: key → purge time), which replicates
 *   everywhere: a cached copy stored before its key's purge time counts as expired.
 *   Cloudflare's purge-by-tag API also works on these entries, which keep their `Cache-Tag`.
 */

export interface Env {
  /** The deployment's HTTP actions URL, e.g. `https://happy-otter-123.convex.site`. */
  ORIGIN_URL: string;
  /** Shared with Settings → Delivery in the Studio. */
  PURGE_SECRET?: string;
  /** Purge bookkeeping; without it the purge endpoint answers 501. */
  PURGE_TAGS?: KVNamespace;
  ORIGIN_TIMEOUT_MS?: string;
  /**
   * Shared with the deployment's `ZELTO_PROXY_SECRET`: with it, the Worker tells the origin
   * each client's address (`X-Zelto-Client-IP`), which API tokens' IP allowlists check.
   */
  PROXY_SECRET?: string;
}

/** The Cache API surface the Worker uses (`caches.default`). */
export interface EdgeCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

export interface Deps {
  cache: EdgeCache;
  fetch: (request: Request) => Promise<Response>;
  now: () => number;
}

export const PURGE_PATH = "/__zelto/purge";
/** Header the origin uses for token reads only this Worker may cache (lib/delivery.ts). */
const EDGE_CACHE_HEADER = "Zelto-Edge-Cache";
/** The cache key's URL parameter for `KEY_HEADERS`. The Worker's own: a caller's is dropped. */
const KEY_PARAM = "__zelto_key";
/** Request headers that change the response besides the URL; they're part of the cache key. */
const KEY_HEADERS = [
  "X-Zelto-Project",
  "X-Zelto-Environment",
  "X-Zelto-Stega",
  "X-Zelto-Source-Map",
  // The locale chain of reads without a `locale(s)` argument (L10N-02).
  "Zelto-Locales",
];
/** Statuses worth keeping: content, and the redirects of stable asset URLs. */
const STORABLE = new Set([200, 301, 302, 307, 308]);
/** Nothing stays in the cache longer than this; purge marks outlive it. */
const MAX_LIFETIME_S = 30 * 24 * 3600;
const PURGE_MARK_TTL_S = MAX_LIFETIME_S + 24 * 3600;
const KV_BATCH = 100;

/** Bookkeeping headers of a stored copy; stripped before a response leaves the Worker. */
const STORED_AT = "X-Zelto-Stored-At";
const POLICY = "X-Zelto-Policy";
const ORIGIN_CACHE_CONTROL = "X-Zelto-Origin-Cache-Control";

interface Policy {
  sMaxAge: number;
  staleWhileRevalidate: number;
  staleIfError: number;
  tags: string[];
}

const encoder = new TextEncoder();

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Cache-Control directives by name; a directive without a value maps to "". */
function directives(header: string | null): Map<string, string> {
  const map = new Map<string, string>();
  for (const part of (header ?? "").split(",")) {
    const [name, value] = part.trim().split("=");
    if (name) map.set(name.toLowerCase(), (value ?? "").replace(/"/g, ""));
  }
  return map;
}

const seconds = (value: string | undefined) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
};

/** The surrogate keys of a response: `Cache-Tag` (comma-separated) or `Surrogate-Key`. */
function tagsOf(response: Response): string[] {
  const cacheTag = response.headers.get("Cache-Tag");
  const list = cacheTag
    ? cacheTag.split(",")
    : (response.headers.get("Surrogate-Key") ?? "").split(" ");
  return list.map((tag) => tag.trim()).filter(Boolean);
}

/**
 * How long the edge may keep an origin response, or null when it mustn't. A request with a
 * token is stored only when the origin sends `Zelto-Edge-Cache`.
 */
export function policyOf(response: Response, withToken: boolean): Policy | null {
  if (!STORABLE.has(response.status) || response.headers.has("Set-Cookie")) return null;
  let rules: Map<string, string>;
  if (withToken) {
    const edge = response.headers.get(EDGE_CACHE_HEADER);
    if (!edge) return null;
    rules = directives(edge);
  } else {
    rules = directives(response.headers.get("Cache-Control"));
    if (rules.has("private") || rules.has("no-store") || rules.has("no-cache")) return null;
    if (!rules.has("public") && !rules.has("s-maxage")) return null;
  }
  const sMaxAge = seconds(rules.get("s-maxage") ?? rules.get("max-age"));
  if (sMaxAge === 0) return null;
  return {
    sMaxAge,
    staleWhileRevalidate: seconds(rules.get("stale-while-revalidate")),
    staleIfError: seconds(rules.get("stale-if-error")),
    tags: tagsOf(response),
  };
}

/** A caller's URL without `__zelto_key`; every other parameter stays exactly as it was sent. */
function callerUrl(request: Request): URL {
  const url = new URL(request.url);
  if (!url.searchParams.has(KEY_PARAM)) return url;
  url.search = url.search
    .slice(1)
    .split("&")
    .filter((parameter) => !new URLSearchParams(parameter).has(KEY_PARAM))
    .join("&");
  return url;
}

/**
 * The cache key of a request: its URL, plus a hash of the headers that change the response and
 * of its token, so one token's (or one project's) reads never answer another's.
 */
export async function cacheKey(request: Request): Promise<Request> {
  const url = callerUrl(request);
  const parts = KEY_HEADERS.map((name) => request.headers.get(name) ?? "");
  const authorization = request.headers.get("Authorization");
  if (authorization) parts.push(await sha256Hex(authorization));
  if (parts.some(Boolean)) {
    const hash = (await sha256Hex(JSON.stringify(parts))).slice(0, 32);
    url.search += `${url.search ? "&" : "?"}${KEY_PARAM}=${hash}`;
  }
  return new Request(url.toString(), { method: "GET" });
}

/** The latest purge time (ms) among `tags`, from KV; 0 without KV or purges. */
async function purgedAt(kv: KVNamespace | undefined, tags: readonly string[]): Promise<number> {
  if (!kv || tags.length === 0) return 0;
  let latest = 0;
  for (let at = 0; at < tags.length; at += KV_BATCH) {
    const marks = await kv.get(
      tags.slice(at, at + KV_BATCH).map((tag) => `purge:${tag}`),
      "text",
    );
    for (const mark of marks.values()) latest = Math.max(latest, Number(mark ?? 0) || 0);
  }
  return latest;
}

/** A response as the client gets it: bookkeeping headers out, `Age` and the cache outcome in. */
function toClient(response: Response, outcome: string, ageSeconds?: number): Response {
  const headers = new Headers(response.headers);
  const original = headers.get(ORIGIN_CACHE_CONTROL);
  if (original) headers.set("Cache-Control", original);
  for (const name of [STORED_AT, POLICY, ORIGIN_CACHE_CONTROL, EDGE_CACHE_HEADER]) {
    headers.delete(name);
  }
  if (ageSeconds !== undefined) headers.set("Age", String(Math.max(0, Math.floor(ageSeconds))));
  headers.set("X-Zelto-Cache", outcome);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** 304 when the client already holds this version (its `If-None-Match` names the ETag). */
function notModified(
  request: Request,
  response: Response,
  outcome: string,
  age: number,
): Response | null {
  const etag = response.headers.get("ETag");
  const wanted = request.headers.get("If-None-Match");
  if (!etag || !wanted) return null;
  const match = wanted
    .split(",")
    .map((tag) => tag.trim().replace(/^W\//, ""))
    .some((tag) => tag === "*" || tag === etag.replace(/^W\//, ""));
  if (!match) return null;
  const client = toClient(response, outcome, age);
  return new Response(null, { status: 304, headers: client.headers });
}

/** Forwards a request to the origin, with a timeout. */
async function toOrigin(
  request: Request,
  env: Env,
  deps: Deps,
  conditional?: string,
): Promise<Response> {
  const incoming = callerUrl(request);
  // Only the path and query are the caller's. They're set on the origin's URL rather than
  // resolved against it: a path starting with `//` would name another host.
  const target = new URL(env.ORIGIN_URL);
  target.pathname = incoming.pathname;
  target.search = incoming.search;
  const headers = new Headers(request.headers);
  headers.delete("Host");
  headers.set("X-Forwarded-Host", incoming.host);
  // IP allowlists (backend lib/tokenIp.ts): the client's address, vouched for by the shared
  // secret; whatever the client sent under these names is dropped.
  headers.delete("X-Zelto-Client-IP");
  headers.delete("X-Zelto-Proxy-Secret");
  const clientIp = request.headers.get("CF-Connecting-IP");
  if (env.PROXY_SECRET && clientIp) {
    headers.set("X-Zelto-Client-IP", clientIp);
    headers.set("X-Zelto-Proxy-Secret", env.PROXY_SECRET);
  }
  // A copy to store needs the whole body; the client's own conditional is answered here.
  if (request.method === "GET") {
    headers.delete("If-None-Match");
    headers.delete("If-Modified-Since");
    if (conditional) headers.set("If-None-Match", conditional);
  }
  const timeout = Number(env.ORIGIN_TIMEOUT_MS) || 10_000;
  // Built from the incoming request, so its method and body (streamed) come along.
  return await deps.fetch(
    new Request(new Request(target.toString(), request), {
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(timeout),
    }),
  );
}

/** Stores an origin response; returns the copy to answer with. */
async function store(
  key: Request,
  response: Response,
  policy: Policy,
  deps: Deps,
  waitUntil: (promise: Promise<unknown>) => void,
): Promise<Response> {
  const headers = new Headers(response.headers);
  const lifetime = Math.min(
    policy.sMaxAge + Math.max(policy.staleWhileRevalidate, policy.staleIfError),
    MAX_LIFETIME_S,
  );
  headers.set(ORIGIN_CACHE_CONTROL, response.headers.get("Cache-Control") ?? "");
  headers.set("Cache-Control", `public, max-age=${lifetime}`);
  headers.set(STORED_AT, String(deps.now()));
  headers.set(POLICY, JSON.stringify(policy));
  // Kept on the stored copy so Cloudflare's purge-by-tag API reaches it too.
  if (policy.tags.length > 0) headers.set("Cache-Tag", policy.tags.join(","));
  const body = await response.arrayBuffer();
  const copy = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
  waitUntil(deps.cache.put(key, copy.clone()));
  return copy;
}

/** One GET through the cache. */
async function cachedGet(
  request: Request,
  env: Env,
  deps: Deps,
  ctx: ExecutionContext,
): Promise<Response> {
  const key = await cacheKey(request);
  const withToken = request.headers.has("Authorization");
  const waitUntil = (promise: Promise<unknown>) => ctx.waitUntil(promise);
  const hit = await deps.cache.match(key);
  // Read once: the stored copy may answer the client and a background revalidation both.
  const stored = hit && { status: hit.status, headers: hit.headers, body: await hit.arrayBuffer() };
  const copy = (from: NonNullable<typeof stored>) =>
    new Response(from.body, { status: from.status, headers: new Headers(from.headers) });

  /** Fetches and stores a fresh copy; a 304 to the stored copy's ETag renews it. */
  const refresh = async (): Promise<Response> => {
    const etag = stored?.headers.get("ETag") ?? undefined;
    const response = await toOrigin(request, env, deps, etag);
    if (response.status === 304 && stored) {
      // Unchanged: keep the body, take the origin's new headers (and so its policy).
      const renewed = copy(stored);
      // Only this answer says whether the copy may still be kept for its token.
      renewed.headers.delete(EDGE_CACHE_HEADER);
      renewed.headers.set("Cache-Control", stored.headers.get(ORIGIN_CACHE_CONTROL) ?? "");
      for (const name of [STORED_AT, POLICY, ORIGIN_CACHE_CONTROL]) renewed.headers.delete(name);
      for (const [name, value] of response.headers) renewed.headers.set(name, value);
      const policy = policyOf(renewed, withToken);
      return policy ? await store(key, renewed, policy, deps, waitUntil) : renewed;
    }
    const policy = policyOf(response, withToken);
    return policy ? await store(key, response, policy, deps, waitUntil) : response;
  };

  if (!stored) {
    const response = await refresh();
    const outcome = response.headers.has(STORED_AT) ? "MISS" : "BYPASS";
    return notModified(request, response, outcome, 0) ?? toClient(response, outcome);
  }

  const policy: Policy = JSON.parse(stored.headers.get(POLICY) ?? "null") ?? {
    sMaxAge: 0,
    staleWhileRevalidate: 0,
    staleIfError: 0,
    tags: [],
  };
  const storedAt = Number(stored.headers.get(STORED_AT)) || 0;
  const age = (deps.now() - storedAt) / 1000;
  const purged = (await purgedAt(env.PURGE_TAGS, policy.tags)) >= storedAt;
  const answer = (response: Response, outcome: string, at: number) =>
    notModified(request, response, outcome, at) ?? toClient(response, outcome, at);

  if (!purged && age <= policy.sMaxAge) return answer(copy(stored), "HIT", age);
  if (!purged && age <= policy.sMaxAge + policy.staleWhileRevalidate) {
    waitUntil(refresh().catch(() => undefined));
    return answer(copy(stored), "STALE", age);
  }
  const canServeStale = age <= policy.sMaxAge + policy.staleIfError;
  try {
    const response = await refresh();
    if (response.status >= 500 && canServeStale) {
      return answer(copy(stored), "STALE-IF-ERROR", age);
    }
    return answer(response, purged ? "PURGED" : "EXPIRED", 0);
  } catch (error) {
    if (canServeStale) return answer(copy(stored), "STALE-IF-ERROR", age);
    throw error;
  }
}

/** Constant-time comparison of two secrets (by their hashes, so lengths don't leak). */
async function sameSecret(given: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([sha256Hex(given), sha256Hex(expected)]);
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

/** `POST /__zelto/purge`: marks each tag purged now, everywhere. */
async function purge(request: Request, env: Env, deps: Deps): Promise<Response> {
  if (request.method !== "POST") return json(405, { error: "Use POST" });
  const secret = env.PURGE_SECRET ?? "";
  const authorization = request.headers.get("Authorization") ?? "";
  const given = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  if (!secret || !given || !(await sameSecret(given, secret))) {
    return json(401, { error: "Send the purge secret as `Authorization: Bearer <secret>`" });
  }
  if (!env.PURGE_TAGS) {
    return json(501, { error: "Bind a KV namespace as PURGE_TAGS to purge by tag" });
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    body = undefined;
  }
  const tags = typeof body === "object" && body !== null && "tags" in body ? body.tags : undefined;
  if (
    !Array.isArray(tags) ||
    !tags.every((tag) => typeof tag === "string" && tag && tag.length <= 1024)
  ) {
    return json(400, { error: 'Send { "tags": ["…"] }' });
  }
  const now = String(deps.now());
  const kv = env.PURGE_TAGS;
  await Promise.all(
    [...new Set(tags)].map((tag) =>
      kv.put(`purge:${tag}`, now, { expirationTtl: PURGE_MARK_TTL_S }),
    ),
  );
  return json(200, { purged: tags.length });
}

/** The Worker's fetch handler, with its platform parts passed in (tests use fakes). */
export async function handle(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  deps: Deps,
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === PURGE_PATH) return await purge(request, env, deps);
  if (request.method !== "GET") return await toOrigin(request, env, deps);
  return await cachedGet(request, env, deps, ctx);
}
