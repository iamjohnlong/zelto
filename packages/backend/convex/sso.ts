import { MINUTE, RateLimiter } from "@convex-dev/rate-limiter";
import { sameOrigin } from "@zelto/core";
import { v } from "convex/values";
import { components, internal } from "./_generated/api";
import { action, internalMutation, internalQuery } from "./_generated/server";
import { generateSecret, hashToken } from "./lib/apiTokens";
import { instanceAudit, requireInstanceAdmin, revokeSessions } from "./lib/directory";
import { fail } from "./lib/errors";
import { mutation, query, unguardedMutation, unguardedQuery } from "./lib/functions";
import {
  base64url,
  type Discovery,
  discover,
  emailDomain,
  normalizeIssuer,
  OidcError,
  pkceChallenge,
} from "./lib/oidc";
import { canSealSecrets, sealSecret } from "./lib/secrets";
import {
  callbackUrl,
  connectionForDomain,
  domainsRequiringSso,
  enforcedDomains,
  METHOD_NAME,
  revokeOtherSessions,
  SECRET_PURPOSE,
  ssoDomainOf,
} from "./lib/sso";
import { ssoDefaultRoleV, ssoIdentityV, tokenAuthMethodV } from "./lib/ssoSchema";

/**
 * Enterprise single sign-on over OpenID Connect (docs/SSO.md): the instance's connection
 * settings (owners), the sign-in page's lookup and start, and the internal steps of the
 * callback route (lib/ssoHttp.ts). The session itself comes from `auth.completeSignInWithSso`.
 */

/** How long a sign-in may take at the IdP. */
const REQUEST_TTL_MS = 10 * 60 * 1000;
/** Sign-in starts a minute, for the whole install, before `start` drops old ones to make room. */
const STARTS_PER_MINUTE = 600;
/** People, or account links, handled per transaction by the jobs that go through all of them. */
const JOB_BATCH = 100;
const DOMAIN_PATTERN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

const rateLimiter = new RateLimiter(components.rateLimiter);

const connectionV = v.object({
  name: v.string(),
  issuer: v.string(),
  clientId: v.string(),
  hasClientSecret: v.boolean(),
  domains: v.array(v.string()),
  defaultRole: ssoDefaultRoleV,
  requireSso: v.boolean(),
  trustEmail: v.boolean(),
  enabled: v.boolean(),
  updatedAt: v.number(),
});

/** The connection settings for the Organization page. The client secret never leaves. */
export const settings = query({
  args: {},
  returns: v.object({
    connection: v.union(connectionV, v.null()),
    redirectUri: v.string(),
    canSealSecrets: v.boolean(),
    canEdit: v.boolean(),
  }),
  handler: async (ctx) => {
    const caller = await requireInstanceAdmin(ctx, { allowAdmin: true });
    const row = await ctx.db.query("ssoConnections").first();
    return {
      connection: row && {
        name: row.name,
        issuer: row.issuer,
        clientId: row.clientId,
        hasClientSecret: row.clientSecret !== undefined,
        domains: row.domains,
        defaultRole: row.defaultRole,
        requireSso: row.requireSso,
        trustEmail: row.trustEmail,
        enabled: row.enabled,
        updatedAt: row.updatedAt,
      },
      redirectUri: callbackUrl(),
      canSealSecrets: canSealSecrets(),
      canEdit: caller.role === "owner",
    };
  },
});

/** For actions: fails unless the caller is an instance owner. */
export const checkInstanceOwner = internalQuery({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    await requireInstanceAdmin(ctx, { allowAdmin: false });
    return null;
  },
});

/**
 * Fetches the issuer's discovery document and key set, so an owner can check the issuer before
 * saving. Owners only, like saving: the server requests whatever address is typed. Nothing is
 * stored.
 */
