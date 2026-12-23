import { newId } from "@zelto/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addMember,
  addRoleMember,
  type Backend,
  changeSchema,
  errorCode,
  newBackend,
  postModel,
  type SessionClient,
  setupProject,
} from "../test/setup";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import type { WorkflowStep } from "./lib/workflowsSchema";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** The notifications of the moves so far, once they've gone out. */
async function notifiedOf(t: Backend) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("ok")),
  );
  vi.advanceTimersByTime(1);
  await t.finishInProgressScheduledFunctions();
  return await t.run((ctx) => ctx.db.query("notifications").collect());
}

/** Draft (anyone) → Review (editors) → Approved (owners, publishes), with send-backs. */
function steps(): WorkflowStep[] {
  const [draft, review, approved] = [newId("wfs"), newId("wfs"), newId("wfs")];
  const open = { tokenIds: [], publishStages: [] };
  return [
    {
      id: draft,
      apiId: "DRAFT",
      name: "Draft",
      color: "#64748b",
      roleKeys: [],
      editable: true,
      ...open,
    },
    {
      id: review,
      apiId: "REVIEW",
      name: "Review",
      color: "#d97706",
      roleKeys: ["editor"],
      editable: false,
      returnToStepId: draft,
      ...open,
    },
    {
      id: approved,
      apiId: "APPROVED",
      name: "Approved",
      color: "#16a34a",
      roleKeys: ["owner"],
      tokenIds: [],
      editable: false,
      returnToStepId: draft,
      publishStages: ["PUBLISHED"],
    },
  ];
}

async function setup(t: Backend) {
  const project = await setupProject(t);
  const { owner, projectId, environmentId } = project;
  await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
  const workflowId = await owner.mutation(api.workflows.create, {
    environmentId,
    name: "Editorial",
    modelIds: [postModel.id],
    overrideRoleKeys: ["owner"],
    steps: steps(),
  });
  const editor = await addMember(t, projectId, "editor", "editor");
  const contributor = await addMember(t, projectId, "contributor", "contributor");
  const createPost = (data: Record<string, unknown>) =>
    owner.mutation(api.entries.create, { environmentId, modelApiId: "Post", data });
  const published = (entryId: Id<"entries">) =>
    owner.query(api.entries.get, { entryId, stage: "PUBLISHED", locale: "en" });
  const state = async (entryId: Id<"entries">) => {
    const current = await owner.query(api.workflows.entryState, { entryId });
    if (!current) throw new Error("no workflow");
    return {
      ...current,
      step: current.steps.find((step) => step.id === current.currentStepId)?.apiId,
    };
  };
  return { ...project, workflowId, editor, contributor, createPost, published, state };
}

