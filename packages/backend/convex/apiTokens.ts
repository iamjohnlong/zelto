import { ipAllowed } from "@zelto/core";
import { v } from "convex/values";
import { internalMutation, internalQuery } from "./_generated/server";
import { requirePermission } from "./lib/access";
import { findToken, isLastUseStale } from "./lib/apiTokens";
import { findAlias } from "./lib/environments";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import {
  createApiToken,
  managedToken,
  revokeApiToken,
  setTokenIpAllowlist,
  tokenOrigin,
} from "./lib/tokenAdmin";

const tokenV = v.object({
  _id: v.id("apiTokens"),
  _creationTime: v.number(),
  environmentId: v.id("environments"),
  name: v.string(),
  prefix: v.string(),
  permissions: v.array(v.string()),
  stages: v.array(v.string()),
  expiresAt: v.optional(v.number()),
  lastUsedAt: v.optional(v.number()),
  /** The stages it may publish to now; empty when it can't publish. */
  publishStages: v.array(v.string()),
  /** The member, or the token, it was made by; `name` is null once they're gone. */
  createdBy: v.object({
    kind: v.union(v.literal("user"), v.literal("token")),
    id: v.string(),
    name: v.union(v.string(), v.null()),
  }),
  /** The custom role whose content rules and field access the token follows. */
  roleId: v.optional(v.id("roles")),
  /** The environment alias the token follows (ENV-02); it reads whatever the alias points at. */
  alias: v.optional(v.string()),
  /** The app installation this is the token of ("App: <name>", docs/APPS.md). */
  appInstallationId: v.optional(v.id("appInstallations")),
  /** SEC-05: the addresses and CIDR ranges the token may be used from; absent: anywhere. */
  ipAllowlist: v.optional(v.array(v.string())),
  /** AI-04: an MCP client connected through OAuth: who approved it, its access level, until. */
  oauth: v.optional(
    v.object({
      clientName: v.string(),
      scope: v.string(),
      userId: v.string(),
      refreshExpiresAt: v.number(),
    }),
  ),
});

export const list = query({
  args: { projectId: v.id("projects") },
  returns: v.array(tokenV),
  handler: async (ctx, { projectId }) => {
    await requirePermission(ctx, projectId, "settings:read");
    const rows = await ctx.db
      .query("apiTokens")
      .withIndex("by_project", (q) => q.eq("projectId", projectId))
      .take(500);
    // Preview tokens are listed and revoked from the preview settings.
    return await Promise.all(
      rows
        .filter((token) => token.kind === undefined)
        .map(async (row) => {
          const {
            projectId: _p,
            hash: _h,
            kind: _k,
            defaultStage: _d,
            actsFor: _a,
            oauth,
            ...token
          } = row;
          return {
            ...token,
            ...(await tokenOrigin(ctx, row)),
            // Only what the Studio shows: never the refresh token's hash.
            ...(oauth
              ? {
                  oauth: {
                    clientName: oauth.clientName,
                    scope: oauth.scope,
                    userId: oauth.userId,
                    refreshExpiresAt: oauth.refreshExpiresAt,
                  },
                }
              : {}),
          };
        }),
    );
  },
});

/** Creates a token and returns its secret, which is never shown again. */
export const create = mutation({
  args: {
    environmentId: v.id("environments"),
    name: v.string(),
    permissions: v.array(v.string()),
    stages: v.array(v.string()),
    expiresAt: v.optional(v.number()),
    /** A custom role whose content rules and field access the token follows. */
    roleId: v.optional(v.id("roles")),
    /**
     * An environment alias of the project (e.g. `production`) for the token to follow: it reads
     * whatever environment the alias points at, also after a promotion. `environmentId` is
     * then ignored.
     */
    alias: v.optional(v.string()),
    /** Addresses and CIDR ranges (IPv4, IPv6) the token may be used from; empty: anywhere. */
    ipAllowlist: v.optional(v.array(v.string())),
  },
  returns: v.object({ tokenId: v.id("apiTokens"), token: v.string() }),
  handler: async (ctx, { environmentId, alias: aliasName, ...input }) => {
    const named = await ctx.db.get(environmentId);
    if (!named) fail("NOT_FOUND", "Environment not found");
    const alias = aliasName === undefined ? null : await findAlias(ctx, named.projectId, aliasName);
    if (aliasName !== undefined && !alias) fail("NOT_FOUND", `Alias "${aliasName}" not found`);
    const environment = alias ? await ctx.db.get(alias.environmentId) : named;
    if (!environment) fail("NOT_FOUND", "Environment not found");
    const access = await requirePermission(ctx, environment.projectId, "settings:write");
    return await createApiToken(
      ctx,
      { kind: "user", userId: access.userId, permissions: access.permissions },
      environment,
      alias?.name ?? null,
      input,
    );
  },
});

export const revoke = mutation({
  args: { tokenId: v.id("apiTokens") },
  returns: v.null(),
  handler: async (ctx, { tokenId }) => {
    const token = await ctx.db.get(tokenId);
    if (!token) fail("NOT_FOUND", "Token not found");
    const { userId, permissions } = await requirePermission(ctx, token.projectId, "settings:write");
    await revokeApiToken(ctx, { kind: "user", userId, permissions }, token);
    return null;
  },
});

/** Replaces a token's IP allowlist (SEC-05); an empty list lets it be used from anywhere. */
export const setIpAllowlist = mutation({
  args: { tokenId: v.id("apiTokens"), ipAllowlist: v.array(v.string()) },
  returns: v.array(v.string()),
  handler: async (ctx, { tokenId, ipAllowlist }) => {
    const row = await ctx.db.get(tokenId);
    if (!row) fail("NOT_FOUND", "Token not found");
    const { userId, permissions } = await requirePermission(ctx, row.projectId, "settings:write");
    const admin = { kind: "user", userId, permissions } as const;
    const token = await managedToken(ctx, admin, tokenId);
    return await setTokenIpAllowlist(ctx, admin, token, ipAllowlist);
  },
});

/**
 * Whether a request from `ip` may use the token (lib/tokenIp.ts): `open` without an allowlist
 * (or for a secret that matches no token, which the request's own handler refuses),
 * `restricted` from an allowed address, `denied` otherwise.
 */
export const ipAccess = internalQuery({
  args: { token: v.string(), ip: v.union(v.string(), v.null()) },
  returns: v.union(v.literal("open"), v.literal("restricted"), v.literal("denied")),
  handler: async (ctx, { token: secret, ip }) => {
    // Any kind of token, MCP connections included: this decides the address, not the access.
    const token = await findToken(ctx.db, secret, "mcp");
    if (!token?.ipAllowlist?.length) return "open";
    return ipAllowed(ip, token.ipAllowlist) ? "restricted" : "denied";
  },
});

/** Records that a token was used; called by the HTTP APIs after a successful request. */
export const touch = internalMutation({
  args: { tokenId: v.id("apiTokens") },
  returns: v.null(),
  handler: async (ctx, { tokenId }) => {
    const token = await ctx.db.get(tokenId);
    if (token && isLastUseStale(token)) {
      await ctx.db.patch(tokenId, { lastUsedAt: Date.now() });
    }
    return null;
  },
});
