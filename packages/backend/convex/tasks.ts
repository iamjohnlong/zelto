import { v } from "convex/values";
import { components, internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx, type QueryCtx } from "./_generated/server";
import { permissionsOf, requirePermission, rolePermissions } from "./lib/access";
import { forgetActivity, recordActivity } from "./lib/activity";
import { audit } from "./lib/audit";
import { taskStatusV } from "./lib/collaborationSchema";
import { assertEntryAccess, contentGuard } from "./lib/contentRules";
import { actorNames, entryLabeler, type Labeler } from "./lib/entryLabels";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { notify as notifyUser } from "./lib/notify";
import { emitWebhookEvent } from "./lib/webhooks";

/**
 * Tasks (COL-04, docs/COLLABORATION.md): to-dos in an environment, optionally about an entry,
 * one of its fields and a locale, with assignees and a due date. Anyone who can read content
 * sees them (tasks on entries they can't read are left out); creating, editing, assigning and
 * deleting need `content:update`; the assignees and the creator mark them done. Assignees hear
 * when they're assigned, when the task is due within a day and when it's overdue (a daily
 * cron, `notifyDue`); the creator hears when someone else completes it.
 */

const MAX_TITLE = 200;
const MAX_DESCRIPTION = 5000;
/** The most tasks one list returns. */
export const TASK_LIST_LIMIT = 200;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Tasks the due-date cron handles per run; it continues in a follow-up run past that. */
const NOTIFY_BATCH = 100;
const MENTION = /(^|[^\w@])@([A-Za-z0-9_.-]{3,64})/g;

async function loadEnvironment(ctx: QueryCtx, environmentId: Id<"environments">) {
  const environment = await ctx.db.get(environmentId);
  if (!environment) fail("NOT_FOUND", "Environment not found");
  return environment;
}

async function loadTask(ctx: QueryCtx, taskId: Id<"tasks">) {
  const task = await ctx.db.get(taskId);
  if (!task) fail("NOT_FOUND", "Task not found");
  const environment = await loadEnvironment(ctx, task.environmentId);
  return { task, environment };
}

/** The entry a task is about, which the caller must be able to read (and see `field` of). */
async function taskEntry(
  ctx: QueryCtx,
  args: {
    environment: Doc<"environments">;
    userId: string;
    entryId: Id<"entries">;
    field?: string | undefined;
    locale?: string | undefined;
  },
) {
  const entry = await ctx.db.get(args.entryId);
  if (!entry || entry.environmentId !== args.environment._id || entry.deletedAt !== undefined) {
    fail("NOT_FOUND", "Entry not found");
  }
  const guard = await contentGuard(ctx, {
    environment: args.environment,
    principal: { kind: "user", userId: args.userId },
  });
  await assertEntryAccess(ctx, guard, { entry, action: "read", field: args.field });
  if (args.locale && !args.environment.locales.some((locale) => locale.code === args.locale)) {
    fail("VALIDATION_FAILED", `"${args.locale}" isn't a locale of this environment`);
  }
  return entry;
}

/** Checks a title and description; returns them trimmed. */
function checkText(title: string, description: string) {
  const trimmed = title.trim();
  if (!trimmed) fail("VALIDATION_FAILED", "Give the task a title", { field: "title" });
  if (trimmed.length > MAX_TITLE) {
    fail("VALIDATION_FAILED", `Keep the title under ${MAX_TITLE} characters`, { field: "title" });
  }
  const body = description.trim();
  if (body.length > MAX_DESCRIPTION) {
    fail("VALIDATION_FAILED", `Keep the description under ${MAX_DESCRIPTION} characters`, {
      field: "description",
    });
  }
  return { title: trimmed, description: body };
}

/** The assignees, once each; every one must be able to read the project's content. */
async function checkAssignees(
  ctx: QueryCtx,
  projectId: Id<"projects">,
  assigneeIds: readonly string[],
): Promise<string[]> {
  const unique = [...new Set(assigneeIds)];
  if (unique.length > 20) fail("VALIDATION_FAILED", "Assign a task to at most 20 people");
  for (const userId of unique) {
    const permissions = await permissionsOf(ctx, projectId, userId);
    if (!permissions?.includes("content:read")) {
      fail("VALIDATION_FAILED", "Assign tasks to members of the project", {
        field: "assigneeIds",
      });
    }
  }
  return unique;
}

