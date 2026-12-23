import { schemaOpV } from "@zelto/core";
import { httpRouter } from "convex/server";
import { v } from "convex/values";
import { validate } from "convex-helpers/validators";
import { getOperationAST, parse } from "graphql";
import { internal } from "./_generated/api";
import { type ActionCtx, httpAction } from "./_generated/server";
import { registerAssetRoutes } from "./lib/assetsHttp";
import { registerConfigRoutes } from "./lib/configHttp";
import { deliveryResponse } from "./lib/delivery";
import { registerEmailRoutes } from "./lib/emailHttp";
import { registerEnvironmentRoutes } from "./lib/environmentsHttp";
import { searchProxy } from "./lib/externalSearchHttp";
import { registerHealthRoutes } from "./lib/healthHttp";
import { instrumented } from "./lib/httpObservability";
import { registerManagementRoutes } from "./lib/managementHttp";
import { handleMcp, MAX_BATCH_MESSAGES } from "./lib/mcp";
import { bearerChallenge } from "./lib/oauth";
import { MCP_CORS_HEADERS, mcpUnauthorized, registerOAuthRoutes } from "./lib/oauthHttp";
import { HASH_PATTERN, sha256Hex } from "./lib/persistedQueries";
import type { PublicTarget } from "./lib/publicAccess";
import { limitContentRequest, managementLimited, maxRequestBytes } from "./lib/rateLimits";
import { withRemoteData } from "./lib/remoteResolve";
import { registerScimRoutes } from "./lib/scimHttp";
import { registerSsoRoutes } from "./lib/ssoHttp";
import { sourceMapRequestOf } from "./lib/stega";
import { tokenIpGuarded } from "./lib/tokenIp";
import { registerTransferRoutes } from "./lib/transferHttp";
import { registerTranslationRoutes } from "./lib/translationsHttp";
import { registerWebhookListenerRoutes } from "./lib/webhookListenersHttp";

const http = httpRouter();

/** The Content API is read with tokens, never cookies, so any origin may call it. */
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Authorization, Content-Type, X-Zelto-Project, X-Zelto-Environment, X-Zelto-Stega, X-Zelto-Source-Map, Zelto-Locales",
  // Also what the Studio's playground shows of a response's caching (docs/CACHING.md).
  "Access-Control-Expose-Headers":
    "Retry-After, ETag, Surrogate-Key, Cache-Tag, Zelto-Edge-Cache, X-Zelto-Cache, Age, Vary",
  "Access-Control-Max-Age": "86400",
};

const json = (status: number, body: string) =>
  new Response(body, {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });

const graphqlError = (status: number, code: string, message: string) =>
  json(status, JSON.stringify({ errors: [{ message, extensions: { code } }] }));

const badRequest = (message: string) => graphqlError(400, "BAD_REQUEST", message);

/** 429 with `Retry-After`; `body` is the API's own error shape for code RATE_LIMITED. */
function rateLimited(retryAfterMs: number, body: (message: string) => unknown) {
  const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
  const message = `Too many requests: try again in ${seconds} seconds`;
  return new Response(JSON.stringify(body(message)), {
    status: 429,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json",
      "Retry-After": String(seconds),
    },
  });
}

/**
 * The project (and environment) a request without a token reads: `?project=<slug>` and
 * `&environment=<apiId>`, or the `X-Zelto-Project` / `X-Zelto-Environment` headers.
 */
function publicTarget(request: Request): PublicTarget | undefined {
  const params = new URL(request.url).searchParams;
  const project = params.get("project") ?? request.headers.get("X-Zelto-Project");
  if (!project) return undefined;
  const environment = params.get("environment") ?? request.headers.get("X-Zelto-Environment");
  return environment ? { project, environment } : { project };
}

/** Whether the request's operation is a mutation; a document that doesn't parse runs as a query, which reports the syntax error. */
function isMutation(query: string, operationName: string | undefined): boolean {
  try {
    return getOperationAST(parse(query), operationName)?.operation === "mutation";
  } catch {
    return false;
  }
}

/**
 * The persisted query a request names: `id`, or Apollo's `extensions.persistedQuery.sha256Hash`
 * (`extensions` is JSON text in a GET's URL, an object in a POST's body), lowercased.
 */
