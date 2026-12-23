import { v } from "convex/values";
import { components, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx } from "./_generated/server";
import { requirePermission } from "./lib/access";
import { audit } from "./lib/audit";
import { requireUserId } from "./lib/auth";
import {
  revokeUserAccess as deleteUserAccess,
  endMemberAccess,
  revokeMemberAccess,
  syncGroupAccess,
} from "./lib/directory";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { assertWithinOwnAccess, grantableRole, keepAnOwner } from "./lib/roles";

/** A project's members, with their usernames and roles; every member may see them. */
export const list = query({
  args: { projectId: v.id("projects") },
  returns: v.array(
    v.object({
      userId: v.string(),
      username: v.union(v.string(), v.null()),
      roleId: v.id("roles"),
      roleName: v.string(),
      joinedAt: v.number(),
    }),
  ),
  handler: async (ctx, { projectId }) => {
    await requirePermission(ctx, projectId, "content:read");
    const members = await ctx.db
      .query("projectMembers")
      .withIndex("by_project_user", (q) => q.eq("projectId", projectId))
      .take(1000);
    const rows = await Promise.all(
      members.map(async (member) => {
        const [username, role] = await Promise.all([
          ctx.runQuery(components.authUsername.public.getUsername, { userId: member.userId }),
          ctx.db.get(member.roleId),
        ]);
        return {
          userId: member.userId,
          username,
          roleId: member.roleId,
          roleName: role?.name ?? "—",
          joinedAt: member._creationTime,
        };
      }),
    );
    return rows.sort((a, b) => (a.username ?? "").localeCompare(b.username ?? ""));
  },
});

async function membership(ctx: MutationCtx, projectId: Id<"projects">, userId: string) {
  const member = await ctx.db
    .query("projectMembers")
    .withIndex("by_project_user", (q) => q.eq("projectId", projectId).eq("userId", userId))
    .unique();
  if (!member) fail("NOT_FOUND", "Member not found");
  return member;
}

/** Ends what acts for a member who left or whose role changed (lib/directory.ts), in batches. */
export const revokeAccess = internalMutation({
  args: {
    projectId: v.id("projects"),
    userId: v.string(),
    actorId: v.string(),
    reason: v.union(v.literal("member.remove"), v.literal("member.role")),
    before: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    if (await revokeMemberAccess(ctx, args)) {
      await ctx.scheduler.runAfter(0, internal.members.revokeAccess, args);
    }
    return null;
  },
});

/** Ends what a deactivated person left behind in every project (lib/directory.ts), in batches. */
export const revokeUserAccess = internalMutation({
  args: { userId: v.string(), actorId: v.string(), before: v.number() },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    if (await deleteUserAccess(ctx, args)) {
      await ctx.scheduler.runAfter(0, internal.members.revokeUserAccess, args);
    }
    return null;
  },
});

const HOLDERS_BATCH = 200;

/**
 * Ends the short-lived tokens of everyone who holds a role, as a role change does, after an edit
 * that limits it (`updateRole` in convex/roles.ts): one job for each, so nobody's tokens hold up
 * someone else's.
 */
export const revokeRoleHolders = internalMutation({
  args: {
    projectId: v.id("projects"),
    roleId: v.id("roles"),
    actorId: v.string(),
    before: v.number(),
    cursor: v.union(v.string(), v.null()),
  },
  returns: v.null(),
  handler: async (ctx, { cursor, ...args }): Promise<null> => {
    const { projectId, roleId, actorId, before } = args;
    const holders = await ctx.db
      .query("projectMembers")
      .withIndex("by_project_user", (q) => q.eq("projectId", projectId))
      .filter((q) => q.eq(q.field("roleId"), roleId))
      .paginate({ numItems: HOLDERS_BATCH, cursor });
    for (const { userId } of holders.page) {
      const reason = "member.role" as const;
      const job = { projectId, userId, actorId, reason, before };
      await ctx.scheduler.runAfter(0, internal.members.revokeAccess, job);
    }
    if (!holders.isDone) {
      await ctx.scheduler.runAfter(0, internal.members.revokeRoleHolders, {
        ...args,
        cursor: holders.continueCursor,
      });
    }
    return null;
  },
});

/** Starts a sync for each of the people a large SCIM group change affects (lib/directory.ts). */
export const syncGroups = internalMutation({
  args: { userIds: v.array(v.string()), actorId: v.string() },
  returns: v.null(),
  handler: async (ctx, { userIds, actorId }): Promise<null> => {
    for (const userId of userIds) {
      await ctx.scheduler.runAfter(0, internal.members.syncGroup, { userId, actorId });
    }
    return null;
  },
});

export const syncGroup = internalMutation({
  args: { userId: v.string(), actorId: v.string() },
  returns: v.null(),
  handler: async (ctx, { userId, actorId }): Promise<null> => {
    await syncGroupAccess(ctx, userId, actorId);
    return null;
  },
});

/**
 * Gives a member another role. Neither role may allow more than the caller can do. The member's
 * short-lived tokens (previews, app sessions, playground) end: they carry what the old role
 * allowed.
 */
export const changeRole = mutation({
  args: { projectId: v.id("projects"), userId: v.string(), roleId: v.id("roles") },
  returns: v.null(),
  handler: async (ctx, { projectId, userId, roleId }) => {
    const access = await requirePermission(ctx, projectId, "members:manage");
    const member = await membership(ctx, projectId, userId);
    if (member.roleId === roleId) return null;
    const current = await ctx.db.get(member.roleId);
    if (current) {
      await assertWithinOwnAccess(ctx, access, current, `change a ${current.name} member's role`);
    }
    const role = await grantableRole(ctx, access, projectId, roleId);
    await keepAnOwner(ctx, member);
    await ctx.db.patch(member._id, { roleId, roleRevision: (member.roleRevision ?? 0) + 1 });
    await audit(ctx, {
      projectId,
      actorId: access.userId,
      action: "member.role",
      targetType: "user",
      targetId: userId,
      details: { from: current?.key ?? null, to: role.key },
    });
    await endMemberAccess(ctx, {
      projectId,
      userId,
      actorId: access.userId,
      reason: "member.role",
    });
    return null;
  },
});

/**
 * Removes a member. Anyone may leave; removing someone else needs members:manage and a role
 * that allows all theirs does. The last owner can't go. Their open invitations go with them, and
 * so does what acts for them in the project; the API tokens they created stay the project's.
 */
export const remove = mutation({
  args: { projectId: v.id("projects"), userId: v.string() },
  returns: v.null(),
  handler: async (ctx, { projectId, userId }) => {
    const callerId = await requireUserId(ctx);
    const leaving = callerId === userId;
    const access = await requirePermission(
      ctx,
      projectId,
      leaving ? "content:read" : "members:manage",
    );
    const member = await membership(ctx, projectId, userId);
    if (!leaving) {
      const role = await ctx.db.get(member.roleId);
      if (role) await assertWithinOwnAccess(ctx, access, role, `remove a ${role.name} member`);
    }
    await keepAnOwner(ctx, member);
    await ctx.db.delete(member._id);
    await audit(ctx, {
      projectId,
      actorId: access.userId,
      action: "member.remove",
      targetType: "user",
      targetId: userId,
      details: { left: leaving },
    });
    await endMemberAccess(ctx, {
      projectId,
      userId,
      actorId: access.userId,
      reason: "member.remove",
    });
    return null;
  },
});
