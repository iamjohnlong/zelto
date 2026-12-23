import { ConvexError, type Infer, v } from "convex/values";
import { type DocumentNode, type GraphQLSchema, getOperationAST, graphql, parse } from "graphql";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { requirePermission } from "./lib/access";
import { authenticateToken, isLastUseStale } from "./lib/apiTokens";
import { contentGuard, type Principal } from "./lib/contentRules";
import { type CachePlan, cachePlanV, DeliveryTrace, planCache } from "./lib/delivery";
import { tokenEnvironment as environmentOfToken } from "./lib/environments";
import { fail } from "./lib/errors";
import { mutation, query, secureMutationCtx } from "./lib/functions";
import { buildContentSchema, type GraphQLContext, queryDepth } from "./lib/graphqlSchema";
import { lockdownRefusal } from "./lib/persistedQueries";
import { type PublicModels, publicReader, publicStages, publicTargetV } from "./lib/publicAccess";
import { maxQueryDepth } from "./lib/rateLimits";
import { type RemoteNeeds, remoteArgs, remoteNeedsV } from "./lib/remoteCalls";
import { LIVE_UNAVAILABLE, remoteContextFor } from "./lib/remoteContent";
import { loadSnapshot } from "./lib/snapshot";
import { createSourceMaps, type SourceMapRequest } from "./lib/stega";
import { liveRefusal } from "./lib/tokenIp";
import { TOKEN_ACTOR } from "./lib/webhooks";

/**
 * Entry points of the GraphQL Content API. They share one executor:
 * - `execute` serves the HTTP endpoint (`/graphql`) for an API token;
 * - `live` is the same request as a Convex query, so `@zelto/client` can subscribe to it and
 *   get a new result whenever the content it read changes;
 * - `executeMutation` serves the same endpoint for a mutation, as a Convex mutation; the
 *   request runs in `mutateAtomically`, so a failed mutation field saves nothing;
 * - `studio` and `studioMutate` run a request as the signed-in member, for the Studio's
 *   playground.
 * Each request runs inside one query, so it reads one consistent snapshot. Results are returned
 * as JSON text: GraphQL field names like `__typename` aren't valid Convex object keys.
 */

/**
 * Generated schemas, reused across requests while the isolate lives. The key covers everything
 * the schema is built from: the schema version, locales and stages.
 */
const schemas = new Map<string, GraphQLSchema>();
const SCHEMA_CACHE_SIZE = 20;

const requestArgs = {
  query: v.string(),
  /** JSON text of the variables object. */
  variables: v.optional(v.string()),
  operationName: v.optional(v.string()),
};

interface GraphQLRequest {
  query: string;
  variables?: string;
  operationName?: string;
}

/** Visual editing: content source maps a token read may ask for (lib/stega.ts). */
const sourceMapArgs = { stega: v.optional(v.boolean()), sourceMap: v.optional(v.boolean()) };

const errorBody = (message: string, code: string) =>
  JSON.stringify({ errors: [{ message, extensions: { code } }] });

/**
 * Runs a request against an environment; `stages` are the stages the caller may read and
 * `defaultStage` the one read when a query doesn't name one. `publicModels` is set for a
 * request without a token: it sees only those models, in their stages.
 */