export const testConnection = action({
  args: { issuer: v.string() },
  returns: v.union(
    v.object({
      ok: v.literal(true),
      issuer: v.string(),
      authorizationEndpoint: v.string(),
      tokenEndpoint: v.string(),
      jwksUri: v.string(),
      keys: v.number(),
      scopes: v.array(v.string()),
    }),
    v.object({ ok: v.literal(false), error: v.string() }),
  ),
  handler: async (
    ctx,
    { issuer },
  ): Promise<
    | {
        ok: true;
        issuer: string;
        authorizationEndpoint: string;
        tokenEndpoint: string;
        jwksUri: string;
        keys: number;
        scopes: string[];
      }
    | { ok: false; error: string }
  > => {
    await ctx.runQuery(internal.sso.checkInstanceOwner, {});
    try {
      const discovery = await discover(issuer, true);
      const response = await fetch(discovery.jwksUri, {
        headers: { Accept: "application/json" },
        redirect: "error",
      });
      const jwks = (await response.json().catch(() => null)) as { keys?: unknown[] } | null;
      if (!response.ok || !Array.isArray(jwks?.keys)) {
        return { ok: false, error: `The key set at ${discovery.jwksUri} couldn't be read` };
      }
      return {
        ok: true,
        issuer: discovery.issuer,
        authorizationEndpoint: discovery.authorizationEndpoint,
        tokenEndpoint: discovery.tokenEndpoint,
        jwksUri: discovery.jwksUri,
        keys: jwks.keys.length,
        scopes: discovery.scopesSupported,
      };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  },
});

/** What the connection stores of the discovery document. */
type Endpoints = Pick<
  Discovery,
  "issuer" | "authorizationEndpoint" | "tokenEndpoint" | "jwksUri" | "tokenAuthMethod"
>;

const saveArgs = {
  name: v.string(),
  issuer: v.string(),
  clientId: v.string(),
  /**
   * A new client secret; omit to keep the stored one (only while the issuer stays on the same
   * origin), "" to remove it (public client).
   */
  clientSecret: v.optional(v.string()),
  domains: v.array(v.string()),
  defaultRole: ssoDefaultRoleV,
  requireSso: v.boolean(),
  trustEmail: v.boolean(),
  enabled: v.boolean(),
};

/**
 * Creates or updates the connection (instance owners). Reads the issuer's discovery document
 * for its endpoints when the issuer or the client secret is new, and seals a new secret before it
 * is stored. Other changes don't contact the provider, so requiring SSO can be turned off while
 * it is down.
 */
export const saveConnection = action({
  args: saveArgs,
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    await ctx.runQuery(internal.sso.checkInstanceOwner, {});
    const domains = [...new Set(args.domains.map((domain) => domain.trim().toLowerCase()))].filter(
      Boolean,
    );
    const invalid = domains.find((domain) => !DOMAIN_PATTERN.test(domain));
    if (invalid) fail("VALIDATION_FAILED", `“${invalid}” isn't a domain name`);
    if (domains.length === 0) fail("VALIDATION_FAILED", "Add at least one email domain");
    if (!args.clientId.trim()) fail("VALIDATION_FAILED", "Enter the client ID");
    const current = await ctx.runQuery(internal.sso.storedConnection, {});
    const keepSecret = args.clientSecret === undefined;
    const storedSecret = current?.clientSecret;
    if (keepSecret && storedSecret && !sameOrigin(current.issuer, args.issuer.trim())) {
      fail(
        "VALIDATION_FAILED",
        "Enter the client secret again: the stored one belongs to the previous issuer",
        { field: "clientSecret" },
      );
    }
    let discovery: Endpoints;
    if (current && keepSecret && normalizeIssuer(current.issuer) === normalizeIssuer(args.issuer)) {
      discovery = current;
    } else {
      try {
        const hasSecret = Boolean(keepSecret ? storedSecret : args.clientSecret);
        discovery = await discover(args.issuer, hasSecret);
      } catch (error) {
        if (error instanceof OidcError) fail("VALIDATION_FAILED", error.message);
        throw error;
      }
    }
    const clientSecret = keepSecret
      ? storedSecret
      : args.clientSecret
        ? await sealSecret(args.clientSecret, SECRET_PURPOSE)
        : undefined;
    await ctx.runMutation(internal.sso.storeConnection, {
      name: args.name.trim() || "Single sign-on",
      issuer: discovery.issuer,
      clientId: args.clientId.trim(),
      ...(clientSecret ? { clientSecret } : {}),
      authorizationEndpoint: discovery.authorizationEndpoint,
      tokenEndpoint: discovery.tokenEndpoint,
      jwksUri: discovery.jwksUri,
      tokenAuthMethod: discovery.tokenAuthMethod,
      domains,
      defaultRole: args.defaultRole,
      requireSso: args.requireSso,
      trustEmail: args.trustEmail,
      enabled: args.enabled,
    });
    return null;
  },
});

