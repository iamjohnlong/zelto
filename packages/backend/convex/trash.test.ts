import { newId } from "@zelto/core";
import { ConvexError } from "convex/values";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addMember,
  addRoleMember,
  type Backend,
  changeSchema,
  errorCode,
  field,
  newBackend,
  postModel,
  type SessionClient,
  setupProject,
} from "../test/setup";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";

/** Posts that reference authors, and a token that reads drafts and published content. */
async function setup(t: Backend) {
  const project = await setupProject(t);
  const { owner, environmentId } = project;
  await changeSchema(owner, environmentId, [
    {
      op: "createModel",
      model: {
        id: "mdl_author",
        apiId: "Author",
        pluralApiId: "Authors",
        displayName: "Author",
        kind: "model",
        titleFieldId: "fld_name",
        fields: [field({ id: "fld_name", apiId: "name", type: "string", searchable: true })],
      },
    },
    { op: "createModel", model: postModel },
    {
      op: "addField",
      modelId: postModel.id,
      field: field({
        id: "fld_author",
        apiId: "author",
        type: "reference",
        config: { allowedModelIds: ["mdl_author"] },
      }),
    },
  ]);
  const { token } = await owner.mutation(api.apiTokens.create, {
    environmentId,
    name: "Site",
    permissions: ["content:read"],
    stages: ["DRAFT", "PUBLISHED"],
  });
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const graphql = async (query: string) => {
    const response = await t.fetch("/graphql", {
      method: "POST",
      headers,
      body: JSON.stringify({ query }),
    });
    return await response.json();
  };
  const rest = async (path: string) => {
    const response = await t.fetch(`/rest/v1/${path}`, { headers });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const create = async (modelApiId: string, data: Record<string, unknown>, publish = true) => {
    const entryId = await owner.mutation(api.entries.create, { environmentId, modelApiId, data });
    if (publish) await owner.mutation(api.entries.publish, { entryId });
    return entryId;
  };
  const list = async (modelApiId: string, stage: string) =>
    (
      await owner.query(api.entries.list, {
        environmentId,
        modelApiId,
        stage,
        locale: "en",
        paginationOpts: { numItems: 10, cursor: null },
      })
    ).page.map((view) => view.id);
  return { ...project, graphql, rest, create, list };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("trash", () => {
  it("hides a deleted entry from every read, and restores it under the same id", async () => {
    const t = newBackend();
    const { owner, environmentId, graphql, rest, create, list } = await setup(t);
    const ada = await create("Author", { name: "Ada" });
    await create("Post", { title: "Hello", author: ada });

    await owner.mutation(api.entries.remove, { entryId: ada });
    expect(await list("Author", "PUBLISHED")).toEqual([]);
    expect(await list("Author", "DRAFT")).toEqual([]);
    expect(
      await owner.query(api.entries.search, {
        environmentId,
        modelApiId: "Author",
        stage: "DRAFT",
        locale: "en",
        text: "Ada",
      }),
    ).toEqual([]);
    expect(
      await owner.query(api.entries.get, { entryId: ada, stage: "DRAFT", locale: "en" }),
    ).toBeNull();
    expect(await graphql("{ authors { name } }")).toEqual({ data: { authors: [] } });
    expect(await graphql("{ posts { title author { name } } }")).toEqual({
      data: { posts: [{ title: "Hello", author: null }] },
    });
    expect((await rest("authors")).body.data).toEqual([]);
    expect((await rest(`authors/${ada}`)).status).toBe(404);
    // Nothing writes to it, and nothing new can reference it.
    expect(
      await errorCode(
        owner.mutation(api.entries.update, { entryId: ada, locale: "en", data: { name: "X" } }),
      ),
    ).toBe("NOT_FOUND");
    expect(
      await errorCode(
        owner.mutation(api.entries.create, {
          environmentId,
          modelApiId: "Post",
          data: { title: "Other", author: ada },
        }),
      ),
    ).toBe("VALIDATION_FAILED");

    const trash = await owner.query(api.trash.list, { environmentId });
    expect(trash.retentionDays).toBe(30);
    expect(trash.items).toMatchObject([
      {
        entryId: ada,
        modelApiId: "Author",
        title: "Ada",
        stages: ["PUBLISHED"],
        deletedBy: "owner",
      },
    ]);

    const restored = await owner.mutation(api.trash.restore, { entryId: ada, published: true });
    expect(restored).toEqual({ conflicts: [], droppedLocales: [], stages: ["DRAFT", "PUBLISHED"] });
    expect(await list("Author", "PUBLISHED")).toEqual([ada]);
    expect(await graphql("{ posts { title author { name } } }")).toEqual({
      data: { posts: [{ title: "Hello", author: { name: "Ada" } }] },
    });
    expect((await rest(`authors/${ada}`)).body.data.fields).toEqual({ name: "Ada" });
    expect((await owner.query(api.trash.list, { environmentId })).items).toEqual([]);
    // Versions stayed, and publishing goes on from the old revision.
    expect(await owner.query(api.entries.versions, { entryId: ada })).toHaveLength(2);
    await owner.mutation(api.entries.update, {
      entryId: ada,
      locale: "en",
      data: { name: "Ada L" },
    });
    expect(await owner.mutation(api.entries.publish, { entryId: ada })).toEqual({ revision: 2 });
  });

  it("frees unique values, and restores as draft only when one was taken meanwhile", async () => {
    const t = newBackend();
    const { owner, create, list } = await setup(t);
    const first = await create("Post", { title: "Hello" });
    await owner.mutation(api.entries.remove, { entryId: first });
    // The trashed entry's slug no longer blocks publishing.
    const second = await create("Post", { title: "Hello" });
    expect(await list("Post", "PUBLISHED")).toEqual([second]);

    expect(
      await errorCode(owner.mutation(api.trash.restore, { entryId: first, published: true })),
    ).toBe("UNIQUE_VIOLATION");
    expect(await owner.mutation(api.trash.restore, { entryId: first, published: false })).toEqual({
      conflicts: [{ field: "slug", value: "hello" }],
      droppedLocales: [],
      stages: ["DRAFT"],
    });
    expect(await list("Post", "DRAFT")).toContain(first);
    expect(await list("Post", "PUBLISHED")).toEqual([second]);
  });

  it("purges entries past the restore window, and deletes forever on request", async () => {
    vi.useFakeTimers();
    const t = newBackend();
    const { owner, projectId, environmentId, create } = await setup(t);
    const old = await create("Author", { name: "Old" });
    const recent = await create("Author", { name: "Recent" }, false);
    await owner.mutation(api.entries.remove, { entryId: old });
    vi.advanceTimersByTime(20 * 24 * 60 * 60 * 1000);
    await owner.mutation(api.entries.remove, { entryId: recent });

    vi.advanceTimersByTime(9 * 24 * 60 * 60 * 1000);
    await t.mutation(internal.trash.purgeExpired, {});
    expect((await owner.query(api.trash.list, { environmentId })).items).toHaveLength(2);

    vi.advanceTimersByTime(2 * 24 * 60 * 60 * 1000);
    await t.mutation(internal.trash.purgeExpired, {});
    const left = await owner.query(api.trash.list, { environmentId });
    expect(left.items.map((item) => item.entryId)).toEqual([recent]);
    const gone = await t.run(async (ctx) => ({
      entry: await ctx.db.get(old),
      versions: await ctx.db
        .query("entryVersions")
        .withIndex("by_entry_revision", (q) => q.eq("entryId", old))
        .collect(),
      documents: await ctx.db
        .query("trashedDocuments")
        .withIndex("by_entry", (q) => q.eq("entryId", old))
        .collect(),
    }));
    expect(gone).toEqual({ entry: null, versions: [], documents: [] });

    const viewer = await addMember(t, projectId, "viewer", "viewer");
    expect(await errorCode(viewer.mutation(api.trash.purge, { entryId: recent }))).toBe(
      "FORBIDDEN",
    );
    expect(
      await errorCode(viewer.mutation(api.trash.restore, { entryId: recent, published: false })),
    ).toBe("FORBIDDEN");
    await owner.mutation(api.trash.purge, { entryId: recent });
    expect((await owner.query(api.trash.list, { environmentId })).items).toEqual([]);
    expect(
      await errorCode(owner.mutation(api.trash.restore, { entryId: recent, published: false })),
    ).toBe("NOT_FOUND");
  });

  it("is what bulk delete does too", async () => {
    const t = newBackend();
    const { owner, environmentId, create } = await setup(t);
    const ada = await create("Author", { name: "Ada" });
    await owner.mutation(api.entries.bulk, { entryIds: [ada], action: { type: "delete" } });
    expect((await owner.query(api.trash.list, { environmentId })).items).toHaveLength(1);
  });

  it("lists, restores and purges only what a role's rules cover", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId, create } = await setup(t);
    const post = await create("Post", { title: "Visible" }, false);
    const author = await create("Author", { name: "Ada" }, false);
    const other = await create("Author", { name: "Bob" }, false);
    const member = await addRoleMember(t, owner, projectId, "author-desk", {
      permissions: ["content:read", "content:delete"],
      contentRules: [{ actions: ["read", "delete"], modelIds: ["mdl_author"] }],
    });
    for (const entryId of [author, other, post]) {
      await owner.mutation(api.entries.remove, { entryId });
    }

    const listed = await member.query(api.trash.list, { environmentId });
    expect(listed.items.map((item) => item.title)).toEqual(["Bob", "Ada"]);
    expect((await owner.query(api.trash.list, { environmentId })).items).toHaveLength(3);

    const restore = (entryId: Id<"entries">) =>
      member.mutation(api.trash.restore, { entryId, published: false });
    expect(await errorCode(restore(post))).toBe("FORBIDDEN");
    expect(await errorCode(member.mutation(api.trash.purge, { entryId: post }))).toBe("FORBIDDEN");
    await restore(author);
    await member.mutation(api.trash.purge, { entryId: other });
    expect(
      (await owner.query(api.trash.list, { environmentId })).items.map((item) => item.entryId),
    ).toEqual([post]);
  });

  it("judges conditions on the content an entry was deleted with", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId, create } = await setup(t);
    const low = await create("Post", { title: "Low", rating: 1, body: "x" }, false);
    const high = await create("Post", { title: "High", rating: 5 }, false);
    const member = await addRoleMember(t, owner, projectId, "not-five", {
      permissions: ["content:read", "content:delete"],
      contentRules: [
        {
          actions: ["read", "delete"],
          modelIds: [postModel.id],
          where: [{ fieldId: "fld_rating", op: "not", value: 5 }],
        },
      ],
    });
    for (const entryId of [low, high]) await owner.mutation(api.entries.remove, { entryId });
    const titles = async () =>
      (await member.query(api.trash.list, { environmentId })).items.map((item) => item.title);
    expect(await titles()).toEqual(["Low"]);
    expect(await errorCode(member.mutation(api.trash.purge, { entryId: high }))).toBe("FORBIDDEN");

    // Without the field its condition can't be checked, so the rule covers neither.
    await changeSchema(
      owner,
      environmentId,
      [{ op: "deleteField", modelId: postModel.id, fieldId: "fld_rating" }],
      true,
    );
    expect(await titles()).toEqual([]);
    const noBody = await addRoleMember(t, owner, projectId, "no-body", {
      permissions: ["content:read"],
      fieldAccess: [{ modelId: postModel.id, fieldId: "fld_body", access: "hidden" }],
    });
    const seen = await noBody.query(api.trash.list, { environmentId });
    expect(seen.items.map((item) => item.title)).toEqual(["High", "Low"]);
    expect(await errorCode(member.mutation(api.trash.purge, { entryId: low }))).toBe("FORBIDDEN");
    expect((await owner.query(api.trash.list, { environmentId })).items).toHaveLength(2);
  });

  it("shows a title only in a locale and field the role can read", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId, create } = await setup(t);
    await owner.mutation(api.environments.updateLocales, {
      environmentId,
      defaultLocale: "en",
      locales: [
        { code: "en", displayName: "English", fallbacks: [] },
        { code: "de", displayName: "German", fallbacks: [] },
      ],
    });
    const both = await create("Post", { title: "Hello" }, false);
    await owner.mutation(api.entries.update, {
      entryId: both,
      locale: "de",
      data: { title: "Hallo" },
    });
    const english = await create("Post", { title: "English only" }, false);
    for (const entryId of [both, english]) await owner.mutation(api.entries.remove, { entryId });

    const german = await addRoleMember(t, owner, projectId, "german", {
      permissions: ["content:read"],
      contentRules: [{ actions: ["read"], locales: ["de"] }],
    });
    const untitled = await addRoleMember(t, owner, projectId, "untitled", {
      permissions: ["content:read"],
      fieldAccess: [{ modelId: postModel.id, fieldId: "fld_title", access: "hidden" }],
    });
    const titles = async (client: SessionClient) =>
      (await client.query(api.trash.list, { environmentId })).items.map((item) => item.title);
    expect(await titles(german)).toEqual(["Hallo"]);
    expect(await titles(untitled)).toEqual([null, null]);
    expect(await titles(owner)).toEqual(["English only", "Hello"]);
  });

  it("publishes a restored entry again only for those who may publish it", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId, create, list } = await setup(t);
    const permissions = ["content:read", "content:delete"];
    const deleter = await addRoleMember(t, owner, projectId, "deleter", { permissions });
    const publishing = [...permissions, "content:publish"];
    const staging = await addRoleMember(t, owner, projectId, "staging", {
      permissions: publishing,
      publishStages: ["STAGING"],
    });
    const authors = await addRoleMember(t, owner, projectId, "authors", {
      permissions: publishing,
      contentRules: [{ actions: ["publish"], modelIds: ["mdl_author"] }],
    });
    const publisher = await addRoleMember(t, owner, projectId, "publisher", {
      permissions: publishing,
    });
    const entryId = await create("Post", { title: "Live" });
    const unpublished = await create("Post", { title: "Never live" }, false);
    await owner.mutation(api.entries.remove, { entryId });
    await owner.mutation(api.entries.remove, { entryId: unpublished });
    const restore = (client: SessionClient, published: boolean) =>
      client.mutation(api.trash.restore, { entryId, published });

    for (const client of [deleter, staging, authors]) {
      expect(await errorCode(restore(client, true))).toBe("FORBIDDEN");
    }
    // Nothing to publish: deleting is enough, with or without `published`.
    await deleter.mutation(api.trash.restore, { entryId: unpublished, published: true });
    expect((await restore(deleter, false)).stages).toEqual(["DRAFT"]);
    expect(await list("Post", "PUBLISHED")).toEqual([]);

    await owner.mutation(api.entries.publish, { entryId });
    await owner.mutation(api.entries.remove, { entryId });
    const freeze = (actions: ("edit" | "publish")[]) =>
      owner.mutation(api.freezes.create, {
        environmentId,
        name: "Launch",
        actions,
        modelIds: [],
        stages: [],
        exemptRoleKeys: [],
      });
    const publishFreeze = await freeze(["publish"]);
    expect(await errorCode(restore(publisher, true))).toBe("CONTENT_FROZEN");
    await owner.mutation(api.freezes.remove, { freezeId: publishFreeze });
    const editFreeze = await freeze(["edit"]);
    expect(await errorCode(restore(publisher, false))).toBe("CONTENT_FROZEN");
    await owner.mutation(api.freezes.remove, { freezeId: editFreeze });
    expect((await restore(publisher, true)).stages).toEqual(["DRAFT", "PUBLISHED"]);
    expect(await list("Post", "PUBLISHED")).toEqual([entryId]);
  });

  it("publishes a restored entry again only from a workflow step that publishes", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId, create, list } = await setup(t);
    const editor = await addMember(t, projectId, "editor", "editor");
    const chief = await addMember(t, projectId, "chief", "admin");
    const steps = { draft: newId("wfs"), approved: newId("wfs") };
    const shared = { color: "#64748b", roleKeys: [], tokenIds: [], editable: true };
    const publishIn = async (title: string, stepId: string) => {
      const entryId = await create("Post", { title });
      await t.run((ctx) => ctx.db.patch(entryId, { workflowStepId: stepId }));
      return entryId;
    };
    const drafted = await publishIn("Drafted", steps.draft);
    const approved = await publishIn("Approved", steps.approved);
    await owner.mutation(api.workflows.create, {
      environmentId,
      name: "Editorial",
      modelIds: [postModel.id],
      overrideRoleKeys: ["admin"],
      steps: [
        { ...shared, id: steps.draft, apiId: "DRAFT", name: "Draft", publishStages: [] },
        {
          ...shared,
          id: steps.approved,
          apiId: "APPROVED",
          name: "Approved",
          publishStages: ["PUBLISHED"],
        },
      ],
    });
    const remove = (entryId: Id<"entries">) => owner.mutation(api.entries.remove, { entryId });
    const restore = (client: SessionClient, entryId: Id<"entries">, published: boolean) =>
      client.mutation(api.trash.restore, { entryId, published });
    await remove(drafted);
    await remove(approved);

    expect(await errorCode(restore(editor, drafted, true))).toBe("WORKFLOW_REQUIRED");
    expect((await restore(editor, approved, true)).stages).toEqual(["DRAFT", "PUBLISHED"]);
    expect((await restore(chief, drafted, true)).stages).toEqual(["DRAFT", "PUBLISHED"]);
    expect((await list("Post", "PUBLISHED")).sort()).toEqual([drafted, approved].sort());

    await remove(drafted);
    expect((await restore(editor, drafted, false)).stages).toEqual(["DRAFT"]);
  });

  it("says when a limited role's list ends before the trash does", async () => {
    const t = newBackend({ limits: true });
    const { owner, projectId, environmentId, create } = await setup(t);
    const member = await addRoleMember(t, owner, projectId, "authors", {
      permissions: ["content:read"],
      contentRules: [{ actions: ["read"], modelIds: ["mdl_author"] }],
    });
    const list = (client: SessionClient) => client.query(api.trash.list, { environmentId });
    const author = await create("Author", { name: "Ada" }, false);
    await owner.mutation(api.entries.remove, { entryId: author });
    expect(await list(member)).toMatchObject({ partial: false, items: [{ title: "Ada" }] });

    // Posts deleted after it, each with a draft in one locale.
    await t.run(async (ctx) => {
      const base = { projectId, environmentId, modelId: postModel.id };
      const deletedAt = Date.now() + 1000;
      for (let index = 0; index < 2100; index++) {
        const entryId = await ctx.db.insert("entries", {
          ...base,
          createdBy: owner.userId,
          updatedBy: owner.userId,
          updatedAt: 1,
          revision: 0,
          deletedAt,
          deletedBy: owner.userId,
        });
        await ctx.db.insert("trash", {
          ...base,
          entryId,
          title: "Post",
          stages: [],
          deletedAt,
          deletedBy: owner.userId,
        });
        const doc = { entryId, stage: "DRAFT", updatedAt: 1, updatedBy: owner.userId };
        await ctx.db.insert("trashedDocuments", { ...doc, locale: "*", data: {} });
        await ctx.db.insert("trashedDocuments", { ...doc, locale: "en", data: {} });
      }
    });
    expect(await list(member)).toMatchObject({ partial: true, items: [] });
    const all = await list(owner);
    expect(all.partial).toBe(true);
    expect(all.items).toHaveLength(200);
  });

  it("names a taken unique value only to those who can see it", async () => {
    const t = newBackend();
    const { owner, projectId, create } = await setup(t);
    const permissions = ["content:read", "content:delete", "content:publish"];
    const noSlugs = await addRoleMember(t, owner, projectId, "no-slugs", {
      permissions,
      fieldAccess: [{ modelId: postModel.id, fieldId: "fld_slug", access: "hidden" }],
    });
    const plain = await addRoleMember(t, owner, projectId, "plain", { permissions });
    const entryId = await create("Post", { title: "Hello" });
    await owner.mutation(api.entries.remove, { entryId });
    await create("Post", { title: "Hello" });
    const refusal = async (client: SessionClient) => {
      const error = await client
        .mutation(api.trash.restore, { entryId, published: true })
        .catch((caught: unknown) => caught);
      return error instanceof ConvexError ? error.data : error;
    };
    expect(await refusal(plain)).toMatchObject({
      code: "UNIQUE_VIOLATION",
      details: { field: "slug", value: "hello" },
    });
    expect(await refusal(noSlugs)).toEqual({
      code: "UNIQUE_VIOLATION",
      message: "Another entry already uses one of this entry's unique values",
    });
    const restored = await noSlugs.mutation(api.trash.restore, { entryId, published: false });
    expect(restored.conflicts).toEqual([]);
  });
});
