import {
  applyOps,
  isDestructiveOp,
  SchemaError,
  type SchemaOp,
  schemaOpV,
  schemaSnapshotV,
} from "@zelto/core";
import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, internalQuery, type QueryCtx } from "./_generated/server";
import { authenticateToken, stageRefusal, type TokenAudience } from "./lib/apiTokens";
import { applyChangeset, proposeChangeset } from "./lib/changesets";
import { actorGuard, principalOf, restrictionsOf } from "./lib/contentRules";
import { tokenEnvironment } from "./lib/environments";
import {
  entryReader,
  findRows,
  listReleaseItems,
  readableReleaseError,
  runErrorOf,
  startRelease,
} from "./lib/publishing";
import { loadSnapshot } from "./lib/snapshot";
import { publishableStages } from "./lib/stages";
import { MAX_TERMS } from "./lib/taxonomies";
import { TOKEN_ACTOR } from "./lib/webhooks";

/**
 * The management API's schema endpoints, for the CLI: read an environment's schema, and apply
 * ops computed against one schema version. Calls are authenticated with an API token; writing
 * needs the token's schema:write permission. Results are `{ status, body }` for `http.ts`, with
 * errors as `{ error: { code, message, details? } }`.
 */

const responseV = v.object({ status: v.number(), body: v.string() });
type Response = { status: number; body: string };

const STATUS: Record<string, number> = {
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  STALE_CHANGESET: 409,
  CONFIRMATION_REQUIRED: 409,
  INVALID_SCHEMA: 422,
  VALIDATION_FAILED: 422,
};

const json = (status: number, body: unknown): Response => ({ status, body: JSON.stringify(body) });
const error = (code: string, message: string, details?: unknown) =>
  json(STATUS[code] ?? 400, {
    error: { code, message, ...(details === undefined ? {} : { details }) },
  });

async function caller(
  ctx: QueryCtx,
  secret: string,
  audience?: TokenAudience,
): Promise<{ token: Doc<"apiTokens">; environment: Doc<"environments"> } | Response> {
  const token = await authenticateToken(ctx, secret, audience);
  if (!token) return error("UNAUTHENTICATED", "Invalid or expired API token");
  const [environment, project] = await Promise.all([
    tokenEnvironment(ctx, token),
    ctx.db.get(token.projectId),
  ]);
  if (!environment || !project) return error("NOT_FOUND", "Environment not found");
  return { token, environment };
}

/** The token's environment and its schema, at its current version. */
export const schema = internalQuery({
  args: { token: v.string() },
  returns: responseV,
  handler: async (ctx, { token: secret }) => {
    const auth = await caller(ctx, secret);
    if ("status" in auth) return auth;
    const { environment } = auth;
    const project = await ctx.db.get(environment.projectId);
    const snapshot = await loadSnapshot(ctx, environment._id);
    return json(200, {
      project: project?.slug ?? null,
      environment: environment.apiId,
      schemaVersion: environment.schemaVersion,
      snapshot,
    });
  },
});

/**
 * Proposes `ops` as a changeset made in code and applies it, only while the schema is still at
 * `baseSchemaVersion` (the version the plan was made against), and with `confirmDestructive`
 * when it deletes or moves content.
 */
export const applySchema = internalMutation({
  args: {
    token: v.string(),
    title: v.string(),
    baseSchemaVersion: v.number(),
    ops: v.array(schemaOpV),
    confirmDestructive: v.boolean(),
  },
  returns: responseV,
  handler: async (ctx, args) => {
    const auth = await caller(ctx, args.token);
    if ("status" in auth) return auth;
    const { token, environment } = auth;
    if (!token.permissions.includes("schema:write")) {
      return error("FORBIDDEN", "This token can't change the schema: give it schema:write");
    }
    const userId = `${TOKEN_ACTOR}${token._id}`;
    if (await restrictionsOf(ctx, environment.projectId, principalOf(userId))) {
      return error(
        "FORBIDDEN",
        "This token follows a role limited to some content, so it can't change the schema",
      );
    }
    if (environment.schemaVersion !== args.baseSchemaVersion) {
      return error("STALE_CHANGESET", "The schema changed since this plan was made: plan again", {
        baseSchemaVersion: args.baseSchemaVersion,
        schemaVersion: environment.schemaVersion,
      });
    }
    // Every refusal happens before anything is written, so a refused plan leaves no changeset.
    const ops: SchemaOp[] = args.ops;
    const snapshot = await loadSnapshot(ctx, environment._id);
    try {
      applyOps(snapshot, ops);
    } catch (cause) {
      if (cause instanceof SchemaError) {
        return error(
          "INVALID_SCHEMA",
          "The schema change is invalid",
          cause.issues.map((issue) => ({ ...issue })),
        );
      }
      throw cause;
    }
    const destructive = ops.filter((op) => isDestructiveOp(op, snapshot));
    if (destructive.length > 0 && !args.confirmDestructive) {
      return error(
        "CONFIRMATION_REQUIRED",
        "This plan deletes or moves content; confirm to apply it",
        { ops: destructive },
      );
    }
    const changesetId = await proposeChangeset(ctx, {
      environment,
      userId,
      title: args.title,
      source: "code",
      ops,
    });
    const changeset = await ctx.db.get(changesetId);
    if (!changeset) return error("NOT_FOUND", "Changeset not found");
    const { schemaVersion } = await applyChangeset(ctx, {
      changeset,
      environment,
      userId,
      confirmDestructive: args.confirmDestructive,
    });
    return json(200, { changesetId, schemaVersion });
  },
});