/** Project members `@named` in `text`, by user id. */
async function mentionedMembers(ctx: MutationCtx, projectId: Id<"projects">, text: string) {
  const names = new Set([...text.matchAll(MENTION)].map((match) => match[2] ?? ""));
  const ids: string[] = [];
  for (const username of names) {
    const userId = await ctx.runQuery(components.authUsername.public.getUserIdByUsername, {
      username,
    });
    if (userId && (await permissionsOf(ctx, projectId, userId))?.includes("content:read")) {
      ids.push(userId);
    }
  }
  return ids;
}

type TaskNotice = "taskAssigned" | "taskDue" | "taskOverdue" | "taskCompleted" | "mention";

async function notify(
  ctx: MutationCtx,
  task: Doc<"tasks">,
  kind: TaskNotice,
  userIds: readonly string[],
  actorId: string,
) {
  for (const userId of new Set(userIds)) {
    await notifyUser(ctx, {
      userId,
      projectId: task.projectId,
      kind,
      ...(task.entryId ? { entryId: task.entryId } : {}),
      taskId: task._id,
      message: task.title,
      actorId,
    });
  }
}

/** Mirrors the task into `taskAssignees`, for "My tasks". */
async function syncAssignees(ctx: MutationCtx, task: Doc<"tasks">) {
  const rows = await ctx.db
    .query("taskAssignees")
    .withIndex("by_task", (q) => q.eq("taskId", task._id))
    .take(100);
  for (const row of rows) await ctx.db.delete(row._id);
  for (const userId of task.assigneeIds) {
    await ctx.db.insert("taskAssignees", {
      taskId: task._id,
      userId,
      environmentId: task.environmentId,
      status: task.status,
      ...(task.dueAt === undefined ? {} : { dueAt: task.dueAt }),
    });
  }
}

async function taskEvent(
  ctx: MutationCtx,
  environment: Doc<"environments">,
  task: Doc<"tasks">,
  event: "task.create" | "task.complete",
  actorId: string,
) {
  let entry: { id: Id<"entries">; model: string } | null = null;
  if (task.entryId && task.modelId) {
    const model = await ctx.db
      .query("models")
      .withIndex("by_env_modelId", (q) =>
        q.eq("environmentId", environment._id).eq("modelId", task.modelId ?? ""),
      )
      .unique();
    entry = { id: task.entryId, model: model?.apiId ?? "" };
  }
  await emitWebhookEvent(ctx, {
    environment,
    event,
    actorId,
    task: {
      id: task._id,
      title: task.title,
      status: task.status,
      dueAt: task.dueAt === undefined ? null : new Date(task.dueAt).toISOString(),
      assignees: task.assigneeIds,
      entry,
    },
  });
}

/** A task's row on its entry's (or the environment's) activity timeline. */
async function taskActivity(
  ctx: MutationCtx,
  task: Doc<"tasks">,
  action: "task.create" | "task.complete" | "task.reopen",
  actorId: string,
) {
  await recordActivity(ctx, {
    projectId: task.projectId,
    environmentId: task.environmentId,
    entryId: task.entryId,
    modelId: task.modelId,
    actorId,
    action,
    details: { title: task.title, ...(task.field ? { field: task.field } : {}) },
    subjectId: task._id,
  });
}

