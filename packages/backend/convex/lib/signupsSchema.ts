import { defineTable } from "convex/server";
import { type Infer, v } from "convex/values";

/**
 * Who may create an account (docs/AUTH.md, "Sign-up policy"). `invite` (the default when unset):
 * only the install's first account, invitees and SSO/SCIM users; `open`: anyone.
 */
export const signupPolicyV = v.union(v.literal("invite"), v.literal("open"));
export type SignupPolicy = Infer<typeof signupPolicyV>;

/** Instance-wide sign-up settings (lib/signups.ts). `schema.ts` spreads them in. */
export const signupTables = {
  /** At most one row: the install's sign-up policy. No row means `invite`. */
  instanceSettings: defineTable({
    signups: signupPolicyV,
    updatedBy: v.string(),
  }),
  /**
   * Links that let their holder set an account's password (convex/users.ts): one per person,
   * single-use, stored as the SHA-256 of their secret.
   */
  passwordResets: defineTable({
    userId: v.string(),
    hash: v.string(),
    expiresAt: v.number(),
    /** The instance owner who made it, or the command line. */
    issuedBy: v.string(),
  })
    .index("by_hash", ["hash"])
    .index("by_user", ["userId"])
    .index("by_expiry", ["expiresAt"]),
  /**
   * What a sign-up in progress presents: a valid invitation, or the setup code of an install
   * without accounts (`setup`). Written and deleted inside the same sign-up mutation
   * (convex/auth.ts), so a row is never committed; `users.createUser` reads it.
   */
  signupGrants: defineTable({
    invitationId: v.optional(v.id("invitations")),
    setup: v.optional(v.literal(true)),
  }),
};
