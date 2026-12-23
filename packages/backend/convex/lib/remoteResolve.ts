import { MINUTE, RateLimiter } from "@convex-dev/rate-limiter";
import { renderTemplate, templateVariables } from "@zelto/core";
import { components, internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { hashToken as sha256Hex } from "./apiTokens";
import {
  callKey,
  callUrl,
  interpretResponse,
  type RemoteCall,
  type RemoteNeeds,
  type RemoteOutcome,
} from "./remoteCalls";
import { RemoteFetchError, safeFetch } from "./remoteFetch";
import { canSealSecrets, openSecret, sealSecret } from "./secrets";
import { isSimilarCall } from "./semantic";
import { resolveSimilarCalls } from "./semanticSearch";

/**
 * Making remote calls from actions (docs/REMOTE-CONTENT.md): responses are cached per
 * (source, request) for the source's TTL and served stale when the source fails (up to its
 * stale-if-error window); each source has a token-bucket rate limit; sources in debug mode log
 * every call with secrets redacted.
 */

const rateLimiter = new RateLimiter(components.rateLimiter);

/** The purpose secrets of a source are sealed under (lib/secrets.ts), stable across clones. */
export const secretPurpose = (sourceId: string) => `remote-source:${sourceId}`;

/** Calls made at once. */
const CONCURRENCY = 8;
/** Responses larger than this aren't cached (Convex documents hold at most 1 MiB). */
const MAX_CACHED_CHARS = 900_000;
/** The results handed back to a query are capped below Convex's argument size limit. */
const MAX_RESULTS_CHARS = 8_000_000;
const LOG_CHARS = 8_000;

type DebugLog = Omit<Doc<"remoteDebugLogs">, "_id" | "_creationTime">;

/** The headers a source sends, with its secrets opened, and what to redact from logs. */
interface Prepared {
  headers: Record<string, string>;
  /** Lowercase names of headers whose values hold secrets. */
  secretHeaders: Record<string, true>;
  /** Secret values (and the OAuth token) to blank out of logged text. */
  secretValues: string[];
}

function redact(text: string, prepared: Prepared | undefined): string {
  let result = text;
  for (const secret of prepared?.secretValues ?? []) {
    if (secret.length >= 4) result = result.split(secret).join("[secret]");
  }
  return result;
}

/** The OAuth access token of a client-credentials source: the stored one, or a fresh one. */
async function accessToken(
  ctx: ActionCtx,
  source: Doc<"remoteSources">,
  secrets: Record<string, string>,
): Promise<string> {
  const auth = source.auth;
  if (!auth) return "";
  const purpose = `${secretPurpose(source.sourceId)}:token`;
  if (source.accessToken && source.accessToken.expiresAt > Date.now() + 60_000) {
    try {
      return await openSecret(source.accessToken.sealed, purpose);
    } catch {
      // The key changed: fetch a new token below.
    }
  }
  const clientSecret = secrets[auth.clientSecret];
  if (clientSecret === undefined) {
    throw new RemoteFetchError(
      "REMOTE_AUTH_FAILED",
      `The client secret "${auth.clientSecret}" isn't set`,
    );
  }
  const form = new URLSearchParams({ grant_type: "client_credentials" });
  if (auth.scope) form.set("scope", auth.scope);
  const response = await safeFetch(
    ctx,
    auth.tokenUrl,
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${btoa(`${auth.clientId}:${clientSecret}`)}`,
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
    },
    { timeoutMs: source.timeoutMs, maxBytes: 100_000 },
  );
  let token: unknown;
  let expiresIn: unknown;
  try {
    const json: unknown = JSON.parse(response.text);
    if (typeof json === "object" && json !== null) {
      token = "access_token" in json ? json.access_token : undefined;
      expiresIn = "expires_in" in json ? json.expires_in : undefined;
    }
  } catch {
    token = undefined;
  }
  if (response.status >= 400 || typeof token !== "string") {
    throw new RemoteFetchError(
      "REMOTE_AUTH_FAILED",
      `The token endpoint answered HTTP ${response.status} without an access token`,
    );
  }
  const expiresAt = Date.now() + (typeof expiresIn === "number" ? expiresIn : 3600) * 1000;
  if (canSealSecrets()) {
    await ctx.runMutation(internal.remoteSources.storeAccessToken, {
      sourceRowId: source._id,
      sourceUpdatedAt: source.updatedAt,
      sealed: await sealSecret(token, purpose),
      expiresAt,
    });
  }
  return token;
}

async function prepare(ctx: ActionCtx, source: Doc<"remoteSources">): Promise<Prepared> {
  const secrets: Record<string, string> = {};
  for (const secret of source.secrets) {
    try {
      secrets[secret.name] = await openSecret(secret.sealed, secretPurpose(source.sourceId));
    } catch {
      throw new RemoteFetchError(
        "REMOTE_SECRET_UNAVAILABLE",
        `The secret "${secret.name}" can't be opened: was ZELTO_ENCRYPTION_KEY changed? Set it again`,
      );
    }
  }
  const prepared: Prepared = {
    headers: {},
    secretHeaders: {},
    secretValues: Object.values(secrets),
  };
  for (const header of source.headers) {
    for (const variable of templateVariables(header.value)) {
      const name = variable.startsWith("secrets.") ? variable.slice(8) : undefined;
      if (name === undefined || secrets[name] === undefined) {
        throw new RemoteFetchError(
          "REMOTE_SECRET_MISSING",
          `The ${header.name} header reads {{${variable}}}, which isn't a secret of this source`,
        );
      }
    }
    prepared.headers[header.name] = renderTemplate(header.value, { secrets });
    if (header.value.includes("{{")) prepared.secretHeaders[header.name.toLowerCase()] = true;
  }
  if (source.auth) {
    const token = await accessToken(ctx, source, secrets);
    prepared.secretValues.push(token);
    if (!Object.keys(prepared.headers).some((name) => name.toLowerCase() === "authorization")) {
      prepared.headers.Authorization = `Bearer ${token}`;
      prepared.secretHeaders.authorization = true;
    }
  }
  return prepared;
}

