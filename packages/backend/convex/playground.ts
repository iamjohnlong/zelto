import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation } from "./_generated/server";
import { actingFor, requirePermission } from "./lib/access";
import { listAliases } from "./lib/environments";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { isLockedDown } from "./lib/persistedQueries";
import { publishableStages } from "./lib/stages";
import { createApiToken, revokeApiToken, TOKEN_PERMISSIONS } from "./lib/tokenAdmin";

/**
 * The API playground's own functions (DX-03, docs/CONTENT-API.md#playground): what its controls
 * offer in an environment, and the temporary API tokens members create there to run a request
 * as a token. Such a token is an ordinary API token (listed and revocable under Settings → API
 * tokens, audited like any other) that always expires within a day; `playgroundTokens` remembers
 * who made it, so they can list and revoke theirs here, and a cron deletes it once expired.
 */

/** What a temporary token may do; `write` and `manage` are cut down to what its creator holds. */
export const PLAYGROUND_SCOPES = {
  /** Read published content: what a production frontend's token sees. */
  published: { permissions: ["content:read"], stages: "published" },
  /** Read every stage: what a preview frontend's token sees. */
  preview: { permissions: ["content:read"], stages: "all" },
  /** Read and write content in every stage. */
  write: {
    permissions: [
      "content:read",
      "content:create",
      "content:update",
      "content:delete",
      "content:publish",
    ],
    stages: "all",
  },
  /** Everything a token can hold: content, schema and settings, for the Management API. */
  manage: { permissions: Object.keys(TOKEN_PERMISSIONS), stages: "all" },
} as const;

const scopeV = v.union(
  v.literal("published"),
  v.literal("preview"),
  v.literal("write"),
  v.literal("manage"),
);

const SCOPE_LABEL: Record<keyof typeof PLAYGROUND_SCOPES, string> = {
  published: "read published",
  preview: "read all stages",
  write: "read and write",
  manage: "manage",
};

export const MIN_TOKEN_MINUTES = 5;
export const MAX_TOKEN_MINUTES = 24 * 60;
/** Live temporary tokens one member may hold in a project: one more ends the oldest. */
export const MAX_LIVE_TOKENS = 10;
const PURGE_BATCH = 100;

const temporaryTokenV = v.object({
  tokenId: v.id("apiTokens"),
  name: v.string(),
  scope: v.string(),
  permissions: v.array(v.string()),
  stages: v.array(v.string()),
  /** The environment apiId it reads, or the alias it follows. */
  environment: v.string(),
  expiresAt: v.number(),
});

/**
 * What the playground offers in an environment: the project's environments and aliases, the
 * environment's releases and segments, what it makes public, whether lockdown is on, what the
 * caller may do there, and the caller's live temporary tokens (never their secrets).
 */
