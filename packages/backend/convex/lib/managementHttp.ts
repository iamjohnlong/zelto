import { schemaOpV } from "@zelto/core";
import type { HttpRouter } from "convex/server";
import { ConvexError, v } from "convex/values";
import { getOperationAST, parse } from "graphql";
import { internal } from "../_generated/api";
import { type ActionCtx, httpAction } from "../_generated/server";
import {
  executeManagement,
  MAX_ROOT_FIELDS,
  managementSdl,
  rootFieldCount,
} from "./managementGraphql";
import { limitManagement, managementLimited, maxRequestBytes } from "./rateLimits";
import { type ApiRefusal, tokenIpGuarded } from "./tokenIp";
import { bodyOf, handler, type Run } from "./transferHttp";

/**
 * The management API's token and changeset endpoints (REST, convex/managementApi.ts) and the
 * GraphQL Management API over the same functions (lib/managementGraphql.ts); see
 * docs/MANAGEMENT-API.md. Every call sends an API token as `Authorization: Bearer <token>`.
 */

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Max-Age": "86400",
};

const graphqlJson = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });

const graphqlError = (status: number, code: string, message: string) =>
  graphqlJson(status, { errors: [{ message, extensions: { code } }] });

const graphqlRefusal: ApiRefusal = (code, message) => ({
  errors: [{ message, extensions: { code } }],
});

/** `/management/graphql`: POST `{ query, variables?, operationName? }`, or GET for queries. */
async function handleGraphql(ctx: ActionCtx, request: Request): Promise<Response> {
  const authorization = request.headers.get("Authorization") ?? "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  if (!token) {
    return graphqlError(
      401,
      "UNAUTHENTICATED",
      "Send an API token as `Authorization: Bearer <token>`",
    );
  }
  const maxBytes = maxRequestBytes();
  const tooLarge = () =>
    graphqlError(413, "REQUEST_TOO_LARGE", `A request can be at most ${maxBytes} bytes`);
  let query: unknown;
  let variables: unknown;
  let operationName: unknown;
  if (request.method === "GET") {
    if (maxBytes > 0 && request.url.length > maxBytes) return tooLarge();
    const params = new URL(request.url).searchParams;
    query = params.get("query");
    operationName = params.get("operationName") ?? undefined;
    const rawVariables = params.get("variables");
    try {
      variables = rawVariables ? JSON.parse(rawVariables) : undefined;
    } catch {
      return graphqlError(400, "BAD_REQUEST", "variables must be JSON");
    }
  } else {
    const text = await request.text();
    if (maxBytes > 0 && new TextEncoder().encode(text).byteLength > maxBytes) return tooLarge();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return graphqlError(400, "BAD_REQUEST", "The body must be JSON");
    }
    if (typeof body !== "object" || body === null) {
      return graphqlError(400, "BAD_REQUEST", "The body must be an object");
    }
    query = "query" in body ? body.query : undefined;
    variables = "variables" in body ? body.variables : undefined;
    operationName = "operationName" in body ? body.operationName : undefined;
  }
  if (typeof query !== "string" || !query.trim()) {
    return graphqlError(400, "BAD_REQUEST", "Send a GraphQL query");
  }
  if (variables != null && (typeof variables !== "object" || Array.isArray(variables))) {
    return graphqlError(400, "BAD_REQUEST", "variables must be an object");
  }
  const name = typeof operationName === "string" && operationName ? operationName : undefined;
  let rootFields = 1;
  try {
    const document = parse(query);
    const operation = getOperationAST(document, name);
    if (request.method === "GET" && operation?.operation === "mutation") {
      return graphqlError(405, "METHOD_NOT_ALLOWED", "Send mutations as POST requests");
    }
    if (operation) rootFields = rootFieldCount(document, operation);
  } catch {
    // A document that doesn't parse: execution reports the syntax error.
  }
  if (rootFields > MAX_ROOT_FIELDS) {
    return graphqlError(
      400,
      "BAD_REQUEST",
      `A request runs at most ${MAX_ROOT_FIELDS} root fields; this one has ${rootFields}`,
    );
  }
  // An invalid token is refused before anything runs, introspection included.
  try {
    await ctx.runQuery(internal.managementApi.viewer, { token });
  } catch (error) {
    if (error instanceof ConvexError && typeof error.data === "object" && error.data !== null) {
      const data: Record<string, unknown> = error.data;
      const code = String(data.code);
      return graphqlError(code === "UNAUTHENTICATED" ? 401 : 404, code, String(data.message));
    }
    throw error;
  }
  // Each root field is a call of its own; the request already counted as the first.
  if (rootFields > 1) {
    const limited = await limitManagement(ctx, request, rootFields - 1, graphqlRefusal);
    if (limited) return limited;
  }
  const result = await executeManagement(ctx, token, {
    query,
    variables: variables == null ? undefined : { ...variables },
    operationName: name,
  });
  return graphqlJson(result.data == null && result.errors ? 400 : 200, result);
}