interface Fetched {
  outcome: RemoteOutcome;
  /** The response text, when it's worth caching. */
  text?: string;
  status?: number;
}

async function fetchCall(
  ctx: ActionCtx,
  source: Doc<"remoteSources">,
  prepared: Prepared,
  call: RemoteCall,
): Promise<Fetched> {
  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": "Zelto-Remote/1",
    ...prepared.headers,
  };
  if (call.body !== undefined) headers["Content-Type"] = "application/json";
  const response = await safeFetch(
    ctx,
    callUrl(source.url, call.path),
    { method: call.method, headers, ...(call.body === undefined ? {} : { body: call.body }) },
    { timeoutMs: source.timeoutMs },
  );
  if (response.status >= 400) {
    return {
      outcome: {
        ok: false,
        code: "REMOTE_HTTP_ERROR",
        message: `The source answered HTTP ${response.status}`,
      },
      text: response.text,
      status: response.status,
    };
  }
  let json: unknown;
  try {
    json = JSON.parse(response.text);
  } catch {
    return {
      outcome: { ok: false, code: "REMOTE_INVALID_JSON", message: "The source didn't answer JSON" },
      text: response.text,
      status: response.status,
    };
  }
  return {
    outcome: interpretResponse(source.kind, json, call.resultPath),
    text: response.text,
    status: response.status,
  };
}

/**
 * Makes `calls` (deduplicated) for an environment's sources, through the cache and the rate
 * limits, and returns each one's outcome by `callKey`. Never throws for a source's failure: a
 * failed call is an outcome.
 */
