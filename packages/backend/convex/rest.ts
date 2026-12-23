import type { ModelDef, Permission } from "@zelto/core";
import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import {
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";

import {
  authenticateToken,
  isLastUseStale,
  requireStage,
  type TokenAudience,
} from "./lib/apiTokens";
import { countEntries, findPage } from "./lib/contentPages";
import {
  ContentQueryError,
  findEntries,
  type QueryScope,
  type Where,
  whereKeys,
} from "./lib/contentQuery";
import { contentGuard } from "./lib/contentRules";
import { cachePlanV, DeliveryTrace, planCache } from "./lib/delivery";
import { localeChain } from "./lib/entryView";
import {
  createEntry,
  DRAFT,
  PUBLISHED,
  publishEntry,
  removeEntry,
  unpublishEntry,
  updateDraft,
} from "./lib/entryWrites";
import { resolveEnvironment, tokenEnvironment } from "./lib/environments";
import { type GeoPoint, parsePoint } from "./lib/geo";
import {
  type PublicModels,
  type PublicTarget,
  publicReader,
  publicTargetV,
} from "./lib/publicAccess";
import { remoteArgs, remoteNeedsV } from "./lib/remoteCalls";
import { remoteContextFor } from "./lib/remoteContent";
import {
  collectionOf,
  entryJson,
  MAX_POPULATE,
  modelOfCollection,
  openApiDocument,
} from "./lib/restApi";
import { loadSnapshot } from "./lib/snapshot";
import { createSourceMaps, restSourceMapRequest, sourceMapRestBody } from "./lib/stega";
import { listVersions, loadVersion, MAX_HISTORY } from "./lib/versionHistory";
import { TOKEN_ACTOR } from "./lib/webhooks";
import type { MoveResult } from "./lib/workflowMoves";

/**
 * The REST Content API: `/rest/v1/<collection>` for a model's entries (`posts`, `posts/<id>`,
 * `posts/<id>/publish`), `/rest/v1/<singleton>` for a singleton, and `/rest/v1/openapi.json`.
 * Reads run in a query and writes in a mutation, with the same token permissions, filters,
 * validation, audit and webhooks as the GraphQL API. Bodies and errors are JSON; an error is
 * `{ error: { code, message, details? } }` with the HTTP status of its code.
 */

const STATUS: Record<string, number> = {
  BAD_REQUEST: 400,
  QUERY_TOO_BROAD: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  CONFLICT: 409,
  UNIQUE_VIOLATION: 409,
  SINGLETON_EXISTS: 409,
  VALIDATION_FAILED: 422,
  DOCUMENT_TOO_LARGE: 422,
  CONTENT_FROZEN: 423,
  WORKFLOW_LOCKED: 423,
  WORKFLOW_REQUIRED: 409,
  // Semantic search (docs/SEMANTIC-SEARCH.md): not set up or off; too many; the provider failed.
  SEMANTIC_SEARCH_DISABLED: 409,
  SEMANTIC_SEARCH_LIMITED: 429,
  SEMANTIC_SEARCH_FAILED: 502,
};

const responseV = v.object({ status: v.number(), body: v.string() });
type Response = { status: number; body: string };
/** A read's response, and the token to mark as used when its `lastUsedAt` is stale. */
const readResponseV = v.object({
  status: v.number(),
  body: v.string(),
  touchTokenId: v.union(v.id("apiTokens"), v.null()),
  /** Remote data the read still needs (docs/REMOTE-CONTENT.md); the HTTP action fetches it. */
  remote: v.optional(remoteNeedsV),
  /** How the response may be cached (lib/delivery.ts); absent: never. */
  cache: v.optional(cachePlanV),
});
const touching = (caller: Reader, response: Response) => ({
  ...response,
  touchTokenId: caller.token && isLastUseStale(caller.token) ? caller.token._id : null,
});

class RestError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

const ok = (status: number, body: unknown): Response => ({ status, body: JSON.stringify(body) });

/** Turns a thrown error into its response; errors that aren't the API's own are rethrown. */
function errorResponse(error: unknown): Response {
  let code: string;
  let message: string;
  let details: unknown;
  if (error instanceof RestError || error instanceof ContentQueryError) {
    ({ code, message } = error);
    details = error instanceof RestError ? error.details : undefined;
  } else if (
    error instanceof ConvexError &&
    typeof error.data === "object" &&
    error.data !== null
  ) {
    const data: Record<string, unknown> = error.data;
    code = String(data.code);
    message = String(data.message);
    details = data.details;
  } else {
    throw error;
  }
  return ok(STATUS[code] ?? 400, {
    error: { code, message, ...(details === undefined ? {} : { details }) },
  });
}

const PERMISSION_ACTIONS: Partial<Record<Permission, string>> = {
  "content:read": "read content",
  "content:create": "create entries",
  "content:update": "update entries",
  "content:delete": "delete entries",
  "content:publish": "publish entries",
};

interface Caller {
  token: Doc<"apiTokens">;
  environment: Doc<"environments">;
}

/** A read without a token: only the environment's public models, in their public stages. */
interface PublicCaller {
  token: null;
  environment: Doc<"environments">;
  publicModels: PublicModels;
}

type Reader = Caller | PublicCaller;

/**
 * The token's caller. `named` is the environment the path names (`/api/rest/v1/<env>/…`), an
 * apiId or alias: it must be the one the token reads.
 */
async function authorize(
  ctx: QueryCtx,
  secret: string,
  named?: string,
  audience?: TokenAudience,
): Promise<Caller> {
  const token = await authenticateToken(ctx, secret, audience);
  if (!token) throw new RestError("UNAUTHENTICATED", "Invalid or expired API token");
  const environment = await tokenEnvironment(ctx, token);
  if (!environment) throw new RestError("NOT_FOUND", "Environment not found");
  if (named !== undefined) {
    const target = await resolveEnvironment(ctx, token.projectId, named);
    if (target._id !== environment._id) {
      throw new RestError(
        "FORBIDDEN",
        `This token reads the ${environment.apiId} environment, not ${named}`,
      );
    }
  }
  return { token, environment };
}

/** The caller of a read: its token's, or without one the public principal `target` names. */
async function authorizeReader(
  ctx: QueryCtx,
  secret: string | undefined,
  target: PublicTarget | undefined,
  named?: string,
  audience?: TokenAudience,
): Promise<Reader> {
  if (secret !== undefined) return await authorize(ctx, secret, named, audience);
  const reader = target ? await publicReader(ctx, target) : null;
  if (!reader) {
    throw new RestError("UNAUTHENTICATED", "Send an API token as `Authorization: Bearer <token>`");
  }
  return { token: null, environment: reader.environment, publicModels: reader.models };
}

function assertCan(caller: Caller, permission: Permission, stage: string) {
  if (!caller.token.permissions.includes(permission)) {
    throw new RestError(
      "FORBIDDEN",
      `This token can't ${PERMISSION_ACTIONS[permission] ?? permission}`,
    );
  }
  requireStage(caller.token, stage);
}

const paramsV = v.record(v.string(), v.string());

/**
 * The read options of a request: stage, locales, select and populate. `headerLocales` is the
 * `zelto-locales` header (L10N-02), read when there's no `locale` parameter.
 */
function readOptions(caller: Reader, params: Record<string, string>, headerLocales?: string) {
  const { environment, token } = caller;
  const stage =
    params.stage ??
    token?.defaultStage ??
    (environment.stages.some((s) => s.apiId === PUBLISHED) ? PUBLISHED : DRAFT);
  if (!environment.stages.some((s) => s.apiId === stage)) {
    throw new RestError("BAD_REQUEST", `Stage "${stage}" doesn't exist`);
  }
  const locales = (params.locale ?? headerLocales)
    ?.split(",")
    .map((locale) => locale.trim())
    .filter(Boolean);
  for (const locale of locales ?? []) {
    if (!environment.locales.some((candidate) => candidate.code === locale)) {
      throw new RestError("BAD_REQUEST", `Locale "${locale}" isn't configured`);
    }
  }
  const populate = params.populate === undefined ? 0 : Number(params.populate);
  if (!Number.isInteger(populate) || populate < 0 || populate > MAX_POPULATE) {
    throw new RestError("BAD_REQUEST", `populate must be a whole number from 0 to ${MAX_POPULATE}`);
  }
  const select = params.select
    ? new Set(
        params.select
          .split(",")
          .map((name) => name.trim())
          .filter(Boolean),
      )
    : undefined;
  const chain =
    locales && locales.length > 0 ? locales : localeChain(environment, environment.defaultLocale);
  // Variants (docs/VARIANTS.md): `segments` picks the variant shown, `variants` lists them.
  const [segments, listed] = [params.segments, params.variants].map((value) =>
    value
      ?.split(",")
      .map((segment) => segment.trim())
      .filter(Boolean),
  );
  const variants =
    params.variants === undefined
      ? undefined
      : { segments: params.variants.trim() === "*" ? null : (listed ?? []) };
  return { stage, chain, populate, select, segments, variants };
}

const numberParam = (params: Record<string, string>, name: string) => {
  if (params[name] === undefined) return undefined;
  const value = Number(params[name]);
  if (!Number.isInteger(value))
    throw new RestError("BAD_REQUEST", `${name} must be a whole number`);
  return value;
};

/** `distanceFrom=<latitude>,<longitude>`: where distance orders measure from (lib/geo.ts). */
function distanceFromParam(params: Record<string, string>): GeoPoint | null {
  if (params.distanceFrom === undefined) return null;
  const [latitude, longitude, extra] = params.distanceFrom.split(",").map(Number);
  const point = parsePoint({ latitude, longitude }, "distanceFrom");
  if ("error" in point || extra !== undefined) {
    throw new RestError("BAD_REQUEST", "distanceFrom takes <latitude>,<longitude>");
  }
  return point;
}

function whereParam(params: Record<string, string>): Where | undefined {
  if (params.where === undefined) return undefined;
  let where: unknown;
  try {
    where = JSON.parse(params.where);
  } catch {
    where = undefined;
  }
  if (typeof where !== "object" || where === null || Array.isArray(where)) {
    throw new RestError("BAD_REQUEST", "where must be a JSON object");
  }
  return Object.fromEntries(Object.entries(where));
}

const pathV = v.object({
  collection: v.string(),
  id: v.optional(v.string()),
  action: v.optional(v.string()),
  /** `/<id>/versions/<revision>` */
  revision: v.optional(v.string()),
});

/** The environment a `/api/rest/v1/<env>/…` path names; absent on the token's own path. */
const environmentArg = { environment: v.optional(v.string()) };
/** `mcp` when the MCP server (lib/mcp.ts) calls with its client's token (lib/apiTokens.ts). */
const audienceArg = { audience: v.optional(v.literal("mcp")) };

async function scopeOf(
  ctx: QueryCtx,
  caller: Reader,
  stage: string,
  chain: string[],
): Promise<QueryScope> {
  const snapshot = await loadSnapshot(ctx, caller.environment._id);
  return {
    ctx,
    snapshot,
    environment: caller.environment,
    stage,
    chain,
    views: new Map(),
    // Reference and stage filters only see what the caller may read (lib/contentQuery.ts):
    // the token's stages, or without one the public models in their public stages.
    readable: (modelApiId: string, readStage: string) =>
      caller.token
        ? caller.token.stages.includes(readStage)
        : (caller.publicModels[modelApiId]?.includes(readStage) ?? false),
    // Content permissions of the token (lib/contentRules.ts); public reads have none.
    guard: caller.token
      ? await contentGuard(ctx, {
          environment: caller.environment,
          principal: { kind: "token", tokenId: caller.token._id },
          snapshot,
        })
      : null,
  };
}

/** The entry `id` names, of `model`, in `scope`'s stage; a singleton's one entry without an id. */
async function findEntry(scope: QueryScope, model: ModelDef, id: string | undefined) {
  const keys = whereKeys(model, scope.snapshot);
  const views = await findEntries(scope, model, keys, {
    ...(model.kind === "singleton" ? {} : { where: { id: id ?? "" } }),
    first: 1,
  });
  const view = views[0];
  if (!view) {
    const name = id === undefined ? model.apiId : `${model.apiId} entry ${id}`;
    throw new RestError("NOT_FOUND", `No ${name} in ${scope.stage}`);
  }
  return view;
}

export const read = internalQuery({
  args: {
    token: v.optional(v.string()),
    target: v.optional(publicTargetV),
    path: pathV,
    params: paramsV,
    ...environmentArg,
    ...audienceArg,
    /** The `zelto-locales` header (L10N-02). */
    locales: v.optional(v.string()),
    ...remoteArgs,
  },
  returns: readResponseV,
  handler: async (
    ctx,
    { token, target, path, params, environment, audience, locales, remoteResults },
  ) => {
    let caller: Reader;
    try {
      caller = await authorizeReader(ctx, token, target, environment, audience);
    } catch (error) {
      return { ...errorResponse(error), touchTokenId: null };
    }
    try {
      const options = readOptions(caller, params, locales);
      if (caller.token) assertCan(caller, "content:read", options.stage);
      // Remote fields and external records (lib/remoteContent.ts): the HTTP action runs the read
      // again with the remote data it asks for.
      const remote = await remoteContextFor(ctx, caller.environment._id, remoteResults);
      // What the read touches, for its cache headers and surrogate keys (lib/delivery.ts).
      const trace = new DeliveryTrace();
      trace.read(options.stage, false);
      const scope = {
        ...(await scopeOf(ctx, caller, options.stage, options.chain)),
        remote,
        // Reference and stage filters add the models and stages they read.
        delivery: trace,
        // Variants (lib/variants.ts): the reader's segments pick the variant each entry shows.
        ...(options.segments && options.segments.length > 0 ? { segments: options.segments } : {}),
      };
      if (remote.errors.length > 0) trace.noStore();
      // Visual editing: content source maps, for token reads only (lib/stega.ts); never stored.
      const maps = caller.token
        ? await createSourceMaps(ctx, caller.environment, restSourceMapRequest(params))
        : undefined;
      if (maps) trace.noStore();
      const respond = async (data: Record<string, unknown>) => {
        const body = maps ? sourceMapRestBody(maps, scope.snapshot, data) : data;
        const response = ok(
          200,
          remote.errors.length > 0 ? { ...body, remoteErrors: remote.errors } : body,
        );
        return {
          ...touching(caller, response),
          remote: remote.needs(),
          cache: await planCache(ctx, {
            environment: caller.environment,
            snapshot: scope.snapshot,
            trace,
            views: scope.views,
            token: caller.token,
            ...response,
          }),
        };
      };
      const model = modelOfCollection(scope.snapshot, path.collection);
      const publicModels = caller.token ? undefined : caller.publicModels;
      if (!model || (publicModels && !publicModels[model.apiId])) {
        throw new RestError("NOT_FOUND", `No collection "${path.collection}"`);
      }
      if (publicModels && !publicModels[model.apiId]?.includes(options.stage)) {
        throw new RestError(
          "FORBIDDEN",
          `${path.collection} isn't public in the ${options.stage} stage`,
        );
      }
      const output = {
        ...options,
        // Without a token, references to models that aren't public in this stage stay ids.
        ...(publicModels
          ? {
              readable: (modelApiId: string) =>
                publicModels[modelApiId]?.includes(options.stage) ?? false,
            }
          : {}),
      };
      // Versions (PUB-03, lib/versionHistory.ts): `/<id>/versions[/<revision>]`, tokens only.
      if (path.action === "versions") {
        if (!caller.token) throw new RestError("FORBIDDEN", "Reading versions needs an API token");
        const view = await findEntry(scope, model, path.id);
        const entry = await ctx.db.get(view.id);
        if (!entry) throw new RestError("NOT_FOUND", `No ${model.apiId} entry ${view.id}`);
        const iso = (time: number) => new Date(time).toISOString();
        if (path.revision === undefined) {
          const first = numberParam(params, "first") ?? 25;
          const skip = numberParam(params, "skip") ?? 0;
          if (first < 0 || first > MAX_HISTORY || skip < 0 || skip + first > 1000) {
            throw new RestError(
              "BAD_REQUEST",
              `first is 0 to ${MAX_HISTORY}, skip can't be negative and skip + first is at most 1,000`,
            );
          }
          const versions = await listVersions(scope, entry, model, {
            stages: caller.token.stages,
            first,
            skip,
          });
          return await respond({
            data: versions.map((version) => ({ ...version, createdAt: iso(version.createdAt) })),
            meta: { first, skip },
          });
        }
        const revision = Number(path.revision);
        const version = Number.isInteger(revision)
          ? await loadVersion(scope, entry, model, revision, caller.token.stages)
          : null;
        if (!version) throw new RestError("NOT_FOUND", `No version ${path.revision} of ${view.id}`);
        const { data, ...rest } = version;
        return await respond({ data: { ...rest, createdAt: iso(rest.createdAt), fields: data } });
      }
      if (path.action || path.revision !== undefined) {
        throw new RestError("METHOD_NOT_ALLOWED", `Use POST for ${path.action}`);
      }
      if (path.id !== undefined || model.kind === "singleton") {
        const view = await findEntry(scope, model, path.id);
        return await respond({ data: await entryJson(scope, view, output) });
      }
      const first = numberParam(params, "first");
      const last = numberParam(params, "last");
      const skip = numberParam(params, "skip");
      trace.list(model.id);
      // Cursor pages (lib/contentPages.ts): `after`/`before` take a page's cursors.
      const keys = whereKeys(model, scope.snapshot);
      const where = whereParam(params) ?? null;
      const page = await findPage(scope, model, keys, {
        where,
        orderBy: params.orderBy ?? null,
        distanceFrom: distanceFromParam(params),
        first: first ?? null,
        last: last ?? null,
        skip: skip ?? null,
        after: params.after ?? null,
        before: params.before ?? null,
      });
      const data = await Promise.all(page.edges.map((edge) => entryJson(scope, edge.view, output)));
      const counted =
        params.count === "true" ? await countEntries(scope, model, keys, { where }) : null;
      return await respond({
        data,
        meta: {
          ...(last === undefined ? { first: first ?? 25 } : { last }),
          skip: skip ?? 0,
          pageInfo: page.pageInfo,
          ...(counted ? { count: counted.count, countCapped: counted.capped } : {}),
        },
      });
    } catch (error) {
      return { ...errorResponse(error), touchTokenId: null };
    }
  },
});

export const openapi = internalQuery({
  args: {
    token: v.optional(v.string()),
    target: v.optional(publicTargetV),
    baseUrl: v.string(),
    ...environmentArg,
  },
  returns: readResponseV,
  handler: async (ctx, { token, target, baseUrl, environment }) => {
    try {
      const caller = await authorizeReader(ctx, token, target, environment);
      const snapshot = await loadSnapshot(ctx, caller.environment._id);
      const document = openApiDocument(
        caller.environment,
        snapshot,
        baseUrl,
        caller.token ? undefined : caller.publicModels,
      );
      return touching(caller, ok(200, document));
    } catch (error) {
      return { ...errorResponse(error), touchTokenId: null };
    }
  },
});

/** The JSON object a write sends, or {} for an empty body. */
function bodyObject(body: string | undefined): Record<string, unknown> {
  if (!body?.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new RestError("BAD_REQUEST", "The body must be a JSON object");
  }
  return Object.fromEntries(Object.entries(parsed));
}

const stringList = (value: unknown, name: string): string[] | undefined => {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new RestError("BAD_REQUEST", `${name} must be a list of strings`);
  }
  return value;
};