/** The stored issuer, its endpoints and the sealed client secret, for `saveConnection` to keep. */
export const storedConnection = internalQuery({
  args: {},
  returns: v.union(
    v.object({
      issuer: v.string(),
      authorizationEndpoint: v.string(),
      tokenEndpoint: v.string(),
      jwksUri: v.string(),
      tokenAuthMethod: tokenAuthMethodV,
      clientSecret: v.optional(v.string()),
    }),
    v.null(),
  ),
  handler: async (ctx) => {
    await requireInstanceAdmin(ctx, { allowAdmin: false });
    const connection = await ctx.db.query("ssoConnections").first();
    if (!connection) return null;
    const { issuer, authorizationEndpoint, tokenEndpoint, jwksUri, tokenAuthMethod } = connection;
    return {
      issuer,
      authorizationEndpoint,
      tokenEndpoint,
      jwksUri,
      tokenAuthMethod,
      ...(connection.clientSecret ? { clientSecret: connection.clientSecret } : {}),
    };
  },
});

/**
 * Stores the connection. Account links are per issuer (a `sub` means nothing at another one), so
 * a new issuer starts without any. People in a domain that starts to require SSO are signed out.
 */
export const storeConnection = internalMutation({
  args: {
    name: v.string(),
    issuer: v.string(),
    clientId: v.string(),
    clientSecret: v.optional(v.string()),
    authorizationEndpoint: v.string(),
    tokenEndpoint: v.string(),
    jwksUri: v.string(),
    tokenAuthMethod: tokenAuthMethodV,
    domains: v.array(v.string()),
    defaultRole: ssoDefaultRoleV,
    requireSso: v.boolean(),
    trustEmail: v.boolean(),
    enabled: v.boolean(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const { userId } = await requireInstanceAdmin(ctx, { allowAdmin: false });
    const existing = await ctx.db.query("ssoConnections").first();
    const row = { ...args, updatedBy: userId, updatedAt: Date.now() };
    if (existing) await ctx.db.replace(existing._id, row);
    else await ctx.db.insert("ssoConnections", row);
    const movedFrom =
      existing && normalizeIssuer(existing.issuer) !== normalizeIssuer(args.issuer)
        ? existing
        : null;
    const unlinked: number = movedFrom
      ? await ctx.runMutation(internal.sso.forgetAccounts, { connectionId: movedFrom._id })
      : 0;
    const before = existing ? domainsRequiringSso(existing) : [];
    const added = domainsRequiringSso(args).filter((domain) => !before.includes(domain));
    if (added.length > 0) {
      await ctx.scheduler.runAfter(0, internal.sso.endSessions, { domains: added, cursor: null });
    }
    const { clientSecret, ...details } = args;
    await instanceAudit(ctx, {
      actorId: userId,
      action: "sso.update",
      targetType: "ssoConnection",
      targetId: args.issuer,
      details: {
        ...details,
        hasClientSecret: clientSecret !== undefined,
        ...(movedFrom ? { previousIssuer: movedFrom.issuer, unlinkedAccounts: unlinked } : {}),
      },
    });
    return null;
  },
});

/** Deletes a connection's account links and pending sign-ins; returns how many links went. */
export const forgetAccounts = internalMutation({
  args: { connectionId: v.id("ssoConnections") },
  returns: v.number(),
  handler: async (ctx, { connectionId }) => {
    const requests = await ctx.db
      .query("ssoAuthRequests")
      .filter((q) => q.eq(q.field("connectionId"), connectionId))
      .collect();
    for (const request of requests) await ctx.db.delete(request._id);
    const accounts = await ctx.db
      .query("ssoAccounts")
      .withIndex("by_subject", (q) => q.eq("connectionId", connectionId))
      .collect();
    for (const account of accounts) await ctx.db.delete(account._id);
    return accounts.length;
  },
});

/**
 * Signs out everyone `domains` make sign in with SSO. Each person is a job of their own: one can
 * have up to 100 sessions, and a job that fails doesn't stop the others.
 */
export const endSessions = internalMutation({
  args: {
    domains: v.array(v.string()),
    cursor: v.union(v.string(), v.null()),
    keepSso: v.optional(v.boolean()),
  },
  returns: v.null(),
  handler: async (ctx, { cursor, ...args }) => {
    const users = await ctx.db.query("users").paginate({ numItems: JOB_BATCH, cursor });
    for (const user of users.page) {
      await ctx.scheduler.runAfter(0, internal.sso.endSessionsOf, { userId: user._id, ...args });
    }
    if (!users.isDone) {
      await ctx.scheduler.runAfter(0, internal.sso.endSessions, {
        ...args,
        cursor: users.continueCursor,
      });
    }
    return null;
  },
});

/**
 * Signs one person out when one of `domains` makes them sign in with SSO; with `keepSso`, only
 * from the sessions they started another way. Domains that stopped requiring it don't count.
 */
export const endSessionsOf = internalMutation({
  args: {
    userId: v.string(),
    domains: v.array(v.string()),
    keepSso: v.optional(v.boolean()),
  },
  returns: v.null(),
  handler: async (ctx, { userId, domains, keepSso }) => {
    const current = await enforcedDomains(ctx);
    const enforced = domains.filter((domain) => current.includes(domain));
    if (!(await ssoDomainOf(ctx, userId, enforced))) return null;
    if (keepSso) await revokeOtherSessions(ctx, userId);
    else await revokeSessions(ctx, userId);
    return null;
  },
});

/**
 * After an upgrade: signs out everyone a domain makes sign in with SSO from the sessions they
 * started another way. Safe to run again.
 */
export const endOtherSessions = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const domains = await enforcedDomains(ctx);
    if (domains.length === 0) return null;
    await ctx.scheduler.runAfter(0, internal.sso.endSessions, {
      domains,
      cursor: null,
      keepSso: true,
    });
    return null;
  },
});

