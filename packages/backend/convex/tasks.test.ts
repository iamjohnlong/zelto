import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addMember,
  type Backend,
  changeSchema,
  errorCode,
  newBackend,
  postModel,
  type SessionClient,
  setupProject,
  signUp,
} from "../test/setup";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";

const HOUR = 60 * 60 * 1000;
const START = Date.UTC(2026, 11, 9, 9, 0, 0);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
});
afterEach(() => {
  vi.useRealTimers();
});

const pageModel = {
  id: "mdl_page",
  apiId: "Page",
  pluralApiId: "Pages",
  displayName: "Page",
  kind: "model" as const,
  fields: [],
};

async function setup(options?: { limits: boolean }) {
  const t = newBackend(options);
  const project = await setupProject(t);
  const { owner, projectId, environmentId } = project;
  await owner.mutation(api.environments.updateLocales, {
    environmentId,
    defaultLocale: "en",
    locales: [
      { code: "en", displayName: "English", fallbacks: [] },
      { code: "de", displayName: "German", fallbacks: ["en"] },
    ],
  });
  await changeSchema(owner, environmentId, [
    { op: "createModel", model: postModel },
    { op: "createModel", model: pageModel },
  ]);
  const editor = await addMember(t, projectId, "editor", "editor");
  const viewer = await addMember(t, projectId, "viewer", "viewer");
  const post = (title: string, client: SessionClient = owner) =>
    client.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      locale: "en",
      data: { title },
    });
  const entryId = await post("Hello");
  return { t, ...project, editor, viewer, post, entryId };
}

/** Runs the daily reminders, and each task's own. */
async function remindAll(t: Backend) {
  await t.mutation(internal.tasks.notifyDue, {});
  for (let round = 0; round < 6; round += 1) {
    vi.advanceTimersByTime(1);
    await t.finishInProgressScheduledFunctions();
  }
}

const kindsOf = async (client: SessionClient) =>
  (await client.query(api.notifications.list, {})).map((note) => note.kind);