function persistedHash(id: unknown, extensions: unknown): string | undefined {
  if (typeof id === "string" && id) return id.toLowerCase();
  let parsed = extensions;
  if (typeof extensions === "string") {
    try {
      parsed = JSON.parse(extensions);
    } catch {
      return undefined;
    }
  }
  if (typeof parsed !== "object" || parsed === null || !("persistedQuery" in parsed)) {
    return undefined;
  }
  const persisted = parsed.persistedQuery;
  return typeof persisted === "object" &&
    persisted !== null &&
    "sha256Hash" in persisted &&
    typeof persisted.sha256Hash === "string"
    ? persisted.sha256Hash.toLowerCase()
    : undefined;
}

/**
 * GraphQL Content API. `Authorization: Bearer <token>` picks the project and environment.
 * POST takes `{query, variables, operationName}`; GET takes the same as URL parameters.
 */
const handleGraphql = async (ctx: ActionCtx, request: Request): Promise<Response> => {
  const token = bearerToken(request);
  const target = token ? undefined : publicTarget(request);
  if (!token && !target) {
    return graphqlError(
      401,
      "UNAUTHENTICATED",
      "Send an API token as `Authorization: Bearer <token>`",
    );
  }
  // Usage dashboard (convex/usage.ts): counted in the rate limiter's mutation.
  const limited = await limitContentRequest(ctx, request, token, {
    kind: "graphql",
    project: target?.project,
  });
  if (limited) {
    return rateLimited(limited.retryAfterMs, (message) => ({
      errors: [{ message, extensions: { code: "RATE_LIMITED" } }],
    }));
  }
  const maxBytes = maxRequestBytes();
  const tooLarge = () =>
    graphqlError(413, "REQUEST_TOO_LARGE", `A request can be at most ${maxBytes} bytes`);

  let query: unknown;
  let variables: unknown;
  let operationName: unknown;
  // Persisted queries: `id`, or Apollo's `extensions.persistedQuery.sha256Hash`.
  let persistedId: unknown;
  let extensions: unknown;
  if (request.method === "GET") {
    if (maxBytes > 0 && request.url.length > maxBytes) return tooLarge();
    const params = new URL(request.url).searchParams;
    query = params.get("query");
    variables = params.get("variables") ?? undefined;
    operationName = params.get("operationName") ?? undefined;
    persistedId = params.get("id") ?? undefined;
    extensions = params.get("extensions") ?? undefined;
  } else {
    if (maxBytes > 0 && Number(request.headers.get("Content-Length") ?? 0) > maxBytes) {
      return tooLarge();
    }
    const text = await request.text();
    if (maxBytes > 0 && new TextEncoder().encode(text).byteLength > maxBytes) return tooLarge();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return badRequest("The body must be JSON");
    }
    if (typeof body !== "object" || body === null) return badRequest("The body must be an object");
    query = "query" in body ? body.query : undefined;
    variables =
      "variables" in body && body.variables != null ? JSON.stringify(body.variables) : undefined;
    operationName = "operationName" in body ? body.operationName : undefined;
    persistedId = "id" in body ? body.id : undefined;
    extensions = "extensions" in body ? body.extensions : undefined;
  }
  // Persisted queries (lib/persistedQueries.ts): the id names a registered query; sent along
  // with the query, it must be that query's SHA-256.
  const hash = persistedHash(persistedId, extensions);
  if (hash !== undefined) {
    if (!HASH_PATTERN.test(hash)) {
      return badRequest("A persisted query's id is its SHA-256, as 64 hex characters");
    }
    if (typeof query === "string" && query) {
      if ((await sha256Hex(query)) !== hash) {
        return graphqlError(
          400,
          "PERSISTED_QUERY_HASH_MISMATCH",
          "The query's SHA-256 doesn't match the id sent with it",
        );
      }
    } else {
      const found = await ctx.runQuery(
        internal.persistedQueries.lookup,
        token ? { token, hash } : { target, hash },
      );
      if (found.kind === "unauthenticated") {
        return graphqlError(401, "UNAUTHENTICATED", "Invalid or expired API token");
      }
      if (found.kind === "missing") {
        // Apollo's clients resend the full query on this message.
        return graphqlError(404, "PERSISTED_QUERY_NOT_FOUND", "PersistedQueryNotFound");
      }
      query = found.query;
    }
  }
  if (typeof query !== "string" || !query.trim()) return badRequest("Send a GraphQL query");

  const args = {
    query,
    ...(typeof variables === "string" ? { variables } : {}),
    ...(typeof operationName === "string" && operationName ? { operationName } : {}),
  };
  if (isMutation(query, args.operationName)) {
    if (request.method === "GET") return badRequest("Send mutations as POST requests");
    if (!token) {
      return graphqlError(
        401,
        "UNAUTHENTICATED",
        "Mutations need an API token: send it as `Authorization: Bearer <token>`",
      );
    }
    const result = await ctx.runMutation(internal.graphql.executeMutation, { token, ...args });
    return await deliveryResponse(request, result, CORS_HEADERS);
  }
  // `zelto-locales` (L10N-02): the locale chain of reads that don't pass `locales`.
  const locales = request.headers.get("Zelto-Locales") ?? undefined;
  // Remote fields (docs/REMOTE-CONTENT.md): the query runs again with the remote data it asked
  // for, fetched here (lib/remoteResolve.ts).
  if (target) {
    const result = await withRemoteData(
      ctx,
      "graphql",
      (remoteResults) =>
        ctx.runQuery(internal.graphql.executePublic, {
          target,
          ...args,
          ...(locales ? { locales } : {}),
          ...(remoteResults ? { remoteResults } : {}),
        }),
      request,
    );
    return await deliveryResponse(request, result, CORS_HEADERS);
  }

  const result = await withRemoteData(ctx, "graphql", (remoteResults) =>
    ctx.runQuery(internal.graphql.execute, {
      token,
      ...args,
      ...(locales ? { locales } : {}),
      ...(remoteResults ? { remoteResults } : {}),
      // Visual editing: content source maps for preview reads (lib/stega.ts).
      ...sourceMapRequestOf(request, extensions),
    }),
  );
  if (result.touchTokenId) {
    await ctx.runMutation(internal.apiTokens.touch, { tokenId: result.touchTokenId });
  }
  // Cache-Control, ETag/304 and surrogate keys (lib/delivery.ts, docs/CACHING.md).
  return await deliveryResponse(request, result, CORS_HEADERS);
};

