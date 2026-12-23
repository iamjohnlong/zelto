import type { Value } from "convex/values";
import { components, internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { membershipKey, rolePermissions } from "./access";
import { isMadeUnder } from "./apiTokens";
import { audit } from "./audit";
import { requireUserId } from "./auth";
import { fail } from "./errors";
import { MAX_SESSION_TOKENS, revokeApiToken } from "./tokenAdmin";

/**
 * The instance directory shared by SSO, SCIM and the Organization page (docs/SSO.md):
 * instance-admin checks, the instance audit log, deactivation, and project access from SCIM
 * groups.
 */

/** How the audit logs name a SCIM token as the actor: `scim:<token id>`. */
export const SCIM_ACTOR = "scim:";
/** How the instance audit log names someone running a deployment command (`npx convex run`). */
export const COMMAND_LINE_ACTOR = "commandLine";

export type InstanceAuditAction =
  | "sso.update"
  | "sso.remove"
  | "sso.signIn"
  | "user.provision"
  | "user.update"
  | "user.deactivate"
  | "user.reactivate"
  | "user.delete"
  | "user.scimLink"
  | "user.scimUnlink"
  | "user.freeUsername"
  | "user.passwordResetLink"
  | "user.passwordReset"
  | "scimToken.create"
  | "scimToken.revoke"
  | "group.create"
  | "group.update"
  | "group.delete"
  // Studio theming (convex/branding.ts, docs/THEMING.md)
  | "branding.update"
  // The sign-up policy (convex/instance.ts, docs/AUTH.md)
  | "signups.update";

export async function instanceAudit(
  ctx: MutationCtx,
  entry: {
    actorId: string;
    action: InstanceAuditAction;
    targetType: string;
    targetId: string;
    details?: Value;
  },
): Promise<void> {
  await ctx.db.insert("instanceAuditLog", entry);
}

export async function instanceMember(ctx: QueryCtx, userId: string) {
  return await ctx.db
    .query("instanceMembers")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .unique();
}

/** The addresses a sign-in provider or an email link verified for the user, lowercased. */
export async function verifiedEmails(ctx: QueryCtx, userId: string): Promise<string[]> {
  const identities = await ctx.db
    .query("authIdentities")
    .withIndex("by_user_method", (q) => q.eq("userId", userId))
    .collect();
  return [...new Set(identities.flatMap((identity) => identity.email ?? []))];
}

/**
 * The caller, when they are an active instance owner (or admin, with `allowAdmin`).
 * Others get FORBIDDEN.
 */
export async function requireInstanceAdmin(
  ctx: QueryCtx,
  options: { allowAdmin: boolean },
): Promise<{ userId: string; role: "owner" | "admin" }> {
  const userId = await requireUserId(ctx);
  const member = await instanceMember(ctx, userId);
  const allowed =
    member !== null &&
    member.deactivatedAt === undefined &&
    (member.role === "owner" || (options.allowAdmin && member.role === "admin"));
  if (!allowed || member === null) {
    fail(
      "FORBIDDEN",
      options.allowAdmin
        ? "Only instance owners and admins can do this"
        : "Only instance owners can do this",
    );
  }
  return { userId, role: member.role === "owner" ? "owner" : "admin" };
}

/** Joins a user to the instance: the first member is the owner, later ones get `role`. */
export async function ensureInstanceMember(
  ctx: MutationCtx,
  userId: string,
  role: "admin" | "member",
): Promise<void> {
  if (await instanceMember(ctx, userId)) return;
  const anyMember = await ctx.db.query("instanceMembers").first();
  await ctx.db.insert("instanceMembers", { userId, role: anyMember ? role : "owner" });
}

/** Signs the user out everywhere: revokes every Convex Auth session. */
export async function revokeSessions(ctx: MutationCtx, userId: string): Promise<number> {
  const sessions = await ctx.runQuery(components.auth.public.listSessions, { userId });
  if (sessions.length === 0) return 0;
  const revoked = await ctx.runMutation(components.auth.public.revokeSessions, {
    sessionIds: sessions.map((session) => session.sessionId),
  });
  return revoked.length;
}

/**
 * Deactivates a user: no sign-in (users.onSignIn refuses) and every project membership removed
 * (each audited in its project). From then on their tokens don't work (lib/apiTokens.ts) and the
 * invitations they sent don't stand (lib/roles.ts); jobs then delete those and end their sessions,
 * however many there are. The user record, group memberships and history stay, so audit
 * attribution keeps working and reactivation can restore SCIM-granted access, but not the API
 * tokens and MCP grants. The last active instance owner can't be deactivated.
 */
export async function deactivateUser(
  ctx: MutationCtx,
  userId: string,
  actorId: string,
  reason: string,
): Promise<void> {
  const member = await instanceMember(ctx, userId);
  if (member?.deactivatedAt !== undefined) return;
  if (member?.role === "owner") {
    const owners = await ctx.db
      .query("instanceMembers")
      .filter((q) =>
        q.and(q.eq(q.field("role"), "owner"), q.eq(q.field("deactivatedAt"), undefined)),
      )
      .take(2);
    if (owners.length < 2) {
      fail("CONFLICT", "The instance needs an active owner: make someone else an owner first");
    }
  }
  const now = Date.now();
  if (member) await ctx.db.patch(member._id, { deactivatedAt: now });
  else await ctx.db.insert("instanceMembers", { userId, role: "member", deactivatedAt: now });

  const memberships = await ctx.db
    .query("projectMembers")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .collect();
  for (const membership of memberships) {
    await ctx.db.delete(membership._id);
    await audit(ctx, {
      projectId: membership.projectId,
      actorId,
      action: "member.remove",
      targetType: "user",
      targetId: userId,
      details: { reason },
    });
  }
  const managed = await ctx.db
    .query("scimMemberships")
    .withIndex("by_user_project", (q) => q.eq("userId", userId))
    .collect();
  for (const row of managed) await ctx.db.delete(row._id);
  await ctx.scheduler.runAfter(0, internal.members.revokeUserAccess, {
    userId,
    actorId,
    before: now,
  });
  await ctx.scheduler.runAfter(0, internal.users.endSessions, { userId, before: now });
  const scimTokens = await revokeScimTokens(ctx, userId, actorId);
  await instanceAudit(ctx, {
    actorId,
    action: "user.deactivate",
    targetType: "user",
    targetId: userId,
    details: { reason, projects: memberships.length, scimTokens },
  });
}

/**
 * Revokes the SCIM tokens `userId` created. A token outliving its owner's deactivation could
 * reactivate them (`PATCH active=true`) and grant project roles through groups. Few rows: the
 * table holds one token per identity provider.
 */
async function revokeScimTokens(
  ctx: MutationCtx,
  userId: string,
  actorId: string,
): Promise<number> {
  const tokens = await ctx.db
    .query("scimTokens")
    .filter((q) => q.eq(q.field("createdBy"), userId))
    .collect();
  for (const token of tokens) {
    await ctx.db.delete(token._id);
    await instanceAudit(ctx, {
      actorId,
      action: "scimToken.revoke",
      targetType: "scimToken",
      targetId: token._id,
      details: { name: token.name, reason: "user.deactivate" },
    });
  }
  return tokens.length;
}

/** Tokens and invitations a revocation job deletes per run. */
const REVOKE_BATCH = 200;

type TokenRow = Doc<"apiTokens">;

/** Revokes `tokens` for `actorId`, each audited as `token.revoke` with `reason`. */
async function revokeTokens(
  ctx: MutationCtx,
  tokens: TokenRow[],
  actorId: string,
  reason: string,
): Promise<void> {
  const admin = { kind: "user", userId: actorId, permissions: [] } as const;
  for (const token of tokens) await revokeApiToken(ctx, admin, token, reason);
}

/** Deletes up to `limit` unused invitations `userId` had sent at `before`; returns how many. */
async function revokeInvitations(
  ctx: MutationCtx,
  args: {
    userId: string;
    actorId: string;
    reason: string;
    before: number;
    limit: number;
    projectId?: Id<"projects">;
  },
): Promise<number> {
  const { userId, actorId, reason, before, limit, projectId } = args;
  const sent = ctx.db.query("invitations").withIndex("by_invitedBy", (q) => {
    const by = q.eq("invitedBy", userId);
    return projectId ? by.eq("projectId", projectId).lte("_creationTime", before) : by;
  });
  const invitations = await sent.filter((q) => q.lte(q.field("_creationTime"), before)).take(limit);
  for (const invitation of invitations) {
    await ctx.db.delete(invitation._id);
    await audit(ctx, {
      projectId: invitation.projectId,
      actorId,
      action: "invitation.revoke",
      targetType: "invitation",
      targetId: invitation._id,
      details: { reason },
    });
  }
  return invitations.length;
}

/**
 * One run of what follows a deactivation (`members.revokeUserAccess`): deletes the API tokens the
 * person had created by `before` (playground and preview tokens included), the MCP grants they had
 * approved and the invitations they had sent, one audit entry each so admins can see what stopped
 * working. Reactivating doesn't bring them back. Returns whether there may be more.
 */
export async function revokeUserAccess(
  ctx: MutationCtx,
  { userId, actorId, before }: { userId: string; actorId: string; before: number },
): Promise<boolean> {
  const reason = "user.deactivate";
  const created = await ctx.db
    .query("apiTokens")
    .withIndex("by_created_by", (q) => q.eq("createdBy", userId).lte("_creationTime", before))
    .take(REVOKE_BATCH);
  await revokeTokens(ctx, created, actorId, reason);
  let room = REVOKE_BATCH - created.length;
  if (room === 0) return true;
  const granted = await ctx.db
    .query("apiTokens")
    .withIndex("by_oauth_user", (q) => q.eq("oauth.userId", userId).lte("_creationTime", before))
    .take(room);
  await revokeTokens(ctx, granted, actorId, reason);
  room -= granted.length;
  if (room === 0) return true;
  return (await revokeInvitations(ctx, { userId, actorId, reason, before, limit: room })) === room;
}

const SESSION_KINDS = ["studioPreview", "previewLink", "appSession"] as const;

export interface MemberRevocation {
  projectId: Id<"projects">;
  userId: string;
  actorId: string;
  reason: "member.remove" | "member.role";
}

/**
 * Ends what acts for a member in one project, after they left it or their role changed. Both end
 * their short-lived tokens, which carry what the role allowed: previews, preview links, app
 * sessions and playground tokens. Leaving also ends the MCP grants they approved and the
 * invitations they sent. Other API tokens they created belong to the project and stay.
 *
 * Nothing waits for this: session-type tokens stop working with the membership they were made
 * under (lib/apiTokens.ts), and grants and invitations follow the person's access. So it's a job
 * of its own, and the number of tokens someone has never keeps a role change from committing.
 */
export async function endMemberAccess(ctx: MutationCtx, args: MemberRevocation): Promise<void> {
  await ctx.scheduler.runAfter(0, internal.members.revokeAccess, { ...args, before: Date.now() });
}

/**
 * One run of `endMemberAccess`: the tokens of earlier memberships, and what they had approved and
 * sent by `before`. Runs without row-level security, which shows playground tokens only to their
 * creator. Returns whether there may be more.
 */
export async function revokeMemberAccess(
  ctx: MutationCtx,
  args: MemberRevocation & { before: number },
): Promise<boolean> {
  const { projectId, userId, actorId, reason, before } = args;
  const current = await membershipKey(ctx.db, projectId, userId);
  let room = REVOKE_BATCH;
  /** Revokes the tokens made under an earlier membership; what was made since stays. */
  const revokeEarlier = async (tokens: TokenRow[]) => {
    const earlier = tokens.filter((token) => !isMadeUnder(token, current)).slice(0, room);
    await revokeTokens(ctx, earlier, actorId, reason);
    room -= earlier.length;
    return room === 0;
  };
  for (const kind of SESSION_KINDS) {
    // Oldest first; at most `MAX_SESSION_TOKENS` are of the current membership.
    const tokens = await ctx.db
      .query("apiTokens")
      .withIndex("by_project_creator", (q) =>
        q.eq("projectId", projectId).eq("createdBy", userId).eq("kind", kind),
      )
      .take(room + MAX_SESSION_TOKENS);
    if (await revokeEarlier(tokens)) return true;
  }
  const playground = await ctx.db
    .query("playgroundTokens")
    .withIndex("by_user_project", (q) => q.eq("userId", userId).eq("projectId", projectId))
    .take(room);
  const temporary: TokenRow[] = [];
  for (const row of playground) {
    const token = await ctx.db.get(row.tokenId);
    if (token && isMadeUnder(token, current)) continue;
    if (token) temporary.push(token);
    await ctx.db.delete(row._id);
  }
  if (await revokeEarlier(temporary)) return true;
  if (reason === "member.role") return false;
  const granted = await ctx.db
    .query("apiTokens")
    .withIndex("by_oauth_user", (q) => q.eq("oauth.userId", userId).lte("_creationTime", before))
    .filter((q) => q.eq(q.field("projectId"), projectId))
    .take(room);
  await revokeTokens(ctx, granted, actorId, reason);
  const limit = room - granted.length;
  if (limit === 0) return true;
  const sent = { userId, actorId, reason, before, limit, projectId };
  return (await revokeInvitations(ctx, sent)) === limit;
}

/** Lets a deactivated user sign in again and restores the project roles their groups grant. */
export async function reactivateUser(
  ctx: MutationCtx,
  userId: string,
  actorId: string,
): Promise<void> {
  const member = await instanceMember(ctx, userId);
  if (!member || member.deactivatedAt === undefined) return;
  await ctx.db.patch(member._id, { deactivatedAt: undefined });
  await syncGroupAccess(ctx, userId, actorId);
  await instanceAudit(ctx, {
    actorId,
    action: "user.reactivate",
    targetType: "user",
    targetId: userId,
  });
}

/** Takes the user out of every SCIM group; `syncGroupAccess` then ends what the groups granted. */
export async function leaveGroups(ctx: MutationCtx, userId: string): Promise<void> {
  const rows = await ctx.db
    .query("scimGroupMembers")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .collect();
  for (const row of rows) await ctx.db.delete(row._id);
}

/** `zelto:<projectSlug>:<roleKey>`: the group name convention that grants a project role. */
const GROUP_MAPPING = /^zelto:([a-z0-9](?:[a-z0-9-]*[a-z0-9])?):([A-Za-z0-9_-]+)$/;

/** The project and role a group name maps to, or null (other groups grant nothing). */
export function parseGroupMapping(displayName: string) {
  const match = GROUP_MAPPING.exec(displayName.trim());
  return match?.[1] && match[2] ? { projectSlug: match[1], roleKey: match[2] } : null;
}

/**
 * Brings the user's project roles in line with their mapped SCIM groups. In each project a
 * mapped group names, the user gets the role with the most permissions among their groups
 * (taking over a membership they already had). A membership SCIM granted goes when no group
 * grants it any more; memberships made in the Studio are never removed here.
 */
export async function syncGroupAccess(
  ctx: MutationCtx,
  userId: string,
  actorId: string,
): Promise<void> {
  const member = await instanceMember(ctx, userId);
  const active = member?.deactivatedAt === undefined;
  const groupRows = active
    ? await ctx.db
        .query("scimGroupMembers")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        .collect()
    : [];
  const granted = new Map<Id<"projects">, Doc<"roles">>();
  for (const row of groupRows) {
    const group = await ctx.db.get(row.groupId);
    const mapping = group ? parseGroupMapping(group.displayName) : null;
    if (!mapping) continue;
    const project = await ctx.db
      .query("projects")
      .withIndex("by_slug", (q) => q.eq("slug", mapping.projectSlug))
      .unique();
    if (!project) continue;
    const role = await ctx.db
      .query("roles")
      .withIndex("by_project_key", (q) => q.eq("projectId", project._id).eq("key", mapping.roleKey))
      .unique();
    if (!role) continue;
    const best = granted.get(project._id);
    if (!best || rolePermissions(role).length > rolePermissions(best).length) {
      granted.set(project._id, role);
    }
  }

  const managed = await ctx.db
    .query("scimMemberships")
    .withIndex("by_user_project", (q) => q.eq("userId", userId))
    .collect();
  for (const row of managed) {
    if (granted.has(row.projectId)) continue;
    await ctx.db.delete(row._id);
    const membership = await ctx.db
      .query("projectMembers")
      .withIndex("by_project_user", (q) => q.eq("projectId", row.projectId).eq("userId", userId))
      .unique();
    if (!membership) continue;
    await ctx.db.delete(membership._id);
    await audit(ctx, {
      projectId: row.projectId,
      actorId,
      action: "member.remove",
      targetType: "user",
      targetId: userId,
      details: { source: "scim" },
    });
    await endMemberAccess(ctx, {
      projectId: row.projectId,
      userId,
      actorId,
      reason: "member.remove",
    });
  }

  for (const [projectId, role] of granted) {
    const membership = await ctx.db
      .query("projectMembers")
      .withIndex("by_project_user", (q) => q.eq("projectId", projectId).eq("userId", userId))
      .unique();
    if (!membership) {
      await ctx.db.insert("projectMembers", { projectId, userId, roleId: role._id });
      await audit(ctx, {
        projectId,
        actorId,
        action: "member.join",
        targetType: "user",
        targetId: userId,
        details: { source: "scim", role: role.key },
      });
    } else if (membership.roleId !== role._id) {
      const previous = await ctx.db.get(membership.roleId);
      await ctx.db.patch(membership._id, {
        roleId: role._id,
        roleRevision: (membership.roleRevision ?? 0) + 1,
      });
      await audit(ctx, {
        projectId,
        actorId,
        action: "member.role",
        targetType: "user",
        targetId: userId,
        details: { source: "scim", from: previous?.key ?? null, to: role.key },
      });
      await endMemberAccess(ctx, {
        projectId,
        userId,
        actorId,
        reason: "member.role",
      });
    }
    if (!managed.some((row) => row.projectId === projectId)) {
      await ctx.db.insert("scimMemberships", { projectId, userId });
    }
  }
}

/** People whose access one request syncs itself; past that, each gets a job of their own. */
const SYNC_INLINE = 20;
/** People one job starts syncs for. */
export const SYNC_BATCH = 500;

/** `syncGroupAccess` for everyone a group change affects, however many there are. */
export async function syncManyGroupAccess(
  ctx: MutationCtx,
  userIds: readonly string[],
  actorId: string,
): Promise<void> {
  if (userIds.length <= SYNC_INLINE) {
    for (const userId of userIds) await syncGroupAccess(ctx, userId, actorId);
    return;
  }
  for (let start = 0; start < userIds.length; start += SYNC_BATCH) {
    await ctx.scheduler.runAfter(0, internal.members.syncGroups, {
      userIds: userIds.slice(start, start + SYNC_BATCH),
      actorId,
    });
  }
}
