import { defineTable } from "convex/server";
import { type Infer, v } from "convex/values";

/**
 * Tables of enterprise single sign-on (OIDC) and SCIM provisioning (docs/SSO.md). They are
 * instance-level: one install, one directory. `schema.ts` spreads them in.
 */

/** The instance role an SSO user gets when they first sign in (the first user is still owner). */
export const ssoDefaultRoleV = v.union(v.literal("admin"), v.literal("member"));

/** How the token endpoint authenticates Zelto, from the issuer's discovery document. */
export const tokenAuthMethodV = v.union(
  v.literal("client_secret_basic"),
  v.literal("client_secret_post"),
  v.literal("none"),
);

/** What the IdP attested about the person, once the callback validated its id_token. */
export const ssoIdentityV = v.object({
  subject: v.string(),
  email: v.string(),
  name: v.optional(v.string()),
  username: v.optional(v.string()),
});
export type SsoIdentity = Infer<typeof ssoIdentityV>;

export const scimEmailV = v.object({
  value: v.string(),
  type: v.optional(v.string()),
  primary: v.optional(v.boolean()),
});

export const ssoTables = {
  /** The OIDC connection (one per install today; the sign-in page routes by email domain). */
  ssoConnections: defineTable({
    name: v.string(),
    issuer: v.string(),
    clientId: v.string(),
    /** The client secret, sealed with ZELTO_ENCRYPTION_KEY (lib/secrets.ts); never sent out. */
    clientSecret: v.optional(v.string()),
    /** From the issuer's discovery document, refreshed on every save. */
    authorizationEndpoint: v.string(),
    tokenEndpoint: v.string(),
    jwksUri: v.string(),
    tokenAuthMethod: tokenAuthMethodV,
    /** Lowercased email domains this connection signs in, e.g. `example.com`. */
    domains: v.array(v.string()),
    defaultRole: ssoDefaultRoleV,
    /** Refuse every other sign-in method for people with an email in `domains`. */
    requireSso: v.boolean(),
    /** Treat `email` as verified when the IdP sends no `email_verified` claim (Entra ID). */
    trustEmail: v.boolean(),
    enabled: v.boolean(),
    updatedBy: v.string(),
    updatedAt: v.number(),
  }),

  /**
   * One sign-in attempt: created by `sso.start`, claimed by the IdP's callback, redeemed once by
   * `auth.completeSignInWithSso`. Only hashes of the state and the ticket are stored.
   */
  ssoAuthRequests: defineTable({
    connectionId: v.id("ssoConnections"),
    stateHash: v.string(),
    nonce: v.string(),
    codeVerifier: v.string(),
    redirectTo: v.string(),
    expiresAt: v.number(),
    claimedAt: v.optional(v.number()),
    ticketHash: v.optional(v.string()),
    identity: v.optional(ssoIdentityV),
  })
    .index("by_state", ["stateHash"])
    .index("by_ticket", ["ticketHash"])
    .index("by_expiry", ["expiresAt"]),

  /** The IdP account (issuer subject) each SSO user signed in with. */
  ssoAccounts: defineTable({
    connectionId: v.id("ssoConnections"),
    subject: v.string(),
    userId: v.string(),
    email: v.string(),
  })
    .index("by_subject", ["connectionId", "subject"])
    .index("by_user", ["userId"]),

  /** SCIM bearer tokens: only a SHA-256 hash and a short lookup prefix are stored. */
  scimTokens: defineTable({
    name: v.string(),
    prefix: v.string(),
    hash: v.string(),
    createdBy: v.string(),
    lastUsedAt: v.optional(v.number()),
  }).index("by_prefix", ["prefix"]),

  /** The SCIM view of a user (RFC 7643 User). The Zelto user (`users`) outlives it. */
  scimUsers: defineTable({
    userId: v.string(),
    userName: v.string(),
    /** `userName` lowercased: SCIM compares it case-insensitively (RFC 7643 §4.1.1). */
    userNameKey: v.string(),
    externalId: v.optional(v.string()),
    displayName: v.optional(v.string()),
    givenName: v.optional(v.string()),
    familyName: v.optional(v.string()),
    emails: v.array(scimEmailV),
    /** The primary email, lowercased: SSO links a first sign-in to this user by it. */
    email: v.optional(v.string()),
    /**
     * The IdP hasn't sent its `userName` for the account yet (an instance owner linked it, or the
     * IdP only patched other attributes): until then SCIM also finds it by a verified email
     * (convex/scim.ts).
     */
    awaitingSync: v.optional(v.literal(true)),
    active: v.boolean(),
    /** Set by DELETE: the resource is gone for SCIM, the user stays deactivated. */
    deletedAt: v.optional(v.number()),
    updatedAt: v.number(),
  })
    .index("by_user", ["userId"])
    .index("by_userName", ["userNameKey"])
    .index("by_externalId", ["externalId"])
    .index("by_email", ["email"]),

  /** SCIM groups. A `zelto:<projectSlug>:<roleKey>` name grants that project role. */
  scimGroups: defineTable({
    displayName: v.string(),
    externalId: v.optional(v.string()),
    updatedAt: v.number(),
  })
    .index("by_displayName", ["displayName"])
    .index("by_externalId", ["externalId"]),

  scimGroupMembers: defineTable({
    groupId: v.id("scimGroups"),
    userId: v.string(),
  })
    .index("by_group", ["groupId", "userId"])
    .index("by_user", ["userId"]),

  /** Project memberships SCIM groups manage: SCIM may remove only these. */
  scimMemberships: defineTable({
    projectId: v.id("projects"),
    userId: v.string(),
  }).index("by_user_project", ["userId", "projectId"]),

  /** Instance-level audit (SSO settings, SCIM, deactivation); project events stay in auditLog. */
  instanceAuditLog: defineTable({
    actorId: v.string(),
    action: v.string(),
    targetType: v.string(),
    targetId: v.string(),
    details: v.optional(v.any()),
  })
    .index("by_action", ["action"])
    .index("by_actor", ["actorId"]),
};