export async function resolveCalls(
  ctx: ActionCtx,
  environmentId: Id<"environments">,
  calls: readonly RemoteCall[],
  origin: string,
  /** `fresh`: skip cached responses (a test request, a "Refresh"); fresh ones are still cached. */
  options: { fresh?: boolean } = {},
): Promise<Record<string, RemoteOutcome>> {
  const unique = new Map(calls.map((call) => [callKey(call), call]));
  const results: Record<string, RemoteOutcome> = {};
  if (unique.size === 0) return results;
  const sources: Doc<"remoteSources">[] = await ctx.runQuery(internal.remoteSources.forFetch, {
    environmentId,
    sourceIds: [...new Set([...unique.values()].map((call) => call.sourceId))],
  });
  const sourceById = new Map(sources.map((source) => [source.sourceId, source]));
  const entries = await Promise.all(
    [...unique].map(async ([key, call]) => ({ key, call, hash: await sha256Hex(key) })),
  );
  const lookups = entries.flatMap(({ call, hash }) => {
    const source = sourceById.get(call.sourceId);
    return source && source.cacheTtlSeconds > 0 && !options.fresh
      ? [{ sourceRowId: source._id, key: hash }]
      : [];
  });
  const cachedRows: Doc<"remoteCache">[] =
    lookups.length > 0 ? await ctx.runQuery(internal.remoteSources.cacheGet, { lookups }) : [];
  const cached = new Map(cachedRows.map((row) => [`${row.sourceRowId}:${row.key}`, row]));
  const logs: DebugLog[] = [];
  const puts: { sourceRowId: Id<"remoteSources">; key: string; body: string; ttl: number }[] = [];
  const now = Date.now();

  const fromCache = (source: Doc<"remoteSources">, call: RemoteCall, row: Doc<"remoteCache">) => {
    try {
      const outcome = interpretResponse(source.kind, JSON.parse(row.body), call.resultPath);
      return outcome.ok
        ? { ...outcome, cache: row.expiresAt > now ? ("hit" as const) : ("stale" as const) }
        : outcome;
    } catch {
      return undefined;
    }
  };
  const log = (
    source: Doc<"remoteSources">,
    call: RemoteCall,
    prepared: Prepared | undefined,
    entry: Pick<DebugLog, "outcome" | "durationMs"> &
      Partial<Pick<DebugLog, "status" | "responseBody" | "error">>,
  ) => {
    if (!source.debug) return;
    logs.push({
      sourceRowId: source._id,
      origin,
      method: call.method,
      url: redact(callUrl(source.url, call.path), prepared),
      requestHeaders: Object.entries(prepared?.headers ?? {}).map(([name, value]) => ({
        name,
        value: prepared?.secretHeaders[name.toLowerCase()] ? "[redacted]" : value,
      })),
      ...(call.body === undefined
        ? {}
        : { requestBody: redact(call.body, prepared).slice(0, LOG_CHARS) }),
      ...entry,
      ...(entry.responseBody === undefined
        ? {}
        : { responseBody: redact(entry.responseBody, prepared).slice(0, LOG_CHARS) }),
    });
  };

  // Fresh cache hits first; the rest need the network.
  const misses = new Map<string, { key: string; call: RemoteCall; hash: string }[]>();
  for (const entry of entries) {
    const source = sourceById.get(entry.call.sourceId);
    if (!source) {
      results[entry.key] = {
        ok: false,
        code: "REMOTE_SOURCE_MISSING",
        message: `Remote source ${entry.call.sourceId} doesn't exist in this environment`,
      };
      continue;
    }
    const row = cached.get(`${source._id}:${entry.hash}`);
    const hit = row && row.expiresAt > now ? fromCache(source, entry.call, row) : undefined;
    if (hit) {
      results[entry.key] = hit;
      log(source, entry.call, undefined, { outcome: "cached", durationMs: 0 });
      continue;
    }
    misses.set(source.sourceId, [...(misses.get(source.sourceId) ?? []), entry]);
  }

  const staleOr = (
    source: Doc<"remoteSources">,
    entry: { call: RemoteCall; hash: string },
    failure: RemoteOutcome,
  ): RemoteOutcome => {
    const row = cached.get(`${source._id}:${entry.hash}`);
    if (row && now - row.expiresAt <= source.staleIfErrorSeconds * 1000) {
      return fromCache(source, entry.call, row) ?? failure;
    }
    return failure;
  };

  await Promise.all(
    [...misses].map(async ([sourceId, pending]) => {
      const source = sourceById.get(sourceId);
      if (!source) return;
      if (source.rateLimitPerMinute > 0) {
        const status = await rateLimiter.limit(ctx, "remoteSource", {
          key: source._id,
          count: Math.min(pending.length, source.rateLimitPerMinute),
          config: {
            kind: "token bucket",
            rate: source.rateLimitPerMinute,
            period: MINUTE,
            capacity: source.rateLimitPerMinute,
          },
        });
        if (!status.ok) {
          const failure: RemoteOutcome = {
            ok: false,
            code: "REMOTE_RATE_LIMITED",
            message: `${source.name} is over its limit of ${source.rateLimitPerMinute} requests per minute`,
          };
          for (const entry of pending) {
            const outcome = staleOr(source, entry, failure);
            results[entry.key] = outcome;
            log(source, entry.call, undefined, {
              outcome: outcome.ok ? "stale" : "rateLimited",
              durationMs: 0,
            });
          }
          return;
        }
      }
      let prepared: Prepared;
      try {
        prepared = await prepare(ctx, source);
      } catch (error) {
        const failure: RemoteOutcome =
          error instanceof RemoteFetchError
            ? { ok: false, code: error.code, message: error.message }
            : { ok: false, code: "REMOTE_ERROR", message: String(error) };
        for (const entry of pending) results[entry.key] = staleOr(source, entry, failure);
        return;
      }
      for (let start = 0; start < pending.length; start += CONCURRENCY) {
        await Promise.all(
          pending.slice(start, start + CONCURRENCY).map(async (entry) => {
            const started = Date.now();
            let fetched: Fetched;
            try {
              fetched = await fetchCall(ctx, source, prepared, entry.call);
            } catch (error) {
              fetched = {
                outcome:
                  error instanceof RemoteFetchError
                    ? { ok: false, code: error.code, message: error.message }
                    : { ok: false, code: "REMOTE_ERROR", message: String(error) },
              };
            }
            const durationMs = Date.now() - started;
            if (fetched.outcome.ok) {
              results[entry.key] = fetched.outcome;
              if (
                source.cacheTtlSeconds > 0 &&
                fetched.text !== undefined &&
                fetched.text.length <= MAX_CACHED_CHARS
              ) {
                puts.push({
                  sourceRowId: source._id,
                  key: entry.hash,
                  body: fetched.text,
                  ttl: source.cacheTtlSeconds,
                });
              }
            } else {
              results[entry.key] = staleOr(source, entry, fetched.outcome);
            }
            const outcome = results[entry.key];
            log(source, entry.call, prepared, {
              outcome: fetched.outcome.ok ? "ok" : outcome?.ok ? "stale" : "error",
              durationMs,
              ...(fetched.status === undefined ? {} : { status: fetched.status }),
              ...(fetched.text === undefined ? {} : { responseBody: fetched.text }),
              ...(fetched.outcome.ok ? {} : { error: fetched.outcome.message }),
            });
          }),
        );
      }
    }),
  );

  if (puts.length > 0 || logs.length > 0) {
    await ctx.runMutation(internal.remoteSources.record, { puts, logs });
  }
  return results;
}