export const context = query({
  args: { environmentId: v.id("environments") },
  returns: v.object({
    canCreateTokens: v.boolean(),
    canShare: v.boolean(),
    canPersist: v.boolean(),
    lockdown: v.boolean(),
    environments: v.array(
      v.object({
        _id: v.id("environments"),
        apiId: v.string(),
        displayName: v.string(),
        isPrimary: v.boolean(),
      }),
    ),
    aliases: v.array(
      v.object({ name: v.string(), environment: v.string(), environmentId: v.id("environments") }),
    ),
    /** Models anyone may read without a token, with the stages they're public in. */
    publicModels: v.array(v.object({ apiId: v.string(), stages: v.array(v.string()) })),
    /** The environment's stages and locales, default locale first. */
    stages: v.array(v.string()),
    locales: v.array(v.object({ code: v.string(), displayName: v.string() })),
    releases: v.array(v.object({ id: v.id("releases"), name: v.string(), status: v.string() })),
    segments: v.array(v.object({ apiId: v.string(), name: v.string() })),
    tokens: v.array(temporaryTokenV),
  }),
  handler: async (ctx, { environmentId }) => {
    const environment = await ctx.db.get(environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    const { projectId } = environment;
    const { userId, permissions } = await requirePermission(ctx, projectId, "content:read");
    const [environments, aliases, publicAccess, releases, segments, mine] = await Promise.all([
      ctx.db
        .query("environments")
        .withIndex("by_project_apiId", (q) => q.eq("projectId", projectId))
        .take(100),
      listAliases(ctx, projectId),
      ctx.db
        .query("publicAccess")
        .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
        .unique(),
      ctx.db
        .query("releases")
        .withIndex("by_env_runAt", (q) => q.eq("environmentId", environmentId))
        .take(200),
      ctx.db
        .query("segments")
        .withIndex("by_env_apiId", (q) => q.eq("environmentId", environmentId))
        .take(200),
      ctx.db
        .query("playgroundTokens")
        .withIndex("by_user_project", (q) => q.eq("userId", userId).eq("projectId", projectId))
        .take(MAX_LIVE_TOKENS * 2),
    ]);
    const models = await ctx.db
      .query("models")
      .withIndex("by_env_modelId", (q) => q.eq("environmentId", environmentId))
      .take(1000);
    const now = Date.now();
    const tokens = [];
    for (const row of mine) {
      const token = row.expiresAt > now ? await ctx.db.get(row.tokenId) : null;
      if (!token) continue;
      tokens.push({
        tokenId: token._id,
        name: token.name,
        scope: row.scope,
        permissions: token.permissions,
        stages: token.stages,
        environment:
          token.alias ??
          environments.find((candidate) => candidate._id === token.environmentId)?.apiId ??
          "",
        expiresAt: row.expiresAt,
      });
    }
    return {
      canCreateTokens: permissions.includes("settings:write"),
      canShare: permissions.includes("settings:write"),
      canPersist: permissions.includes("settings:write"),
      lockdown: await isLockedDown(ctx, environmentId),
      environments: environments
        .sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.apiId.localeCompare(b.apiId))
        .map(({ _id, apiId, displayName, isPrimary }) => ({ _id, apiId, displayName, isPrimary })),
      aliases: aliases.map(({ name, environment: target, environmentId: targetId }) => ({
        name,
        environment: target,
        environmentId: targetId,
      })),
      publicModels: (publicAccess?.models ?? []).flatMap((entry) => {
        const model = models.find((candidate) => candidate.modelId === entry.modelId);
        const stages = entry.stages.filter((stage) =>
          environment.stages.some((candidate) => candidate.apiId === stage),
        );
        return model && model.kind !== "component" && stages.length > 0
          ? [{ apiId: model.apiId, stages }]
          : [];
      }),
      stages: environment.stages.map((stage) => stage.apiId),
      locales: environment.locales
        .map(({ code, displayName }) => ({ code, displayName }))
        .sort(
          (a, b) =>
            Number(b.code === environment.defaultLocale) -
            Number(a.code === environment.defaultLocale),
        ),
      // A release that ran has nothing left to preview.
      releases: releases
        .filter((release) => release.status !== "done")
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((release) => ({ id: release._id, name: release.name, status: release.status })),
      segments: segments.map(({ apiId, name }) => ({ apiId, name })),
      tokens,
    };
  },
});

/**
 * Creates a temporary API token to run playground requests as, and returns its secret once.
 * Like every token it takes `settings:write`, and it can't do more than its creator: `scope`
 * names what it's for, cut down to the creator's own permissions. It expires within a day.
 */
