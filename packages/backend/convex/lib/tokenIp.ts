import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { hashToken, isTokenShaped } from "./apiTokens";
import { EDGE_CACHE_HEADER } from "./delivery";

/**
 * IP allowlists of API tokens (SEC-05, docs/SECURITY.md). Every HTTP entry point that takes a
 * token wraps its handler in `tokenIpGuarded`: a request whose token has an allowlist must come
 * from an address on it, else it is refused with 403 `IP_NOT_ALLOWED` before anything runs.
 *
 * The client's address is, in this order:
 * - `X-Zelto-Client-IP`, when the request also carries `X-Zelto-Proxy-Secret` equal to
 *   `ZELTO_PROXY_SECRET`: the edge Worker (packages/edge, its `PROXY_SECRET`) forwards each
 *   client's address this way, and nobody without the secret can.
 * - `ZELTO_CLIENT_IP_HEADER` set (e.g. `CF-Connecting-IP`, `X-Real-IP`): that header's value.
 *   Only for a deployment every request reaches through a proxy that overwrites the header;
 *   anyone who can reach the deployment directly can send their own.
 * - `ZELTO_TRUSTED_PROXY_HOPS` = n: the n-th `X-Forwarded-For` entry from the right, the one
 *   the outermost of n trusted proxies appended (earlier entries are the client's to invent).
 * - Otherwise the address Convex reports for the request (`ctx.meta.getRequestMetadata()`): the
 *   client on Convex Cloud; on a self-hosted backend the first `X-Forwarded-For` entry or the
 *   socket peer, so set one of the two variables above behind a proxy.
 */

/**
 * Why a public Convex query refuses `token`, or null when it doesn't: queries can't see the
 * client's address, so a token with an allowlist works over the HTTP API only.
 */
export const liveRefusal = (token: Doc<"apiTokens">) =>
  token.ipAllowlist?.length
    ? {
        code: "IP_NOT_ALLOWED",
        message:
          "This token is limited to some IP addresses, which live queries can't check: use the HTTP API",
      }
    : null;

type Handler = (ctx: ActionCtx, request: Request) => Promise<Response>;

export async function clientIp(ctx: ActionCtx, request: Request): Promise<string | null> {
  const proxySecret = process.env.ZELTO_PROXY_SECRET;
  const vouched = request.headers.get("X-Zelto-Proxy-Secret");
  // Compared as hashes, so the time the comparison takes says nothing about the secret.
  if (proxySecret && vouched && (await hashToken(vouched)) === (await hashToken(proxySecret))) {
    return request.headers.get("X-Zelto-Client-IP")?.trim() || null;
  }
  const header = process.env.ZELTO_CLIENT_IP_HEADER?.trim();
  if (header) return request.headers.get(header)?.split(",")[0]?.trim() || null;
  const hops = Number(process.env.ZELTO_TRUSTED_PROXY_HOPS ?? 0);
  if (Number.isInteger(hops) && hops > 0) {
    const chain = (request.headers.get("X-Forwarded-For") ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    return chain.at(-hops) ?? null;
  }
  return (await ctx.meta.getRequestMetadata()).ip;
}

/** The refusal in the API's own error shape: `{ error }` for REST and management, else per API. */
export type ApiRefusal = (code: string, message: string) => unknown;

const restRefusal: ApiRefusal = (code, message) => ({ error: { code, message } });

/**
 * `handler`, run only when the request's API token (if any) may be used from the client's
 * address. Responses to restricted tokens lose `Zelto-Edge-Cache`, so the edge Worker never
 * stores them and answers them to other addresses.
 */
export function tokenIpGuarded(handler: Handler, refusal: ApiRefusal = restRefusal): Handler {
  return async (ctx, request) => {
    const authorization = request.headers.get("Authorization") ?? "";
    const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
    if (!isTokenShaped(token)) return await handler(ctx, request);
    const ip = await clientIp(ctx, request);
    const access = await ctx.runQuery(internal.apiTokens.ipAccess, { token, ip });
    if (access === "denied") {
      return new Response(
        JSON.stringify(
          refusal("IP_NOT_ALLOWED", `This token can't be used from ${ip ?? "an unknown address"}`),
        ),
        {
          status: 403,
          headers: { "Access-Control-Allow-Origin": "*", "Content-Type": "application/json" },
        },
      );
    }
    const response = await handler(ctx, request);
    if (access === "restricted" && response.headers.has(EDGE_CACHE_HEADER)) {
      const headers = new Headers(response.headers);
      headers.delete(EDGE_CACHE_HEADER);
      return new Response(response.body, { status: response.status, headers });
    }
    return response;
  };
}
