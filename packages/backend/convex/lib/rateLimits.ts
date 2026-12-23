import { HOUR, MINUTE, RateLimiter } from "@convex-dev/rate-limiter";
import { components, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx, MutationCtx } from "../_generated/server";
import { type ApiRefusal, clientIp } from "./tokenIp";
import type { ApiKind } from "./usageSchema";

/**
 * Limits of the Content API (GraphQL, REST and MCP), read from the deployment's environment
 * variables on every request so a change applies without a deploy:
 * - `ZELTO_RATE_LIMIT_TOKEN`: requests per minute per API token (default 600);
 * - `ZELTO_RATE_LIMIT_PUBLIC`: requests per minute per client IP without a (valid) token
 *   (default 120); also each of `/email/*`, `/oauth/token` and `/oauth/revoke` per IP;
 * - `ZELTO_RATE_LIMIT_PUBLIC_SEMANTIC`: semantic lookups (`_similar`, `related`) per minute per
 *   client IP without a token (default 60), and ten times that per environment;
 * - `ZELTO_RATE_LIMIT_ASSETS`: asset file requests (`/assets/*`) per minute per IP (default 600);
 * - `ZELTO_MAX_REQUEST_BYTES`: the largest GraphQL request, body or query string (default 100 KB);
 * - `ZELTO_GRAPHQL_MAX_DEPTH`: how deeply a GraphQL query may nest fields (default 10);
 * - `ZELTO_RATE_LIMIT_MANAGEMENT`: Management API requests per minute per API token (default
 *   600), a bucket of its own so CLI runs and content reads don't starve each other.
 * A rate of 0 turns that limit off. Each limit is a token bucket: up to a minute's worth of
 * requests at once, refilled evenly.
 */

const rateLimiter = new RateLimiter(components.rateLimiter);

export function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

export const maxRequestBytes = () => envNumber("ZELTO_MAX_REQUEST_BYTES", 100_000);
export const maxQueryDepth = () => envNumber("ZELTO_GRAPHQL_MAX_DEPTH", 10);

/** A metered Content API request: its kind and, without a token, the project it reads. */
export interface MeteredRequest {
  kind: ApiKind;
  project?: string | undefined;
  /** How many requests it stands for (an MCP batch's messages); 1 when absent. */
  count?: number | undefined;
}

/**
 * Counts one Content API request against its token's limit, or its client IP's when it has no
 * token. Returns how long to wait when the limit is used up, else null. The token is checked
 * first (convex/usage.ts `admitRequest`): a known token is keyed by its id; an unknown or
 * invalid one is charged to the client's address (`bad-token:<ip>`, at the public rate), so
 * made-up bearer strings can't open fresh buckets. With `metered`, the same mutation also adds
 * the request to the usage dashboard's counters, so metering costs no extra transaction.
 * `scim`: the token is a SCIM token.
 */
export async function limitContentRequest(
  ctx: ActionCtx,
  request: Request,
  token: string,
  metered?: MeteredRequest,
  scim = false,
): Promise<{ retryAfterMs: number } | null> {
  return await ctx.runMutation(internal.usage.admitRequest, {
    ...(metered ? { kind: metered.kind } : {}),
    ...(metered?.count === undefined ? {} : { count: metered.count }),
    bucket: "contentApiToken",
    perMinute: envNumber("ZELTO_RATE_LIMIT_TOKEN", 600),
    publicPerMinute: publicPerMinute(),
    ip: (await clientIp(ctx, request)) ?? "unknown",
    ...(token ? { token } : metered?.project ? { project: metered.project } : {}),
    ...(scim ? { scim } : {}),
  });
}

/** Requests per minute per client IP without a (valid) token. */
export const publicPerMinute = () => envNumber("ZELTO_RATE_LIMIT_PUBLIC", 120);

/**
 * Takes one request from the client IP's `name` bucket at the public rate (`/email/*`,
 * `/oauth/*`, the asset routes). Returns a 429 response when it's used up, else null.
 */
export async function limitIp(
  ctx: ActionCtx,
  request: Request,
  name: string,
  perMinute = publicPerMinute(),
): Promise<Response | null> {
  if (perMinute === 0) return null;
  const ip = (await clientIp(ctx, request)) ?? "unknown";
  const limited = await limitBucket(ctx, "contentApiPublic", `${name}:${ip}`, perMinute);
  return limited ? tooMany(limited.retryAfterMs) : null;
}

