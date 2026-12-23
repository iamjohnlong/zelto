import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addMember,
  changeSchema,
  errorCode,
  newBackend,
  postModel,
  type SessionClient,
  setupProject,
} from "../test/setup";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** Demo with Post, a published and a draft entry, a custom role, a member, a token and a webhook. */
async function demo() {
  const t = newBackend();
  const project = await setupProject(t);
  const { owner, projectId, environmentId } = project;
  await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
  await owner.mutation(api.environments.updateLocales, {
    environmentId,
    defaultLocale: "en",
    locales: [
      { code: "en", displayName: "English", fallbacks: [] },
      { code: "de", displayName: "German", fallbacks: ["en"] },
    ],
  });
  const published = await owner.mutation(api.entries.create, {
    environmentId,
    modelApiId: "Post",
    data: { title: "Hello", slug: "hello" },
  });
  await owner.mutation(api.entries.publish, { entryId: published });
  await owner.mutation(api.entries.create, {
    environmentId,
    modelApiId: "Post",
    data: { title: "Draft", slug: "draft" },
  });
  const editor = await addMember(t, projectId, "editor", "editor");
  await t.run(async (ctx) => {
    await ctx.db.insert("roles", {
      projectId,
      key: "reviewer",
      name: "Reviewer",
      system: false,
      permissions: ["content:read", "content:update"],
    });
    await ctx.db.insert("apiTokens", {
      projectId,
      environmentId,
      name: "Site",
      prefix: "zlt_abcdefgh",
      hash: "0".repeat(64),
      permissions: ["content:read"],
      stages: ["PUBLISHED"],
      createdBy: owner.userId,
    });
    await ctx.db.insert("webhooks", {
      projectId,
      environmentId,
      name: "Build",
      url: "https://example.com/hook",
      secret: "whsec_source_secret",
      enabled: true,
      events: ["entry.publish"],
      modelIds: [],
      stages: [],
      includePayload: false,
      createdBy: owner.userId,
    });
  });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  return { t, ...project, editor };
}

async function posts(client: SessionClient, environmentId: Id<"environments">, stage: string) {
  const page = await client.query(api.entries.list, {
    environmentId,
    modelApiId: "Post",
    stage,
    locale: "en",
    paginationOpts: { numItems: 20, cursor: null },
  });
  return page.page.map((entry) => entry.data.title).sort();
}