// Request logs and spans (lib/httpObservability.ts, docs/OBSERVABILITY.md).
// IP allowlists of tokens (lib/tokenIp.ts) are checked before anything else runs.
const graphqlHandler = httpAction(
  instrumented(
    "graphql",
    tokenIpGuarded(handleGraphql, (code, message) => ({
      errors: [{ message, extensions: { code } }],
    })),
  ),
);

/** A route that takes an API token, behind its IP allowlist (lib/tokenIp.ts). */
const tokenAction = (handler: (ctx: ActionCtx, request: Request) => Promise<Response>) =>
  httpAction(tokenIpGuarded(handler));

/**
 * A management route: a token route that also takes the request from the per-token Management
 * API limit, counts it on the usage dashboard and refreshes `lastUsedAt` (lib/rateLimits.ts).
 */
const managementAction = (handler: (ctx: ActionCtx, request: Request) => Promise<Response>) =>
  tokenAction(managementLimited(handler));

const bearerToken = (request: Request) => {
  const authorization = request.headers.get("Authorization") ?? "";
  return authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
};

const unauthenticated = () =>
  json(
    401,
    JSON.stringify({
      error: {
        code: "UNAUTHENTICATED",
        message: "Send an API token as `Authorization: Bearer <token>`",
      },
    }),
  );

const REST_PREFIX = "/rest/v1/";
/** The REST path that names the environment, by apiId or alias: `/api/rest/v1/<env>/…`. */
const ENV_REST_PREFIX = "/api/rest/v1/";

/**
 * REST Content API: `/rest/v1/<collection>[/<id>[/publish|/unpublish|/versions[/<revision>]]]`
 * and `/rest/v1/openapi.json` in the token's environment, or the same under
 * `/api/rest/v1/<env>/` naming the environment (it must be the token's). See `rest.ts`.
 */
