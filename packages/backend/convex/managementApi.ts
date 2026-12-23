import { schemaOpV } from "@zelto/core";
import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, internalQuery, type QueryCtx } from "./_generated/server";
import { requireAnyOf, tokenCaller } from "./configAsCode";
import { applyChangeset, proposeChangeset } from "./lib/changesets";
import { fail } from "./lib/errors";
import {
  createApiToken,
  managedToken,
  revokeApiToken,
  setTokenIpAllowlist,
  tokenOrigin,
} from "./lib/tokenAdmin";
import { TOKEN_ACTOR } from "./lib/webhooks";

/**
 * The management API's token and changeset endpoints (API-08, docs/MANAGEMENT-API.md), shared
 * by REST (`/management/v1/tokens…`, `/management/v1/changesets…`, lib/managementHttp.ts) and
 * GraphQL (`/management/graphql`, lib/managementGraphql.ts). The caller is an API token acting
 * on its environment; errors are thrown as ConvexErrors, answered as `{ error }` or GraphQL
 * errors with the same code.
 */

const isoOrNull = (time: number | undefined) =>
  time === undefined ? null : new Date(time).toISOString();

async function tokenView(ctx: QueryCtx, token: Doc<"apiTokens">) {
  const role = token.roleId ? await ctx.db.get(token.roleId) : null;
  const { publishStages, createdBy } = await tokenOrigin(ctx, token);
  return {
    id: token._id,
    name: token.name,
    prefix: token.prefix,
    permissions: token.permissions,
    stages: token.stages,
    publishStages,
    createdBy,
    role: role?.key ?? null,
    alias: token.alias ?? null,
    ipAllowlist: token.ipAllowlist ?? [],
    createdAt: new Date(token._creationTime).toISOString(),
    expiresAt: isoOrNull(token.expiresAt),
    lastUsedAt: isoOrNull(token.lastUsedAt),
  };
}

const changesetView = (changeset: Doc<"schemaChangesets">) => ({
  id: changeset._id,
  title: changeset.title,
  source: changeset.source,
  status: changeset.status,
  destructive: changeset.destructive,
  baseSchemaVersion: changeset.baseSchemaVersion,
  ops: changeset.ops,
  createdAt: new Date(changeset._creationTime).toISOString(),
  appliedAt: isoOrNull(changeset.appliedAt),
});

/** The calling token itself: what it is, where it acts and what it may do. */
export const viewer = internalQuery({
  args: { token: v.string() },
  handler: async (ctx, args) => {
    const { token, environment } = await tokenCaller(ctx, args.token);
    const project = await ctx.db.get(environment.projectId);
    return {
      project: project?.slug ?? null,
      environment: environment.apiId,
      schemaVersion: environment.schemaVersion,
      token: await tokenView(ctx, token),
    };
  },
});

/** The API tokens of the caller's environment (not preview or app session tokens). */
export const tokens = internalQuery({
  args: { token: v.string() },
  handler: async (ctx, args) => {
    const { token, environment } = await tokenCaller(ctx, args.token);
    requireAnyOf(token, ["settings:read", "settings:write"], "list tokens");
    const rows = await ctx.db
      .query("apiTokens")
      .withIndex("by_project", (q) => q.eq("projectId", environment.projectId))
      .take(1000);
    return {
      tokens: await Promise.all(
        rows
          .filter((row) => row.environmentId === environment._id && row.kind === undefined)
          .map((row) => tokenView(ctx, row)),
      ),
    };
  },
});

/**
 * Creates a token on the caller's environment (and alias, if it follows one). Needs
 * settings:write; the new token gets no permission, stage or address the caller lacks, and
 * expires no later than it. `role` is a custom role's key.
 */
export const createToken = internalMutation({
  args: {
    token: v.string(),
    name: v.string(),
    permissions: v.array(v.string()),
    stages: v.array(v.string()),
    expiresAt: v.optional(v.string()),
    role: v.optional(v.string()),
    ipAllowlist: v.optional(v.array(v.string())),
  },
  handler: async (ctx, { token: secret, role: roleKey, expiresAt: expiry, ...input }) => {
    const { token, environment } = await tokenCaller(ctx, secret);
    requireAnyOf(token, ["settings:write"], "create tokens");
    const expiresAt = expiry === undefined ? undefined : Date.parse(expiry);
    if (expiresAt !== undefined && Number.isNaN(expiresAt)) {
      fail("VALIDATION_FAILED", "expiresAt must be an ISO 8601 date and time");
    }
    const role = roleKey
      ? await ctx.db
          .query("roles")
          .withIndex("by_project_key", (q) =>
            q.eq("projectId", environment.projectId).eq("key", roleKey),
          )
          .unique()
      : null;
    if (roleKey && !role) fail("NOT_FOUND", `Role "${roleKey}" not found`);
    const { tokenId, token: created } = await createApiToken(
      ctx,
      { kind: "token", token },
      environment,
      token.alias ?? null,
      { ...input, expiresAt, ...(role ? { roleId: role._id } : {}) },
    );
    const row = await ctx.db.get(tokenId);
    if (!row) fail("NOT_FOUND", "Token not found");
    return { token: created, apiToken: await tokenView(ctx, row) };
  },
});