describe("review workflows", () => {
  it("starts entries in the first step and lets only the next step's roles move them on", async () => {
    const t = newBackend();
    const { editor, contributor, createPost, state } = await setup(t);
    const entryId = await createPost({ title: "Hello" });
    expect((await state(entryId)).step).toBe("DRAFT");

    expect(
      await errorCode(contributor.mutation(api.workflows.move, { entryId, step: "REVIEW" })),
    ).toBe("FORBIDDEN");
    expect((await state(entryId)).step).toBe("DRAFT");

    // Steps can't be skipped without an override role.
    expect(
      await errorCode(editor.mutation(api.workflows.move, { entryId, step: "APPROVED" })),
    ).toBe("FORBIDDEN");

    expect(await editor.mutation(api.workflows.move, { entryId, step: "REVIEW" })).toEqual({
      from: "DRAFT",
      to: "REVIEW",
      publishedTo: [],
    });
    expect((await state(entryId)).step).toBe("REVIEW");
  });

  it("locks drafts in a step that doesn't allow editing, for everyone", async () => {
    const t = newBackend();
    const { owner, editor, createPost } = await setup(t);
    const entryId = await createPost({ title: "Hello" });
    await editor.mutation(api.workflows.move, { entryId, step: "REVIEW" });

    for (const client of [editor, owner]) {
      expect(
        await errorCode(
          client.mutation(api.entries.update, { entryId, locale: "en", data: { title: "Edited" } }),
        ),
      ).toBe("WORKFLOW_LOCKED");
    }
    // Sent back to an editable step, it can be edited again.
    await editor.mutation(api.workflows.move, { entryId, step: "DRAFT", comment: "Needs a lede" });
    await editor.mutation(api.entries.update, { entryId, locale: "en", data: { title: "Edited" } });
  });

  it("publishes when moving into a publishing step, and stays put when publishing fails", async () => {
    const t = newBackend();
    const { owner, editor, createPost, published, state } = await setup(t);

    // Post's title is required to publish.
    const invalid = await createPost({ body: "No title yet" });
    await editor.mutation(api.workflows.move, { entryId: invalid, step: "REVIEW" });
    expect(
      await errorCode(owner.mutation(api.workflows.move, { entryId: invalid, step: "APPROVED" })),
    ).toBe("VALIDATION_FAILED");
    const after = await state(invalid);
    expect(after.step).toBe("REVIEW");
    expect(after.history.map((move) => move.to)).toEqual(["Review"]);
    expect(await published(invalid)).toBeNull();

    const valid = await createPost({ title: "Ready" });
    await editor.mutation(api.workflows.move, { entryId: valid, step: "REVIEW" });
    expect(
      await owner.mutation(api.workflows.move, { entryId: valid, step: "APPROVED" }),
    ).toMatchObject({ to: "APPROVED", publishedTo: ["PUBLISHED"] });
    expect((await published(valid))?.data.title).toBe("Ready");
    expect((await state(valid)).step).toBe("APPROVED");
  });

  it("sends entries back to the return step, for whoever may approve them", async () => {
    const t = newBackend();
    const { editor, contributor, createPost, state } = await setup(t);
    const entryId = await createPost({ title: "Hello" });
    await editor.mutation(api.workflows.move, { entryId, step: "REVIEW" });
    // A contributor can't approve (Approved is for owners), but Draft is open to everyone, so
    // they may send it back.
    expect((await contributor.query(api.workflows.entryState, { entryId }))?.moves).toEqual([
      { stepId: (await state(entryId)).steps[0]?.id, kind: "return" },
    ]);
    await contributor.mutation(api.workflows.move, { entryId, step: "DRAFT", comment: "Rework" });
    expect((await state(entryId)).step).toBe("DRAFT");
  });

  it("lets override roles move entries to any step and publish outside the workflow", async () => {
    const t = newBackend();
    const { owner, editor, createPost, published, state } = await setup(t);
    const entryId = await createPost({ title: "Hello" });

    // Plain publishing is refused under a workflow, except for override roles.
    expect(await errorCode(editor.mutation(api.entries.publish, { entryId }))).toBe(
      "WORKFLOW_REQUIRED",
    );
    expect(await published(entryId)).toBeNull();
    await owner.mutation(api.entries.publish, { entryId });
    expect(await published(entryId)).not.toBeNull();

    // Straight from Draft to Approved.
    await owner.mutation(api.workflows.move, { entryId, step: "APPROVED" });
    expect((await state(entryId)).step).toBe("APPROVED");
    // In a step that publishes to PUBLISHED, anyone who may publish can publish again.
    await editor.mutation(api.entries.publish, { entryId });
    await owner.mutation(api.workflows.move, { entryId, step: "DRAFT" });
    expect(await errorCode(editor.mutation(api.entries.publish, { entryId }))).toBe(
      "WORKFLOW_REQUIRED",
    );
  });

  it("refuses scheduled publishes of workflow entries when they run", async () => {
    const t = newBackend();
    const { editor, createPost, published } = await setup(t);
    const entryId = await createPost({ title: "Embargoed" });
    const scheduleId = await editor.mutation(api.scheduling.schedule, {
      entryId,
      action: "publish",
      runAt: Date.now() + 60_000,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await published(entryId)).toBeNull();
    expect(await t.run((ctx) => ctx.db.get(scheduleId))).toMatchObject({
      status: "failed",
      error: { code: "WORKFLOW_REQUIRED" },
    });
  });

  it("records each move, tells the webhooks and notifies who acts next", async () => {
    const t = newBackend();
    const { owner, editor, environmentId, createPost, state } = await setup(t);
    for (const includePayload of [true, false]) {
      await owner.mutation(api.webhooks.create, {
        environmentId,
        name: "Workflow hook",
        url: "https://hooks.example.com/zelto",
        enabled: true,
        events: ["entry.transition"],
        modelIds: [],
        stages: ["PUBLISHED"],
        includePayload,
      });
    }
    const entryId = await createPost({ title: "Hello" });
    await editor.mutation(api.workflows.move, {
      entryId,
      step: "REVIEW",
      comment: "Ready for a look",
    });

    const deliveries = await t.run((ctx) => ctx.db.query("webhookDeliveries").collect());
    expect(deliveries.map((row) => [row.event, row.entryData]).sort()).toEqual([
      ["entry.transition", false],
      ["entry.transition", true],
    ]);
    const bodyOf = (entryData: boolean) =>
      JSON.parse(deliveries.find((row) => row.entryData === entryData)?.body ?? "{}");
    // The comment is text people write: only webhooks with entry data get it.
    expect(bodyOf(false).transition).toMatchObject({ to: { apiId: "REVIEW", name: "Review" } });
    expect(bodyOf(false).transition).not.toHaveProperty("comment");
    expect(bodyOf(true)).toMatchObject({
      type: "entry.transition",
      actor: { type: "member", id: editor.userId },
      entry: { id: entryId, model: "Post", stage: null },
      transition: {
        workflow: { name: "Editorial" },
        from: { apiId: "DRAFT", name: "Draft" },
        to: { apiId: "REVIEW", name: "Review" },
        comment: "Ready for a look",
        publishedTo: [],
      },
    });

    expect((await state(entryId)).history).toMatchObject([
      { from: "Draft", to: "Review", actor: "editor", comment: "Ready for a look" },
    ]);
    // Approving (Approved) is for owners: the owner hears about it, the mover doesn't.
    const notified = await notifiedOf(t);
    expect(notified.map((row) => [row.userId, row.kind])).toEqual([[owner.userId, "workflow"]]);
    expect(notified[0]?.message).toBe("Moved “Hello” to Review: Ready for a look");
    expect(await owner.query(api.workflows.waiting, { environmentId })).toMatchObject([
      { entry: { id: entryId, title: "Hello" }, step: { name: "Review" }, next: "Approved" },
    ]);
    expect(await editor.query(api.workflows.waiting, { environmentId })).toEqual([]);
  });

  it("lists what waits for someone behind entries they can't read", async () => {
    const t = newBackend();
    const { owner, editor, projectId, environmentId, workflowId, createPost } = await setup(t);
    const approver = await addRoleMember(t, owner, projectId, "approver", {
      permissions: ["content:read", "content:update", "content:publish"],
      contentRules: [
        {
          actions: ["read"],
          modelIds: [postModel.id],
          where: [{ fieldId: "fld_rating", op: "eq", value: 5 }],
        },
      ],
    });
    await t.run(async (ctx) => {
      const workflow = await ctx.db.get(workflowId);
      const member = await ctx.db
        .query("projectMembers")
        .withIndex("by_project_user", (q) =>
          q.eq("projectId", projectId).eq("userId", approver.userId),
        )
        .unique();
      const role = member && (await ctx.db.get(member.roleId));
      if (!workflow || !role) throw new Error("no workflow or role");
      await ctx.db.patch(workflowId, {
        steps: workflow.steps.map((step) =>
          step.apiId === "APPROVED" ? { ...step, roleKeys: ["owner", role.key] } : step,
        ),
      });
    });
    const review = async (title: string, rating: number) => {
      const entryId = await createPost({ title, rating });
      await editor.mutation(api.workflows.move, { entryId, step: "REVIEW" });
    };
    for (let index = 0; index < 25; index += 1) await review(`Memo ${index}`, 1);
    await review("Election", 5);
    const titles = async (client: SessionClient) =>
      (await client.query(api.workflows.waiting, { environmentId })).map((row) => row.entry.title);
    expect(await titles(approver)).toEqual(["Election"]);
    expect(await titles(owner)).toHaveLength(20);
  });

  it("names the entry only to those who can read its title", async () => {
    const t = newBackend();
    const { owner, projectId, workflowId, editor, contributor, createPost } = await setup(t);
    const roleId = await owner.mutation(api.roles.create, {
      projectId,
      name: "Untitled",
      permissions: ["content:read", "content:update"],
      fieldAccess: [{ modelId: postModel.id, fieldId: "fld_title", access: "hidden" }],
    });
    const key = await t.run(async (ctx) => (await ctx.db.get(roleId))?.key ?? "");
    await owner.mutation(api.members.changeRole, { projectId, userId: contributor.userId, roleId });
    const [draft, review, approved] = steps();
    if (!draft || !review || !approved) throw new Error("no steps");
    await owner.mutation(api.workflows.update, {
      workflowId,
      name: "Editorial",
      modelIds: [postModel.id],
      overrideRoleKeys: ["owner"],
      steps: [draft, review, { ...approved, roleKeys: ["owner", key], publishStages: [] }],
    });
    const entryId = await createPost({ title: "Hello" });
    await editor.mutation(api.workflows.move, { entryId, step: "REVIEW" });
    const notified = await notifiedOf(t);
    const messages = new Map(notified.map((row) => [row.userId, row.message]));
    expect(messages.get(owner.userId)).toBe("Moved “Hello” to Review");
    expect(messages.get(contributor.userId)).toBe("Moved an entry to Review");
  });

  it("moves a long entry with many reviewers whose roles limit what they read", async () => {
    const t = newBackend({ limits: true });
    const { owner, projectId, workflowId, editor, createPost, state } = await setup(t);
    const roleId = await owner.mutation(api.roles.create, {
      projectId,
      name: "Reviewers",
      permissions: ["content:read", "content:update", "content:publish"],
      contentRules: [{ actions: ["read"], modelIds: [postModel.id] }],
    });
    await t.run(async (ctx) => {
      const [workflow, role] = await Promise.all([ctx.db.get(workflowId), ctx.db.get(roleId)]);
      if (!workflow || !role) throw new Error("no workflow or role");
      await ctx.db.patch(workflowId, {
        steps: workflow.steps.map((step) =>
          step.apiId === "APPROVED" ? { ...step, roleKeys: [role.key] } : step,
        ),
      });
      for (let index = 0; index < 50; index += 1) {
        await ctx.db.insert("projectMembers", { projectId, userId: `reviewer-${index}`, roleId });
      }
    });
    const entryId = await createPost({ title: "Report", body: "x".repeat(350_000) });
    await editor.mutation(api.workflows.move, { entryId, step: "REVIEW" });
    expect((await state(entryId)).step).toBe("REVIEW");
    const notified = await notifiedOf(t);
    expect(notified).toHaveLength(50);
    expect(new Set(notified.map((row) => row.message))).toEqual(
      new Set(["Moved “Report” to Review"]),
    );
  });

  it("forgets an entry's moves when it's deleted for good", async () => {
    const t = newBackend();
    const { owner, editor, createPost } = await setup(t);
    const entryId = await createPost({ title: "Hello" });
    await editor.mutation(api.workflows.move, { entryId, step: "REVIEW" });
    const moves = () =>
      t.run((ctx) =>
        ctx.db
          .query("entryTransitions")
          .withIndex("by_entry", (q) => q.eq("entryId", entryId))
          .collect(),
      );
    // Trashed, it can be restored with its history.
    await owner.mutation(api.entries.remove, { entryId });
    expect(await moves()).toHaveLength(1);
    await owner.mutation(api.trash.purge, { entryId });
    expect(await moves()).toEqual([]);
  });

  it("keeps one workflow per model and checks its steps", async () => {
    const t = newBackend();
    const { owner, environmentId, editor } = await setup(t);
    const create = (overrides: object) =>
      owner.mutation(api.workflows.create, {
        environmentId,
        name: "Second",
        modelIds: [postModel.id],
        overrideRoleKeys: [],
        ...overrides,
      });
    expect(await errorCode(create({}))).toBe("VALIDATION_FAILED");
    const [first, ...rest] = steps();
    expect(
      await errorCode(
        create({ modelIds: [], steps: [{ ...(first as WorkflowStep), editable: false }, ...rest] }),
      ),
    ).toBe("VALIDATION_FAILED");
    expect(
      await errorCode(
        editor.mutation(api.workflows.create, {
          environmentId,
          name: "Mine",
          modelIds: [],
          overrideRoleKeys: [],
        }),
      ),
    ).toBe("FORBIDDEN");
  });
});
