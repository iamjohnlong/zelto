import { describe, expect, it, vi } from "vitest";
import { type Backend, changeSchema, newBackend, postModel, setupProject } from "../test/setup";
import { api } from "./_generated/api";

async function setupApi(t: Backend, permissions: string[], stages = ["DRAFT", "PUBLISHED"]) {
  const project = await setupProject(t);
  const { owner, environmentId } = project;
  await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
  const { token } = await owner.mutation(api.apiTokens.create, {
    environmentId,
    name: "Importer",
    permissions,
    stages,
  });
  const request = async (query: string, variables?: Record<string, unknown>, method = "POST") => {
    const response = await t.fetch(
      method === "GET" ? `/graphql?query=${encodeURIComponent(query)}` : "/graphql",
      {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        ...(method === "GET" ? {} : { body: JSON.stringify({ query, variables }) }),
      },
    );
    return { status: response.status, body: await response.json() };
  };
  return { ...project, request };
}

const WRITE = [
  "content:read",
  "content:create",
  "content:update",
  "content:delete",
  "content:publish",
];

describe("GraphQL mutations", () => {
  it("create, update, publish, unpublish and delete entries as the token", async () => {
    const t = newBackend();
    const { request, owner, projectId } = await setupApi(t, WRITE);

    const created = await request(
      `mutation { createPost(data: { title: "Hello", rating: 3 }) { id title slug stage documentInStages } }`,
    );
    expect(created.body.errors).toBeUndefined();
    const { id } = created.body.data.createPost;
    expect(created.body.data.createPost).toMatchObject({
      title: "Hello",
      slug: "hello",
      stage: "DRAFT",
      documentInStages: ["DRAFT"],
    });

    const updated = await request(
      `mutation ($id: ID) { updatePost(where: { id: $id }, data: { rating: 4, body: null }) { rating } }`,
      { id },
    );
    expect(updated.body.data.updatePost).toEqual({ rating: 4 });

    const published = await request(
      `mutation { publishPost(where: { slug: "hello" }) { stage title documentInStages } }`,
    );
    expect(published.body.data.publishPost).toEqual({
      stage: "PUBLISHED",
      title: "Hello",
      documentInStages: ["DRAFT", "PUBLISHED"],
    });

    const unpublished = await request(
      `mutation { unpublishPost(where: { slug: "hello" }) { documentInStages } }`,
    );
    expect(unpublished.body.data.unpublishPost).toEqual({ documentInStages: ["DRAFT"] });

    const deleted = await request(
      `mutation ($id: ID) { deletePost(where: { id: $id }) { title } }`,
      { id },
    );
    expect(deleted.body.data.deletePost).toEqual({ title: "Hello" });
    expect(await request(`{ post(where: { id: "${id}" }, stage: DRAFT) { id } }`)).toMatchObject({
      body: { data: { post: null } },
    });

    // Writes are recorded as the token's.
    const log = await t.run((ctx) =>
      ctx.db
        .query("auditLog")
        .withIndex("by_project", (q) => q.eq("projectId", projectId))
        .collect(),
    );
    expect(
      log
        .filter((row) => row.action.startsWith("entry."))
        .every((row) => row.actorId.startsWith("token:")),
    ).toBe(true);
    expect(owner).toBeDefined();
  });

  it("report validation errors with their code and details, and upsert by a unique field", async () => {
    const t = newBackend();
    const { request } = await setupApi(t, WRITE);
    const invalid = await request(
      `mutation { createPost(data: { title: "x", publishedOn: "June" }) { id } }`,
    );
    expect(invalid.body.errors[0].message).toBe("Date must be a YYYY-MM-DD string");

    const missing = await request(`mutation { createPost(data: { rating: 1 }) { id } }`);
    expect(missing.body.data.createPost).toMatchObject({ id: expect.any(String) });
    const unpublishable = await request(
      `mutation { publishPost(where: { id: "${missing.body.data.createPost.id}" }) { id } }`,
    );
    expect(unpublishable.body.errors[0]).toMatchObject({
      extensions: {
        code: "VALIDATION_FAILED",
        details: { errors: [{ path: "title", code: "required" }] },
      },
    });

    const upsert = (title: string) =>
      request(
        `mutation ($title: String) { upsertPost(where: { id: "missing" }, upsert: { create: { title: $title }, update: { title: $title } }) { title } }`,
        { title },
      );
    expect((await upsert("Made")).body.data.upsertPost).toEqual({ title: "Made" });
  });

  it("run batch mutations entry by entry, reporting failures", async () => {
    vi.useFakeTimers();
    const t = newBackend();
    const { request } = await setupApi(t, WRITE);
    for (const title of ["One", "Two"]) {
      await request(`mutation ($title: String) { createPost(data: { title: $title }) { id } }`, {
        title,
      });
    }
    await request(`mutation { createPost(data: { rating: 1 }) { id } }`);
    const result = await request(`mutation { publishManyPosts { count failed { code message } } }`);
    expect(result.body.data.publishManyPosts).toMatchObject({
      count: 2,
      failed: [{ code: "VALIDATION_FAILED" }],
    });
    const published = await request(`{ posts(orderBy: title_ASC) { title } }`);
    expect(published.body.data.posts).toEqual([{ title: "One" }, { title: "Two" }]);

    const removed = await request(
      `mutation { deleteManyPosts(where: { title: "One" }) { count } }`,
    );
    expect(removed.body.data.deleteManyPosts).toEqual({ count: 1 });
    vi.useRealTimers();
  });

  it("need write permissions, POST, and access to the stage they return", async () => {
    const t = newBackend();
    const reader = await setupApi(t, ["content:read"]);
    const denied = await reader.request(`mutation { createPost(data: { title: "x" }) { id } }`);
    expect(denied.body.errors[0]).toMatchObject({ extensions: { code: "FORBIDDEN" } });

    const viaGet = await reader.request(
      `mutation { createPost(data: { title: "x" }) { id } }`,
      undefined,
      "GET",
    );
    expect(viaGet.status).toBe(400);

    const t2 = newBackend();
    const blind = await setupApi(
      t2,
      WRITE.filter((permission) => permission !== "content:publish"),
      ["PUBLISHED"],
    );
    const noDraft = await blind.request(`mutation { createPost(data: { title: "x" }) { id } }`);
    expect(noDraft.body.errors[0].message).toMatch(/DRAFT/);
    const posts = await t2.run((ctx) => ctx.db.query("entries").collect());
    expect(posts).toEqual([]);
  });

  it("find and publish drafts only for a token that reads them", async () => {
    const t = newBackend();
    const { request, owner, environmentId } = await setupApi(t, WRITE);
    const entryId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title: "Hello", slug: "hello" },
    });
    const reads = (stages: string[]) =>
      t.run(async (ctx) => {
        const token = await ctx.db.query("apiTokens").first();
        if (token) await ctx.db.patch(token._id, { stages });
      });
    const at = new Date(Date.now() + 60_000).toISOString();
    const mutations = [
      `publishPost(where: { slug: "hello" }) { id }`,
      `schedulePublishPost(where: { slug: "hello" }, at: "${at}") { id }`,
      `upsertPost(where: { slug: "hello" }, upsert: { create: { title: "A" }, update: {} }) { id }`,
    ];
    await reads(["PUBLISHED"]);
    for (const mutation of mutations) {
      const { errors } = (await request(`mutation { ${mutation} }`)).body;
      expect(errors[0].message).toBe("This token can't read the DRAFT stage");
    }
    const read = () => owner.query(api.entries.get, { entryId, stage: "PUBLISHED", locale: "en" });
    expect(await read()).toBeNull();
    await reads(["DRAFT", "PUBLISHED"]);
    for (const mutation of mutations) {
      expect((await request(`mutation { ${mutation} }`)).body.errors).toBeUndefined();
    }
    expect(await read()).not.toBeNull();
  });
});