/** Terms a session's context carries per taxonomy; `taxonomyTerms` has them all. */
const CONTEXT_TERMS = 100;

const contextTermV = v.object({
  id: v.string(),
  apiId: v.string(),
  name: v.string(),
  parentId: v.union(v.string(), v.null()),
});

/** A taxonomy's terms, siblings in order, up to `limit`. */
async function termRows(
  ctx: QueryCtx,
  environment: Doc<"environments">,
  taxonomyId: string,
  limit: number,
) {
  return await ctx.db
    .query("taxonomyTerms")
    .withIndex("by_taxonomy_parent", (q) =>
      q.eq("environmentId", environment._id).eq("taxonomyId", taxonomyId),
    )
    .take(limit);
}

/**
 * What an MCP session works with: the token's permissions, its environment's name, the schema,
 * and each taxonomy's first terms (docs/TAXONOMIES.md). Errors are a response, like the other
 * management functions.
 */
export const context = internalQuery({
  args: { token: v.string() },
  returns: v.union(
    responseV,
    v.object({
      permissions: v.array(v.string()),
      environment: v.string(),
      /** The environment's stages the token may read, and those it may publish to. */
      stages: v.array(v.string()),
      publishStages: v.array(v.string()),
      snapshot: schemaSnapshotV,
      /** By taxonomy apiId; `truncated` when it has more than these. */
      taxonomies: v.array(
        v.object({ apiId: v.string(), terms: v.array(contextTermV), truncated: v.boolean() }),
      ),
    }),
  ),
  handler: async (ctx, { token: secret }) => {
    // MCP only: OAuth tokens issued for the MCP server work here too (lib/apiTokens.ts).
    const auth = await caller(ctx, secret, "mcp");
    if ("status" in auth) return auth;
    const snapshot = await loadSnapshot(ctx, auth.environment._id);
    const taxonomies = await Promise.all(
      (snapshot.taxonomies ?? []).map(async (taxonomy) => {
        const rows = await termRows(ctx, auth.environment, taxonomy.id, CONTEXT_TERMS + 1);
        return {
          apiId: taxonomy.apiId,
          terms: rows.slice(0, CONTEXT_TERMS).map((row) => ({
            id: row.termId,
            apiId: row.apiId,
            name: row.name,
            parentId: row.parentId,
          })),
          truncated: rows.length > CONTEXT_TERMS,
        };
      }),
    );
    return {
      permissions: auth.token.permissions,
      environment: auth.environment.apiId,
      stages: auth.environment.stages
        .map((stage) => stage.apiId)
        .filter((stage) => auth.token.stages.includes(stage)),
      publishStages: await publishableStages(
        ctx,
        auth.environment,
        `${TOKEN_ACTOR}${auth.token._id}`,
      ),
      snapshot,
      taxonomies,
    };
  },
});

/** Every term of a taxonomy (named by apiId), flat with parent ids: MCP's `list_terms`. */
export const taxonomyTerms = internalQuery({
  args: { token: v.string(), taxonomy: v.string() },
  returns: responseV,
  handler: async (ctx, args) => {
    const auth = await caller(ctx, args.token, "mcp");
    if ("status" in auth) return auth;
    if (!auth.token.permissions.includes("content:read")) {
      return error("FORBIDDEN", "This token can't read content: give it content:read");
    }
    const snapshot = await loadSnapshot(ctx, auth.environment._id);
    const taxonomy = snapshot.taxonomies?.find((candidate) => candidate.apiId === args.taxonomy);
    if (!taxonomy) return error("NOT_FOUND", `There's no taxonomy "${args.taxonomy}"`);
    const rows = await termRows(ctx, auth.environment, taxonomy.id, MAX_TERMS);
    return json(200, {
      taxonomy: taxonomy.apiId,
      terms: rows.map((row) => ({
        id: row.termId,
        apiId: row.apiId,
        name: row.name,
        ...(row.names ? { names: row.names } : {}),
        parentId: row.parentId,
        position: row.position,
      })),
    });
  },
});

/**
 * Stores ops as a draft changeset for a person to review in the Studio; nothing changes until
 * they apply it. Agents (MCP) propose schema changes this way.
 */
