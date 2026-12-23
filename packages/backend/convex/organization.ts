import { v } from "convex/values";
import { components } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import {
  deactivateUser,
  instanceAudit,
  instanceMember,
  leaveGroups,
  reactivateUser,
  requireInstanceAdmin,
  revokeSessions,
  syncGroupAccess,
  verifiedEmails,
} from "./lib/directory";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { enforcedDomains, METHOD_NAME, ssoDomainOf, workEmailsFirst } from "./lib/sso";
import { issuePasswordReset, replaceUsername } from "./users";

/**
 * The Organization page's member list (docs/SSO.md): everyone in the install, their instance
 * role, how they are provisioned and when they last signed in; deactivate and reactivate, link
 * an account to SCIM or unlink it, and free a username.
 */

/** A SCIM row created this soon after its member row was provisioned with it (convex/scim.ts). */
const PROVISIONED_WITHIN_MS = 1000;

/** Whether the identity provider chose this username: then only it changes it. */
const isScimUserName = (scim: Doc<"scimUsers"> | null, username: string | null) =>
  scim !== null && scim.deletedAt === undefined && scim.userNameKey === username?.toLowerCase();

export const members = query({
  args: {},
  returns: v.object({
    callerId: v.string(),
    callerRole: v.union(v.literal("owner"), v.literal("admin")),
    members: v.array(
      v.object({
        userId: v.string(),
        username: v.union(v.string(), v.null()),
        email: v.union(v.string(), v.null()),
        role: v.union(v.literal("owner"), v.literal("admin"), v.literal("member")),
        deactivatedAt: v.union(v.number(), v.null()),
        lastSignInAt: v.union(v.number(), v.null()),
        joinedAt: v.number(),
        scim: v.boolean(),
        /** The username is SCIM's `userName`, so it can't be freed here. */
        scimUsername: v.boolean(),
        /**
         * SCIM knows the account by names its person never verified, so an owner should check
         * whose it is. Not set for accounts SCIM created that nobody has signed in to yet.
         */
        scimUnverified: v.boolean(),
        /** What to suggest as the provider's `userName` when linking the account to SCIM. */
        suggestedUserName: v.union(v.string(), v.null()),
        sso: v.boolean(),
      }),
    ),
  }),
  handler: async (ctx) => {
    const caller = await requireInstanceAdmin(ctx, { allowAdmin: true });
    const rows = await ctx.db.query("instanceMembers").take(1000);
    const members = await Promise.all(
      rows.map(async (row) => {
        const [username, identities, scim, sso] = await Promise.all([
          ctx.runQuery(components.authUsername.public.getUsername, { userId: row.userId }),
          ctx.db
            .query("authIdentities")
            .withIndex("by_user_method", (q) => q.eq("userId", row.userId))
            .collect(),
          ctx.db
            .query("scimUsers")
            .withIndex("by_user", (q) => q.eq("userId", row.userId))
            .unique(),
          ctx.db
            .query("ssoAccounts")
            .withIndex("by_user", (q) => q.eq("userId", row.userId))
            .first(),
        ]);
        const lastSignIn = Math.max(0, ...identities.map((identity) => identity.lastSignInAt));
        const verified = [...new Set(identities.flatMap((identity) => identity.email ?? []))];
        const managed = scim !== null && scim.deletedAt === undefined;
        const unused =
          managed &&
          identities.length === 0 &&
          scim._creationTime - row._creationTime < PROVISIONED_WITHIN_MS;
        return {
          userId: row.userId,
          username,
          email:
            scim?.email ??
            sso?.email ??
            identities.find((identity) => identity.email)?.email ??
            null,
          role: row.role,
          deactivatedAt: row.deactivatedAt ?? null,
          lastSignInAt: lastSignIn > 0 ? lastSignIn : null,
          joinedAt: row._creationTime,
          scim: managed,
          scimUsername: isScimUserName(scim, username),
          scimUnverified:
            managed &&
            !unused &&
            ![scim.userName, ...scim.emails.map((email) => email.value)].some((name) =>
              verified.includes(name.toLowerCase()),
            ),
          suggestedUserName: managed
            ? null
            : ((await workEmailsFirst(ctx, verified))[0] ?? username),
          sso: sso !== null,
        };
      }),
    );
    return {
      callerId: caller.userId,
      callerRole: caller.role,
      members: members.sort((a, b) => (a.username ?? "").localeCompare(b.username ?? "")),
    };
  },
});