/** A plain-text 429 with `Retry-After`. */
export function tooMany(retryAfterMs: number): Response {
  const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  return new Response(`Too many requests: try again in ${seconds} seconds`, {
    status: 429,
    headers: { "Retry-After": String(seconds), "Content-Type": "text/plain; charset=utf-8" },
  });
}

/**
 * Counts `count` semantic lookups (`_similar`, `related`) of a request without a token against
 * its client IP's limit, and against the environment's: ten times that, from all addresses
 * together. Each lookup may embed text on the project's AI budget (docs/SEMANTIC-SEARCH.md).
 */
export async function limitPublicLookups(
  ctx: ActionCtx,
  request: Request,
  environmentId: Id<"environments">,
  count: number,
): Promise<{ retryAfterMs: number } | null> {
  const perMinute = envNumber("ZELTO_RATE_LIMIT_PUBLIC_SEMANTIC", 60);
  if (perMinute === 0) return null;
  const ip = (await clientIp(ctx, request)) ?? "unknown";
  const take = (key: string, rate: number) =>
    limitBucket(ctx, "contentApiPublic", `semantic:${key}`, rate, count);
  return (await take(ip, perMinute)) ?? (await take(environmentId, perMinute * 10));
}

/** Takes `count` requests from a limiter bucket; from an action or inside a mutation. */
export async function limitBucket(
  ctx: ActionCtx | MutationCtx,
  bucket: "contentApiToken" | "contentApiPublic" | "managementApi",
  key: string,
  perMinute: number,
  count = 1,
): Promise<{ retryAfterMs: number } | null> {
  // The limiter throws on more than a bucket ever holds.
  if (count > perMinute) return { retryAfterMs: MINUTE };
  const status = await rateLimiter.limit(ctx, bucket, {
    key,
    count,
    config: { kind: "token bucket", rate: perMinute, period: MINUTE, capacity: perMinute },
  });
  return status.ok ? null : { retryAfterMs: status.retryAfter };
}

/** Confirmation emails a person may ask for per hour, whatever the addresses. */
export const CONFIRMATIONS_PER_HOUR = 5;

/** Counts one confirmation email against the person's limit; null when it may be sent. */
export async function limitConfirmationEmail(
  ctx: MutationCtx,
  userId: string,
): Promise<{ retryAfterMs: number } | null> {
  const status = await rateLimiter.limit(ctx, "confirmationEmail", {
    key: userId,
    config: {
      kind: "token bucket",
      rate: CONFIRMATIONS_PER_HOUR,
      period: HOUR,
      capacity: CONFIRMATIONS_PER_HOUR,
    },
  });
  return status.ok ? null : { retryAfterMs: status.retryAfter };
}

type Handler = (ctx: ActionCtx, request: Request) => Promise<Response>;

/**
 * A Management API route (`/management/*`, docs/MANAGEMENT-API.md) behind its per-token limit:
 * 429 with `Retry-After` once the token's bucket is empty. The same mutation counts the request
 * on the usage dashboard (kind `management`) and refreshes the token's `lastUsedAt`.
 */
export function managementLimited(
  handler: Handler,
  refusal: ApiRefusal = (code, message) => ({ error: { code, message } }),
): Handler {
  return async (ctx, request) => {
    return (await limitManagement(ctx, request, 1, refusal)) ?? (await handler(ctx, request));
  };
}

/**
 * Counts `count` Management API calls of the request's token (a GraphQL request makes one per
 * root field); the 429 to answer with once its limit is used up, else null.
 */
export async function limitManagement(
  ctx: ActionCtx,
  request: Request,
  count: number,
  refusal: ApiRefusal,
): Promise<Response | null> {
  const authorization = request.headers.get("Authorization") ?? "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  if (!token) return null;
  const limited = await ctx.runMutation(internal.usage.admitRequest, {
    kind: "management",
    bucket: "managementApi",
    perMinute: envNumber("ZELTO_RATE_LIMIT_MANAGEMENT", 600),
    publicPerMinute: publicPerMinute(),
    ip: (await clientIp(ctx, request)) ?? "unknown",
    token,
    touch: true,
    count,
  });
  if (!limited) return null;
  const seconds = Math.max(1, Math.ceil(limited.retryAfterMs / 1000));
  return new Response(
    JSON.stringify(refusal("RATE_LIMITED", `Too many requests: try again in ${seconds} seconds`)),
    {
      status: 429,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Expose-Headers": "Retry-After",
        "Content-Type": "application/json",
        "Retry-After": String(seconds),
      },
    },
  );
}
