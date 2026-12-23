import { PERMISSIONS, type Permission, SYSTEM_ROLES } from "@zelto/core";
import type { Doc, Id } from "../_generated/dataModel";
import type { DatabaseReader, MutationCtx, QueryCtx } from "../_generated/server";
import { requireUserId } from "./auth";
import { fail } from "./errors";

/**
 * Fails unless the caller holds every one of `permissions`: nobody hands out, or takes away,
 * more than they have themselves.
 */
export function requireAll(access: Access, permissions: readonly string[], action: string): void {
  const missing = permissions.filter(
    (permission) => !access.permissions.some((held) => held === permission),
  );
  if (missing.length > 0) {
    fail("FORBIDDEN", `You can't ${action}: it needs ${missing.join(", ")}, which you don't have`);
  }
}

export type InstanceRole = Doc<"instanceMembers">["role"];

/**
 * The user's instance role; null when they aren't an instance member or were deactivated
 * (lib/directory.ts `deactivateUser`): a deactivated owner or admin holds nothing.
 */
export async function getInstanceRole(
  ctx: QueryCtx | MutationCtx,
  userId: string,
): Promise<InstanceRole | null> {
  const member = await ctx.db
    .query("instanceMembers")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .unique();
  return member && member.deactivatedAt === undefined ? member.role : null;
}

export interface Access {
  userId: string;
  /** All permissions the caller holds in the project. */
  permissions: readonly Permission[];
}

/**
 * Authorizes the caller for one project permission. Instance owners and admins pass every
 * check. Non-members get NOT_FOUND so private projects don't leak; members without the
 * permission get FORBIDDEN. A deleted project is NOT_FOUND for everyone, so nothing writes into
 * an environment while it is being purged.
 */
export async function requirePermission(
  ctx: QueryCtx | MutationCtx,
  projectId: Id<"projects">,
  permission: Permission,
): Promise<Access> {
  const userId = await requireUserId(ctx);
  if (!(await ctx.db.get(projectId))) fail("NOT_FOUND", "Project not found");
  const permissions = await permissionsOf(ctx, projectId, userId);
  if (!permissions) fail("NOT_FOUND", "Project not found");
  if (!permissions.includes(permission)) {
    fail("FORBIDDEN", `Your role doesn't allow ${permission}`);
  }
  return { userId, permissions };
}

/**
 * What `userId` may do in a project, or null when they aren't a member or were deactivated. For
 * work that runs on a person's behalf without their session, like an agent's scheduled turn: a
 * deactivated person's scheduled work stops.
 */
export async function permissionsOf(
  ctx: QueryCtx | MutationCtx,
  projectId: Id<"projects">,
  userId: string,
): Promise<readonly Permission[] | null> {
  const instance = await ctx.db
    .query("instanceMembers")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .unique();
  if (instance?.deactivatedAt !== undefined) return null;
  if (instance?.role === "owner" || instance?.role === "admin") return PERMISSIONS;
  const member = await ctx.db
    .query("projectMembers")
    .withIndex("by_project_user", (q) => q.eq("projectId", projectId).eq("userId", userId))
    .unique();
  if (!member) return null;
  const role = await ctx.db.get(member.roleId);
  return role ? rolePermissions(role) : [];
}

/**
 * What a role grants. System roles can't be edited, so the code defines them: a project created
 * before a permission existed still grants it to the roles that hold it today.
 */
export function rolePermissions(role: Doc<"roles">): readonly Permission[] {
  const system = role.system ? SYSTEM_ROLES[role.key] : undefined;
  return system ? system.permissions : (role.permissions as Permission[]);
}

/** The membership of instance owners and admins in projects they haven't joined. */
const INSTANCE_MEMBERSHIP = "instance";

/**
 * Names the access `userId` has to a project right now; null when they have none. It changes when
 * they leave and join again, when they get another role and when an edit limits their role, so what
 * was made under an earlier one (session tokens, `apiTokens.actsFor`) can be told apart.
 */
export async function membershipKey(
  db: DatabaseReader,
  projectId: Id<"projects">,
  userId: string,
): Promise<string | null> {
  const instance = await db
    .query("instanceMembers")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .unique();
  if (instance?.deactivatedAt !== undefined) return null;
  const member = await db
    .query("projectMembers")
    .withIndex("by_project_user", (q) => q.eq("projectId", projectId).eq("userId", userId))
    .unique();
  if (member) {
    const role = await db.get(member.roleId);
    return `${member._id}:${member.roleRevision ?? 0}:${role?.revision ?? 0}`;
  }
  return instance?.role === "owner" || instance?.role === "admin" ? INSTANCE_MEMBERSHIP : null;
}

/** Whether `membership` is the first someone had, before any change of role. */
export const isFirstMembership = (membership: string) =>
  membership === INSTANCE_MEMBERSHIP || membership.endsWith(":0:0");

/** What a session-type token made for `userId` now records (`apiTokens.actsFor`). */
export async function actingFor(
  ctx: QueryCtx | MutationCtx,
  projectId: Id<"projects">,
  userId: string,
): Promise<{ userId: string; membership: string }> {
  const membership = await membershipKey(ctx.db, projectId, userId);
  if (membership === null) fail("NOT_FOUND", "Project not found");
  return { userId, membership };
}