describe("tasks", () => {
  it("are created, assigned, completed and deleted by who may", async () => {
    const { t, owner, editor, viewer, environmentId, entryId } = await setup();
    // Viewers can read tasks but not create them.
    expect(
      await errorCode(viewer.mutation(api.tasks.create, { environmentId, title: "Nope" })),
    ).toBe("FORBIDDEN");
    const stranger = await signUp(t, "stranger");
    expect(
      await errorCode(
        owner.mutation(api.tasks.create, {
          environmentId,
          title: "Ask a stranger",
          assigneeIds: [stranger.userId],
        }),
      ),
    ).toBe("VALIDATION_FAILED");

    const taskId = await owner.mutation(api.tasks.create, {
      environmentId,
      entryId,
      field: "title",
      title: "Shorten the title",
      description: "Too long, @editor have a look",
      assigneeIds: [viewer.userId],
      dueAt: START + 24 * HOUR,
    });
    expect(await kindsOf(viewer)).toEqual(["taskAssigned"]);
    expect(await kindsOf(editor)).toEqual(["mention"]);
    const [mine] = await viewer.query(api.tasks.list, { environmentId, view: "mine" });
    expect(mine).toMatchObject({
      title: "Shorten the title",
      status: "open",
      field: "title",
      createdBy: { name: "owner" },
      assignees: [{ name: "viewer" }],
      entry: { id: entryId, modelApiId: "Post", title: "Hello" },
      canComplete: true,
    });
    expect(await owner.query(api.tasks.forEntry, { entryId })).toHaveLength(1);

    // Only assignees and the creator complete it.
    expect(await errorCode(editor.mutation(api.tasks.setDone, { taskId, done: true }))).toBe(
      "FORBIDDEN",
    );
    await viewer.mutation(api.tasks.setDone, { taskId, done: true });
    expect(await kindsOf(owner)).toEqual(["taskCompleted"]);
    expect(await viewer.query(api.tasks.list, { environmentId, view: "mine" })).toEqual([]);
    expect(
      await viewer.query(api.tasks.list, { environmentId, view: "all", status: "done" }),
    ).toMatchObject([{ status: "done", completedBy: { name: "viewer" } }]);

    // Editors reassign; new assignees other than themselves hear about it.
    await editor.mutation(api.tasks.update, {
      taskId,
      assigneeIds: [viewer.userId, editor.userId, owner.userId],
    });
    expect(await kindsOf(editor)).toEqual(["mention"]);
    expect(await kindsOf(owner)).toEqual(["taskAssigned", "taskCompleted"]);
    expect(await errorCode(viewer.mutation(api.tasks.remove, { taskId }))).toBe("FORBIDDEN");

    await owner.mutation(api.tasks.remove, { taskId });
    expect(await owner.query(api.tasks.forEntry, { entryId })).toEqual([]);
    expect(await kindsOf(viewer)).toEqual([]);
    const feed = await owner.query(api.activity.list, {
      environmentId,
      scope: { kind: "entry", entryId },
    });
    expect(feed.items.map((item) => item.action)).toEqual(["entry.create"]);
    const audited = await t.run((ctx) => ctx.db.query("auditLog").collect());
    expect(audited.map((row) => row.action)).toEqual(
      expect.arrayContaining(["task.create", "task.complete", "task.update", "task.delete"]),
    );
  });

  it("remind assignees when due within a day, and once more when overdue", async () => {
    const { t, owner, editor, environmentId } = await setup();
    const soon = await owner.mutation(api.tasks.create, {
      environmentId,
      title: "Due soon",
      assigneeIds: [editor.userId],
      dueAt: START + 12 * HOUR,
    });
    await owner.mutation(api.tasks.create, {
      environmentId,
      title: "Later",
      assigneeIds: [editor.userId],
      dueAt: START + 72 * HOUR,
    });
    // Nobody assigned: the creator is reminded.
    await owner.mutation(api.tasks.create, {
      environmentId,
      title: "Mine",
      dueAt: START + HOUR,
    });
    await editor.mutation(api.notifications.markRead, {});
    await editor.mutation(api.notifications.markRead, {});

    await remindAll(t);
    expect(await kindsOf(editor)).toEqual(["taskDue", "taskAssigned", "taskAssigned"]);
    expect(await owner.query(api.notifications.list, {})).toMatchObject([
      { kind: "taskDue", actor: null, excerpt: "Mine" },
    ]);
    // Each reminder goes once.
    await remindAll(t);
    expect(await kindsOf(editor)).toHaveLength(3);

    vi.setSystemTime(START + 13 * HOUR);
    expect(
      (await editor.query(api.tasks.list, { environmentId, view: "overdue" })).map(
        (task) => task.title,
      ),
    ).toEqual(["Mine", "Due soon"]);
    await remindAll(t);
    expect((await kindsOf(editor))[0]).toBe("taskOverdue");
    expect((await kindsOf(owner))[0]).toBe("taskOverdue");

    // A new due date earns its reminders again; done tasks get none.
    await owner.mutation(api.tasks.update, { taskId: soon, dueAt: START + 20 * HOUR });
    await remindAll(t);
    expect((await kindsOf(editor))[0]).toBe("taskDue");
    await editor.mutation(api.tasks.setDone, { taskId: soon, done: true });
    vi.setSystemTime(START + 30 * HOUR);
    const before = (await kindsOf(editor)).length;
    await remindAll(t);
    expect(await kindsOf(editor)).toHaveLength(before);
  });
});

describe("task reminders", () => {
  it("skip assignees who left the project", async () => {
    const { t, owner, editor, viewer, projectId, environmentId } = await setup();
    await owner.mutation(api.tasks.create, {
      environmentId,
      title: "Launch",
      assigneeIds: [editor.userId, viewer.userId],
      dueAt: START + HOUR,
    });
    await owner.mutation(api.members.remove, { projectId, userId: editor.userId });
    await remindAll(t);
    const reminded = await t.run((ctx) =>
      ctx.db
        .query("notifications")
        .filter((q) => q.eq(q.field("kind"), "taskDue"))
        .collect(),
    );
    expect(reminded.map((row) => row.userId)).toEqual([viewer.userId]);
  });

  it("all go out when hundreds of tasks are due at once", async () => {
    const { t, owner, editor, viewer, projectId, environmentId } = await setup({ limits: true });
    await t.run(async (ctx) => {
      for (let index = 0; index < 300; index += 1) {
        await ctx.db.insert("tasks", {
          projectId,
          environmentId,
          title: `Task ${index}`,
          description: "",
          assigneeIds: [editor.userId, viewer.userId],
          dueAt: START + HOUR,
          status: "open",
          createdBy: owner.userId,
          updatedAt: START,
          dueNotice: "none",
        });
      }
    });
    await remindAll(t);
    const reminded = await t.run((ctx) => ctx.db.query("notifications").collect());
    expect(reminded).toHaveLength(600);
    expect(reminded.filter((row) => row.userId === editor.userId)).toHaveLength(300);
  });
});