const handleRest = async (ctx: ActionCtx, request: Request): Promise<Response> => {
  const token = bearerToken(request);
  const restError = (status: number, code: string, message: string) =>
    json(status, JSON.stringify({ error: { code, message } }));
  const url = new URL(request.url);
  const named = url.pathname.startsWith(ENV_REST_PREFIX);
  const prefix = named ? ENV_REST_PREFIX : REST_PREFIX;
  const segments = url.pathname
    .slice(url.pathname.indexOf(prefix) + prefix.length)
    .split("/")
    .filter(Boolean)
    .map(decodeURIComponent);
  // The documented path's environment: an apiId or alias (lib/environments.ts resolves it).
  const environment = named ? segments.shift() : undefined;
  // Without a token, only reads of a project's public models.
  const publicRead = token || request.method !== "GET" ? undefined : publicTarget(request);
  const target = publicRead && environment ? { ...publicRead, environment } : publicRead;
  if (!token && !target) {
    return restError(
      401,
      "UNAUTHENTICATED",
      request.method === "GET"
        ? "Send an API token as `Authorization: Bearer <token>`"
        : "Writes need an API token: send it as `Authorization: Bearer <token>`",
    );
  }
  const limited = await limitContentRequest(ctx, request, token, {
    kind: "rest",
    project: target?.project,
  });
  if (limited) {
    return rateLimited(limited.retryAfterMs, (message) => ({
      error: { code: "RATE_LIMITED", message },
    }));
  }
  const caller = target ? { target } : { token };
  // Reads and writes on the documented path check the environment it names.
  const inEnvironment = environment ? { environment } : {};
  const [collection, id, action, revision, ...rest] = segments;
  if (!collection || rest.length > 0) return restError(404, "NOT_FOUND", "No such path");

  if (collection === "openapi.json" && segments.length === 1) {
    if (request.method !== "GET") return restError(405, "METHOD_NOT_ALLOWED", "Use GET");
    const result = await ctx.runQuery(internal.rest.openapi, {
      ...caller,
      ...inEnvironment,
      baseUrl: `${url.origin}${environment ? `${prefix}${encodeURIComponent(environment)}` : prefix.slice(0, -1)}`,
    });
    if (result.touchTokenId) {
      await ctx.runMutation(internal.apiTokens.touch, { tokenId: result.touchTokenId });
    }
    return json(result.status, result.body);
  }

  // The change feed (lib/changes.ts): tokens only, on the token's own path.
  if (collection === "changes" && segments.length === 1 && !environment) {
    if (request.method !== "GET") return restError(405, "METHOD_NOT_ALLOWED", "Use GET");
    if (!token) {
      return restError(
        401,
        "UNAUTHENTICATED",
        "Send an API token as `Authorization: Bearer <token>`",
      );
    }
    const since = url.searchParams.get("since");
    const limit = url.searchParams.get("limit");
    const result = await ctx.runQuery(internal.changes.read, {
      token,
      ...(since ? { since } : {}),
      ...(limit ? { limit: Number(limit) } : {}),
    });
    if (result.touchTokenId) {
      await ctx.runMutation(internal.apiTokens.touch, { tokenId: result.touchTokenId });
    }
    return await deliveryResponse(request, result, CORS_HEADERS);
  }

  // External search engine proxy (lib/externalSearchHttp.ts, docs/SEARCH.md).
  if (collection === "search" && segments.length === 1 && !environment) {
    if (request.method !== "GET") return restError(405, "METHOD_NOT_ALLOWED", "Use GET");
    const result = await searchProxy(ctx, url.searchParams, caller);
    return json(result.status, result.body);
  }

  // A singleton's actions come straight after it: `/siteSettings/publish`, `/siteSettings/versions`.
  const singletonAction =
    id === "publish" || id === "unpublish" || id === "transition" || id === "versions";
  const [pathAction, pathRevision] = singletonAction ? [id, action] : [action, revision];
  // Only versions take one more segment: `/<id>/versions/<revision>`.
  if (
    (singletonAction && revision !== undefined) ||
    (pathRevision !== undefined && pathAction !== "versions")
  ) {
    return restError(404, "NOT_FOUND", "No such path");
  }
  const path = {
    collection,
    ...(id !== undefined && !singletonAction ? { id } : {}),
    ...(pathAction !== undefined ? { action: pathAction } : {}),
    ...(pathRevision !== undefined ? { revision: pathRevision } : {}),
  };
  // `zelto-locales` (L10N-02): the locale chain of reads without a `locale` parameter.
  const locales = request.headers.get("Zelto-Locales") ?? undefined;
  // `project` and `environment` name a public reader's target; they aren't read options.
  const {
    project: _project,
    environment: _environment,
    ...params
  } = Object.fromEntries(url.searchParams);
  if (request.method === "GET") {
    // Remote fields and external records: fetched here, then the read runs again with them.
    const result = await withRemoteData(
      ctx,
      "rest",
      (remoteResults) =>
        ctx.runQuery(internal.rest.read, {
          ...caller,
          ...inEnvironment,
          ...(locales ? { locales } : {}),
          path,
          params,
          ...(remoteResults ? { remoteResults } : {}),
        }),
      token ? undefined : request,
    );
    if (result.touchTokenId) {
      await ctx.runMutation(internal.apiTokens.touch, { tokenId: result.touchTokenId });
    }
    return await deliveryResponse(request, result, CORS_HEADERS);
  }
  const body = await request.text();
  const result = await ctx.runMutation(internal.rest.write, {
    token,
    method: request.method,
    path,
    params,
    ...(body ? { body } : {}),
    ...inEnvironment,
  });
  return result.status === 204
    ? new Response(null, { status: 204, headers: CORS_HEADERS })
    : await deliveryResponse(request, result, CORS_HEADERS);
};