async function run(
  ctx: QueryCtx,
  environment: Doc<"environments">,
  access: {
    stages: readonly string[];
    defaultStage?: string;
    publicModels?: PublicModels;
    /** Whose content permissions apply (lib/contentRules.ts); absent for public reads. */
    principal?: Principal;
    /** Content source maps the read asked for; token reads only (lib/stega.ts). */
    sourceMaps?: SourceMapRequest;
    /** The `zelto-locales` request header as sent: comma-separated locale codes. */
    locales?: string | undefined;
  },
  request: GraphQLRequest,
  writer?: GraphQLContext["writer"],
  /** Set by the HTTP endpoint, which fetches remote data: the results so far (JSON text). */
  remoteFetch?: { results: string | undefined },
  /** Set by the HTTP endpoint: plan the response's caching for this reader (lib/delivery.ts). */
  cacheFor?: { token: Doc<"apiTokens"> | null },
): Promise<{ status: number; body: string; remote: RemoteNeeds | null; cache?: CachePlan }> {
  // Persisted queries: under lockdown, tokens and public reads run only registered queries;
  // the Studio's playground (a member) is exempt (lib/persistedQueries.ts).
  if (access.principal?.kind !== "user") {
    const refusal = await lockdownRefusal(ctx, environment._id, request.query);
    if (refusal) return { ...refusal, remote: null };
  }
  let document: DocumentNode | undefined;
  try {
    document = parse(request.query);
  } catch {
    // graphql() below reports the syntax error.
  }
  const operation = document && getOperationAST(document, request.operationName);
  const maxDepth = maxQueryDepth();
  if (document && operation && maxDepth > 0 && queryDepth(document, operation) > maxDepth) {
    return {
      status: 400,
      body: errorBody(`The query nests deeper than ${maxDepth} levels`, "QUERY_TOO_DEEP"),
      remote: null,
    };
  }
  let variableValues: Record<string, unknown> | undefined;
  if (request.variables) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(request.variables);
    } catch {
      parsed = undefined;
    }
    if (typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        status: 400,
        body: errorBody("variables must be a JSON object", "BAD_REQUEST"),
        remote: null,
      };
    }
    variableValues = parsed === null ? undefined : Object.fromEntries(Object.entries(parsed));
  }
  // `zelto-locales` (L10N-02): the locale chain of fields that don't pass `locales`.
  const headerLocales =
    access.locales
      ?.split(",")
      .map((code) => code.trim().replace(/_/g, "-"))
      .filter(Boolean) ?? [];
  const unknownLocale = headerLocales.find(
    (code) => !environment.locales.some((locale) => locale.code === code),
  );
  if (unknownLocale) {
    return {
      status: 400,
      body: errorBody(`Locale "${unknownLocale}" isn't configured`, "BAD_REQUEST"),
      remote: null,
    };
  }
  const snapshot = await loadSnapshot(ctx, environment._id);
  const guard = access.principal
    ? await contentGuard(ctx, { environment, principal: access.principal, snapshot })
    : null;
  // Remote sources (docs/REMOTE-CONTENT.md): their types are part of the schema; their data is
  // fetched only by the HTTP endpoint's action, which runs the request again with the results.
  const remote = await remoteContextFor(
    ctx,
    environment._id,
    remoteFetch?.results,
    remoteFetch && !writer ? undefined : LIVE_UNAVAILABLE,
  );
  const sources = [...remote.sources.values()];
  const key = JSON.stringify([
    environment._id,
    environment.schemaVersion,
    environment.defaultLocale,
    environment.locales,
    environment.stages.map((stage) => stage.apiId),
    access.publicModels ?? null,
    sources.map((source) => [source._id, source.updatedAt]),
  ]);
  let schema = schemas.get(key);
  if (!schema) {
    try {
      schema = buildContentSchema(environment, snapshot, access.publicModels, sources);
    } catch {
      // A source's type names clash with the API's own: serve the API without remote types.
      schema = buildContentSchema(environment, snapshot, access.publicModels);
    }
    if (schemas.size >= SCHEMA_CACHE_SIZE) {
      const oldest = schemas.keys().next().value;
      if (oldest !== undefined) schemas.delete(oldest);
    }
    schemas.set(key, schema);
  }
  const views: GraphQLContext["views"] = new Map();
  const delivery = new DeliveryTrace();
  const sourceMaps = await createSourceMaps(ctx, environment, access.sourceMaps);
  // Source-mapped responses are previews: never stored by caches.
  if (sourceMaps) delivery.noStore();
  const result = await graphql({
    schema,
    source: request.query,
    variableValues,
    operationName: request.operationName,
    contextValue: {
      ctx,
      snapshot,
      environment,
      stages: access.stages,
      ...(access.defaultStage ? { defaultStage: access.defaultStage } : {}),
      ...(writer ? { writer } : {}),
      views,
      delivery,
      guard,
      remote,
      ...(sourceMaps ? { sourceMaps } : {}),
      ...(headerLocales.length > 0 ? { locales: headerLocales } : {}),
    } satisfies GraphQLContext,
  });
  const status = result.data === undefined && result.errors ? 400 : 200;
  const body = JSON.stringify(
    sourceMaps
      ? {
          ...result,
          ...(result.data ? { data: sourceMaps.clean(result.data) } : {}),
          ...(sourceMaps.map
            ? { extensions: { ...result.extensions, zeltoSourceMap: sourceMaps.map } }
            : {}),
        }
      : result,
  );
  // Errors (remote ones included) may be passing: such a response is never stored.
  if (result.errors?.length) delivery.noStore();
  return {
    status,
    body,
    remote: remote.needs(),
    ...(cacheFor
      ? {
          cache: await planCache(ctx, {
            environment,
            snapshot,
            trace: delivery,
            views,
            token: cacheFor.token,
            status,
            body,
          }),
        }
      : {}),
  };
}