/**
 * Deactivates a member: signed out everywhere, no sign-in, no project roles. Owners and admins
 * may; only owners may deactivate an owner; nobody deactivates themselves.
 */
export const deactivate = mutation({
  args: { userId: v.string() },
  returns: v.null(),
  handler: async (ctx, { userId }) => {
    const caller = await requireInstanceAdmin(ctx, { allowAdmin: true });
    if (userId === caller.userId) fail("CONFLICT", "You can't deactivate yourself");
    const member = await instanceMember(ctx, userId);
    if (!member) fail("NOT_FOUND", "Member not found");
    if (member.role === "owner" && caller.role !== "owner") {
      fail("FORBIDDEN", "Only instance owners can deactivate an owner");
    }
    await deactivateUser(ctx, userId, caller.userId, "studio");
    return null;
  },
});

/**
 * Hands an account to SCIM (instance owners), for someone SCIM can't recognise by a verified
 * email: the identity provider's next sync finds it by `userName`, the one the provider has for
 * this person, and takes it over. A name of another account is refused.
 */
export const linkToScim = mutation({
  args: { userId: v.string(), userName: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const { userId } = args;
    const caller = await requireInstanceAdmin(ctx, { allowAdmin: false });
    const member = await instanceMember(ctx, userId);
    if (!member) fail("NOT_FOUND", "Member not found");
    const existing = await ctx.db
      .query("scimUsers")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();
    if (existing && existing.deletedAt === undefined) {
      fail("CONFLICT", "SCIM already manages this account");
    }
    const userName = args.userName.trim();
    if (!userName) {
      fail("VALIDATION_FAILED", "Enter the userName your identity provider has for this person", {
        field: "userName",
      });
    }
    const userNameKey = userName.toLowerCase();
    const [emails, provisioned, namesake, verifier] = await Promise.all([
      workEmailsFirst(ctx, await verifiedEmails(ctx, userId)),
      ctx.db
        .query("scimUsers")
        .withIndex("by_userName", (q) => q.eq("userNameKey", userNameKey))
        .first(),
      ctx.runQuery(components.authUsername.public.getUserIdByUsername, { username: userName }),
      ctx.db
        .query("authIdentities")
        .withIndex("by_email", (q) => q.eq("email", userNameKey))
        .filter((q) => q.neq(q.field("userId"), userId))
        .first(),
    ]);
    const holders = [provisioned?.userId, namesake, verifier?.userId];
    if (holders.some((holder) => holder && holder !== userId)) {
      fail("CONFLICT", `“${userName}” belongs to another account`, { field: "userName" });
    }
    const enforced = await enforcedDomains(ctx);
    const coveredBefore = await ssoDomainOf(ctx, userId, enforced);
    const row = {
      userId,
      userName,
      userNameKey,
      emails: emails.map((value, index) => ({ value, primary: index === 0 })),
      email: emails[0],
      awaitingSync: true as const,
      active: member.deactivatedAt === undefined,
      updatedAt: Date.now(),
    };
    if (existing) await ctx.db.replace(existing._id, row);
    else await ctx.db.insert("scimUsers", row);
    if (!coveredBefore && (await ssoDomainOf(ctx, userId, enforced))) {
      await revokeSessions(ctx, userId);
    }
    await instanceAudit(ctx, {
      actorId: caller.userId,
      action: "user.scimLink",
      targetType: "user",
      targetId: userId,
      details: { userName },
    });
    return null;
  },
});

/**
 * Takes an account back from SCIM (instance owners), for one that was linked to the wrong person:
 * its SCIM resource, group memberships and SSO sign-ins go, with the project roles the groups
 * granted and its sessions. SCIM then finds it only by an email its person verifies another way.
 */