export const write = internalMutation({
  args: {
    token: v.string(),
    method: v.string(),
    path: pathV,
    params: paramsV,
    body: v.optional(v.string()),
    ...environmentArg,
    ...audienceArg,
  },
  returns: responseV,
  handler: async (
    ctx: MutationCtx,
    { token, method, path, params, body, environment: named, audience },
  ) => {
    try {
      const caller = await authorize(ctx, token, named, audience);
      if (isLastUseStale(caller.token)) {
        await ctx.db.patch(caller.token._id, { lastUsedAt: Date.now() });
      }
      const { environment } = caller;
      const snapshot = await loadSnapshot(ctx, environment._id);
      const model = modelOfCollection(snapshot, path.collection);
      if (!model) throw new RestError("NOT_FOUND", `No collection "${path.collection}"`);
      const userId = `${TOKEN_ACTOR}${caller.token._id}`;
      const locale = params.locale ?? environment.defaultLocale;
      const singleton = model.kind === "singleton";
      const target = { environment, userId };
      // Every write works on the draft: changes it, publishes it or answers it.
      requireStage(caller.token, DRAFT);
      // The entry a write returns, read fresh from `stage`, with `extra` fields beside `data`;
      // a token that can't read content gets its id only.
      const result = async (status: number, entryId: string, stage: string, extra = {}) => {
        if (!caller.token.permissions.includes("content:read")) {
          return ok(status, { data: { id: entryId }, ...extra });
        }
        const scope = await scopeOf(ctx, caller, stage, localeChain(environment, locale));
        const view = await findEntries(scope, model, whereKeys(model, snapshot), {
          where: { id: entryId },
          first: 1,
        });
        const data = view[0] ? await entryJson(scope, view[0], {}) : null;
        return ok(status, { data, ...extra });
      };
      const existing = async (stage: string) => {
        const scope = await scopeOf(ctx, caller, stage, localeChain(environment, locale));
        const view = await findEntry(scope, model, path.id);
        const entry = await ctx.db.get(view.id);
        if (!entry) throw new RestError("NOT_FOUND", `No ${model.apiId} entry ${view.id}`);
        return entry;
      };
      const hasId = path.id !== undefined || singleton;

      if (path.action === "publish" || path.action === "unpublish") {
        if (method !== "POST" || !hasId)
          throw new RestError("METHOD_NOT_ALLOWED", `POST to /<id>/${path.action}`);
        const options = bodyObject(body);
        const locales = stringList(options.locales, "locales");
        if (path.action === "publish") {
          const to = typeof options.to === "string" ? options.to : PUBLISHED;
          assertCan(caller, "content:publish", to);
          const entry = await existing(DRAFT);
          // Content the stage already holds makes no new revision (lib/entryWrites.ts).
          const revision = await publishEntry(ctx, { ...target, entry, locales, toStage: to });
          return await result(200, entry._id, to, { unchanged: revision === entry.revision });
        }
        const from = typeof options.from === "string" ? options.from : PUBLISHED;
        assertCan(caller, "content:publish", from);
        const entry = await existing(from);
        await unpublishEntry(ctx, { ...target, entry, fromStage: from, locales });
        return await result(200, entry._id, DRAFT);
      }
      // Review workflows: POST /<id>/transition { step, comment?, locale(s)? } (lib/workflowMoves.ts).
      if (path.action === "transition") {
        if (method !== "POST" || !hasId)
          throw new RestError("METHOD_NOT_ALLOWED", "POST to /<id>/transition");
        const options = bodyObject(body);
        if (typeof options.step !== "string") {
          throw new RestError(
            "BAD_REQUEST",
            "Send { step, comment?, locale?, locales? } with the step's API ID",
          );
        }
        // Per-locale workflows (docs/WORKFLOWS.md): `locale` or `locales` name what moves.
        const locales =
          typeof options.locale === "string"
            ? [options.locale]
            : stringList(options.locales, "locales");
        assertCan(caller, "content:update", DRAFT);
        const entry = await existing(DRAFT);
        // Its own transaction: a failed locale rolls back every locale (convex/workflows.ts).
        const moved: MoveResult & { locales?: MoveResult[] } = await ctx.runMutation(
          internal.workflows.moveAtomically,
          {
            entryId: entry._id,
            actorId: userId,
            step: options.step,
            ...(typeof options.comment === "string" ? { comment: options.comment } : {}),
            ...(locales ? { locales } : {}),
          },
        );
        return ok(200, { data: moved });
      }
      if (path.action !== undefined) throw new RestError("NOT_FOUND", `No action "${path.action}"`);

      if (method === "POST" && !hasId) {
        assertCan(caller, "content:create", DRAFT);
        const entryId = await createEntry(ctx, {
          ...target,
          modelApiId: model.apiId,
          locale,
          data: bodyObject(body),
        });
        return await result(201, entryId, DRAFT);
      }
      if ((method === "PATCH" && path.id !== undefined) || (method === "PUT" && singleton)) {
        let entry: Doc<"entries"> | null = null;
        try {
          entry = await existing(DRAFT);
        } catch (error) {
          if (!(singleton && error instanceof RestError && error.code === "NOT_FOUND")) throw error;
        }
        if (!entry) {
          assertCan(caller, "content:create", DRAFT);
          const entryId = await createEntry(ctx, {
            ...target,
            modelApiId: model.apiId,
            locale,
            data: bodyObject(body),
          });
          return await result(201, entryId, DRAFT);
        }
        assertCan(caller, "content:update", DRAFT);
        const changes = bodyObject(body);
        await updateDraft(ctx, {
          ...target,
          entry,
          locale,
          data: changes,
          // MCP clients are agents: their changes can be undone (lib/agentChanges.ts).
          ...(audience === "mcp" ? { agentFields: Object.keys(changes) } : {}),
        });
        return await result(200, entry._id, DRAFT);
      }
      if (method === "DELETE" && hasId) {
        assertCan(caller, "content:delete", DRAFT);
        const entry = await existing(DRAFT);
        await removeEntry(ctx, { ...target, entry });
        return { status: 204, body: "" };
      }
      throw new RestError(
        "METHOD_NOT_ALLOWED",
        `${method} isn't supported on /${collectionOf(model)}${path.id ? "/<id>" : ""}`,
      );
    } catch (error) {
      return errorResponse(error);
    }
  },
});