const restHandler = httpAction(instrumented("rest", tokenIpGuarded(handleRest)));

for (const prefix of [REST_PREFIX, ENV_REST_PREFIX]) {
  for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"] as const) {
    http.route({ pathPrefix: prefix, method, handler: restHandler });
  }
  http.route({
    pathPrefix: prefix,
    method: "OPTIONS",
    handler: httpAction(async () => new Response(null, { status: 204, headers: CORS_HEADERS })),
  });
}

// Apps (docs/APPS.md) call the Management API from the browser with their token: its
// responses already carry CORS headers, and this answers their preflights.
http.route({
  pathPrefix: "/management/v1/",
  method: "OPTIONS",
  handler: httpAction(async () => new Response(null, { status: 204, headers: CORS_HEADERS })),
});

/**
 * Management API for schema-as-code (the CLI): `GET /management/v1/schema` and
 * `POST /management/v1/schema/apply`. See `management.ts`.
 */
http.route({
  path: "/management/v1/schema",
  method: "GET",
  handler: managementAction(async (ctx, request) => {
    const token = bearerToken(request);
    if (!token) return unauthenticated();
    const result = await ctx.runQuery(internal.management.schema, { token });
    return json(result.status, result.body);
  }),
});
http.route({
  path: "/management/v1/schema/apply",
  method: "POST",
  handler: managementAction(async (ctx, request) => {
    const token = bearerToken(request);
    if (!token) return unauthenticated();
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      body = undefined;
    }
    if (
      typeof body !== "object" ||
      body === null ||
      !("ops" in body) ||
      !validate(v.array(schemaOpV), body.ops) ||
      !("baseSchemaVersion" in body) ||
      typeof body.baseSchemaVersion !== "number"
    ) {
      return json(
        400,
        JSON.stringify({
          error: {
            code: "BAD_REQUEST",
            message: "Send { baseSchemaVersion, ops, title?, confirmDestructive? }",
          },
        }),
      );
    }
    const result = await ctx.runMutation(internal.management.applySchema, {
      token,
      baseSchemaVersion: body.baseSchemaVersion,
      ops: body.ops,
      title: "title" in body && typeof body.title === "string" ? body.title : "Schema as code",
      confirmDestructive: "confirmDestructive" in body && body.confirmDestructive === true,
    });
    return json(result.status, result.body);
  }),
});

/** Schema health and schema import for the CLI (`zelto lint`, `zelto schema import`). */
http.route({
  path: "/management/v1/schema/lint",
  method: "GET",
  handler: managementAction(async (ctx, request) => {
    const token = bearerToken(request);
    if (!token) return unauthenticated();
    const result = await ctx.runQuery(internal.schemaHealth.managementLint, { token });
    return json(result.status, result.body);
  }),
});
http.route({
  path: "/management/v1/schema/import",
  method: "POST",
  handler: managementAction(async (ctx, request) => {
    const token = bearerToken(request);
    if (!token) return unauthenticated();
    const result = await ctx.runMutation(internal.schemaImport.managementImport, {
      token,
      body: await request.text(),
    });
    return json(result.status, result.body);
  }),
});