export function registerManagementRoutes(http: HttpRouter): void {
  const route = (method: "GET" | "POST", path: string, run: Run) =>
    http.route({ path: `/management/v1/${path}`, method, handler: handler(run) });

  route("GET", "viewer", (ctx, token) => ctx.runQuery(internal.managementApi.viewer, { token }));

  route("GET", "tokens", (ctx, token) => ctx.runQuery(internal.managementApi.tokens, { token }));
  route("POST", "tokens", async (ctx, token, request) => {
    const body = await bodyOf(
      request,
      v.object({
        name: v.string(),
        permissions: v.array(v.string()),
        stages: v.array(v.string()),
        expiresAt: v.optional(v.string()),
        role: v.optional(v.string()),
        ipAllowlist: v.optional(v.array(v.string())),
      }),
      "{ name, permissions, stages, expiresAt?, role?, ipAllowlist? }",
    );
    return await ctx.runMutation(internal.managementApi.createToken, { token, ...body });
  });
  route("POST", "tokens/revoke", async (ctx, token, request) => {
    const body = await bodyOf(request, v.object({ id: v.string() }), "{ id }");
    return await ctx.runMutation(internal.managementApi.revokeToken, { token, id: body.id });
  });
  route("POST", "tokens/ip-allowlist", async (ctx, token, request) => {
    const body = await bodyOf(
      request,
      v.object({ id: v.string(), ipAllowlist: v.array(v.string()) }),
      "{ id, ipAllowlist: [<address or CIDR range>] }",
    );
    return await ctx.runMutation(internal.managementApi.restrictToken, { token, ...body });
  });

  route("GET", "changesets", (ctx, token, request) => {
    const status = new URL(request.url).searchParams.get("status");
    return ctx.runQuery(internal.managementApi.changesets, {
      token,
      ...(status === "draft" || status === "applied" || status === "discarded" ? { status } : {}),
    });
  });
  route("POST", "changesets", async (ctx, token, request) => {
    const body = await bodyOf(
      request,
      v.object({ title: v.optional(v.string()), ops: v.array(schemaOpV) }),
      "{ title?, ops }",
    );
    return await ctx.runMutation(internal.managementApi.propose, {
      token,
      title: body.title ?? "Management API",
      ops: body.ops,
    });
  });
  route("POST", "changesets/apply", async (ctx, token, request) => {
    const body = await bodyOf(
      request,
      v.object({ id: v.string(), confirmDestructive: v.optional(v.boolean()) }),
      "{ id, confirmDestructive? }",
    );
    return await ctx.runMutation(internal.managementApi.apply, {
      token,
      id: body.id,
      confirmDestructive: body.confirmDestructive === true,
    });
  });
  route("POST", "changesets/discard", async (ctx, token, request) => {
    const body = await bodyOf(request, v.object({ id: v.string() }), "{ id }");
    return await ctx.runMutation(internal.managementApi.discard, { token, id: body.id });
  });

  const graphqlHandler = httpAction(
    tokenIpGuarded(managementLimited(handleGraphql, graphqlRefusal), graphqlRefusal),
  );
  for (const method of ["GET", "POST"] as const) {
    http.route({ path: "/management/graphql", method, handler: graphqlHandler });
  }
  // The SDL is the same for every project, so it needs no token.
  http.route({
    path: "/management/graphql/schema.graphql",
    method: "GET",
    handler: httpAction(
      async () =>
        new Response(managementSdl(), {
          status: 200,
          headers: { ...CORS_HEADERS, "Content-Type": "text/plain; charset=utf-8" },
        }),
    ),
  });
  for (const path of ["/management/graphql", "/management/graphql/schema.graphql"]) {
    http.route({
      path,
      method: "OPTIONS",
      handler: httpAction(async () => new Response(null, { status: 204, headers: CORS_HEADERS })),
    });
  }
}
