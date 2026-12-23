import { OWNER_ROLE } from "@zelto/core";
import { ConvexError } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { type Access, permissionsOf, requireAll, rolePermissions } from "./access";
import { assertNotBroader, roleRestrictions } from "./contentRules";
import { fail } from "./errors";
import { checkPublishStages, rolePublishStages } from "./stages";

export async function projectRoles(ctx: QueryCtx, projectId: Id<"projects">) {
  return await ctx.db
    .query("roles")
    .withIndex("by_project_key", (q) => q.eq("projectId", projectId))
    .take(500);
}

/**
 * Fails when `role` allows anything the caller can't do themselves: a permission, a stage to
 * publish to (lib/stages.ts), or content beyond their rules and field access
 * (lib/contentRules.ts). `what` completes "You can't …".
 */
export async function assertWithinOwnAccess(
  ctx: QueryCtx,
  access: Access,
  role: Doc<"roles">,
  what: string,
): Promise<void> {
  const { projectId } = role;
  const { userId } = access;
  const permissions = rolePermissions(role);
  requireAll(access, permissions, what);
  await checkPublishStages(ctx, {
    projectId,
    userId,
    permissions,
    publishStages: rolePublishStages(role),
  });
  await assertNotBroader(ctx, {
    projectId,
    userId,
    permissions,
    restrictions: roleRestrictions(role),
    what,
  });
}

/** A role of `projectId` the caller may give: one that allows nothing they can't do. */
export async function grantableRole(
  ctx: QueryCtx,
  access: Access,
  projectId: Id<"projects">,
  roleId: Id<"roles">,
): Promise<Doc<"roles">> {
  const role = await ctx.db.get(roleId);
  if (!role || role.projectId !== projectId) fail("NOT_FOUND", "Role not found");
  await assertWithinOwnAccess(ctx, access, role, `give the ${role.name} role`);
  return role;
}

/**
 * Whether an invitation's sender could still send it: they manage the project's members and may
 * give its role. An invitation is worth nothing once they can't.
 */
export async function invitationStands(
  ctx: QueryCtx,
  { projectId, roleId, invitedBy }: Doc<"invitations">,
): Promise<boolean> {
  const permissions = await permissionsOf(ctx, projectId, invitedBy);
  if (!permissions?.includes("members:manage")) return false;
  try {
    await grantableRole(ctx, { userId: invitedBy, permissions }, projectId, roleId);
    return true;
  } catch (error) {
    if (error instanceof ConvexError) return false;
    throw error;
  }
}

/** Fails when `member` is the project's last owner and is about to stop being one. */
export async function keepAnOwner(ctx: QueryCtx, member: Doc<"projectMembers">) {
  const role = await ctx.db.get(member.roleId);
  if (role?.key !== OWNER_ROLE) return;
  const owners = await ctx.db
    .query("projectMembers")
    .withIndex("by_project_user", (q) => q.eq("projectId", member.projectId))
    .filter((q) => q.eq(q.field("roleId"), member.roleId))
    .take(2);
  if (owners.length < 2) {
    fail("CONFLICT", "A project needs an owner: make someone else an owner first");
  }
}