export const createToken = mutation({
  args: {
    environmentId: v.id("environments"),
    /** An alias of the project for the token to follow; it must point at `environmentId`. */
    alias: v.optional(v.string()),
    scope: scopeV,
    expiresInMinutes: v.number(),
  },
  returns: v.object({ ...temporaryTokenV.fields, token: v.string() }),
  handler: async (ctx, { environmentId, alias, scope, expiresInMinutes }) => {
    const environment = await ctx.db.get(environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    const { projectId } = environment;
    const { userId, permissions: held } = await requirePermission(ctx, projectId, "settings:write");
    if (
      !Number.isInteger(expiresInMinutes) ||
      expiresInMinutes < MIN_TOKEN_MINUTES ||
      expiresInMinutes > MAX_TOKEN_MINUTES
    ) {
      fail(
        "VALIDATION_FAILED",
        `A temporary token lasts ${MIN_TOKEN_MINUTES} minutes to 24 hours`,
        { field: "expiresInMinutes" },
      );
    }
    if (alias !== undefined) {
      const aliases = await listAliases(ctx, projectId);
      if (!aliases.some((row) => row.name === alias && row.environmentId === environmentId)) {
        fail("NOT_FOUND", `Alias "${alias}" doesn't point at this environment`);
      }
    }
    const now = Date.now();
    const mine = await ctx.db
      .query("playgroundTokens")
      .withIndex("by_user_project", (q) => q.eq("userId", userId).eq("projectId", projectId))
      .take(MAX_LIVE_TOKENS * 2);
    const live = mine.filter((row) => row.expiresAt > now);
    for (const row of live.slice(0, Math.max(0, live.length - MAX_LIVE_TOKENS + 1))) {
      const token = await ctx.db.get(row.tokenId);
      if (token) {
        await revokeApiToken(ctx, { kind: "user", userId, permissions: held }, token, "limit");
      }
      await ctx.db.delete(row._id);
    }
    const preset = PLAYGROUND_SCOPES[scope];
    // The read-only scopes are exactly what they say; the wider ones stop at the creator's own.
    // Publishing is one of them only where they may publish to some stage here.
    const publishes = (await publishableStages(ctx, environment, userId)).length > 0;
    const permissions =
      scope === "write" || scope === "manage"
        ? preset.permissions.filter(
            (permission) =>
              held.some((own) => own === permission) &&
              (permission !== "content:publish" || publishes),
          )
        : [...preset.permissions];
    const stages =
      preset.stages === "published"
        ? ["PUBLISHED"]
        : environment.stages.map((stage) => stage.apiId);
    const expiresAt = now + expiresInMinutes * 60_000;
    const name = `Playground (${SCOPE_LABEL[scope]})`;
    const created = await createApiToken(
      ctx,
      { kind: "user", userId, permissions: held },
      environment,
      alias ?? null,
      {
        name,
        permissions,
        stages,
        expiresAt,
        actsFor: await actingFor(ctx, projectId, userId),
      },
    );
    await ctx.db.insert("playgroundTokens", {
      projectId,
      tokenId: created.tokenId,
      userId,
      scope,
      expiresAt,
    });
    return {
      ...created,
      name,
      scope,
      permissions,
      stages,
      environment: alias ?? environment.apiId,
      expiresAt,
    };
  },
});

/** Revokes a temporary token the caller created in the playground. */
export const revokeToken = mutation({
  args: { tokenId: v.id("apiTokens") },
  returns: v.null(),
  handler: async (ctx, { tokenId }) => {
    const row = await ctx.db
      .query("playgroundTokens")
      .withIndex("by_token", (q) => q.eq("tokenId", tokenId))
      .unique();
    if (!row) fail("NOT_FOUND", "Token not found");
    // Taking access away needs no more than being in the project: the token was the caller's.
    const { userId, permissions } = await requirePermission(ctx, row.projectId, "content:read");
    if (row.userId !== userId) fail("NOT_FOUND", "Token not found");
    const token = await ctx.db.get(tokenId);
    if (token) await revokeApiToken(ctx, { kind: "user", userId, permissions }, token);
    await ctx.db.delete(row._id);
    return null;
  },
});

/** Deletes expired temporary tokens; runs from a cron and continues while there are more. */
export const purgeExpired = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const expired = await ctx.db
      .query("playgroundTokens")
      .withIndex("by_expiry", (q) => q.lte("expiresAt", Date.now()))
      .take(PURGE_BATCH);
    for (const row of expired) {
      // Already useless: an expired token authenticates nothing (lib/apiTokens.ts).
      if (await ctx.db.get(row.tokenId)) await ctx.db.delete(row.tokenId);
      await ctx.db.delete(row._id);
    }
    if (expired.length === PURGE_BATCH) {
      await ctx.scheduler.runAfter(0, internal.playground.purgeExpired, {});
    }
    return null;
  },
});