/** Results as JSON text for a query's arguments, with the largest replaced if they're too big. */
export function resultsText(results: Record<string, RemoteOutcome>): string {
  let text = JSON.stringify(results);
  if (text.length <= MAX_RESULTS_CHARS) return text;
  const sized = Object.entries(results)
    .map(([key, outcome]) => [key, JSON.stringify(outcome).length] as const)
    .sort((a, b) => b[1] - a[1]);
  const trimmed = { ...results };
  let length = text.length;
  for (const [key, size] of sized) {
    if (length <= MAX_RESULTS_CHARS) break;
    trimmed[key] = {
      ok: false,
      code: "REMOTE_TOO_LARGE",
      message: "The remote data of this request is too large",
    };
    length -= size;
  }
  text = JSON.stringify(trimmed);
  return text;
}

/**
 * Runs a Content API query until its remote data is in (docs/REMOTE-CONTENT.md, "How remote
 * fields resolve"): the first run records the calls its remote fields need, this action makes
 * them, and the query runs again with their results (each run reads one consistent snapshot).
 * A third run covers content that changed in between; whatever is still missing then resolves
 * to null with an error. `publicRequest` is the request when it came without a token: its
 * semantic lookups have a limit of their own (lib/rateLimits.ts).
 */
export async function withRemoteData<T extends { status: number; remote?: RemoteNeeds | null }>(
  ctx: ActionCtx,
  origin: string,
  run: (remoteResults: string | undefined) => Promise<T>,
  publicRequest?: Request,
): Promise<T> {
  let result = await run(undefined);
  const results: Record<string, RemoteOutcome> = {};
  let lookups = 0;
  for (let round = 0; round < 2; round++) {
    const needs = result.remote;
    if (!needs || needs.calls.length === 0) break;
    // Semantic lookups (`_similar`, `related`) are vector searches, not fetches (lib/semantic.ts).
    const similar = needs.calls.filter(isSimilarCall);
    const fetches = needs.calls.filter((call) => !isSimilarCall(call));
    Object.assign(
      results,
      await resolveCalls(ctx, needs.environmentId, fetches, origin),
      await resolveSimilarCalls(ctx, needs.environmentId, similar, {
        before: lookups,
        publicRequest,
      }),
    );
    lookups += similar.length;
    result = await run(resultsText(results));
  }
  return result;
}