/** The token's environment, or the HTTP error to answer with. */
async function tokenEnvironment(
  ctx: QueryCtx,
  secret: string,
): Promise<
  { token: Doc<"apiTokens">; environment: Doc<"environments"> } | { status: number; body: string }
> {
  const token = await authenticateToken(ctx, secret);
  if (!token) {
    return { status: 401, body: errorBody("Invalid or expired API token", "UNAUTHENTICATED") };
  }
  if (!token.permissions.includes("content:read")) {
    return { status: 403, body: errorBody("This token can't read content", "FORBIDDEN") };
  }
  const environment = await environmentOfToken(ctx, token);
  if (!environment) return { status: 404, body: errorBody("Environment not found", "NOT_FOUND") };
  return { token, environment };
}

/** One HTTP request; also reports whether the token's `lastUsedAt` is due for a refresh. */
export const execute = internalQuery({
  args: {
    token: v.string(),
    ...requestArgs,
    ...remoteArgs,
    ...sourceMapArgs,
    /** The `zelto-locales` header (L10N-02). */
    locales: v.optional(v.string()),
  },
  returns: v.object({
    status: v.number(),
    body: v.string(),
    touchTokenId: v.union(v.id("apiTokens"), v.null()),
    remote: remoteNeedsV,
    cache: v.optional(cachePlanV),
  }),
  handler: async (ctx, { token: secret, remoteResults, stega, sourceMap, locales, ...request }) => {
    const auth = await tokenEnvironment(ctx, secret);
    if ("status" in auth) return { ...auth, touchTokenId: null, remote: null };
    const result = await run(
      ctx,
      auth.environment,
      { ...tokenAccess(auth.token), sourceMaps: { stega, sourceMap }, locales },
      request,
      undefined,
      { results: remoteResults },
      { token: auth.token },
    );
    return { ...result, touchTokenId: isLastUseStale(auth.token) ? auth.token._id : null };
  },
});

/**
 * One HTTP request without a token: read-only, limited to the environment's public models in
 * their public stages. Answers 401 like any tokenless request when nothing there is public.
 */
export const executePublic = internalQuery({
  args: { target: publicTargetV, ...requestArgs, ...remoteArgs, locales: v.optional(v.string()) },
  returns: v.object({
    status: v.number(),
    body: v.string(),
    remote: remoteNeedsV,
    cache: v.optional(cachePlanV),
  }),
  handler: async (ctx, { target, remoteResults, locales, ...request }) => {
    const reader = await publicReader(ctx, target);
    if (!reader) {
      return {
        status: 401,
        body: errorBody("Send an API token as `Authorization: Bearer <token>`", "UNAUTHENTICATED"),
        remote: null,
      };
    }
    return await run(
      ctx,
      reader.environment,
      { stages: publicStages(reader.models), publicModels: reader.models, locales },
      request,
      undefined,
      { results: remoteResults },
      { token: null },
    );
  },
});

/** One HTTP request whose operation is a mutation; it writes as the token. */
export const executeMutation = internalMutation({
  args: { token: v.string(), ...requestArgs },
  returns: v.object({ status: v.number(), body: v.string() }),
  handler: async (
    ctx,
    { token: secret, ...request },
  ): Promise<{ status: number; body: string }> => {
    const auth = await tokenEnvironment(ctx, secret);
    if ("status" in auth) return auth;
    const { token, environment } = auth;
    if (isLastUseStale(token)) await ctx.db.patch(token._id, { lastUsedAt: Date.now() });
    return await atomically(ctx, {
      environmentId: environment._id,
      caller: { tokenId: token._id },
      ...request,
    });
  },
});

/** Who a mutation request writes as: an API token, or a member with their permissions. */
const callerV = v.union(
  v.object({ tokenId: v.id("apiTokens") }),
  v.object({ userId: v.string(), permissions: v.array(v.string()) }),
);

/**
 * A mutation request as one transaction (API-04): it runs as a sub-transaction of its caller,
 * and when a mutation field fails (nested operations included), it throws, so everything the
 * request wrote is rolled back; the response keeps the errors, with `data: null`. Errors deeper
 * in a field's result (reading it back) don't undo the write.
 */
