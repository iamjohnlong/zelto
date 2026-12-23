import { vAppleProfile } from "@convex-dev/auth/methods/apple/server";
import { vDiscordProfile } from "@convex-dev/auth/methods/discord/server";
import { vGithubProfile } from "@convex-dev/auth/methods/github/server";
import { vGoogleProfile } from "@convex-dev/auth/methods/google/server";
import { type Infer, v } from "convex/values";
import { components, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx } from "./_generated/server";
import { generateSecret, hashToken } from "./lib/apiTokens";
import { currentUserId } from "./lib/auth";
import { COMMAND_LINE_ACTOR, instanceAudit, instanceMember } from "./lib/directory";
import { studioUrl } from "./lib/email";
import { fail } from "./lib/errors";
import { admitNewUser } from "./lib/signups";
import { assertSignInAllowed, enforcedDomains, ssoDomainOf, ssoProfileV } from "./lib/sso";

/** Every sign-in method of convex/auth.ts, as Convex Auth passes it to the user callbacks. */
const methodV = v.union(
  v.object({ name: v.literal("usernamePassword"), profile: v.object({}) }),
  v.object({ name: v.literal("usernamePasskey"), profile: v.object({}) }),
  v.object({ name: v.literal("emailMagicLink"), profile: v.object({}) }),
  v.object({ name: v.literal("github"), profile: vGithubProfile }),
  v.object({ name: v.literal("google"), profile: vGoogleProfile }),
  v.object({ name: v.literal("discord"), profile: vDiscordProfile }),
  v.object({ name: v.literal("apple"), profile: vAppleProfile }),
  v.object({ name: v.literal("sso"), profile: ssoProfileV }),
);
type SignInMethod = Infer<typeof methodV>;

/** The provider-attested, verified email of an OAuth profile (lowercased), if any. */
function verifiedEmail(method: SignInMethod): string | undefined {
  if (!("emailVerified" in method.profile)) return undefined;
  const { email, emailVerified } = method.profile;
  return emailVerified && email ? email.trim().toLowerCase() : undefined;
}

/**
 * Called by Convex Auth the first time it sees an identity: a new username, passkey account,
 * OAuth account or email address. Returning an existing user links the identity to it:
 * - OAuth and email links started while signed in (Account page → Connect) link to the
 *   signed-in user;
 * - an OAuth account whose provider attests a verified email links to the user that already
 *   signed in with that verified email (another OAuth account or a magic link; every sign-in
 *   records it in `authIdentities`).
 * Otherwise a new user is created, when the sign-up policy allows it (lib/signups.ts): this is
 * where every method creates users, so none can bypass it. Membership (`instance.ensureMember`)
 * happens after sign-in, so the first user of the install becomes the owner whichever method
 * they use.
 */
export const createUser = internalMutation({
  args: { method: methodV },
  returns: v.id("users"),
  handler: async (ctx, { method }) => {
    if (method.name !== "usernamePassword" && method.name !== "usernamePasskey") {
      const signedIn = await currentUserId(ctx);
      if (signedIn) return signedIn as Id<"users">;
    }
    const email = verifiedEmail(method);
    if (email) {
      const known = await ctx.db
        .query("authIdentities")
        .withIndex("by_email", (q) => q.eq("email", email))
        .first();
      if (known) return known.userId as Id<"users">;
    }
    const invitationId = await admitNewUser(ctx, method.name);
    const userId = await ctx.db.insert("users", {});
    if (invitationId) await ctx.db.patch(invitationId, { signupUserId: userId });
    return userId;
  },
});

/**
 * Runs after every sign-in (including the first): records the method on the Account page and
 * gives accounts that came without a username (OAuth, magic link) one derived from the profile,
 * which members lists and passkeys need.
 */
