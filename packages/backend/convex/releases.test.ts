import type { ContentRule } from "@zelto/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addMember,
  type Backend,
  changeSchema,
  errorCode,
  newBackend,
  postModel,
  setupProject,
  signUp,
} from "../test/setup";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

async function setup(t: Backend) {
  const project = await setupProject(t);
  await changeSchema(project.owner, project.environmentId, [
    { op: "createModel", model: postModel },
  ]);
  const { owner, environmentId } = project;
  const createPost = (data: Record<string, unknown>) =>
    owner.mutation(api.entries.create, { environmentId, modelApiId: "Post", data });
  const published = (entryId: Id<"entries">) =>
    owner.query(api.entries.get, { entryId, stage: "PUBLISHED", locale: "en" });
  const createRelease = (name: string, allowBatched = false) =>
    owner.mutation(api.releases.create, { environmentId, name, allowBatched });
  const getRelease = async (releaseId: Id<"releases">) => {
    const detail = await owner.query(api.releases.get, { releaseId });
    if (!detail) throw new Error("release not found");
    return detail;
  };
  return { ...project, createPost, published, createRelease, getRelease };
}

describe("releases", () => {
  it("runs atomically: one failing item rolls the whole release back", async () => {
    const t = newBackend();
    const { owner, createPost, published, createRelease, getRelease } = await setup(t);
    const ready = await createPost({ title: "Ready" });
    const broken = await createPost({ body: "Missing its title" });
    const releaseId = await createRelease("Launch");
    await owner.mutation(api.releases.addItems, {
      releaseId,
      entryIds: [ready, broken],
      action: "publish",
    });

    const check = await owner.mutation(api.releases.check, { releaseId });
    expect(check).toEqual({ checked: 2, total: 2, problems: 1, atomic: true });
    const checked = await getRelease(releaseId);
    expect(checked.items.find((item) => item.entryId === broken)?.problem?.code).toBe(
      "VALIDATION_FAILED",
    );
    expect(checked.items.find((item) => item.entryId === ready)?.problem).toBeUndefined();
    // The check wrote nothing.
    expect(await published(ready)).toBeNull();

    await owner.mutation(api.releases.run, { releaseId });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const failed = await getRelease(releaseId);
    expect(failed.release).toMatchObject({ status: "failed", mode: "atomic" });
    expect(failed.release.error?.message).toMatch(/^Nothing was published/);
    expect(failed.items.find((item) => item.entryId === broken)?.status).toBe("failed");
    expect(failed.items.find((item) => item.entryId === ready)?.status).toBe("pending");
    expect(await published(ready)).toBeNull();
    const audits = await t.run((ctx) =>
      ctx.db
        .query("auditLog")
        .filter((q) => q.eq(q.field("action"), "entry.publish"))
        .collect(),
    );
    expect(audits).toEqual([]);

    // Fixed, it runs again and applies everything.
    await owner.mutation(api.entries.update, {
      entryId: broken,
      locale: "en",
      data: { title: "Fixed" },
    });
    await owner.mutation(api.releases.run, { releaseId });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect((await getRelease(releaseId)).release.status).toBe("done");
    expect((await published(ready))?.data.title).toBe("Ready");
    expect((await published(broken))?.data.title).toBe("Fixed");
    expect(await errorCode(owner.mutation(api.releases.run, { releaseId }))).toBe("CONFLICT");
  });

  it("runs too-big releases in batches only when allowed, reporting failed items", async () => {
    const t = newBackend();
    const { owner, createPost, published, createRelease, getRelease } = await setup(t);
    // Each copy writes the 700 KB document and its version: about 1.4 MB per entry, so ten
    // entries are past the 12 MiB a single transaction may write.
    const big = "x".repeat(700_000);
    const entries: Id<"entries">[] = [];
    for (let index = 0; index < 10; index += 1) {
      entries.push(await createPost({ title: `Big ${index}`, body: big }));
    }
    const broken = await createPost({ body: "Missing its title" });
    const releaseId = await createRelease("Big launch");
    await owner.mutation(api.releases.addItems, {
      releaseId,
      entryIds: [...entries, broken],
      action: "publish",
    });

    await owner.mutation(api.releases.run, { releaseId });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const refused = await getRelease(releaseId);
    expect(refused.release).toMatchObject({ status: "failed", error: { code: "TOO_LARGE" } });
    for (const entryId of entries) expect(await published(entryId)).toBeNull();

    await owner.mutation(api.releases.update, { releaseId, allowBatched: true });
    await owner.mutation(api.releases.run, { releaseId });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const partial = await getRelease(releaseId);
    expect(partial.release).toMatchObject({
      status: "partial",
      mode: "batched",
      counts: { pending: 0, done: 10, failed: 1 },
    });
    expect(partial.items.find((item) => item.entryId === broken)?.error?.code).toBe(
      "VALIDATION_FAILED",
    );
    for (const entryId of entries) expect(await published(entryId)).not.toBeNull();
  });

  it("checks each item's permission when a scheduled release runs", async () => {
    const t = newBackend();
    const { projectId, environmentId, createPost, published } = await setup(t);
    const editor = await addMember(t, projectId, "editor", "editor");
    const entryId = await createPost({ title: "Later" });
    const releaseId = await editor.mutation(api.releases.create, { environmentId, name: "Friday" });
    await editor.mutation(api.releases.addItems, {
      releaseId,
      entryIds: [entryId],
      action: "publish",
    });
    await editor.mutation(api.releases.schedule, { releaseId, runAt: Date.now() + 60_000 });
    await t.run(async (ctx) => {
      const member = await ctx.db
        .query("projectMembers")
        .withIndex("by_project_user", (q) =>
          q.eq("projectId", projectId).eq("userId", editor.userId),
        )
        .unique();
      if (member) await ctx.db.delete(member._id);
    });

    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const release = await t.run((ctx) => ctx.db.get(releaseId));
    expect(release).toMatchObject({ status: "failed", error: { code: "FORBIDDEN" } });
    expect(await published(entryId)).toBeNull();
  });

  it("merges one release into another", async () => {
    const t = newBackend();
    const { owner, createPost, createRelease, getRelease } = await setup(t);
    const [a, b, c] = [
      await createPost({ title: "A" }),
      await createPost({ title: "B" }),
      await createPost({ title: "C" }),
    ];
    const source = await createRelease("Source");
    const target = await createRelease("Target");
    await owner.mutation(api.releases.addItems, {
      releaseId: source,
      entryIds: [a, b],
      action: "publish",
    });
    await owner.mutation(api.releases.addItems, {
      releaseId: target,
      entryIds: [b, c],
      action: "unpublish",
    });

    expect(
      await owner.mutation(api.releases.merge, { sourceId: source, targetId: target }),
    ).toEqual({
      moved: 1,
      skipped: 1,
      unscheduled: false,
    });
    expect(await owner.query(api.releases.get, { releaseId: source })).toBeNull();
    const merged = await getRelease(target);
    expect(merged.items.map((item) => [item.entryId, item.action]).sort()).toEqual(
      [
        [a, "publish"],
        [b, "unpublish"],
        [c, "unpublish"],
      ].sort(),
    );
  });

  it("previews the published stage as it will be after the release (release perspective)", async () => {
    const t = newBackend();
    const { owner, environmentId, createPost, createRelease } = await setup(t);
    const changed = await createPost({ title: "Old title" });
    const gone = await createPost({ title: "Going away" });
    for (const entryId of [changed, gone]) {
      await owner.mutation(api.entries.publish, { entryId });
    }
    await owner.mutation(api.entries.update, {
      entryId: changed,
      locale: "en",
      data: { title: "New title" },
    });
    const fresh = await createPost({ title: "Brand new" });
    const releaseId = await createRelease("Relaunch");
    await owner.mutation(api.releases.addItems, {
      releaseId,
      entryIds: [changed, fresh],
      action: "publish",
    });
    await owner.mutation(api.releases.addItems, {
      releaseId,
      entryIds: [gone],
      action: "unpublish",
    });

    const read = async (query: string) =>
      JSON.parse(await owner.query(api.graphql.studio, { environmentId, query }));
    const titles = async (release: string | null) =>
      (
        await read(
          `{ posts(stage: PUBLISHED${release ? `, release: "${release}"` : ""}, orderBy: title_ASC) { title } }`,
        )
      ).data.posts.map((post: { title: string }) => post.title);

    expect(await titles(null)).toEqual(["Going away", "Old title"]);
    expect(await titles(releaseId)).toEqual(["Brand new", "New title"]);
    // With a filter, the release's drafts are matched too.
    const filtered = await read(
      `{ posts(stage: PUBLISHED, release: "${releaseId}", where: { title_starts_with: "Brand" }) { title documentInStages } }`,
    );
    expect(filtered.data.posts).toEqual([
      { title: "Brand new", documentInStages: ["DRAFT", "PUBLISHED"] },
    ]);
    const single = await read(
      `{ post(where: { id: "${gone}" }, stage: PUBLISHED, release: "${releaseId}") { title } }`,
    );
    expect(single.data.post).toBeNull();
    const unknown = await read(`{ posts(stage: PUBLISHED, release: "nope") { title } }`);
    expect(unknown.errors[0].extensions.code).toBe("BAD_REQUEST");
  });
  it("lets go of an entry deleted for good: schedules cancelled, open releases noted", async () => {
    const t = newBackend();
    const { owner, createPost, createRelease, getRelease } = await setup(t);
    const doomed = await createPost({ title: "Doomed" });
    const kept = await createPost({ title: "Kept" });
    const releaseId = await createRelease("Launch");
    await owner.mutation(api.releases.addItems, {
      releaseId,
      entryIds: [doomed, kept],
      action: "publish",
    });
    const scheduleId = await owner.mutation(api.scheduling.schedule, {
      entryId: doomed,
      action: "publish",
      runAt: Date.now() + 60_000,
    });

    await owner.mutation(api.entries.remove, { entryId: doomed });
    // In the trash it's still planned: a restore brings it back.
    expect((await getRelease(releaseId)).items).toHaveLength(2);
    await owner.mutation(api.trash.purge, { entryId: doomed });

    const schedule = await t.run((ctx) => ctx.db.get(scheduleId));
    expect(schedule).toMatchObject({ status: "cancelled", error: { code: "NOT_FOUND" } });
    const release = await getRelease(releaseId);
    expect(release.items.map((item) => item.entryId)).toEqual([kept]);
    expect(release.release.notes).toHaveLength(1);
    // The cancelled job never runs.
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.run((ctx) => ctx.db.get(scheduleId))).toMatchObject({ status: "cancelled" });
  });
});

