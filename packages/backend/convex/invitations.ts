import { v } from "convex/values";
import { components } from "./_generated/api";
import { internalMutation, type QueryCtx } from "./_generated/server";
import { requirePermission } from "./lib/access";
import { generateSecret, hashToken } from "./lib/apiTokens";
import { audit } from "./lib/audit";
import { requireUserId } from "./lib/auth";
import { emailBrand, emailSettings, sendEmail, studioUrl } from "./lib/email";
import { renderInvitation } from "./lib/emailTemplates";
import { fail } from "./lib/errors";
import { mutation, query, unguardedMutation, unguardedQuery } from "./lib/functions";
import { grantableRole, invitationStands } from "./lib/roles";
import { invitationBySecret as bySecret, INVITE_PREFIX } from "./lib/signups";

/**
 * Invitations are single-use links: whoever opens one while signed in (or after creating an
 * account) joins the project with its role. A link also lets one new account be created when
 * sign-ups are invite-only (lib/signups.ts). A link works only while the person who sent it may
 * still invite people with its role. With an email address and email set up
 * (lib/email.ts), the link is emailed (`sendEmail`); otherwise the inviter shares it however
 * they like. The secret is shown once and stored hashed.
 */

export const INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The invitation behind a link, with its project; null when unknown or its sender couldn't send it now. */
async function openInvitation(ctx: QueryCtx, secret: string) {
  const invitation = await bySecret(ctx, secret);
  const project = invitation ? await ctx.db.get(invitation.projectId) : null;
  if (!invitation || !project || !(await invitationStands(ctx, invitation))) return null;
  return { invitation, project };
}

const username = (ctx: QueryCtx, userId: string) =>
  ctx.runQuery(components.authUsername.public.getUsername, { userId });

export const list = query({
  args: { projectId: v.id("projects") },
  returns: v.array(
    v.object({
      _id: v.id("invitations"),
      email: v.union(v.string(), v.null()),
      roleName: v.string(),
      invitedBy: v.union(v.string(), v.null()),
      createdAt: v.number(),
      expiresAt: v.number(),
      /** When the link was emailed; null when it was only shown to the inviter. */
      emailedAt: v.union(v.number(), v.null()),
    }),
  ),
  handler: async (ctx, { projectId }) => {
    await requirePermission(ctx, projectId, "members:manage");
    const invitations = await ctx.db
      .query("invitations")
      .withIndex("by_project", (q) => q.eq("projectId", projectId))
      .order("desc")
      .take(500);
    return await Promise.all(
      invitations.map(async (invitation) => ({
        _id: invitation._id,
        email: invitation.email ?? null,
        roleName: (await ctx.db.get(invitation.roleId))?.name ?? "—",
        invitedBy: await username(ctx, invitation.invitedBy),
        createdAt: invitation._creationTime,
        expiresAt: invitation.expiresAt,
        emailedAt: invitation.emailedAt ?? null,
      })),
    );
  },
});

export const create = mutation({
  args: {
    projectId: v.id("projects"),
    roleId: v.id("roles"),
    email: v.optional(v.string()),
    /** Email the link to `email` (when email is set up on the deployment). */
    sendEmail: v.optional(v.boolean()),
  },
  returns: v.object({
    invitationId: v.id("invitations"),
    secret: v.string(),
    /** Whether the link was emailed; false when not asked, or email isn't set up. */
    emailed: v.boolean(),
  }),
  handler: async (ctx, { projectId, roleId, email, sendEmail: send }) => {
    const access = await requirePermission(ctx, projectId, "members:manage");
    const role = await grantableRole(ctx, access, projectId, roleId);
    const address = email?.trim() || undefined;
    if (address !== undefined && !EMAIL_PATTERN.test(address)) {
      fail("VALIDATION_FAILED", "That doesn't look like an email address", { field: "email" });
    }
    if (send && address === undefined) {
      fail("VALIDATION_FAILED", "Enter the email address to send the invitation to", {
        field: "email",
      });
    }
    const secret = generateSecret(INVITE_PREFIX);
    const expiresAt = Date.now() + INVITATION_TTL_MS;
    const emailed = Boolean(send && address && emailSettings());
    const invitationId = await ctx.db.insert("invitations", {
      projectId,
      roleId,
      ...(address ? { email: address } : {}),
      ...(emailed ? { emailedAt: Date.now() } : {}),
      hash: await hashToken(secret),
      invitedBy: access.userId,
      expiresAt,
    });
    if (emailed && address) {
      const project = await ctx.db.get(projectId);
      const rendered = renderInvitation(
        {
          inviter: (await username(ctx, access.userId)) ?? "Someone",
          projectName: project?.name ?? "a project",
          roleName: role.name,
          url: `${studioUrl()}/invite/${secret}`,
          expiresAt,
        },
        { brand: await emailBrand(ctx, projectId) },
      );
      await sendEmail(ctx, { to: address, ...rendered });
    }
    await audit(ctx, {
      projectId,
      actorId: access.userId,
      action: "invitation.create",
      targetType: "invitation",
      targetId: invitationId,
      details: { role: role.key, email: address ?? null, emailed },
    });
    return { invitationId, secret, emailed };
  },
});