export const create = mutation({
  args: {
    environmentId: v.id("environments"),
    title: v.string(),
    description: v.optional(v.string()),
    assigneeIds: v.optional(v.array(v.string())),
    dueAt: v.optional(v.number()),
    entryId: v.optional(v.id("entries")),
    field: v.optional(v.string()),
    locale: v.optional(v.string()),
    /** The comment thread the task is made from ("Turn into task"); it must be on `entryId`. */
    commentId: v.optional(v.id("comments")),
  },
  returns: v.id("tasks"),
  handler: async (ctx, args) => {
    const environment = await loadEnvironment(ctx, args.environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:update");
    const { title, description } = checkText(args.title, args.description ?? "");
    const entry = args.entryId
      ? await taskEntry(ctx, {
          environment,
          userId,
          entryId: args.entryId,
          field: args.field,
          locale: args.locale,
        })
      : null;
    if (!entry && (args.field || args.locale || args.commentId)) {
      fail("VALIDATION_FAILED", "Only a task on an entry can name a field, locale or comment");
    }
    if (args.commentId) {
      const comment = await ctx.db.get(args.commentId);
      if (!comment || comment.entryId !== entry?._id) {
        fail("NOT_FOUND", "That comment isn't on this entry");
      }
    }
    const assigneeIds = await checkAssignees(ctx, environment.projectId, args.assigneeIds ?? []);
    const now = Date.now();
    const taskId = await ctx.db.insert("tasks", {
      projectId: environment.projectId,
      environmentId: environment._id,
      ...(entry ? { entryId: entry._id, modelId: entry.modelId } : {}),
      ...(args.field ? { field: args.field } : {}),
      ...(args.locale ? { locale: args.locale } : {}),
      ...(args.commentId ? { commentId: args.commentId } : {}),
      title,
      description,
      assigneeIds,
      ...(args.dueAt === undefined ? {} : { dueAt: args.dueAt }),
      status: "open",
      createdBy: userId,
      updatedAt: now,
      dueNotice: "none",
    });
    const task = await ctx.db.get(taskId);
    if (!task) fail("NOT_FOUND", "Task not found");
    await syncAssignees(ctx, task);
    await notify(
      ctx,
      task,
      "taskAssigned",
      assigneeIds.filter((id) => id !== userId),
      userId,
    );
    const mentioned = await mentionedMembers(ctx, environment.projectId, description);
    await notify(
      ctx,
      task,
      "mention",
      mentioned.filter((id) => id !== userId && !assigneeIds.includes(id)),
      userId,
    );
    await audit(ctx, {
      projectId: environment.projectId,
      environmentId: environment._id,
      actorId: userId,
      action: "task.create",
      targetType: "task",
      targetId: taskId,
      details: { title, ...(entry ? { entryId: entry._id } : {}), assignees: assigneeIds },
    });
    await taskActivity(ctx, task, "task.create", userId);
    await taskEvent(ctx, environment, task, "task.create", userId);
    return taskId;
  },
});

/** Edits a task: its text, assignees (new ones are notified) and due date (null clears it). */
export const update = mutation({
  args: {
    taskId: v.id("tasks"),
    title: v.optional(v.string()),
    description: v.optional(v.string()),
    assigneeIds: v.optional(v.array(v.string())),
    dueAt: v.optional(v.union(v.number(), v.null())),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const { task } = await loadTask(ctx, args.taskId);
    const { userId } = await requirePermission(ctx, task.projectId, "content:update");
    const { title, description } = checkText(
      args.title ?? task.title,
      args.description ?? task.description,
    );
    const assigneeIds =
      args.assigneeIds === undefined
        ? task.assigneeIds
        : await checkAssignees(ctx, task.projectId, args.assigneeIds);
    const dueAt = args.dueAt === undefined ? task.dueAt : (args.dueAt ?? undefined);
    await ctx.db.patch(task._id, {
      title,
      description,
      assigneeIds,
      dueAt,
      updatedAt: Date.now(),
      // A new due date earns its reminders again.
      ...(dueAt === task.dueAt ? {} : { dueNotice: "none" as const }),
    });
    const updated = await ctx.db.get(task._id);
    if (!updated) return null;
    await syncAssignees(ctx, updated);
    await notify(
      ctx,
      updated,
      "taskAssigned",
      assigneeIds.filter((id) => id !== userId && !task.assigneeIds.includes(id)),
      userId,
    );
    if (args.description !== undefined) {
      const before = new Set(await mentionedMembers(ctx, task.projectId, task.description));
      const mentioned = await mentionedMembers(ctx, task.projectId, description);
      await notify(
        ctx,
        updated,
        "mention",
        mentioned.filter((id) => id !== userId && !before.has(id) && !assigneeIds.includes(id)),
        userId,
      );
    }
    await audit(ctx, {
      projectId: task.projectId,
      environmentId: task.environmentId,
      actorId: userId,
      action: "task.update",
      targetType: "task",
      targetId: task._id,
      details: {
        title,
        ...(args.assigneeIds ? { assignees: assigneeIds } : {}),
        ...(args.dueAt !== undefined ? { dueAt: args.dueAt } : {}),
      },
    });
    return null;
  },
});

/** Marks a task done or open again; its assignees and its creator can. */
export const setDone = mutation({
  args: { taskId: v.id("tasks"), done: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { taskId, done }) => {
    const { task, environment } = await loadTask(ctx, taskId);
    const { userId } = await requirePermission(ctx, task.projectId, "content:read");
    if (task.createdBy !== userId && !task.assigneeIds.includes(userId)) {
      fail("FORBIDDEN", "Only the task's assignees and its creator can complete it");
    }
    if ((task.status === "done") === done) return null;
    const now = Date.now();
    await ctx.db.patch(
      taskId,
      done
        ? { status: "done", completedBy: userId, completedAt: now, updatedAt: now }
        : { status: "open", completedBy: undefined, completedAt: undefined, updatedAt: now },
    );
    const updated = await ctx.db.get(taskId);
    if (!updated) return null;
    await syncAssignees(ctx, updated);
    if (done && task.createdBy !== userId) {
      await notify(ctx, updated, "taskCompleted", [task.createdBy], userId);
    }
    await audit(ctx, {
      projectId: task.projectId,
      environmentId: task.environmentId,
      actorId: userId,
      action: done ? "task.complete" : "task.reopen",
      targetType: "task",
      targetId: taskId,
      details: { title: task.title },
    });
    await taskActivity(ctx, updated, done ? "task.complete" : "task.reopen", userId);
    if (done) await taskEvent(ctx, environment, updated, "task.complete", userId);
    return null;
  },
});

/** Deletes a task with its notifications and timeline rows. */
export const remove = mutation({
  args: { taskId: v.id("tasks") },
  returns: v.null(),
  handler: async (ctx, { taskId }) => {
    const task = await ctx.db.get(taskId);
    if (!task) return null;
    const { userId } = await requirePermission(ctx, task.projectId, "content:update");
    const assignees = await ctx.db
      .query("taskAssignees")
      .withIndex("by_task", (q) => q.eq("taskId", taskId))
      .take(100);
    for (const row of assignees) await ctx.db.delete(row._id);
    const notes = await ctx.db
      .query("notifications")
      .withIndex("by_task", (q) => q.eq("taskId", taskId))
      .take(500);
    for (const note of notes) await ctx.db.delete(note._id);
    await forgetActivity(ctx, taskId);
    await ctx.db.delete(taskId);
    await audit(ctx, {
      projectId: task.projectId,
      environmentId: task.environmentId,
      actorId: userId,
      action: "task.delete",
      targetType: "task",
      targetId: taskId,
      details: { title: task.title },
    });
    return null;
  },
});

const personV = v.object({ id: v.string(), name: v.string() });

const taskV = v.object({
  _id: v.id("tasks"),
  title: v.string(),
  description: v.string(),
  status: taskStatusV,
  dueAt: v.union(v.number(), v.null()),
  overdue: v.boolean(),
  createdAt: v.number(),
  createdBy: personV,
  assignees: v.array(personV),
  completedAt: v.union(v.number(), v.null()),
  completedBy: v.union(personV, v.null()),
  entry: v.union(
    v.object({
      id: v.id("entries"),
      modelApiId: v.string(),
      modelName: v.string(),
      title: v.union(v.string(), v.null()),
      deleted: v.boolean(),
    }),
    v.null(),
  ),
  field: v.union(v.string(), v.null()),
  locale: v.union(v.string(), v.null()),
  commentId: v.union(v.id("comments"), v.null()),
  /** Whether the caller may mark it done (an assignee or its creator). */
  canComplete: v.boolean(),
});

/** Tasks as the caller sees them: those on entries they can't read are left out. */
async function viewTasks(
  ctx: QueryCtx,
  labeler: Labeler,
  userId: string,
  rows: readonly Doc<"tasks">[],
) {
  const now = Date.now();
  const names = await actorNames(
    ctx,
    rows.flatMap((task) => [
      task.createdBy,
      ...task.assigneeIds,
      ...(task.completedBy ? [task.completedBy] : []),
    ]),
  );
  const person = (id: string) => ({ id, name: names.get(id) ?? "Deleted user" });
  const views = await Promise.all(
    rows.map(async (task) => {
      const entry = task.entryId ? await labeler.entry(task.entryId, task.modelId) : null;
      if (task.entryId && !entry) return null;
      if (labeler.hidden(task.modelId, task.field)) return null;
      return {
        _id: task._id,
        title: task.title,
        description: task.description,
        status: task.status,
        dueAt: task.dueAt ?? null,
        overdue: task.status === "open" && task.dueAt !== undefined && task.dueAt < now,
        createdAt: task._creationTime,
        createdBy: person(task.createdBy),
        assignees: task.assigneeIds.map(person),
        completedAt: task.completedAt ?? null,
        completedBy: task.completedBy ? person(task.completedBy) : null,
        entry,
        field: task.field ?? null,
        locale: task.locale ?? null,
        commentId: task.commentId ?? null,
        canComplete: task.createdBy === userId || task.assigneeIds.includes(userId),
      };
    }),
  );
  return views.filter((view) => view !== null);
}

/** Open tasks by due date (no due date last), done ones by completion, newest first. */
function byDue(a: Doc<"tasks">, b: Doc<"tasks">) {
  if (a.status === "done" && b.status === "done") {
    return (b.completedAt ?? 0) - (a.completedAt ?? 0);
  }
  const infinity = Number.POSITIVE_INFINITY;
  return (a.dueAt ?? infinity) - (b.dueAt ?? infinity) || a._creationTime - b._creationTime;
}

/**
 * The environment's tasks: the caller's (`mine`), everyone's (`all`) or the open ones past due
 * (`overdue`), optionally of one assignee or model. At most `TASK_LIST_LIMIT`.
 */
export const list = query({
  args: {
    environmentId: v.id("environments"),
    view: v.union(v.literal("mine"), v.literal("all"), v.literal("overdue")),
    status: v.optional(taskStatusV),
    assigneeId: v.optional(v.string()),
    modelApiId: v.optional(v.string()),
  },
  returns: v.array(taskV),
  handler: async (ctx, args) => {
    const environment = await loadEnvironment(ctx, args.environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    const status = args.view === "overdue" ? "open" : (args.status ?? "open");
    let rows: Doc<"tasks">[];
    if (args.view === "mine") {
      const mine = await ctx.db
        .query("taskAssignees")
        .withIndex("by_user_env_status_due", (q) =>
          q.eq("userId", userId).eq("environmentId", environment._id).eq("status", status),
        )
        .order(status === "done" ? "desc" : "asc")
        .take(TASK_LIST_LIMIT);
      rows = (await Promise.all(mine.map((row) => ctx.db.get(row.taskId)))).filter(
        (task) => task !== null,
      );
    } else if (args.view === "overdue") {
      rows = await ctx.db
        .query("tasks")
        .withIndex("by_env_status_due", (q) =>
          q
            .eq("environmentId", environment._id)
            .eq("status", "open")
            .gt("dueAt", 0)
            .lt("dueAt", Date.now()),
        )
        .take(TASK_LIST_LIMIT);
    } else {
      rows = await ctx.db
        .query("tasks")
        .withIndex("by_env_status_due", (q) =>
          q.eq("environmentId", environment._id).eq("status", status),
        )
        .order(status === "done" ? "desc" : "asc")
        .take(TASK_LIST_LIMIT);
    }
    const labeler = await entryLabeler(ctx, environment, userId);
    const model = args.modelApiId
      ? labeler.snapshot.models.find((candidate) => candidate.apiId === args.modelApiId)
      : undefined;
    if (args.modelApiId && !model) return [];
    const { assigneeId } = args;
    rows = rows.filter(
      (task) =>
        (!assigneeId || task.assigneeIds.includes(assigneeId)) &&
        (!model || task.modelId === model.id),
    );
    rows.sort(byDue);
    return await viewTasks(ctx, labeler, userId, rows);
  },
});

/** An entry's tasks, open ones first. */
export const forEntry = query({
  args: { entryId: v.id("entries") },
  returns: v.array(taskV),
  handler: async (ctx, { entryId }) => {
    const entry = await ctx.db.get(entryId);
    if (!entry) fail("NOT_FOUND", "Entry not found");
    const environment = await loadEnvironment(ctx, entry.environmentId);
    const { userId } = await requirePermission(ctx, entry.projectId, "content:read");
    await taskEntry(ctx, { environment, userId, entryId });
    const rows = await ctx.db
      .query("tasks")
      .withIndex("by_entry", (q) => q.eq("entryId", entryId))
      .take(100);
    rows.sort((a, b) => (a.status === b.status ? byDue(a, b) : a.status === "open" ? -1 : 1));
    const labeler = await entryLabeler(ctx, environment, userId);
    return await viewTasks(ctx, labeler, userId, rows);
  },
});

/** Members who can be assigned tasks (they can read content), by username. */
export const assignable = query({
  args: { environmentId: v.id("environments") },
  returns: v.array(personV),
  handler: async (ctx, { environmentId }) => {
    const environment = await loadEnvironment(ctx, environmentId);
    await requirePermission(ctx, environment.projectId, "content:read");
    const members = await ctx.db
      .query("projectMembers")
      .withIndex("by_project_user", (q) => q.eq("projectId", environment.projectId))
      .take(1000);
    const readers: string[] = [];
    for (const member of members) {
      const role = await ctx.db.get(member.roleId);
      if (role && rolePermissions(role).includes("content:read")) readers.push(member.userId);
    }
    const names = await actorNames(ctx, readers);
    return readers
      .map((id) => ({ id, name: names.get(id) ?? "Deleted user" }))
      .sort((a, b) => a.name.localeCompare(b.name));
  },
});

/**
 * The daily due-date reminders (crons.ts): assignees (the creator when nobody is assigned) of
 * open tasks due within the next 24 hours get `taskDue`, those past due get `taskOverdue`, each
 * once per due date. Each task's reminders go out on their own (`remind`), so none holds up the
 * others. Runs on in follow-up runs while a batch comes back full.
 */
export const notifyDue = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const now = Date.now();
    let full = false;
    const start = async (tasks: Doc<"tasks">[], notice: "dueSoon" | "overdue") => {
      for (const task of tasks) {
        await ctx.db.patch(task._id, { dueNotice: notice });
        await ctx.scheduler.runAfter(0, internal.tasks.remind, { taskId: task._id, notice });
      }
      full ||= tasks.length === NOTIFY_BATCH;
    };
    for (const notice of ["none", "dueSoon"] as const) {
      const overdue = await ctx.db
        .query("tasks")
        .withIndex("by_notice", (q) =>
          q.eq("status", "open").eq("dueNotice", notice).gt("dueAt", 0).lt("dueAt", now),
        )
        .take(NOTIFY_BATCH);
      await start(overdue, "overdue");
    }
    const dueSoon = await ctx.db
      .query("tasks")
      .withIndex("by_notice", (q) =>
        q
          .eq("status", "open")
          .eq("dueNotice", "none")
          .gte("dueAt", now)
          .lte("dueAt", now + DAY_MS),
      )
      .take(NOTIFY_BATCH);
    await start(dueSoon, "dueSoon");
    if (full) await ctx.scheduler.runAfter(0, internal.tasks.notifyDue, {});
    return null;
  },
});

/** One task's reminders; none when it was completed or got another due date meanwhile. */
export const remind = internalMutation({
  args: {
    taskId: v.id("tasks"),
    notice: v.union(v.literal("dueSoon"), v.literal("overdue")),
  },
  returns: v.null(),
  handler: async (ctx, { taskId, notice }) => {
    const task = await ctx.db.get(taskId);
    if (task?.status !== "open" || task.dueNotice !== notice) return null;
    const recipients = task.assigneeIds.length > 0 ? task.assigneeIds : [task.createdBy];
    const kind = notice === "overdue" ? "taskOverdue" : "taskDue";
    await notify(ctx, task, kind, recipients, task.createdBy);
    return null;
  },
});