/** Management API for releases and scheduled actions; see `management.ts`. */
http.route({
  path: "/management/v1/releases",
  method: "GET",
  handler: managementAction(async (ctx, request) => {
    const token = bearerToken(request);
    if (!token) return unauthenticated();
    const result = await ctx.runQuery(internal.management.releases, { token });
    return json(result.status, result.body);
  }),
});
http.route({
  path: "/management/v1/schedules",
  method: "GET",
  handler: managementAction(async (ctx, request) => {
    const token = bearerToken(request);
    if (!token) return unauthenticated();
    const result = await ctx.runQuery(internal.management.schedules, { token });
    return json(result.status, result.body);
  }),
});
http.route({
  path: "/management/v1/releases/run",
  method: "POST",
  handler: managementAction(async (ctx, request) => {
    const token = bearerToken(request);
    if (!token) return unauthenticated();
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      body = undefined;
    }
    if (
      typeof body !== "object" ||
      body === null ||
      !("releaseId" in body) ||
      typeof body.releaseId !== "string"
    ) {
      return json(
        400,
        JSON.stringify({ error: { code: "BAD_REQUEST", message: "Send { releaseId }" } }),
      );
    }
    const result = await ctx.runMutation(internal.management.runRelease, {
      token,
      releaseId: body.releaseId,
    });
    return json(result.status, result.body);
  }),
});

/**
 * MCP server for AI clients; see `lib/mcp.ts`. Only POST: there's no server-sent stream. A
 * request without a usable token gets 401 with the OAuth challenge (lib/oauthHttp.ts), so
 * clients find the authorization server; a tool call beyond an OAuth token's access level gets
 * 403 `insufficient_scope` naming the level to ask for. Every message of a batch counts as a
 * request.
 */
const handleMcpPost = async (ctx: ActionCtx, request: Request): Promise<Response> => {
  const token = bearerToken(request);
  if (!token) return mcpUnauthorized("Authorization required");
  const limitMessages = async (count: number) => {
    const limited = await limitContentRequest(ctx, request, token, { kind: "mcp", count });
    return limited
      ? rateLimited(limited.retryAfterMs, (message) => ({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32029, message, data: { code: "RATE_LIMITED" } },
        }))
      : null;
  };
  const limited = await limitMessages(1);
  if (limited) return limited;
  if ((await ctx.runQuery(internal.oauth.mcpTokenStatus, { token })) === "invalid") {
    return mcpUnauthorized("Invalid or expired token");
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return json(
      400,
      JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      }),
    );
  }
  if (Array.isArray(body) && body.length > 1) {
    if (body.length > MAX_BATCH_MESSAGES) {
      return json(
        400,
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: {
            code: -32600,
            message: `A batch has at most ${MAX_BATCH_MESSAGES} messages`,
          },
        }),
      );
    }
    // The request itself counted as the first message.
    const batchLimited = await limitMessages(body.length - 1);
    if (batchLimited) return batchLimited;
  }
  const { reply, insufficientScope } = await handleMcp(ctx, token, body);
  if (insufficientScope) {
    return new Response(JSON.stringify(reply), {
      status: 403,
      headers: {
        ...MCP_CORS_HEADERS,
        "Content-Type": "application/json",
        "WWW-Authenticate": bearerChallenge({
          error: "insufficient_scope",
          scope: insufficientScope,
          description: "This tool needs a higher access level",
        }),
      },
    });
  }
  return reply === null
    ? new Response(null, { status: 202, headers: MCP_CORS_HEADERS })
    : new Response(JSON.stringify(reply), {
        status: 200,
        headers: { ...MCP_CORS_HEADERS, "Content-Type": "application/json" },
      });
};
http.route({
  path: "/mcp",
  method: "POST",
  handler: httpAction(
    instrumented(
      "mcp",
      tokenIpGuarded(handleMcpPost, (code, message) => ({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32001, message, data: { code } },
      })),
    ),
  ),
});
http.route({
  path: "/mcp",
  method: "GET",
  handler: httpAction(
    async () => new Response(null, { status: 405, headers: { ...CORS_HEADERS, Allow: "POST" } }),
  ),
});