export const revoke = mutation({
  args: { invitationId: v.id("invitations") },
  returns: v.null(),
  handler: async (ctx, { invitationId }) => {
    const invitation = await ctx.db.get(invitationId);
    if (!invitation) return null;
    const access = await requirePermission(ctx, invitation.projectId, "members:manage");
    await ctx.db.delete(invitationId);
    await audit(ctx, {
      projectId: invitation.projectId,
      actorId: access.userId,
      action: "invitation.revoke",
      targetType: "invitation",
      targetId: invitationId,
    });
    return null;
  },
});

/** What an invitation link offers, for the signed-in person who opened it; null when unknown. */
export const preview = unguardedQuery({
  args: { secret: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      projectName: v.string(),
      projectSlug: v.string(),
      roleName: v.string(),
      invitedBy: v.union(v.string(), v.null()),
      expired: v.boolean(),
      alreadyMember: v.boolean(),
    }),
  ),
  handler: async (ctx, { secret }) => {
    const userId = await requireUserId(ctx);
    const open = await openInvitation(ctx, secret);
    if (!open) return null;
    const { invitation, project } = open;
    const member = await ctx.db
      .query("projectMembers")
      .withIndex("by_project_user", (q) => q.eq("projectId", project._id).eq("userId", userId))
      .unique();
    return {
      projectName: project.name,
      projectSlug: project.slug,
      roleName: (await ctx.db.get(invitation.roleId))?.name ?? "—",
      invitedBy: await username(ctx, invitation.invitedBy),
      expired: invitation.expiresAt <= Date.now(),
      alreadyMember: member !== null,
    };
  },
});

/**
 * Joins the project with the invitation's role and uses the invitation up. Someone already a
 * member keeps their role. Returns the project's slug.
 */
export const accept = unguardedMutation({
  args: { secret: v.string() },
  returns: v.string(),
  handler: async (ctx, { secret }) => {
    const userId = await requireUserId(ctx);
    const open = await openInvitation(ctx, secret);
    if (!open) fail("NOT_FOUND", "This invitation doesn't exist or was used");
    const { invitation, project } = open;
    if (invitation.expiresAt <= Date.now()) {
      fail("CONFLICT", "This invitation has expired: ask for a new one");
    }
    const member = await ctx.db
      .query("projectMembers")
      .withIndex("by_project_user", (q) => q.eq("projectId", project._id).eq("userId", userId))
      .unique();
    await ctx.db.delete(invitation._id);
    if (!member) {
      await ctx.db.insert("projectMembers", {
        projectId: project._id,
        userId,
        roleId: invitation.roleId,
      });
      await audit(ctx, {
        projectId: project._id,
        actorId: userId,
        action: "member.join",
        targetType: "user",
        targetId: userId,
        details: { invitationId: invitation._id, invitedBy: invitation.invitedBy },
      });
    }
    return project.slug;
  },
});

/** Deletes invitations that expired a day ago or more; they can no longer be accepted. */
export const purgeExpired = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    const expired = await ctx.db
      .query("invitations")
      .withIndex("by_expiresAt", (q) => q.lt("expiresAt", cutoff))
      .take(500);
    for (const invitation of expired) await ctx.db.delete(invitation._id);
    return null;
  },
});
