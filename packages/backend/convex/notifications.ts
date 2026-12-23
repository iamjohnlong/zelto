import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, type MutationCtx, type QueryCtx } from "./_generated/server";
import { requireUserId } from "./lib/auth";
import { notificationKindV } from "./lib/emailSchema";
import { mutation, query } from "./lib/functions";
import { mayHear } from "./lib/notify";
import { usernamesOf } from "./lib/users";

/** How many of the latest notifications the bell looks at. */
const LATEST = 30;

const latestOf = (ctx: QueryCtx, userId: string) =>
  ctx.db
    .query("notifications")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .order("desc")
    .take(LATEST);

/** The caller's latest notifications, newest first, with what to show and where they lead. */
export const list = query({
  args: {},
  returns: v.array(
    v.object({
      _id: v.id("notifications"),
      // Comments, workflow moves, AI budgets, tasks and failed scheduled publishing.
      kind: notificationKindV,
      actor: v.union(v.string(), v.null()),
      projectSlug: v.string(),
      environmentApiId: v.string(),
      /** Absent on project-wide notifications (`aiBudget`), which lead to the project's settings. */
      modelApiId: v.optional(v.string()),
      entryId: v.optional(v.id("entries")),
      /** The task a task notification is about; one without an entry leads to the Tasks page. */
      taskId: v.optional(v.id("tasks")),
      excerpt: v.string(),
      createdAt: v.number(),
      read: v.boolean(),
    }),
  ),
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    return await shown(ctx, userId, await latestOf(ctx, userId));
  },
});

/** `rows` as the bell shows them, without those `userId` can't see any more. */
async function shown(ctx: QueryCtx, userId: string, rows: Doc<"notifications">[]) {
  // AI budget warnings and due-date reminders aren't from anyone.
  const names = await usernamesOf(
    ctx,
    rows.flatMap((row) => (UNSIGNED[row.kind] ? [] : [row.actorId])),
  );
  const items = await Promise.all(
    rows.map(async (row) => {
      const { entryId } = row;
      // AI budget warnings (lib/aiBudgets.ts) belong to the project, not an entry.
      if (row.kind === "aiBudget" || !entryId) return await projectNotice(ctx, row, userId);
      const [comment, entry, project] = await Promise.all([
        row.commentId ? ctx.db.get(row.commentId) : null,
        ctx.db.get(entryId),
        ctx.db.get(row.projectId),
      ]);
      // Someone who left the project no longer sees where its notifications lead.
      const member = await ctx.db
        .query("projectMembers")
        .withIndex("by_project_user", (q) => q.eq("projectId", row.projectId).eq("userId", userId))
        .unique();
      // Mentions and replies show their comment; workflow moves carry their own message.
      const body = comment?.body ?? row.message;
      if (body === undefined || !entry || !project || !member) return null;
      // Nor does someone whose role can no longer read what it's about (lib/notify.ts).
      if (!(await mayHear(ctx, row))) return null;
      const [environment, model] = await Promise.all([
        ctx.db.get(entry.environmentId),
        ctx.db
          .query("models")
          .withIndex("by_env_modelId", (q) =>
            q.eq("environmentId", entry.environmentId).eq("modelId", entry.modelId),
          )
          .unique(),
      ]);
      if (!environment || !model) return null;
      return {
        _id: row._id,
        kind: row.kind,
        actor: UNSIGNED[row.kind] ? null : (names.get(row.actorId) ?? null),
        projectSlug: project.slug,
        environmentApiId: environment.apiId,
        modelApiId: model.apiId,
        entryId,
        ...(row.taskId ? { taskId: row.taskId } : {}),
        excerpt: body.length > 140 ? `${body.slice(0, 140)}…` : body,
        createdAt: row._creationTime,
        read: row.readAt !== undefined,
      };
    }),
  );
  return items.filter((item) => item !== null);
}

/** Kinds nobody in particular sent: shown with what they're about instead of a person. */
const UNSIGNED: Partial<Record<Doc<"notifications">["kind"], true>> = {
  aiBudget: true,
  taskDue: true,
  taskOverdue: true,
  publishFailed: true,
  scheduleChanged: true,
};

/** A project-wide notification (an AI budget warning, a task without an entry), for a member. */
async function projectNotice(ctx: QueryCtx, row: Doc<"notifications">, userId: string) {
  const [project, member, environments] = await Promise.all([
    ctx.db.get(row.projectId),
    ctx.db
      .query("projectMembers")
      .withIndex("by_project_user", (q) => q.eq("projectId", row.projectId).eq("userId", userId))
      .unique(),
    ctx.db
      .query("environments")
      .withIndex("by_project_apiId", (q) => q.eq("projectId", row.projectId))
      .collect(),
  ]);
  const environment = environments.find((candidate) => candidate.isPrimary) ?? environments[0];
  if (!project || !member || !environment || row.message === undefined) return null;
  return {
    _id: row._id,
    kind: row.kind,
    actor: UNSIGNED[row.kind]
      ? null
      : ((await usernamesOf(ctx, [row.actorId])).get(row.actorId) ?? null),
    projectSlug: project.slug,
    environmentApiId: environment.apiId,
    ...(row.taskId ? { taskId: row.taskId } : {}),
    excerpt: row.message,
    createdAt: row._creationTime,
    read: row.readAt !== undefined,
  };
}

/** How many of the notifications `list` shows are unread. */
export const unreadCount = query({
  args: {},
  returns: v.number(),
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const unread = (await latestOf(ctx, userId)).filter((row) => row.readAt === undefined);
    return (await shown(ctx, userId, unread)).length;
  },
});

/** Notifications marked read per transaction. */
const READ_BATCH = 500;

/** Marks everything `userId` had unread at `until` read, in follow-up runs when it's a lot. */
async function markAllReadUntil(ctx: MutationCtx, userId: string, until: number): Promise<void> {
  const unread = await ctx.db
    .query("notifications")
    .withIndex("by_user_unread", (q) =>
      // Creation times have fractions of a millisecond.
      q
        .eq("userId", userId)
        .eq("readAt", undefined)
        .lt("_creationTime", until + 1),
    )
    .take(READ_BATCH);
  for (const row of unread) await ctx.db.patch(row._id, { readAt: until });
  if (unread.length === READ_BATCH) {
    await ctx.scheduler.runAfter(0, internal.notifications.markAllRead, { userId, until });
  }
}

/** Goes on with a "Mark all read" (`markRead`). */
export const markAllRead = internalMutation({
  args: { userId: v.string(), until: v.number() },
  returns: v.null(),
  handler: async (ctx, { userId, until }) => {
    await markAllReadUntil(ctx, userId, until);
    return null;
  },
});

/** Marks one notification read, or all of them, shown or not, when `notificationId` is left out. */
export const markRead = mutation({
  args: { notificationId: v.optional(v.id("notifications")) },
  returns: v.null(),
  handler: async (ctx, { notificationId }) => {
    const userId = await requireUserId(ctx);
    const now = Date.now();
    if (notificationId) {
      const row = await ctx.db.get(notificationId);
      if (row && row.userId === userId && row.readAt === undefined) {
        await ctx.db.patch(notificationId, { readAt: now });
      }
      return null;
    }
    await markAllReadUntil(ctx, userId, now);
    return null;
  },
});