describe("activity feed", () => {
  it("shows an entry's, a model's and the project's timeline, grouping saves", async () => {
    const { owner, editor, environmentId, entryId, post } = await setup();
    for (const title of ["Hello 1", "Hello 2", "Hello 3"]) {
      await owner.mutation(api.entries.update, { entryId, locale: "en", data: { title } });
      vi.advanceTimersByTime(60_000);
    }
    await owner.mutation(api.entries.update, { entryId, locale: "de", data: { title: "Hallo" } });
    vi.advanceTimersByTime(31 * 60_000);
    await owner.mutation(api.entries.update, { entryId, locale: "en", data: { title: "Hi" } });
    await owner.mutation(api.entries.publish, { entryId });
    await editor.mutation(api.comments.add, { entryId, body: "Looks good" });
    await owner.mutation(api.tasks.create, { environmentId, entryId, title: "Add an image" });

    const entryFeed = await editor.query(api.activity.list, {
      environmentId,
      scope: { kind: "entry", entryId },
    });
    expect(entryFeed.items.map((item) => [item.actor.name, item.summary, item.excerpt])).toEqual([
      ["owner", "created a task", "Add an image"],
      ["editor", "commented", "Looks good"],
      ["owner", "published to Published (en, de)", null],
      ["owner", "edited the draft (en)", null],
      ["owner", "edited the draft 4 times (en, de)", null],
      ["owner", "created the entry", null],
    ]);
    expect(entryFeed.items[0]?.entry).toMatchObject({ id: entryId, title: "Hi" });

    const other = await post("Second");
    const pageId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Page",
      data: {},
    });
    const modelFeed = await owner.query(api.activity.list, {
      environmentId,
      scope: { kind: "model", modelApiId: "Post" },
    });
    expect(new Set(modelFeed.items.map((item) => item.entry?.id))).toEqual(
      new Set([entryId, other]),
    );
    const projectFeed = await owner.query(api.activity.list, {
      environmentId,
      scope: { kind: "environment" },
      limit: 3,
    });
    expect(projectFeed.items.map((item) => item.entry?.id)).toEqual([pageId, other, entryId]);
    expect(projectFeed.more).toBe(true);
  });

  it("leaves out entries and tasks the reader's content rules hide", async () => {
    const { t, owner, projectId, environmentId, entryId, post } = await setup();
    const secret = await post("Secret");
    const roleId = await owner.mutation(api.roles.create, {
      projectId,
      name: "Hello readers",
      permissions: ["content:read"],
      contentRules: [
        {
          actions: ["read"],
          modelIds: [postModel.id],
          where: [{ fieldId: "fld_title", op: "eq", value: "Hello" }],
        },
      ],
    });
    const reader = await member(t, projectId, roleId, "reader");
    await owner.mutation(api.comments.add, { entryId: secret, body: "Hush" });
    await owner.mutation(api.tasks.create, { environmentId, entryId: secret, title: "Secret" });
    await owner.mutation(api.tasks.create, { environmentId, entryId, title: "Open" });

    const feed = await reader.query(api.activity.list, {
      environmentId,
      scope: { kind: "environment" },
    });
    expect(new Set(feed.items.map((item) => item.entry?.id))).toEqual(new Set([entryId]));
    expect(
      await errorCode(
        reader.query(api.activity.list, {
          environmentId,
          scope: { kind: "entry", entryId: secret },
        }),
      ),
    ).toBe("NOT_FOUND");
    expect(
      (await reader.query(api.tasks.list, { environmentId, view: "all" })).map(
        (task) => task.title,
      ),
    ).toEqual(["Open"]);
    // The owner, unrestricted, sees both.
    expect(await owner.query(api.tasks.list, { environmentId, view: "all" })).toHaveLength(2);
  });
});