/**
 * After an upgrade: deletes account links whose person never signed in with that subject at the
 * connection's issuer. They're linked again at their next sign-in. Safe to run again.
 */
export const forgetOldAccounts = internalMutation({
  args: { cursor: v.optional(v.union(v.string(), v.null())) },
  returns: v.null(),
  handler: async (ctx, { cursor }) => {
    const accounts = await ctx.db
      .query("ssoAccounts")
      .paginate({ numItems: JOB_BATCH, cursor: cursor ?? null });
    for (const account of accounts.page) {
      const connection = await ctx.db.get(account.connectionId);
      const identities = await ctx.db
        .query("authIdentities")
        .withIndex("by_user_method", (q) =>
          q.eq("userId", account.userId).eq("method", METHOD_NAME),
        )
        .collect();
      // An identity's account id is `<issuer>#<subject>` (lib/sso.ts).
      const suffix = `#${account.subject}`;
      const current = identities.some(
        ({ accountId }) =>
          connection &&
          accountId?.endsWith(suffix) &&
          normalizeIssuer(accountId.slice(0, -suffix.length)) ===
            normalizeIssuer(connection.issuer),
      );
      if (!current) await ctx.db.delete(account._id);
    }
    if (!accounts.isDone) {
      await ctx.scheduler.runAfter(0, internal.sso.forgetOldAccounts, {
        cursor: accounts.continueCursor,
      });
    }
    return null;
  },
});

/** Removes the connection, its pending sign-ins and its account links (users stay). */
export const removeConnection = mutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const { userId } = await requireInstanceAdmin(ctx, { allowAdmin: false });
    const connection = await ctx.db.query("ssoConnections").first();
    if (!connection) return null;
    await ctx.runMutation(internal.sso.forgetAccounts, { connectionId: connection._id });
    await ctx.db.delete(connection._id);
    await instanceAudit(ctx, {
      actorId: userId,
      action: "sso.remove",
      targetType: "ssoConnection",
      targetId: connection.issuer,
    });
    return null;
  },
});

/** Whether `email`'s domain signs in with SSO. Public: the sign-in page routes by it. */
export const lookup = unguardedQuery({
  args: { email: v.string() },
  returns: v.union(v.object({ name: v.string() }), v.null()),
  handler: async (ctx, { email }) => {
    const domain = emailDomain(email.trim());
    const connection = domain ? await connectionForDomain(ctx, domain) : null;
    return connection && { name: connection.name };
  },
});

/**
 * Starts an SSO sign-in for `email`: records the request (state and PKCE verifier hashed or
 * kept server-side, a nonce for the id_token) and returns the IdP URL plus the state the tab
 * keeps. Same shape as Convex Auth's `startSignInWith…`, so the Studio finishes it the same way.
 *
 * The rate limit bounds the `ssoAuthRequests` rows signed-out callers can create. Mutations
 * can't see the client's address, and a limit by the typed email would let anyone use up a
 * colleague's, so it covers the whole install and never refuses: above it, each start drops the
 * request closest to expiring. The trade-off: under a sustained flood a sign-in left waiting at
 * the IdP may have to be started again.
 */