export const onSignIn = internalMutation({
  args: { method: methodV, userId: v.id("users") },
  returns: v.null(),
  handler: async (ctx, { method, userId }) => {
    let email = verifiedEmail(method);
    if (method.name === "emailMagicLink") {
      const primary = await ctx.runQuery(components.authEmail.verifiedEmails.getPrimaryEmail, {
        userId,
      });
      email = primary?.toLowerCase();
    }
    // Deactivated users, and SSO-only domains (docs/SSO.md), can't sign in.
    await assertSignInAllowed(ctx, userId, method.name, email);
    await endOldestSessions(ctx, userId);
    const username = await ctx.runQuery(components.authUsername.public.getUsername, { userId });
    const existing = await ctx.db
      .query("authIdentities")
      .withIndex("by_user_method", (q) => q.eq("userId", userId))
      .collect();
    const now = Date.now();
    // Accounts made before identities were recorded could only use username + password.
    if (existing.length === 0 && username !== null && method.name !== "usernamePassword") {
      await ctx.db.insert("authIdentities", {
        userId,
        method: "usernamePassword",
        label: username,
        lastSignInAt: now,
      });
    }

    const accountId = "id" in method.profile ? method.profile.id : undefined;
    const label = profileLabel(method) ?? email ?? username ?? undefined;
    const row = existing.find(
      (identity) => identity.method === method.name && identity.accountId === accountId,
    );
    if (row) {
      await ctx.db.patch(row._id, { lastSignInAt: now, email, label });
    } else {
      await ctx.db.insert("authIdentities", {
        userId,
        method: method.name,
        accountId,
        email,
        label,
        lastSignInAt: now,
      });
    }

    if (username === null) {
      const base = usernameBase(profileUsername(method) ?? email?.split("@")[0] ?? "");
      if (base) await claimUsername(ctx, userId, base);
    }
    return null;
  },
});

/** Sessions someone may have at once, signed in on many devices: one more ends the oldest. */
const MAX_SESSIONS = 100;
const SESSION_BATCH = 100;

/** Signs someone out of the sessions they had at `before`, after a deactivation or a new password. */
export const endSessions = internalMutation({
  args: { userId: v.string(), before: v.number() },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const sessions = (
      await ctx.runQuery(components.auth.public.listSessions, { userId: args.userId })
    ).filter((session) => session.creationTime <= args.before);
    await ctx.runMutation(components.auth.public.revokeSessions, {
      sessionIds: sessions.slice(0, SESSION_BATCH).map((session) => session.sessionId),
    });
    if (sessions.length > SESSION_BATCH) {
      await ctx.scheduler.runAfter(0, internal.users.endSessions, args);
    }
    return null;
  },
});

/** Ends the oldest sessions past `MAX_SESSIONS`, so signing someone out always fits one run. */
async function endOldestSessions(ctx: MutationCtx, userId: string): Promise<void> {
  // Newest first.
  const sessions = await ctx.runQuery(components.auth.public.listSessions, { userId });
  if (sessions.length <= MAX_SESSIONS) return;
  await ctx.runMutation(components.auth.public.revokeSessions, {
    sessionIds: sessions
      .slice(MAX_SESSIONS)
      .slice(-SESSION_BATCH)
      .map((session) => session.sessionId),
  });
}

function usernameBase(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 40);
}

/** How the Account page names an OAuth account (its login or name). */
function profileLabel(method: SignInMethod): string | undefined {
  switch (method.name) {
    case "github":
      return method.profile.login;
    case "discord":
      return method.profile.username;
    case "google":
    case "apple":
      return method.profile.email ?? method.profile.name;
    case "sso":
      return method.profile.email;
    default:
      return undefined;
  }
}

function profileUsername(method: SignInMethod): string | undefined {
  switch (method.name) {
    case "github":
      return method.profile.login;
    case "discord":
      return method.profile.username;
    case "google":
    case "apple":
      return method.profile.name?.replace(/\s+/g, ".");
    case "sso":
      return method.profile.username?.split("@")[0];
    default:
      return undefined;
  }
}

/** Gives the user a numbered username like their `current` one, so someone else can have it. */
export async function replaceUsername(
  ctx: MutationCtx,
  userId: string,
  current: string,
): Promise<string> {
  const base = usernameBase(current.split("@")[0] ?? "") || "user";
  const username = await claimUsername(ctx, userId, base, 2);
  if (!username) fail("CONFLICT", "Couldn't find a free username. Try again.");
  return username;
}

/**
 * Sets `base`, or `base-2`, `base-3`… when taken (random suffix after a few tries); starts at
 * `base-<first>`. Returns the username, or null when every try was taken.
 */
