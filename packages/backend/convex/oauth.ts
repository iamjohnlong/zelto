import { ConvexError, type Infer, type Value, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  action,
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { getInstanceRole, permissionsOf, requirePermission } from "./lib/access";
import {
  authenticateToken,
  findToken,
  generateSecret,
  hashToken,
  TOKEN_LOOKUP_LENGTH,
  TOKEN_PREFIX,
} from "./lib/apiTokens";
import { audit } from "./lib/audit";
import { requireUserId } from "./lib/auth";
import { restrictingRoleId } from "./lib/contentRules";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import {
  ACCESS_TOKEN_TTL_MS,
  CHALLENGE_PATTERN,
  CLIENT_METADATA_TTL_MS,
  type ClientMetadata,
  CODE_TTL_MS,
  fetchClientMetadata,
  isMcpResource,
  isMetadataClientId,
  isRefreshShaped,
  mcpResource,
  OAUTH_SCOPES,
  parseClientMetadata,
  pkceChallenge,
  REFRESH_LOOKUP_LENGTH,
  REFRESH_PREFIX,
  REFRESH_TOKEN_TTL_MS,
  redirectAllowed,
  SCOPE_ORDER,
  siteUrl,
  VERIFIER_PATTERN,
} from "./lib/oauth";
import { publishableStages, publishLimitOf } from "./lib/stages";
import { createApiToken, revokeApiToken } from "./lib/tokenAdmin";

/**
 * The MCP server's OAuth authorization server (AI-04, lib/oauth.ts, docs/MCP.md): client
 * registration, the Studio's consent page, and the token endpoint's grants. Access tokens are
 * API tokens with the approver's permissions for the chosen level (never more than they hold),
 * listed under Settings → API tokens, where revoking one ends the grant.
 */

const scopeV = v.union(...SCOPE_ORDER.map((scope) => v.literal(scope)));

/** An OAuth error response: `{ error, error_description }` with its HTTP status. */
const oauthResponseV = v.object({ status: v.number(), body: v.any() });
type OAuthResponse = { status: number; body: Record<string, unknown> };

const oauthError = (error: string, description: string, status = 400): OAuthResponse => ({
  status,
  body: { error, error_description: description },
});

async function clientRow(ctx: QueryCtx, clientId: string) {
  return await ctx.db
    .query("oauthClients")
    .withIndex("by_client_id", (q) => q.eq("clientId", clientId))
    .unique();
}

/** `POST /oauth/register` (RFC 7591): a public client with its redirect URIs. */
export const register = internalMutation({
  args: { metadata: v.any() },
  returns: oauthResponseV,
  handler: async (ctx, { metadata }): Promise<OAuthResponse> => {
    let client: ClientMetadata;
    try {
      client = parseClientMetadata(metadata);
    } catch (cause) {
      return oauthError(
        "invalid_client_metadata",
        cause instanceof Error ? cause.message : "Invalid client metadata",
      );
    }
    // Ids aren't secrets, but random ones keep one client from claiming another's name.
    const clientId = generateSecret("mcp_");
    await ctx.db.insert("oauthClients", { clientId, kind: "registered", ...client });
    return {
      status: 201,
      body: {
        client_id: clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: client.clientName,
        ...(client.clientUri ? { client_uri: client.clientUri } : {}),
        ...(client.logoUri ? { logo_uri: client.logoUri } : {}),
        redirect_uris: client.redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
    };
  },
});

export const clientById = internalQuery({
  args: { clientId: v.string() },
  returns: v.union(v.null(), v.object({ kind: v.string(), fetchedAt: v.optional(v.number()) })),
  handler: async (ctx, { clientId }) => {
    const row = await clientRow(ctx, clientId);
    return row ? { kind: row.kind, ...(row.fetchedAt ? { fetchedAt: row.fetchedAt } : {}) } : null;
  },
});

/** Stores (or refreshes) a client ID metadata document the consent page fetched. */
export const cacheClient = internalMutation({
  args: {
    clientId: v.string(),
    clientName: v.string(),
    clientUri: v.optional(v.string()),
    logoUri: v.optional(v.string()),
    redirectUris: v.array(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { clientId, ...metadata }) => {
    const existing = await clientRow(ctx, clientId);
    const row = { ...metadata, fetchedAt: Date.now() };
    if (existing) await ctx.db.replace(existing._id, { clientId, kind: existing.kind, ...row });
    else await ctx.db.insert("oauthClients", { clientId, kind: "metadataDocument", ...row });
    return null;
  },
});

const consentClientV = v.object({
  clientId: v.string(),
  clientName: v.string(),
  clientUri: v.union(v.string(), v.null()),
  logoUri: v.union(v.string(), v.null()),
  /** A metadata document on the client's own domain; otherwise it registered itself. */
  verifiedDomain: v.union(v.string(), v.null()),
  redirectUri: v.string(),
});

/**
 * The consent page's client: who is asking and whether `redirectUri` is one of theirs. Fetches
 * a client ID metadata document when the client id is one (cached for an hour). Errors here
 * are shown on the page, never sent to the redirect URI, which isn't trusted yet.
 */
export const describeClient = action({
  args: { clientId: v.string(), redirectUri: v.string() },
  returns: consentClientV,
  // The explicit return type breaks the cycle through `internal.oauth.consentClient`.
  handler: async (ctx, { clientId, redirectUri }): Promise<Infer<typeof consentClientV>> => {
    if (!(await ctx.auth.getUserIdentity())) fail("UNAUTHENTICATED", "Sign in to continue");
    if (isMetadataClientId(clientId)) {
      const cached = await ctx.runQuery(internal.oauth.clientById, { clientId });
      if (!cached?.fetchedAt || cached.fetchedAt < Date.now() - CLIENT_METADATA_TTL_MS) {
        try {
          const metadata = await fetchClientMetadata(ctx, clientId);
          await ctx.runMutation(internal.oauth.cacheClient, { clientId, ...metadata });
        } catch (cause) {
          fail("VALIDATION_FAILED", cause instanceof Error ? cause.message : String(cause));
        }
      }
    }
    return await ctx.runQuery(internal.oauth.consentClient, { clientId, redirectUri });
  },
});

export const consentClient = internalQuery({
  args: { clientId: v.string(), redirectUri: v.string() },
  returns: consentClientV,
  handler: async (ctx, { clientId, redirectUri }) => {
    const client = await clientRow(ctx, clientId);
    if (!client)
      fail("NOT_FOUND", "This app isn't registered. Start connecting from the app again.");
    if (!redirectAllowed(client.redirectUris, redirectUri)) {
      fail("VALIDATION_FAILED", "The app asked to return to an address it didn't register.");
    }
    return {
      clientId,
      clientName: client.clientName,
      clientUri: client.clientUri ?? null,
      logoUri: client.logoUri ?? null,
      verifiedDomain: client.kind === "metadataDocument" ? new URL(clientId).host : null,
      redirectUri,
    };
  },
});

/** The levels `permissions` allow: each needs its own permissions held. */
const levelsFor = (permissions: readonly string[]) =>
  SCOPE_ORDER.filter((level) =>
    OAUTH_SCOPES[level]?.permissions.every((permission) => permissions.includes(permission)),
  );

/**
 * What the person can grant: their projects' environments, and per project the access levels
 * their role covers in full.
 */
export const consentOptions = query({
  args: {},
  returns: v.array(
    v.object({
      projectId: v.id("projects"),
      name: v.string(),
      slug: v.string(),
      environments: v.array(
        v.object({ _id: v.id("environments"), apiId: v.string(), displayName: v.string() }),
      ),
      levels: v.array(scopeV),
    }),
  ),
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const role = await getInstanceRole(ctx, userId);
    const projects =
      role === "owner" || role === "admin"
        ? await ctx.db.query("projects").take(500)
        : (
            await Promise.all(
              (
                await ctx.db
                  .query("projectMembers")
                  .withIndex("by_user", (q) => q.eq("userId", userId))
                  .take(500)
              ).map((member) => ctx.db.get(member.projectId)),
            )
          ).filter((project): project is Doc<"projects"> => project !== null);
    const options = await Promise.all(
      projects.map(async (project) => {
        const permissions = (await permissionsOf(ctx, project._id, userId)) ?? [];
        const environments = await ctx.db
          .query("environments")
          .withIndex("by_project_apiId", (q) => q.eq("projectId", project._id))
          .take(100);
        return {
          projectId: project._id,
          name: project.name,
          slug: project.slug,
          environments: environments.map(({ _id, apiId, displayName }) => ({
            _id,
            apiId,
            displayName,
          })),
          levels: levelsFor(permissions),
        };
      }),
    );
    return options.filter((option) => option.levels.length > 0);
  },
});

const authorizeArgs = {
  clientId: v.string(),
  redirectUri: v.string(),
  state: v.optional(v.string()),
};

/** The client's redirect URI with `params` and the issuer (RFC 9207), once it's verified. */
async function redirectWith(
  ctx: QueryCtx,
  args: { clientId: string; redirectUri: string; state?: string | undefined },
  params: Record<string, string>,
) {
  const client = await clientRow(ctx, args.clientId);
  if (!client || !redirectAllowed(client.redirectUris, args.redirectUri)) {
    fail("VALIDATION_FAILED", "The app asked to return to an address it didn't register.");
  }
  const url = new URL(args.redirectUri);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  if (args.state !== undefined) url.searchParams.set("state", args.state);
  url.searchParams.set("iss", siteUrl());
  return url.toString();
}

/** "Allow": issues a code for the chosen environment and level; returns where to go next. */
export const approve = mutation({
  args: {
    ...authorizeArgs,
    environmentId: v.id("environments"),
    scope: scopeV,
    codeChallenge: v.string(),
    codeChallengeMethod: v.string(),
    resource: v.optional(v.string()),
  },
  returns: v.string(),
  handler: async (ctx, args) => {
    const environment = await ctx.db.get(args.environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    const { userId, permissions } = await requirePermission(
      ctx,
      environment.projectId,
      "content:read",
    );
    if (args.codeChallengeMethod !== "S256" || !CHALLENGE_PATTERN.test(args.codeChallenge)) {
      return await redirectWith(ctx, args, {
        error: "invalid_request",
        error_description: "PKCE with code_challenge_method S256 is required",
      });
    }
    if (!isMcpResource(args.resource)) {
      return await redirectWith(ctx, args, {
        error: "invalid_target",
        error_description: `Tokens are issued for ${mcpResource()} only`,
      });
    }
    if (!levelsFor(permissions).includes(args.scope)) {
      fail("FORBIDDEN", `Your role doesn't allow "${OAUTH_SCOPES[args.scope]?.label}"`);
    }
    const code = generateSecret("zltc_");
    await ctx.db.insert("oauthCodes", {
      projectId: environment.projectId,
      environmentId: environment._id,
      codeHash: await hashToken(code),
      clientId: args.clientId,
      redirectUri: args.redirectUri,
      codeChallenge: args.codeChallenge,
      scope: args.scope,
      resource: mcpResource(),
      userId,
      expiresAt: Date.now() + CODE_TTL_MS,
    });
    const client = await clientRow(ctx, args.clientId);
    await audit(ctx, {
      projectId: environment.projectId,
      environmentId: environment._id,
      actorId: userId,
      action: "oauth.authorize",
      targetType: "oauthClient",
      targetId: args.clientId,
      details: { client: client?.clientName ?? args.clientId, scope: args.scope },
    });
    return await redirectWith(ctx, args, { code });
  },
});

/** "Cancel": where to send the person back, with `access_denied`. */
export const deny = mutation({
  args: authorizeArgs,
  returns: v.string(),
  handler: async (ctx, args) => {
    await requireUserId(ctx);
    return await redirectWith(ctx, args, {
      error: "access_denied",
      error_description: "The person declined",
    });
  },
});

/** The token endpoint's success body (RFC 6749 §5.1). */
const tokenBody = (access: string, refresh: string, scope: string) => ({
  access_token: access,
  token_type: "Bearer",
  expires_in: ACCESS_TOKEN_TTL_MS / 1000,
  refresh_token: refresh,
  scope,
});

/**
 * The permissions a grant gives now: its level's, as far as the person still holds them; null
 * once they can't read the project any more.
 */
async function grantPermissions(
  ctx: QueryCtx,
  projectId: Id<"projects">,
  userId: string,
  scope: string,
) {
  const held = await permissionsOf(ctx, projectId, userId);
  const level = OAUTH_SCOPES[scope];
  if (!held || !level || !held.includes("content:read")) return null;
  return { held, granted: level.permissions.filter((permission) => held.includes(permission)) };
}

/**
 * A new refresh token for a grant: the secret, and what the row stores of it. A rotation keeps
 * the grant's lookup prefix (the rest stays 216 random bits), so a retired token still finds its
 * row and its reuse is caught.
 */
async function newRefreshToken(lookupPrefix?: string) {
  const fresh = generateSecret(REFRESH_PREFIX);
  const secret = lookupPrefix ? lookupPrefix + fresh.slice(lookupPrefix.length) : fresh;
  return {
    secret,
    refreshPrefix: secret.slice(0, REFRESH_LOOKUP_LENGTH),
    refreshHash: await hashToken(secret),
    refreshExpiresAt: Date.now() + REFRESH_TOKEN_TTL_MS,
  };
}

/** Deletes codes that expired unused (a few per exchange keeps the table small). */
async function pruneCodes(ctx: MutationCtx) {
  const expired = await ctx.db
    .query("oauthCodes")
    .withIndex("by_expiry", (q) => q.lt("expiresAt", Date.now()))
    .take(20);
  for (const row of expired) await ctx.db.delete(row._id);
}

/** `grant_type=authorization_code`: checks the code, PKCE and redirect, and issues a token. */
export const exchangeCode = internalMutation({
  args: {
    code: v.string(),
    clientId: v.string(),
    redirectUri: v.string(),
    codeVerifier: v.string(),
    resource: v.optional(v.string()),
  },
  returns: oauthResponseV,
  handler: async (ctx, args): Promise<OAuthResponse> => {
    await pruneCodes(ctx);
    const codeHash = await hashToken(args.code);
    const row = await ctx.db
      .query("oauthCodes")
      .withIndex("by_hash", (q) => q.eq("codeHash", codeHash))
      .unique();
    if (!row || row.expiresAt <= Date.now()) {
      return oauthError("invalid_grant", "The authorization code is invalid or has expired");
    }
    // Single use: the code is gone whatever happens next.
    await ctx.db.delete(row._id);
    if (row.clientId !== args.clientId) {
      return oauthError("invalid_grant", "The code was issued to another client");
    }
    if (row.redirectUri !== args.redirectUri) {
      return oauthError("invalid_grant", "redirect_uri doesn't match the authorization request");
    }
    if (
      !VERIFIER_PATTERN.test(args.codeVerifier) ||
      (await pkceChallenge(args.codeVerifier)) !== row.codeChallenge
    ) {
      return oauthError("invalid_grant", "The PKCE code_verifier doesn't match the challenge");
    }
    if (!isMcpResource(args.resource)) {
      return oauthError("invalid_target", `Tokens are issued for ${mcpResource()} only`);
    }
    const environment = await ctx.db.get(row.environmentId);
    const grant = environment
      ? await grantPermissions(ctx, row.projectId, row.userId, row.scope)
      : null;
    if (!environment || !grant) {
      return oauthError("invalid_grant", "The person who approved this can't access it any more");
    }
    const client = await clientRow(ctx, row.clientId);
    const clientName = client?.clientName ?? "MCP client";
    // A custom role's content rules and field access apply to the token too.
    const roleId = await restrictingRoleId(ctx, row.projectId, row.userId);
    // Someone who may publish to none of the stages here connects without publishing.
    const publishes = (await publishableStages(ctx, environment, row.userId)).length > 0;
    let access: { tokenId: Id<"apiTokens">; token: string };
    try {
      access = await createApiToken(
        ctx,
        { kind: "user", userId: row.userId, permissions: grant.held },
        environment,
        null,
        {
          name: `MCP: ${clientName}`.slice(0, 100),
          permissions: grant.granted.filter(
            (permission) => permission !== "content:publish" || publishes,
          ),
          stages: environment.stages.map((stage) => stage.apiId),
          expiresAt: Date.now() + ACCESS_TOKEN_TTL_MS,
          ...(roleId ? { roleId } : {}),
        },
      );
    } catch (cause) {
      if (!(cause instanceof ConvexError)) throw cause;
      return oauthError("invalid_grant", messageOf(cause));
    }
    const refresh = await newRefreshToken();
    await ctx.db.patch(access.tokenId, {
      oauth: {
        clientId: row.clientId,
        clientName,
        userId: row.userId,
        scope: row.scope,
        resource: row.resource,
        refreshPrefix: refresh.refreshPrefix,
        refreshHash: refresh.refreshHash,
        refreshExpiresAt: refresh.refreshExpiresAt,
      },
    });
    return { status: 200, body: tokenBody(access.token, refresh.secret, row.scope) };
  },
});

const messageOf = (error: ConvexError<Value>) =>
  typeof error.data === "object" && error.data !== null && "message" in error.data
    ? String(error.data.message)
    : "Not allowed";

/** Retired refresh token hashes kept per grant, to catch their reuse. */
const RETIRED_REFRESH_KEPT = 5;

/**
 * The OAuth token row a refresh token belongs to, while the grant lasts. `reused`: the token is
 * one the grant already rotated away from.
 */
async function grantOfRefresh(ctx: QueryCtx, secret: string) {
  if (!isRefreshShaped(secret)) return null;
  const candidates = await ctx.db
    .query("apiTokens")
    .withIndex("by_oauth_refresh", (q) =>
      q.eq("oauth.refreshPrefix", secret.slice(0, REFRESH_LOOKUP_LENGTH)),
    )
    .take(10);
  const hash = await hashToken(secret);
  for (const token of candidates) {
    const grant = token.oauth;
    if (!grant || grant.refreshExpiresAt <= Date.now()) continue;
    if (grant.refreshHash === hash) return { token, grant, reused: false };
    if (grant.retiredRefreshHashes?.includes(hash)) return { token, grant, reused: true };
  }
  return null;
}

/**
 * `grant_type=refresh_token`: a new access token and a new refresh token (the old one stops
 * working), with the person's permissions, publish stages and custom role as they are now. A
 * grant whose person lost access ends here, and so does one whose retired refresh token comes
 * back (a copy of it is in someone else's hands).
 */
export const refresh = internalMutation({
  args: { refreshToken: v.string(), clientId: v.string() },
  returns: oauthResponseV,
  handler: async (ctx, args): Promise<OAuthResponse> => {
    const found = await grantOfRefresh(ctx, args.refreshToken);
    if (found?.reused) {
      await revokeApiToken(
        ctx,
        { kind: "token", token: found.token },
        found.token,
        "refresh.reuse",
      );
      return oauthError(
        "invalid_grant",
        "The refresh token was already used; the grant is revoked",
      );
    }
    if (!found || found.grant.clientId !== args.clientId) {
      return oauthError("invalid_grant", "The refresh token is invalid or has expired");
    }
    const { token, grant } = found;
    const now = await grantPermissions(ctx, token.projectId, grant.userId, grant.scope);
    if (!now || now.granted.length === 0) {
      await revokeApiToken(ctx, { kind: "token", token }, token);
      return oauthError("invalid_grant", "The person who approved this can't access it any more");
    }
    const secret = generateSecret(TOKEN_PREFIX);
    const next = await newRefreshToken(grant.refreshPrefix);
    await ctx.db.patch(token._id, {
      prefix: secret.slice(0, TOKEN_LOOKUP_LENGTH),
      hash: await hashToken(secret),
      expiresAt: Date.now() + ACCESS_TOKEN_TTL_MS,
      permissions: now.granted,
      publishStages: now.granted.includes("content:publish")
        ? await publishLimitOf(ctx, token.projectId, grant.userId)
        : undefined,
      // The custom role the person holds now; none once they aren't restricted.
      roleId: await restrictingRoleId(ctx, token.projectId, grant.userId),
      oauth: {
        ...grant,
        refreshPrefix: next.refreshPrefix,
        refreshHash: next.refreshHash,
        refreshExpiresAt: next.refreshExpiresAt,
        retiredRefreshHashes: [grant.refreshHash, ...(grant.retiredRefreshHashes ?? [])].slice(
          0,
          RETIRED_REFRESH_KEPT,
        ),
      },
    });
    return { status: 200, body: tokenBody(secret, next.secret, grant.scope) };
  },
});

/**
 * `POST /oauth/revoke` (RFC 7009): an access or refresh token ends its grant. Unknown tokens,
 * and tokens of another client, change nothing; the endpoint answers 200 either way.
 */
export const revoke = internalMutation({
  args: { token: v.string(), clientId: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const row = isRefreshShaped(args.token)
      ? ((await grantOfRefresh(ctx, args.token))?.token ?? null)
      : await findToken(ctx.db, args.token, "mcp");
    if (!row?.oauth) return null;
    if (args.clientId !== undefined && row.oauth.clientId !== args.clientId) return null;
    await revokeApiToken(ctx, { kind: "token", token: row }, row);
    return null;
  },
});

/**
 * Whether `/mcp` may take a bearer token: a valid API token, and for an OAuth one, issued for
 * this MCP server by someone who still has access. Anything else gets a 401 with the OAuth
 * challenge.
 */
export const mcpTokenStatus = internalQuery({
  args: { token: v.string() },
  returns: v.union(v.literal("valid"), v.literal("invalid")),
  handler: async (ctx, { token }) => {
    const row = await authenticateToken(ctx, token, "mcp");
    return row && (!row.oauth || isMcpResource(row.oauth.resource)) ? "valid" : "invalid";
  },
});

const grantV = v.object({
  tokenId: v.id("apiTokens"),
  projectName: v.string(),
  environment: v.string(),
  clientName: v.string(),
  scope: v.string(),
  lastUsedAt: v.optional(v.number()),
  createdAt: v.number(),
  expiresAt: v.number(),
});

/** The MCP clients the caller connected, in every project: the account page lists them. */
export const myGrants = query({
  args: {},
  returns: v.array(grantV),
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const memberships = await ctx.db
      .query("projectMembers")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .take(200);
    const instanceRole = await getInstanceRole(ctx, userId);
    const projectIds =
      instanceRole === "owner" || instanceRole === "admin"
        ? (await ctx.db.query("projects").take(500)).map((project) => project._id)
        : memberships.map((member) => member.projectId);
    const grants = [];
    for (const projectId of projectIds) {
      const project = await ctx.db.get(projectId);
      if (!project) continue;
      const tokens = await ctx.db
        .query("apiTokens")
        .withIndex("by_project", (q) => q.eq("projectId", projectId))
        .take(500);
      for (const token of tokens) {
        if (token.oauth?.userId !== userId) continue;
        const environment = await ctx.db.get(token.environmentId);
        grants.push({
          tokenId: token._id,
          projectName: project.name,
          environment: environment?.displayName ?? "",
          clientName: token.oauth.clientName,
          scope: token.oauth.scope,
          ...(token.lastUsedAt !== undefined ? { lastUsedAt: token.lastUsedAt } : {}),
          createdAt: token._creationTime,
          expiresAt: token.oauth.refreshExpiresAt,
        });
      }
    }
    return grants;
  },
});

/** Disconnects one of the caller's MCP clients (others need settings:write in the project). */
export const revokeGrant = mutation({
  args: { tokenId: v.id("apiTokens") },
  returns: v.null(),
  handler: async (ctx, { tokenId }) => {
    const token = await ctx.db.get(tokenId);
    if (!token?.oauth) fail("NOT_FOUND", "Connection not found");
    const { userId, permissions } = await requirePermission(ctx, token.projectId, "content:read");
    if (token.oauth.userId !== userId && !permissions.includes("settings:write")) {
      fail("FORBIDDEN", "Only the person who connected it, or a settings admin, can disconnect it");
    }
    await revokeApiToken(ctx, { kind: "user", userId, permissions }, token);
    return null;
  },
});