/** Revokes a token of the caller's environment that has no permission the caller lacks. */
export const revokeToken = internalMutation({
  args: { token: v.string(), id: v.string() },
  handler: async (ctx, args) => {
    const { token } = await tokenCaller(ctx, args.token);
    requireAnyOf(token, ["settings:write"], "revoke tokens");
    const tokenId = ctx.db.normalizeId("apiTokens", args.id);
    if (!tokenId) fail("NOT_FOUND", "Token not found");
    const admin = { kind: "token", token } as const;
    await revokeApiToken(ctx, admin, await managedToken(ctx, admin, tokenId));
    return { id: tokenId, revoked: true };
  },
});

/** Replaces the IP allowlist of a token the caller manages; empty: usable from anywhere. */
export const restrictToken = internalMutation({
  args: { token: v.string(), id: v.string(), ipAllowlist: v.array(v.string()) },
  handler: async (ctx, args) => {
    const { token } = await tokenCaller(ctx, args.token);
    requireAnyOf(token, ["settings:write"], "change tokens");
    const tokenId = ctx.db.normalizeId("apiTokens", args.id);
    if (!tokenId) fail("NOT_FOUND", "Token not found");
    const admin = { kind: "token", token } as const;
    const target = await managedToken(ctx, admin, tokenId);
    await setTokenIpAllowlist(ctx, admin, target, args.ipAllowlist);
    const row = await ctx.db.get(tokenId);
    if (!row) fail("NOT_FOUND", "Token not found");
    return await tokenView(ctx, row);
  },
});

const statusV = v.union(v.literal("draft"), v.literal("applied"), v.literal("discarded"));

/** The environment's latest changesets (50), newest first; `status` narrows them. */
export const changesets = internalQuery({
  args: { token: v.string(), status: v.optional(statusV) },
  handler: async (ctx, args) => {
    const { token, environment } = await tokenCaller(ctx, args.token);
    requireAnyOf(token, ["schema:write", "content:read"], "read changesets");
    const status = args.status;
    const rows = await ctx.db
      .query("schemaChangesets")
      .withIndex("by_env_status", (q) =>
        status
          ? q.eq("environmentId", environment._id).eq("status", status)
          : q.eq("environmentId", environment._id),
      )
      .order("desc")
      .take(50);
    return { changesets: rows.map(changesetView) };
  },
});

/** The changeset `id` names in the caller's environment. */
async function changesetOf(ctx: QueryCtx, environment: Doc<"environments">, id: string) {
  const changesetId = ctx.db.normalizeId("schemaChangesets", id);
  const changeset = changesetId ? await ctx.db.get(changesetId) : null;
  if (!changeset || changeset.environmentId !== environment._id) {
    fail("NOT_FOUND", "Changeset not found");
  }
  return changeset;
}

/** Validates ops against the schema (dry run) and stores them as a draft for review. */
export const propose = internalMutation({
  args: { token: v.string(), title: v.string(), ops: v.array(schemaOpV) },
  handler: async (ctx, args) => {
    const { token, environment } = await tokenCaller(ctx, args.token);
    requireAnyOf(token, ["schema:write"], "change the schema");
    const changesetId = await proposeChangeset(ctx, {
      environment,
      userId: `${TOKEN_ACTOR}${token._id}`,
      title: args.title.trim() || "Management API",
      source: "code",
      ops: args.ops,
    });
    return changesetView(await changesetOf(ctx, environment, changesetId));
  },
});

/** Applies a draft changeset; destructive ones need `confirmDestructive`. */
export const apply = internalMutation({
  args: { token: v.string(), id: v.string(), confirmDestructive: v.boolean() },
  handler: async (ctx, args) => {
    const { token, environment } = await tokenCaller(ctx, args.token);
    requireAnyOf(token, ["schema:write"], "change the schema");
    const changeset = await changesetOf(ctx, environment, args.id);
    const { schemaVersion } = await applyChangeset(ctx, {
      changeset,
      environment,
      userId: `${TOKEN_ACTOR}${token._id}`,
      confirmDestructive: args.confirmDestructive,
    });
    return {
      changeset: changesetView(await changesetOf(ctx, environment, args.id)),
      schemaVersion,
    };
  },
});

export const discard = internalMutation({
  args: { token: v.string(), id: v.string() },
  handler: async (ctx, args) => {
    const { token, environment } = await tokenCaller(ctx, args.token);
    requireAnyOf(token, ["schema:write"], "change the schema");
    const changeset = await changesetOf(ctx, environment, args.id);
    if (changeset.status !== "draft") {
      fail("CONFLICT", `The changeset is already ${changeset.status}`);
    }
    await ctx.db.patch(changeset._id, { status: "discarded" });
    return changesetView({ ...changeset, status: "discarded" });
  },
});