async function claimUsername(
  ctx: MutationCtx,
  userId: string,
  base: string,
  first = 1,
): Promise<string | null> {
  for (let attempt = first; attempt <= 6; attempt++) {
    const username =
      attempt === 1
        ? base
        : attempt < 6
          ? `${base}-${attempt}`
          : `${base}-${crypto.randomUUID().slice(0, 8)}`;
    const result = await ctx.runMutation(components.authUsername.public.setUsername, {
      userId,
      username,
    });
    if (result.success) return username;
  }
  return null;
}

const RESET_PREFIX = "rst_";
/** How long a password reset link works. */
export const PASSWORD_RESET_TTL_MS = 60 * 60 * 1000;

/**
 * Makes the link that lets its holder set `userId`'s password once within the hour; it replaces
 * an earlier one. The caller hands it over: Zelto shows the secret once and stores its hash.
 */
export async function issuePasswordReset(
  ctx: MutationCtx,
  userId: string,
  actorId: string,
): Promise<{ secret: string; expiresAt: number }> {
  const username = await ctx.runQuery(components.authUsername.public.getUsername, { userId });
  if (username === null) fail("CONFLICT", "This account has no username to sign in with");
  if ((await instanceMember(ctx, userId))?.deactivatedAt !== undefined) {
    fail("CONFLICT", "This account is deactivated: reactivate it first");
  }
  const domain = await ssoDomainOf(ctx, userId, await enforcedDomains(ctx));
  if (domain) fail("CONFLICT", `${domain} accounts sign in with single sign-on, not a password`);
  const now = Date.now();
  const [earlier, expired] = await Promise.all([
    ctx.db
      .query("passwordResets")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect(),
    ctx.db
      .query("passwordResets")
      .withIndex("by_expiry", (q) => q.lte("expiresAt", now))
      .take(20),
  ]);
  for (const id of new Set([...earlier, ...expired].map((row) => row._id))) {
    await ctx.db.delete(id);
  }
  const secret = generateSecret(RESET_PREFIX);
  const expiresAt = now + PASSWORD_RESET_TTL_MS;
  const hash = await hashToken(secret);
  await ctx.db.insert("passwordResets", { userId, hash, expiresAt, issuedBy: actorId });
  await instanceAudit(ctx, {
    actorId,
    action: "user.passwordResetLink",
    targetType: "user",
    targetId: userId,
    details: { expiresAt },
  });
  return { secret, expiresAt };
}

/** The account a reset link is for; null when the link is unknown, used, replaced or expired. */
export async function openPasswordReset(
  ctx: MutationCtx,
  secret: string,
): Promise<{ userId: string; username: string } | null> {
  if (!secret.startsWith(RESET_PREFIX)) return null;
  const hash = await hashToken(secret);
  const row = await ctx.db
    .query("passwordResets")
    .withIndex("by_hash", (q) => q.eq("hash", hash))
    .unique();
  if (!row || row.expiresAt <= Date.now()) return null;
  const { userId } = row;
  if ((await instanceMember(ctx, userId))?.deactivatedAt !== undefined) return null;
  const username = await ctx.runQuery(components.authUsername.public.getUsername, { userId });
  return username === null ? null : { userId, username };
}

/** After the new password is set: uses the link up and signs the person out everywhere. */
export async function usePasswordReset(
  ctx: MutationCtx,
  { userId }: { userId: string },
): Promise<void> {
  for (const row of await ctx.db
    .query("passwordResets")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .collect()) {
    await ctx.db.delete(row._id);
  }
  await ctx.scheduler.runAfter(0, internal.users.endSessions, { userId, before: Date.now() });
  await instanceAudit(ctx, {
    actorId: userId,
    action: "user.passwordReset",
    targetType: "user",
    targetId: userId,
  });
}

/**
 * A password reset link for any account, instance owners included, for whoever runs the
 * deployment: `npx convex run users:passwordResetLink '{"username":"…"}'`. Printed once.
 */
export const passwordResetLink = internalMutation({
  args: { username: v.string() },
  returns: v.string(),
  handler: async (ctx, { username }) => {
    const userId = await ctx.runQuery(components.authUsername.public.getUserIdByUsername, {
      username,
    });
    if (!userId) fail("NOT_FOUND", `No account has the username "${username}"`);
    const { secret } = await issuePasswordReset(ctx, userId, COMMAND_LINE_ACTOR);
    return `${studioUrl()}/reset/${secret}`;
  },
});