export const unlinkFromScim = mutation({
  args: { userId: v.string() },
  returns: v.null(),
  handler: async (ctx, { userId }) => {
    const caller = await requireInstanceAdmin(ctx, { allowAdmin: false });
    if (!(await instanceMember(ctx, userId))) fail("NOT_FOUND", "Member not found");
    const scim = await ctx.db
      .query("scimUsers")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();
    if (!scim || scim.deletedAt !== undefined) {
      fail("CONFLICT", "SCIM doesn't manage this account");
    }
    await ctx.db.delete(scim._id);
    await leaveGroups(ctx, userId);
    // The emails an SSO sign-in verified are the provider's word for who this is, so they go too.
    const [accounts, identities] = await Promise.all([
      ctx.db
        .query("ssoAccounts")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        .collect(),
      ctx.db
        .query("authIdentities")
        .withIndex("by_user_method", (q) => q.eq("userId", userId).eq("method", METHOD_NAME))
        .collect(),
    ]);
    for (const row of [...accounts, ...identities]) await ctx.db.delete(row._id);
    await syncGroupAccess(ctx, userId, caller.userId);
    const sessions = await revokeSessions(ctx, userId);
    await instanceAudit(ctx, {
      actorId: caller.userId,
      action: "user.scimUnlink",
      targetType: "user",
      targetId: userId,
      details: { userName: scim.userName, sessions },
    });
    return null;
  },
});

/**
 * Gives an account another username (instance owners), so the person its username belongs to can
 * have it. Returns the new one: the account signs in with it from now on.
 */
export const freeUsername = mutation({
  args: { userId: v.string() },
  returns: v.object({ username: v.string() }),
  handler: async (ctx, { userId }) => {
    const caller = await requireInstanceAdmin(ctx, { allowAdmin: false });
    if (!(await instanceMember(ctx, userId))) fail("NOT_FOUND", "Member not found");
    const previous = await ctx.runQuery(components.authUsername.public.getUsername, { userId });
    if (previous === null) fail("CONFLICT", "This account has no username");
    const scim = await ctx.db
      .query("scimUsers")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();
    if (isScimUserName(scim, previous)) {
      fail("CONFLICT", "The identity provider manages this username: change it there");
    }
    const username = await replaceUsername(ctx, userId, previous);
    await instanceAudit(ctx, {
      actorId: caller.userId,
      action: "user.freeUsername",
      targetType: "user",
      targetId: userId,
      details: { from: previous, to: username },
    });
    return { username };
  },
});

/**
 * A link that lets a member set a new password (instance owners), to hand to them. Owners' own
 * passwords are reset with a deployment command only, so an owner's session can't take over
 * another owner. Returns the link's secret, shown once.
 */
export const resetPassword = mutation({
  args: { userId: v.string() },
  returns: v.object({ secret: v.string(), expiresAt: v.number() }),
  handler: async (ctx, { userId }) => {
    const caller = await requireInstanceAdmin(ctx, { allowAdmin: false });
    const member = await instanceMember(ctx, userId);
    if (!member) fail("NOT_FOUND", "Member not found");
    if (member.role === "owner") {
      fail(
        "FORBIDDEN",
        'An owner\'s password is reset on the deployment: npx convex run users:passwordResetLink \'{"username":"…"}\'',
      );
    }
    return await issuePasswordReset(ctx, userId, caller.userId);
  },
});

export const reactivate = mutation({
  args: { userId: v.string() },
  returns: v.null(),
  handler: async (ctx, { userId }) => {
    const caller = await requireInstanceAdmin(ctx, { allowAdmin: true });
    const member = await instanceMember(ctx, userId);
    if (!member) fail("NOT_FOUND", "Member not found");
    if (member.role === "owner" && caller.role !== "owner") {
      fail("FORBIDDEN", "Only instance owners can reactivate an owner");
    }
    await reactivateUser(ctx, userId, caller.userId);
    return null;
  },
});