export const proposeSchema = internalMutation({
  args: { token: v.string(), title: v.string(), ops: v.array(schemaOpV) },
  returns: responseV,
  handler: async (ctx, args) => {
    const auth = await caller(ctx, args.token, "mcp");
    if ("status" in auth) return auth;
    const { token, environment } = auth;
    if (!token.permissions.includes("schema:write")) {
      return error("FORBIDDEN", "This token can't change the schema: give it schema:write");
    }
    const ops: SchemaOp[] = args.ops;
    const snapshot = await loadSnapshot(ctx, environment._id);
    try {
      applyOps(snapshot, ops);
    } catch (cause) {
      if (cause instanceof SchemaError) {
        return error(
          "INVALID_SCHEMA",
          "The schema change is invalid",
          cause.issues.map((issue) => ({ ...issue })),
        );
      }
      throw cause;
    }
    const changesetId = await proposeChangeset(ctx, {
      environment,
      userId: `${TOKEN_ACTOR}${token._id}`,
      title: args.title,
      source: "agent",
      ops,
    });
    return json(200, {
      changesetId,
      destructive: ops.some((op) => isDestructiveOp(op, snapshot)),
    });
  },
});

/**
 * Releases and scheduled actions for the management API (`GET /management/v1/releases`,
 * `GET /management/v1/schedules`, `POST /management/v1/releases/run`); see docs/PUBLISHING.md.
 * Reading needs content:read, running a release content:publish; a release runs as the token.
 * They plan what happens to drafts, so reading them takes a token that reads DRAFT. Items in other
 * stages than it reads, and on entries its role can't read, are left out; a release says how many,
 * and whether it has more items than one request looks at (`truncated`).
 */
export const releases = internalQuery({
  args: { token: v.string() },
  returns: responseV,
  handler: async (ctx, { token: secret }) => {
    const auth = await caller(ctx, secret);
    if ("status" in auth) return auth;
    if (!auth.token.permissions.includes("content:read")) {
      return error("FORBIDDEN", "This token can't read content");
    }
    const refusal = stageRefusal(auth.token, "DRAFT");
    if (refusal) return error("FORBIDDEN", refusal);
    const rows = await ctx.db
      .query("releases")
      .withIndex("by_env_runAt", (q) => q.eq("environmentId", auth.environment._id))
      .take(200);
    const guard = await actorGuard(ctx, auth.environment, `${TOKEN_ACTOR}${auth.token._id}`);
    const itemsOf = await listReleaseItems(ctx, {
      guard,
      stages: auth.token.stages,
      releases: rows,
    });
    const releases = rows.map((release) => {
      const { items, hidden, truncated } = itemsOf(release);
      return {
        id: release._id,
        name: release.name,
        status: release.status,
        runAt: release.runAt === undefined ? null : new Date(release.runAt).toISOString(),
        allowBatched: release.allowBatched,
        error: readableReleaseError(guard, release) ?? null,
        items: items.map((item) => ({
          entryId: item.entryId,
          action: item.action,
          stage: item.stage,
          locales: item.locales ?? null,
          status: item.status,
          error: item.error ?? null,
        })),
        hidden,
        truncated,
      };
    });
    return json(200, { releases });
  },
});

/** Pending scheduled actions in one answer, and looked at for ones the token can read. */
const MAX_SCHEDULES = 200;
const SCHEDULE_SCAN = 1000;

export const schedules = internalQuery({
  args: { token: v.string() },
  returns: responseV,
  handler: async (ctx, { token: secret }) => {
    const auth = await caller(ctx, secret);
    if ("status" in auth) return auth;
    if (!auth.token.permissions.includes("content:read")) {
      return error("FORBIDDEN", "This token can't read content");
    }
    const refusal = stageRefusal(auth.token, "DRAFT");
    if (refusal) return error("FORBIDDEN", refusal);
    const guard = await actorGuard(ctx, auth.environment, `${TOKEN_ACTOR}${auth.token._id}`);
    const canRead = entryReader(ctx, guard);
    const shown = await findRows(
      ctx,
      ctx.db
        .query("scheduledActions")
        .withIndex("by_env_status_runAt", (q) =>
          q.eq("environmentId", auth.environment._id).eq("status", "pending"),
        ),
      { take: MAX_SCHEDULES, scan: SCHEDULE_SCAN },
      async (row) =>
        auth.token.stages.includes(row.stage) && (await canRead(row.entryId)) ? [row] : [],
    );
    return json(200, {
      schedules: shown.map((schedule) => ({
        id: schedule._id,
        entryId: schedule.entryId,
        action: schedule.action,
        stage: schedule.stage,
        locales: schedule.locales ?? null,
        runAt: new Date(schedule.runAt).toISOString(),
        status: schedule.status,
      })),
    });
  },
});

export const runRelease = internalMutation({
  args: { token: v.string(), releaseId: v.string() },
  returns: responseV,
  handler: async (ctx, args) => {
    const auth = await caller(ctx, args.token);
    if ("status" in auth) return auth;
    if (!auth.token.permissions.includes("content:publish")) {
      return error("FORBIDDEN", "This token can't publish: give it content:publish");
    }
    const releaseId = ctx.db.normalizeId("releases", args.releaseId);
    const release = releaseId ? await ctx.db.get(releaseId) : null;
    if (!release || release.environmentId !== auth.environment._id) {
      return error("NOT_FOUND", "Release not found");
    }
    try {
      await startRelease(ctx, release, `${TOKEN_ACTOR}${auth.token._id}`);
    } catch (cause) {
      const failure = runErrorOf(cause);
      return error(failure.code, failure.message);
    }
    return json(202, { id: release._id, status: "running" });
  },
});