describe("activity backfill", () => {
  it("rebuilds what the live hooks wrote, and adds nothing when run again", async () => {
    const { t, owner, editor, environmentId, entryId, post } = await setup();
    vi.advanceTimersByTime(60_000);
    await owner.mutation(api.entries.publish, { entryId });
    vi.advanceTimersByTime(60_000);
    await editor.mutation(api.comments.add, { entryId, body: "Nice" });
    const other = await post("Other");
    vi.advanceTimersByTime(60_000);
    await owner.mutation(api.entries.publish, { entryId: other });
    vi.advanceTimersByTime(60_000);
    await owner.mutation(api.entries.unpublish, { entryId: other });

    const rows = () =>
      t.run(async (ctx) =>
        (await ctx.db.query("activity").collect())
          .map(({ action, actorId, entryId, count, details, at }) => ({
            action,
            actorId,
            entryId,
            count,
            details,
            at,
          }))
          .sort((a, b) => a.at - b.at),
      );
    const live = await rows();
    expect(live.map((row) => row.action)).toEqual([
      "entry.create",
      "entry.publish",
      "comment.add",
      "entry.create",
      "entry.publish",
      "entry.unpublish",
    ]);
    // An install from before the feed: no activity at all.
    await t.run(async (ctx) => {
      for (const row of await ctx.db.query("activity").collect()) await ctx.db.delete(row._id);
      for (const row of await ctx.db.query("activitySources").collect()) {
        await ctx.db.delete(row._id);
      }
    });

    const backfill = async () => {
      await t.mutation(internal.activityBackfill.start, {});
      await t.finishAllScheduledFunctions(vi.runAllTimers);
    };
    await backfill();
    const restored = await rows();
    const withoutTimes = (list: typeof live) => list.map(({ at: _at, ...row }) => row);
    expect(withoutTimes(restored)).toEqual(withoutTimes(live));
    await backfill();
    expect(await rows()).toEqual(restored);
    const feed = await owner.query(api.activity.list, {
      environmentId,
      scope: { kind: "entry", entryId },
    });
    expect(feed.items.map((item) => item.summary)).toEqual([
      "commented",
      "published to Published (en)",
      "created the entry",
    ]);
  });
});

describe("dashboard widgets", () => {
  it("count translated, outdated and missing locales", async () => {
    const { owner, environmentId, entryId, post } = await setup();
    const second = await post("Second");
    await post("Third");
    vi.advanceTimersByTime(1000);
    await owner.mutation(api.entries.update, { entryId, locale: "de", data: { title: "Hallo" } });
    await owner.mutation(api.entries.update, {
      entryId: second,
      locale: "de",
      data: { title: "Zweite" },
    });
    vi.advanceTimersByTime(1000);
    // The English source changed after the German translation.
    await owner.mutation(api.entries.update, { entryId, locale: "en", data: { title: "Hi" } });

    expect(await owner.query(api.dashboardWidgets.translationStatus, { environmentId })).toEqual({
      models: [{ apiId: "Post", displayName: "Post" }],
      sampled: 3,
      total: 3,
      locales: [
        {
          code: "de",
          displayName: "German",
          translated: 2,
          outdated: 1,
          missing: 1,
          // Three English titles, two of them with a German one.
          values: { source: 3, translated: 2 },
        },
      ],
    });
  });

  it("count stale drafts and overdue tasks, and remember hidden widgets", async () => {
    const { owner, projectId, environmentId } = await setup();
    await owner.mutation(api.tasks.create, { environmentId, title: "Late", dueAt: START + HOUR });
    vi.setSystemTime(START + 200 * 24 * HOUR);
    expect(await owner.query(api.dashboardWidgets.contentHealth, { environmentId })).toEqual({
      run: null,
      agentEnabled: false,
      stale: { count: 1, days: 180 },
      overdueTasks: 1,
    });
    await owner.mutation(api.dashboardWidgets.setHidden, {
      projectId,
      widget: "translation",
      hidden: true,
    });
    expect(await owner.query(api.dashboardWidgets.preferences, { projectId })).toEqual({
      hidden: ["translation"],
    });
  });
});

/** Signs up `username` as a member holding `roleId`. */
async function member(
  t: Backend,
  projectId: Id<"projects">,
  roleId: Id<"roles">,
  username: string,
): Promise<SessionClient> {
  const client = await signUp(t, username);
  await client.mutation(api.instance.ensureMember, {});
  await t.run(async (ctx) => {
    await ctx.db.insert("projectMembers", { projectId, userId: client.userId, roleId });
  });
  return client;
}