describe("changing a scheduled release", () => {
  /** A release the owner scheduled with one entry, and a second entry that's not in it. */
  async function scheduled(t: Backend) {
    const project = await setup(t);
    const { owner, projectId, environmentId, createPost, createRelease } = project;
    await owner.mutation(api.stages.create, {
      environmentId,
      apiId: "QA",
      displayName: "QA",
      color: "#D97706",
    });
    const planned = await createPost({ title: "Planned" });
    const extra = await createPost({ title: "Extra" });
    const releaseId = await createRelease("Launch");
    await owner.mutation(api.releases.addItems, {
      releaseId,
      entryIds: [planned],
      action: "publish",
    });
    await owner.mutation(api.releases.schedule, { releaseId, runAt: Date.now() + 60_000 });
    /** Someone who holds a new custom role with these limits. */
    const memberWith = async (
      username: string,
      limits: { publishStages?: string[]; contentRules?: ContentRule[] },
    ) => {
      const roleId = await owner.mutation(api.roles.create, {
        projectId,
        name: username,
        permissions: ["content:read", "content:publish"],
        ...limits,
      });
      const client = await signUp(t, username);
      await client.mutation(api.instance.ensureMember, {});
      await t.run(async (ctx) => {
        await ctx.db.insert("projectMembers", { projectId, userId: client.userId, roleId });
      });
      return client;
    };
    const audits = (action: string) =>
      t.run(async (ctx) =>
        (await ctx.db.query("auditLog").collect()).filter((row) => row.action === action),
      );
    const told = async () =>
      (await owner.query(api.notifications.list, {})).filter(
        (row) => row.kind === "scheduleChanged",
      );
    return { ...project, planned, extra, releaseId, memberWith, audits, told };
  }

  it("keeps the schedule when the person who scheduled it changes it", async () => {
    const t = newBackend();
    const { owner, planned, extra, releaseId, published, getRelease, told, audits } =
      await scheduled(t);
    expect(
      await owner.mutation(api.releases.addItems, {
        releaseId,
        entryIds: [extra],
        action: "publish",
      }),
    ).toEqual({ added: 1, updated: 0, unscheduled: false });
    const item = (await getRelease(releaseId)).items.find((row) => row.entryId === planned);
    if (!item) throw new Error("item not found");
    expect(await owner.mutation(api.releases.removeItem, { itemId: item._id })).toEqual({
      unscheduled: false,
    });
    expect((await getRelease(releaseId)).release.status).toBe("scheduled");
    expect(await told()).toEqual([]);
    expect(await audits("release.item.add")).toHaveLength(2);
    expect(await audits("release.item.remove")).toMatchObject([
      { actorId: owner.userId, details: { name: "Launch", entryId: planned } },
    ]);

    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await published(extra)).not.toBeNull();
    expect(await published(planned)).toBeNull();
  });

  it("opens the release again when someone else adds an entry, and tells the scheduler", async () => {
    const t = newBackend();
    const { projectId, planned, extra, releaseId, published, told, audits } = await scheduled(t);
    const editor = await addMember(t, projectId, "editor", "editor");
    expect(
      await editor.mutation(api.releases.addItems, {
        releaseId,
        entryIds: [extra],
        action: "publish",
      }),
    ).toEqual({ added: 1, updated: 0, unscheduled: true });
    const release = await t.run((ctx) => ctx.db.get(releaseId));
    expect(release?.status).toBe("open");
    expect(release).not.toHaveProperty("runAt");
    expect(release).not.toHaveProperty("jobId");
    const [notice, ...others] = await told();
    expect(others).toEqual([]);
    expect(notice?.excerpt).toContain("Launch");
    expect(notice?.excerpt).toContain("editor");
    expect((await audits("release.item.add")).at(-1)).toMatchObject({
      actorId: editor.userId,
      details: { name: "Launch", entries: [extra], action: "publish", stage: "PUBLISHED" },
    });
    expect((await audits("release.schedule")).at(-1)).toMatchObject({
      actorId: editor.userId,
      details: { name: "Launch", runAt: null },
    });

    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await published(planned)).toBeNull();
    expect(await published(extra)).toBeNull();
  });

  it("opens it again when someone else replaces, removes or deletes an entry in it", async () => {
    const t = newBackend();
    const { owner, projectId, planned, releaseId, createPost, getRelease, told } =
      await scheduled(t);
    const editor = await addMember(t, projectId, "editor", "editor");
    const status = async () => (await getRelease(releaseId)).release.status;
    const again = () =>
      owner.mutation(api.releases.schedule, { releaseId, runAt: Date.now() + 60_000 });

    expect(
      await editor.mutation(api.releases.addItems, {
        releaseId,
        entryIds: [planned],
        action: "unpublish",
      }),
    ).toEqual({ added: 0, updated: 1, unscheduled: true });
    expect(await status()).toBe("open");

    await again();
    await editor.mutation(api.entries.remove, { entryId: planned });
    // In the trash it's still planned; deleted for good, it leaves the release.
    expect(await status()).toBe("scheduled");
    await editor.mutation(api.trash.purge, { entryId: planned });
    expect(await status()).toBe("open");

    const next = await createPost({ title: "Next" });
    await owner.mutation(api.releases.addItems, {
      releaseId,
      entryIds: [next],
      action: "publish",
    });
    await again();
    const [item] = (await getRelease(releaseId)).items;
    if (!item) throw new Error("item not found");
    expect(await editor.mutation(api.releases.removeItem, { itemId: item._id })).toEqual({
      unscheduled: true,
    });
    expect(await status()).toBe("open");
    expect(await told()).toHaveLength(3);
  });

  it("opens the target again when someone else merges into it, and tells both schedulers", async () => {
    const t = newBackend();
    const { owner, projectId, extra, releaseId, createRelease, getRelease, told } =
      await scheduled(t);
    const editor = await addMember(t, projectId, "editor", "editor");
    const source = await createRelease("Side");
    await owner.mutation(api.releases.addItems, {
      releaseId: source,
      entryIds: [extra],
      action: "publish",
    });
    await owner.mutation(api.releases.schedule, {
      releaseId: source,
      runAt: Date.now() + 30_000,
    });
    expect(
      await editor.mutation(api.releases.merge, { sourceId: source, targetId: releaseId }),
    ).toEqual({ moved: 1, skipped: 0, unscheduled: true });
    expect((await getRelease(releaseId)).release.status).toBe("open");
    const excerpts = (await told()).map((row) => row.excerpt).join("\n");
    expect(excerpts).toContain("merged it into “Launch”");
    expect(excerpts).toContain("merged “Side” into it");
  });

  it("takes only entries the person adding them may publish themselves", async () => {
    const t = newBackend();
    const { owner, extra, planned, releaseId, createRelease, getRelease, memberWith, told } =
      await scheduled(t);
    const tester = await memberWith("tester", { publishStages: ["QA"] });
    const limited = await memberWith("limited", {
      contentRules: [
        {
          actions: ["publish"],
          modelIds: [postModel.id],
          where: [{ fieldId: "fld_title", op: "eq", value: "Planned" }],
        },
      ],
    });
    const add = (client: typeof tester, stage: string, action: "publish" | "unpublish") =>
      client.mutation(api.releases.addItems, { releaseId, entryIds: [extra], action, stage });
    expect(await errorCode(add(tester, "PUBLISHED", "publish"))).toBe("FORBIDDEN");
    expect(await errorCode(add(tester, "PUBLISHED", "unpublish"))).toBe("FORBIDDEN");
    expect(await errorCode(add(limited, "PUBLISHED", "publish"))).toBe("FORBIDDEN");
    // Nor by merging a release that holds one.
    const side = await createRelease("Side");
    await owner.mutation(api.releases.addItems, {
      releaseId: side,
      entryIds: [extra],
      action: "publish",
    });
    expect(
      await errorCode(tester.mutation(api.releases.merge, { sourceId: side, targetId: releaseId })),
    ).toBe("FORBIDDEN");
    // A refused change leaves the release as it was.
    const untouched = await getRelease(releaseId);
    expect(untouched.release.status).toBe("scheduled");
    expect(untouched.items.map((item) => item.entryId)).toEqual([planned]);
    expect(await told()).toEqual([]);

    // Nor by adding what they may publish: that would stop a launch they couldn't run.
    expect(await errorCode(add(tester, "QA", "publish"))).toBe("FORBIDDEN");
    const open = await createRelease("QA round");
    expect(
      await tester.mutation(api.releases.addItems, {
        releaseId: open,
        entryIds: [extra],
        action: "publish",
        stage: "QA",
      }),
    ).toEqual({ added: 1, updated: 0, unscheduled: false });
  });

  it("lets others run, move, stop or delete it only when they could do all of it", async () => {
    const t = newBackend();
    const {
      owner,
      projectId,
      extra,
      planned,
      releaseId,
      createRelease,
      getRelease,
      told,
      ...rest
    } = await scheduled(t);
    const tester = await rest.memberWith("tester", { publishStages: ["QA"] });
    const limited = await rest.memberWith("limited", {
      contentRules: [
        {
          actions: ["publish"],
          modelIds: [postModel.id],
          where: [{ fieldId: "fld_title", op: "eq", value: "Extra" }],
        },
      ],
    });
    const runAt = Date.now() + 120_000;
    const [item] = (await getRelease(releaseId)).items;
    if (!item) throw new Error("item not found");
    const before = await t.run((ctx) => ctx.db.get(releaseId));
    for (const client of [tester, limited]) {
      for (const refused of [
        client.mutation(api.releases.run, { releaseId }),
        client.mutation(api.releases.schedule, { releaseId, runAt }),
        client.mutation(api.releases.unschedule, { releaseId }),
        client.mutation(api.releases.remove, { releaseId }),
        client.mutation(api.releases.update, { releaseId, allowBatched: true }),
        client.mutation(api.releases.removeItem, { itemId: item._id }),
      ]) {
        expect(await errorCode(refused)).toBe("FORBIDDEN");
      }
    }
    expect(await t.run((ctx) => ctx.db.get(releaseId))).toEqual(before);
    expect(await told()).toEqual([]);

    // Work of their own scope, planned by someone else.
    const qa = await createRelease("QA round");
    await owner.mutation(api.releases.addItems, {
      releaseId: qa,
      entryIds: [extra],
      action: "publish",
      stage: "QA",
    });
    const plan = () =>
      owner.mutation(api.releases.schedule, { releaseId: qa, runAt: Date.now() + 60_000 });
    await plan();
    await tester.mutation(api.releases.schedule, { releaseId: qa, runAt });
    await plan();
    await tester.mutation(api.releases.unschedule, { releaseId: qa });
    await plan();
    expect(
      await tester.mutation(api.releases.update, { releaseId: qa, allowBatched: true }),
    ).toEqual({ unscheduled: true });
    expect((await getRelease(qa)).release.status).toBe("open");
    await plan();
    // A new name changes nothing about the run.
    expect(await tester.mutation(api.releases.update, { releaseId: qa, name: "QA" })).toEqual({
      unscheduled: false,
    });
    await tester.mutation(api.releases.remove, { releaseId: qa });
    const messages = (await told()).map((row) => row.excerpt).reverse();
    expect(messages).toEqual([
      expect.stringMatching(/“QA round”.*tester scheduled it for another time/),
      expect.stringMatching(/“QA round”.*tester took it off the schedule/),
      expect.stringMatching(/“QA round”.*tester changed whether it may run in batches/),
      expect.stringMatching(/“QA”.*tester deleted it/),
    ]);

    // An editor may do all of the launch.
    const editor = await addMember(t, projectId, "editor", "editor");
    await editor.mutation(api.releases.run, { releaseId });
    expect((await told())[0]?.excerpt).toMatch(/“Launch”.*editor ran it/);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await rest.published(planned)).not.toBeNull();
  });

  it("runs for a token only when its role may do every item", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId, extra, planned, releaseId, published } =
      await scheduled(t);
    const tokenFor = async (title: string) => {
      const roleId = await owner.mutation(api.roles.create, {
        projectId,
        name: `Only ${title}`,
        permissions: ["content:read", "content:publish"],
        contentRules: [
          {
            actions: ["publish"],
            modelIds: [postModel.id],
            where: [{ fieldId: "fld_title", op: "eq", value: title }],
          },
        ],
      });
      const { token } = await owner.mutation(api.apiTokens.create, {
        environmentId,
        name: `Only ${title}`,
        permissions: ["content:read", "content:publish"],
        stages: ["DRAFT", "PUBLISHED"],
        roleId,
      });
      return async () => {
        const response = await t.fetch("/management/v1/releases/run", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ releaseId }),
        });
        return response.status;
      };
    };
    expect(await (await tokenFor("Extra"))()).toBe(403);
    expect((await t.run((ctx) => ctx.db.get(releaseId)))?.status).toBe("scheduled");
    expect(await (await tokenFor("Planned"))()).toBe(202);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await published(planned)).not.toBeNull();
    expect(await published(extra)).toBeNull();
  });

  it("runs a failed release again as the person who runs it", async () => {
    const t = newBackend();
    const { owner, projectId, extra, releaseId, createPost, published, getRelease, memberWith } =
      await scheduled(t);
    const broken = await createPost({ body: "Missing its title" });
    await owner.mutation(api.releases.addItems, {
      releaseId,
      entryIds: [broken, extra],
      action: "publish",
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect((await getRelease(releaseId)).release.status).toBe("failed");

    await owner.mutation(api.entries.update, {
      entryId: broken,
      locale: "en",
      data: { title: "Fixed" },
    });
    const tester = await memberWith("tester", { publishStages: ["QA"] });
    expect(await errorCode(tester.mutation(api.releases.run, { releaseId }))).toBe("FORBIDDEN");
    const editor = await addMember(t, projectId, "editor", "editor");
    await editor.mutation(api.releases.run, { releaseId });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect((await getRelease(releaseId)).runBy).toBe("editor");
    expect(await published(extra)).not.toBeNull();
  });
});