http.route({ path: "/graphql", method: "POST", handler: graphqlHandler });
http.route({ path: "/graphql", method: "GET", handler: graphqlHandler });
http.route({
  path: "/graphql",
  method: "OPTIONS",
  handler: httpAction(async () => new Response(null, { status: 204, headers: CORS_HEADERS })),
});

/**
 * Agent-facing API descriptions (convex/apiDocs.ts): the GraphQL schema as SDL and an
 * `llms.txt` guide, both as the caller (a token, or a project's public models) sees them.
 */
const apiDocsHandler = (kind: "sdl" | "llms") =>
  tokenAction(async (ctx, request) => {
    const token = bearerToken(request);
    const target = token ? undefined : publicTarget(request);
    const limited = await limitContentRequest(ctx, request, token);
    if (limited) {
      return rateLimited(limited.retryAfterMs, (message) => ({
        error: { code: "RATE_LIMITED", message },
      }));
    }
    const caller = token ? { token } : target ? { target } : {};
    const result =
      kind === "sdl"
        ? await ctx.runQuery(internal.apiDocs.sdl, caller)
        : await ctx.runQuery(internal.apiDocs.llms, {
            ...caller,
            baseUrl: new URL(request.url).origin,
          });
    return new Response(result.body, {
      status: result.status,
      headers: { ...CORS_HEADERS, "Content-Type": result.contentType },
    });
  });
for (const [path, kind] of [
  ["/graphql/schema.graphql", "sdl"],
  ["/llms.txt", "llms"],
] as const) {
  http.route({ path, method: "GET", handler: apiDocsHandler(kind) });
  http.route({
    path,
    method: "OPTIONS",
    handler: httpAction(async () => new Response(null, { status: 204, headers: CORS_HEADERS })),
  });
}

/**
 * Management API for persisted queries (`zelto queries push`): list them, or register
 * `{ queries: [{ query, name?, hash? }], prune? }`. See `convex/persistedQueries.ts`.
 */
http.route({
  path: "/management/v1/persisted-queries",
  method: "GET",
  handler: managementAction(async (ctx, request) => {
    const token = bearerToken(request);
    if (!token) return unauthenticated();
    const result = await ctx.runQuery(internal.persistedQueries.managementList, { token });
    return json(result.status, result.body);
  }),
});
http.route({
  path: "/management/v1/persisted-queries",
  method: "POST",
  handler: managementAction(async (ctx, request) => {
    const token = bearerToken(request);
    if (!token) return unauthenticated();
    const result = await ctx.runMutation(internal.persistedQueries.managementPush, {
      token,
      body: await request.text(),
    });
    return json(result.status, result.body);
  }),
});

/** Management API for `zelto export` and `zelto import`; see `lib/transferHttp.ts`. */
registerTransferRoutes(http);

/** Management API for config as code and `zelto migrate`; see `lib/configHttp.ts`. */
registerConfigRoutes(http);

/** Management API for environments, aliases and schema diffs; see `lib/environmentsHttp.ts`. */
registerEnvironmentRoutes(http);

/** Enterprise SSO's OIDC callback and SCIM 2.0 provisioning; see docs/SSO.md. */
registerSsoRoutes(http);
registerScimRoutes(http);

/** Asset files: stable public URLs and expiring signed URLs; see docs/ASSETS.md. */
registerAssetRoutes(http);

/** The MCP server's OAuth: metadata, registration, consent redirect, tokens; see docs/MCP.md. */
registerOAuthRoutes(http);

/** `GET /health` for uptime checks; see docs/OBSERVABILITY.md. */
registerHealthRoutes(http);

/** `zelto listen` sessions: `POST /management/v1/webhooks/listen`; see docs/WEBHOOKS.md. */
registerWebhookListenerRoutes(http);

/** The management API's tokens and changesets, and the GraphQL Management API; see docs/MANAGEMENT-API.md. */
registerManagementRoutes(http);

/** Unsubscribe and address confirmation links in emails; see docs/NOTIFICATIONS.md. */
registerEmailRoutes(http);

/** Translation files for `zelto translations`; see docs/TRANSLATION-FILES.md. */
registerTranslationRoutes(http);

export default http;
