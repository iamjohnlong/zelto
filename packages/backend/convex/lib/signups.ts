import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { hashToken } from "./apiTokens";
import { fail } from "./errors";
import { invitationStands } from "./roles";
import type { SignupPolicy } from "./signupsSchema";

/**
 * The sign-up policy (docs/AUTH.md). A new user may be created only when one of these holds:
 * - the install has no user and no instance member yet (its first account becomes the owner).
 *   With `ZELTO_SETUP_TOKEN` set, that account must present it, and nothing else creates it;
 * - the sign-up presents a valid invitation (a `signupGrants` row, see convex/auth.ts), whose
 *   sender may still invite people with its role;
 * - the policy is `open`;
 * - the account comes from SSO or SCIM, which the identity provider controls.
 * `users.createUser`, which every Convex Auth method calls to create a user, enforces it.
 */

export const INVITE_PREFIX = "inv_";

export async function signupPolicy(ctx: QueryCtx): Promise<SignupPolicy> {
  return (await ctx.db.query("instanceSettings").first())?.signups ?? "invite";
}

/** No account exists yet: the next one becomes the owner. */
export async function isFirstAccount(ctx: QueryCtx): Promise<boolean> {
  return (
    (await ctx.db.query("users").first()) === null &&
    (await ctx.db.query("instanceMembers").first()) === null
  );
}

/** `ZELTO_SETUP_TOKEN`, the code the install's first account needs; null when unset. */
const setupToken = () => process.env.ZELTO_SETUP_TOKEN?.trim() || null;

/** Whether the next account is the first and needs the setup code. */
export async function needsSetupCode(ctx: QueryCtx): Promise<boolean> {
  return setupToken() !== null && (await isFirstAccount(ctx));
}

/** The shortest setup code taken: a guessable one would give the install away. */
const MIN_SETUP_TOKEN = 16;

/** The setup code to compare with; fails while the deployment's is too short to keep anyone out. */
function requiredSetupToken(): string {
  const token = setupToken() ?? "";
  if (token.length < MIN_SETUP_TOKEN) {
    fail(
      "SETUP_CODE_TOO_SHORT",
      `ZELTO_SETUP_TOKEN is too short: set it to at least ${MIN_SETUP_TOKEN} random characters on the deployment (openssl rand -hex 16 makes 32), then create the first account with it.`,
    );
  }
  return token;
}

/** Compares hashes over their whole length, so the time taken says nothing about the code. */
async function isSetupCode(code: string): Promise<boolean> {
  const token = requiredSetupToken();
  const [given, expected] = await Promise.all([hashToken(code.trim()), hashToken(token)]);
  let difference = 0;
  for (let i = 0; i < expected.length; i++) {
    difference |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return difference === 0;
}

/** An invitation by its link's secret; null when unknown (used, revoked or never issued). */
export async function invitationBySecret(
  ctx: QueryCtx,
  secret: string,
): Promise<Doc<"invitations"> | null> {
  if (!secret.startsWith(INVITE_PREFIX)) return null;
  const hash = await hashToken(secret);
  return await ctx.db
    .query("invitations")
    .withIndex("by_hash", (q) => q.eq("hash", hash))
    .unique();
}

/**
 * An invitation that may still create an account: unexpired, its sender may still send it, and
 * no account came from it.
 */
async function canSignUp(ctx: QueryCtx, invitation: Doc<"invitations">): Promise<boolean> {
  return (
    invitation.expiresAt > Date.now() &&
    invitation.signupUserId === undefined &&
    (await invitationStands(ctx, invitation))
  );
}

/** What a sign-up presents: an invitation link's secret, or the first account's setup code. */
export interface SignupProof {
  invite?: string | undefined;
  setupCode?: string | undefined;
}

/**
 * Records, for the sign-up mutation in progress, the setup code or the invitation it presents
 * (when it may still create an account). The caller deletes the grant before returning, so it
 * never commits.
 */
export async function grantSignup(
  ctx: MutationCtx,
  { invite, setupCode }: SignupProof,
): Promise<Id<"signupGrants"> | null> {
  if (await needsSetupCode(ctx)) {
    if (setupCode === undefined || !(await isSetupCode(setupCode))) return null;
    return await ctx.db.insert("signupGrants", { setup: true });
  }
  const invitation = invite === undefined ? null : await invitationBySecret(ctx, invite);
  if (!invitation || !(await canSignUp(ctx, invitation))) return null;
  return await ctx.db.insert("signupGrants", { invitationId: invitation._id });
}

/** Refuses a sign-up the policy doesn't allow, the same way whatever the username or email. */
export async function assertSignupAllowed(ctx: QueryCtx, granted: boolean): Promise<void> {
  if (granted) return;
  if (await needsSetupCode(ctx)) {
    requiredSetupToken();
    fail(
      "SETUP_CODE_REQUIRED",
      "The first account needs this install's setup code: enter the value of ZELTO_SETUP_TOKEN, and sign up with a password or a passkey.",
    );
  }
  if ((await isFirstAccount(ctx)) || (await signupPolicy(ctx)) === "open") return;
  fail(
    "SIGNUPS_CLOSED",
    "New accounts are created from an invitation. Ask a project admin to invite you, or for a new link if yours expired.",
  );
}

/**
 * The check `users.createUser` runs before inserting a user; returns the invitation the account
 * comes from, if any, so it can be marked as used for a sign-up.
 */
export async function admitNewUser(
  ctx: MutationCtx,
  method: string,
): Promise<Id<"invitations"> | null> {
  if (method === "sso" && !(await needsSetupCode(ctx))) return null;
  const grant = await ctx.db.query("signupGrants").first();
  const invitation = grant?.invitationId ? await ctx.db.get(grant.invitationId) : null;
  const invited = invitation !== null && (await canSignUp(ctx, invitation));
  await assertSignupAllowed(ctx, invited || grant?.setup === true);
  return invited ? invitation._id : null;
}