describe("project clones", () => {
  it("copies schema, settings, roles and content; no members, tokens or live webhooks", async () => {
    const { t, owner, projectId, editor } = await demo();
    const { projectId: cloneId } = await owner.mutation(api.projectClones.start, {
      sourceProjectId: projectId,
      name: "Demo copy",
      slug: "demo-copy",
      includeContent: true,
      includeVersions: true,
    });
    const running = await owner.query(api.projectClones.progress, { projectId: cloneId });
    expect(running).toMatchObject({ status: "running", sourceName: "Demo", includeContent: true });

    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const done = await owner.query(api.projectClones.progress, { projectId: cloneId });
    expect(done).toMatchObject({ status: "done", fraction: 1 });
    expect(done?.environments[0]).toMatchObject({
      apiId: "main",
      copied: { entries: 2, versions: 2 },
    });

    const [environment] = await owner.query(api.environments.listByProject, {
      projectId: cloneId,
    });
    if (!environment) throw new Error("the clone has no environment");
    expect(environment).toMatchObject({ apiId: "main", isPrimary: true, projectId: cloneId });
    expect(environment.locales.map((locale) => locale.code)).toEqual(["en", "de"]);
    const { snapshot } = await owner.query(api.models.getSnapshot, {
      environmentId: environment._id,
    });
    expect(snapshot.models.map((model) => model.id)).toEqual([postModel.id]);
    expect(await posts(owner, environment._id, "DRAFT")).toEqual(["Draft", "Hello"]);
    expect(await posts(owner, environment._id, "PUBLISHED")).toEqual(["Hello"]);

    const copied = await t.run(async (ctx) => ({
      roles: await ctx.db
        .query("roles")
        .withIndex("by_project_key", (q) => q.eq("projectId", cloneId))
        .collect(),
      members: await ctx.db
        .query("projectMembers")
        .withIndex("by_project_user", (q) => q.eq("projectId", cloneId))
        .collect(),
      tokens: await ctx.db
        .query("apiTokens")
        .withIndex("by_project", (q) => q.eq("projectId", cloneId))
        .collect(),
      webhooks: await ctx.db
        .query("webhooks")
        .withIndex("by_env", (q) => q.eq("environmentId", environment._id))
        .collect(),
      entries: await ctx.db
        .query("entries")
        .withIndex("by_env_model", (q) => q.eq("environmentId", environment._id))
        .collect(),
      documents: await ctx.db
        .query("entryDocuments")
        .withIndex("by_list", (q) => q.eq("environmentId", environment._id))
        .collect(),
    }));
    expect(copied.roles.map((role) => role.key).sort()).toEqual(
      ["admin", "contributor", "developer", "editor", "owner", "reviewer", "viewer"].sort(),
    );
    expect(copied.members.map((member) => member.userId)).toEqual([owner.userId]);
    expect(copied.tokens).toEqual([]);
    expect(copied.webhooks).toEqual([
      expect.objectContaining({ name: "Build", enabled: false, projectId: cloneId }),
    ]);
    expect(copied.webhooks[0]?.secret).not.toBe("whsec_source_secret");
    // Nothing of the copy points back at the source project.
    for (const row of [...copied.entries, ...copied.documents]) {
      expect(row.projectId).toBe(cloneId);
    }
    // The source's editor isn't a member of the clone.
    expect(await errorCode(editor.query(api.projects.getBySlug, { slug: "demo-copy" }))).toBe(
      "NOT_FOUND",
    );

    // Deleting the clone leaves the source alone.
    await owner.mutation(api.projects.remove, { projectId: cloneId, confirmSlug: "demo-copy" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const [source] = await owner.query(api.environments.listByProject, { projectId });
    expect(await posts(owner, source?._id as Id<"environments">, "PUBLISHED")).toEqual(["Hello"]);
  });

  it("keeps a file the clone shares until the last asset using it is deleted", async () => {
    const { t, owner, projectId, environmentId } = await demo();
    const stored = async (id: Id<"_storage">) =>
      await t.run(async (ctx) => (await ctx.db.system.get(id)) !== null);
    const upload = async (text: string) => {
      const storageId = await t.run((ctx) =>
        ctx.storage.store(new Blob([text], { type: "text/plain" })),
      );
      const { assetId } = await owner.mutation(api.assets.create, {
        environmentId,
        storageId,
        fileName: `${text}.txt`,
      });
      return { assetId, storageId };
    };
    const prices = await upload("prices");
    const terms = await upload("terms");
    const { projectId: cloneId } = await owner.mutation(api.projectClones.start, {
      sourceProjectId: projectId,
      name: "Copy",
      slug: "copy",
      includeContent: true,
      includeVersions: false,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const copies = await t.run(async (ctx) =>
      (await ctx.db.query("assets").collect()).filter((asset) => asset.projectId === cloneId),
    );
    expect(copies.map((copy) => copy.storageId).sort()).toEqual(
      [prices.storageId, terms.storageId].sort(),
    );
    // Someone of the clone only: the source project's assets are out of their sight.
    const editor = await addMember(t, cloneId, "clone-editor", "editor");
    expect(await editor.query(api.assets.get, { assetId: prices.assetId })).toBeNull();
    await editor.mutation(api.assets.removeMany, { assetIds: copies.map((copy) => copy._id) });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await stored(prices.storageId)).toBe(true);
    expect(await stored(terms.storageId)).toBe(true);

    await owner.mutation(api.assets.remove, { assetId: prices.assetId });
    expect(await stored(prices.storageId)).toBe(false);
    // Deleting the whole project deletes the files nothing else uses.
    await owner.mutation(api.projects.remove, { projectId, confirmSlug: "demo" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await stored(terms.storageId)).toBe(false);
  });

  it("takes project:admin on the source and an instance admin", async () => {
    const { owner, projectId, editor } = await demo();
    const args = {
      sourceProjectId: projectId,
      name: "Copy",
      slug: "copy",
      includeContent: false,
      includeVersions: false,
    };
    expect(await errorCode(editor.mutation(api.projectClones.start, args))).toBe("FORBIDDEN");
    expect(
      await errorCode(owner.mutation(api.projectClones.start, { ...args, slug: "demo" })),
    ).toBe("CONFLICT");
  });
});

describe("saved project templates", () => {
  it("saves an environment as a template and creates a project from it", async () => {
    const { t, owner, environmentId } = await demo();
    const id = await owner.mutation(api.savedTemplates.save, {
      environmentId,
      name: "Blog setup",
      description: "Our blog",
      includeContent: true,
    });
    const [listed] = await owner.query(api.savedTemplates.list, {});
    expect(listed).toMatchObject({
      id,
      name: "Blog setup",
      sourceName: "Demo / Main",
      samples: 2,
      models: [{ displayName: "Post", kind: "model" }],
    });

    const projectId = await owner.mutation(api.projects.create, {
      name: "From template",
      slug: "from-template",
      template: { id, sampleContent: true },
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const [environment] = await owner.query(api.environments.listByProject, { projectId });
    if (!environment) throw new Error("no environment");
    expect(environment.locales.map((locale) => locale.code)).toEqual(["en", "de"]);
    expect(environment.schemaVersion).toBe(1);
    const { snapshot } = await owner.query(api.models.getSnapshot, {
      environmentId: environment._id,
    });
    expect(snapshot.models.map((model) => model.apiId)).toEqual(["Post"]);
    expect(await posts(owner, environment._id, "DRAFT")).toEqual(["Draft", "Hello"]);
    expect(await posts(owner, environment._id, "PUBLISHED")).toEqual(["Hello"]);

    // Without sample content, only the schema and settings.
    const empty = await owner.mutation(api.projects.create, {
      name: "Schema only",
      slug: "schema-only",
      template: { id, sampleContent: false },
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const [schemaOnly] = await owner.query(api.environments.listByProject, { projectId: empty });
    expect(await posts(owner, schemaOnly?._id as Id<"environments">, "DRAFT")).toEqual([]);

    await owner.mutation(api.savedTemplates.remove, { id });
    expect(await owner.query(api.savedTemplates.list, {})).toEqual([]);
    expect(
      await errorCode(
        owner.mutation(api.projects.create, {
          name: "Gone",
          slug: "gone",
          template: { id, sampleContent: false },
        }),
      ),
    ).toBe("NOT_FOUND");
  });

  it("is for instance owners and admins", async () => {
    const { editor, environmentId } = await demo();
    expect(
      await errorCode(
        editor.mutation(api.savedTemplates.save, {
          environmentId,
          name: "Mine",
          includeContent: false,
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(await editor.query(api.savedTemplates.list, {})).toEqual([]);
  });
});