export const start = unguardedMutation({
  args: { email: v.string(), redirectTo: v.string() },
  returns: v.object({ redirect: v.string(), state: v.string() }),
  handler: async (ctx, { email, redirectTo }) => {
    const normalized = email.trim().toLowerCase();
    const domain = emailDomain(normalized);
    const connection = domain ? await connectionForDomain(ctx, domain) : null;
    if (!connection) fail("NOT_FOUND", "Single sign-on isn't set up for this email domain");
    const site = new URL(process.env.SITE_URL ?? "http://localhost:3000");
    let target: URL;
    try {
      target = new URL(redirectTo);
    } catch {
      fail("VALIDATION_FAILED", "redirectTo isn't a URL");
    }
    if (target.origin !== site.origin) {
      fail("FORBIDDEN", "Sign-in may only return to the Studio");
    }
    const now = Date.now();
    const expired = await ctx.db
      .query("ssoAuthRequests")
      .withIndex("by_expiry", (q) => q.lt("expiresAt", now))
      .take(20);
    for (const request of expired) await ctx.db.delete(request._id);
    const limit = await rateLimiter.limit(ctx, "ssoStart", {
      config: { kind: "token bucket", rate: STARTS_PER_MINUTE, period: MINUTE },
    });
    if (!limit.ok && expired.length === 0) {
      const oldest = await ctx.db.query("ssoAuthRequests").withIndex("by_expiry").first();
      if (oldest) await ctx.db.delete(oldest._id);
    }

    const state = generateSecret("");
    const nonce = generateSecret("");
    const codeVerifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
    await ctx.db.insert("ssoAuthRequests", {
      connectionId: connection._id,
      stateHash: await hashToken(state),
      nonce,
      codeVerifier,
      redirectTo: target.toString(),
      expiresAt: now + REQUEST_TTL_MS,
    });
    const url = new URL(connection.authorizationEndpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", connection.clientId);
    url.searchParams.set("redirect_uri", callbackUrl());
    url.searchParams.set("scope", "openid email profile");
    url.searchParams.set("state", state);
    url.searchParams.set("nonce", nonce);
    url.searchParams.set("code_challenge", await pkceChallenge(codeVerifier));
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("login_hint", normalized);
    return { redirect: url.toString(), state };
  },
});

/**
 * The callback's first step: finds the request by its state and claims it, so a replayed
 * callback finds nothing. Returns what the code exchange needs (the secret still sealed).
 */
export const claimRequest = internalMutation({
  args: { stateHash: v.string() },
  returns: v.union(
    v.object({
      requestId: v.id("ssoAuthRequests"),
      redirectTo: v.string(),
      nonce: v.string(),
      codeVerifier: v.string(),
      issuer: v.string(),
      clientId: v.string(),
      clientSecret: v.optional(v.string()),
      tokenEndpoint: v.string(),
      tokenAuthMethod: tokenAuthMethodV,
      jwksUri: v.string(),
      domains: v.array(v.string()),
      trustEmail: v.boolean(),
    }),
    v.null(),
  ),
  handler: async (ctx, { stateHash }) => {
    const request = await ctx.db
      .query("ssoAuthRequests")
      .withIndex("by_state", (q) => q.eq("stateHash", stateHash))
      .unique();
    if (!request || request.claimedAt !== undefined || request.expiresAt < Date.now()) {
      return null;
    }
    const connection = await ctx.db.get(request.connectionId);
    if (!connection?.enabled) return null;
    await ctx.db.patch(request._id, { claimedAt: Date.now() });
    return {
      requestId: request._id,
      redirectTo: request.redirectTo,
      nonce: request.nonce,
      codeVerifier: request.codeVerifier,
      issuer: connection.issuer,
      clientId: connection.clientId,
      ...(connection.clientSecret ? { clientSecret: connection.clientSecret } : {}),
      tokenEndpoint: connection.tokenEndpoint,
      tokenAuthMethod: connection.tokenAuthMethod,
      jwksUri: connection.jwksUri,
      domains: connection.domains,
      trustEmail: connection.trustEmail,
    };
  },
});

/** The callback validated the id_token: store the identity under a one-time ticket. */
export const issueTicket = internalMutation({
  args: { requestId: v.id("ssoAuthRequests"), ticketHash: v.string(), identity: ssoIdentityV },
  returns: v.null(),
  handler: async (ctx, { requestId, ticketHash, identity }) => {
    await ctx.db.patch(requestId, { ticketHash, identity });
    return null;
  },
});

/** The callback failed: the request can't be used again. */
export const dropRequest = internalMutation({
  args: { requestId: v.id("ssoAuthRequests") },
  returns: v.null(),
  handler: async (ctx, { requestId }) => {
    if (await ctx.db.get(requestId)) await ctx.db.delete(requestId);
    return null;
  },
});