export const mutateAtomically = internalMutation({
  args: { environmentId: v.id("environments"), caller: callerV, ...requestArgs },
  returns: v.object({ status: v.number(), body: v.string() }),
  handler: async (
    ctx,
    { environmentId, caller, ...request },
  ): Promise<{ status: number; body: string }> => {
    const environment = await ctx.db.get(environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    let result: { status: number; body: string };
    if ("tokenId" in caller) {
      const token = await ctx.db.get(caller.tokenId);
      if (!token) fail("UNAUTHENTICATED", "Invalid or expired API token");
      const writer = writerOf(ctx, `${TOKEN_ACTOR}${token._id}`, token.permissions);
      result = await run(ctx, environment, tokenAccess(token), request, writer);
    } else {
      // The playground keeps the member's row-level security (lib/functions.ts).
      const secured = { ...ctx, ...secureMutationCtx(ctx) };
      const stages = environment.stages.map((stage) => stage.apiId);
      const principal = { kind: "user", userId: caller.userId } as const;
      const writer = writerOf(secured, caller.userId, caller.permissions);
      result = await run(secured, environment, { stages, principal }, request, writer);
    }
    const parsed: { errors?: { path?: unknown[] }[] } = JSON.parse(result.body);
    if (parsed.errors?.some((error) => error.path?.length === 1)) {
      const body = JSON.stringify({ errors: parsed.errors, data: null });
      throw new ConvexError({ status: result.status, body });
    }
    return { status: result.status, body: result.body };
  },
});

/** Runs `mutateAtomically`; a rolled-back request answers with the response it threw. */
async function atomically(
  ctx: MutationCtx,
  args: GraphQLRequest & { environmentId: Id<"environments">; caller: Infer<typeof callerV> },
): Promise<{ status: number; body: string }> {
  try {
    return await ctx.runMutation(internal.graphql.mutateAtomically, args);
  } catch (error) {
    const data: unknown = error instanceof ConvexError ? error.data : undefined;
    if (
      typeof data === "object" &&
      data !== null &&
      "status" in data &&
      typeof data.status === "number" &&
      "body" in data &&
      typeof data.body === "string"
    ) {
      return { status: data.status, body: data.body };
    }
    throw error;
  }
}

/** What a token reads: its stages, its default stage, under its content permissions. */
const tokenAccess = (token: Doc<"apiTokens">) => ({
  stages: token.stages,
  ...(token.defaultStage ? { defaultStage: token.defaultStage } : {}),
  principal: { kind: "token", tokenId: token._id } as const,
});

const writerOf = (ctx: MutationCtx, actorId: string, permissions: readonly string[]) => ({
  ctx,
  actorId,
  permissions,
});

/** A request as a reactive query: subscribers get a new body whenever the content changes. */
export const live = query({
  args: { token: v.string(), ...requestArgs, ...sourceMapArgs },
  returns: v.string(),
  handler: async (ctx, { token: secret, stega, sourceMap, ...request }) => {
    const auth = await tokenEnvironment(ctx, secret);
    if ("status" in auth) return auth.body;
    const refused = liveRefusal(auth.token);
    if (refused) return errorBody(refused.message, refused.code);
    const access = { ...tokenAccess(auth.token), sourceMaps: { stega, sourceMap } };
    return (await run(ctx, auth.environment, access, request)).body;
  },
});

/** A request as the signed-in member, who may read every stage: the Studio's playground. */
export const studio = query({
  args: {
    environmentId: v.id("environments"),
    ...requestArgs,
    ...sourceMapArgs,
    /** The locale chain of reads that don't pass `locales`, like the `zelto-locales` header. */
    locales: v.optional(v.string()),
  },
  returns: v.string(),
  handler: async (ctx, { environmentId, stega, sourceMap, locales, ...request }) => {
    const environment = await ctx.db.get(environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    const stages = environment.stages.map((stage) => stage.apiId);
    const principal = { kind: "user", userId } as const;
    const access = { stages, principal, sourceMaps: { stega, sourceMap }, locales };
    return (await run(ctx, environment, access, request)).body;
  },
});

/** A mutation as the signed-in member, with the member's permissions: the playground's writes. */
export const studioMutate = mutation({
  args: { environmentId: v.id("environments"), ...requestArgs },
  returns: v.string(),
  handler: async (ctx, { environmentId, ...request }): Promise<string> => {
    const environment = await ctx.db.get(environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    const access = await requirePermission(ctx, environment.projectId, "content:read");
    const caller = { userId: access.userId, permissions: [...access.permissions] };
    return (await atomically(ctx, { environmentId, caller, ...request })).body;
  },
});
