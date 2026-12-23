import { describe, expect, it } from "vitest";
import {
  addMember,
  addRoleMember,
  type Backend,
  changeSchema,
  errorCode,
  field,
  newBackend,
  postModel,
  setupProject,
} from "../test/setup";
import { api } from "./_generated/api";

const authorModel = {
  id: "mdl_author",
  apiId: "Author",
  pluralApiId: "Authors",
  displayName: "Author",
  kind: "model" as const,
  fields: [field({ id: "fld_name", apiId: "name", type: "string" })],
};

/** Posts referencing authors, one of each published, and a helper for tokenless requests. */
async function setupPublic(t: Backend) {
  const project = await setupProject(t);
  const { owner, environmentId } = project;
  await changeSchema(owner, environmentId, [
    { op: "createModel", model: authorModel },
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
  const authorId = await owner.mutation(api.entries.create, {
    environmentId,
    modelApiId: "Author",
    data: { name: "Ada" },
  });
  await owner.mutation(api.entries.publish, { entryId: authorId });
  const postId = await owner.mutation(api.entries.create, {
    environmentId,
    modelApiId: "Post",
    data: { title: "Launch", author: authorId },
  });
  await owner.mutation(api.entries.publish, { entryId: postId });
  await owner.mutation(api.entries.create, {
    environmentId,
    modelApiId: "Post",
    data: { title: "Unreleased" },
  });

  const graphql = async (query: string, path = "/graphql?project=demo") => {
    const response = await t.fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query }),
    });
    return { status: response.status, body: await response.json() };
  };
  const rest = async (path: string, method = "GET") => {
    const response = await t.fetch(`/rest/v1/${path}`, { method });
    return { status: response.status, body: await response.json() };
  };
  const setAccess = (models: { modelId: string; stages: string[] }[]) =>
    owner.mutation(api.publicAccess.update, { environmentId, models });
  return { ...project, authorId, graphql, rest, setAccess };
}

describe("public Content API access", () => {
  it("refuses requests without a token while nothing is public", async () => {
    const t = newBackend();
    const { graphql, rest } = await setupPublic(t);
    expect((await graphql("{ posts { title } }")).status).toBe(401);
    expect((await graphql("{ posts { title } }", "/graphql")).status).toBe(401);
    expect((await rest("posts?project=demo")).status).toBe(401);
  });

  it("reads public models in their stages over GraphQL, and nothing else", async () => {
    const t = newBackend();
    const { graphql, setAccess } = await setupPublic(t);
    await setAccess([{ modelId: postModel.id, stages: ["PUBLISHED"] }]);

    const posts = await graphql("{ posts { title } }");
    expect(posts).toEqual({ status: 200, body: { data: { posts: [{ title: "Launch" }] } } });
    // The environment can be named too, as a parameter or a header.
    expect(
      (await graphql("{ posts { title } }", "/graphql?project=demo&environment=main")).status,
    ).toBe(200);
    const byHeader = await t.fetch("/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Zelto-Project": "demo" },
      body: JSON.stringify({ query: "{ posts { title } }" }),
    });
    expect(byHeader.status).toBe(200);

    // Authors aren't public: no query, and the reference to them isn't in the schema either.
    const authors = await graphql("{ authors { name } }");
    expect(authors.status).toBe(400);
    expect(authors.body.errors[0].message).toMatch(/authors/);
    expect((await graphql("{ posts { author { name } } }")).status).toBe(400);
    expect((await graphql("{ assets { id } }")).status).toBe(400);

    const drafts = await graphql("{ posts(stage: DRAFT) { title } }");
    expect(drafts.body.errors[0]).toMatchObject({
      message: "Post isn't public in the DRAFT stage",
      extensions: { code: "FORBIDDEN" },
    });

    const mutation = await graphql('mutation { createPost(data: { title: "Spam" }) { id } }');
    expect(mutation.status).toBe(401);
    expect(mutation.body.errors[0].extensions.code).toBe("UNAUTHENTICATED");
  });

  it("finds an entry by its id only among its own model's entries", async () => {
    const t = newBackend();
    const { authorId, graphql, rest, setAccess } = await setupPublic(t);
    await setAccess([{ modelId: postModel.id, stages: ["PUBLISHED"] }]);
    const [post] = (await rest("posts?project=demo")).body.data;
    expect((await rest(`posts/${post.id}?project=demo`)).status).toBe(200);
    expect((await rest(`posts/${authorId}?project=demo`)).status).toBe(404);

    const byId = async (id: string) =>
      (
        await graphql(
          `{ post(where: { id: "${id}" }) { title } posts(where: { id_in: ["${id}"] }) { title } }`,
        )
      ).body.data;
    expect(await byId(post.id)).toEqual({
      post: { title: "Launch" },
      posts: [{ title: "Launch" }],
    });
    expect(await byId(authorId)).toEqual({ post: null, posts: [] });
  });

  it("reads the DRAFT stage only when it is public", async () => {
    const t = newBackend();
    const { graphql, rest, setAccess } = await setupPublic(t);
    await setAccess([{ modelId: postModel.id, stages: ["DRAFT", "PUBLISHED"] }]);
    const drafts = await graphql("{ posts(stage: DRAFT, orderBy: title_ASC) { title } }");
    expect(drafts.body).toEqual({
      data: { posts: [{ title: "Launch" }, { title: "Unreleased" }] },
    });
    expect((await rest("posts?project=demo&stage=DRAFT")).body.data).toHaveLength(2);
  });

  it("serves the same rules over REST and in its OpenAPI document", async () => {
    const t = newBackend();
    const { rest, setAccess, authorId } = await setupPublic(t);
    await setAccess([{ modelId: postModel.id, stages: ["PUBLISHED"] }]);

    const posts = await rest("posts?project=demo&populate=1");
    expect(posts.status).toBe(200);
    expect(posts.body.data).toHaveLength(1);
    // The author isn't public, so populate leaves its id.
    expect(posts.body.data[0].fields.author).toBe(authorId);

    expect((await rest("authors?project=demo")).status).toBe(404);
    const drafts = await rest("posts?project=demo&stage=DRAFT");
    expect(drafts).toMatchObject({ status: 403, body: { error: { code: "FORBIDDEN" } } });
    expect((await rest("posts?project=demo", "POST")).status).toBe(401);

    const openapi = await rest("openapi.json?project=demo");
    expect(openapi.status).toBe(200);
    expect(Object.keys(openapi.body.paths)).toEqual(["/posts", "/posts/{id}"]);
    expect(Object.keys(openapi.body.paths["/posts"])).toEqual(["get"]);
    expect(openapi.body.security).toEqual([]);
  });

  it("isn't changed by someone who can't read content themselves", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupPublic(t);
    const manager = await addRoleMember(t, owner, projectId, "manager", {
      permissions: ["content:read", "settings:write"],
    });
    const models = [{ modelId: postModel.id, stages: ["PUBLISHED"] }];
    const change = () => manager.mutation(api.publicAccess.update, { environmentId, models });
    const setPermissions = (permissions: string[]) =>
      t.run(async (ctx) => {
        const member = await ctx.db
          .query("projectMembers")
          .withIndex("by_project_user", (q) =>
            q.eq("projectId", projectId).eq("userId", manager.userId),
          )
          .unique();
        if (member) await ctx.db.patch(member.roleId, { permissions });
      });
    await setPermissions(["settings:write"]);
    expect(await errorCode(change())).toBe("FORBIDDEN");
    await setPermissions(["content:read", "settings:write"]);
    await change();
  });

  it("is changed only with settings:write, seen with settings:read, and audited", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId, setAccess, graphql } = await setupPublic(t);
    const editor = await addMember(t, projectId, "eddie", "editor");
    const viewer = await addMember(t, projectId, "vera", "viewer");
    const models = [{ modelId: postModel.id, stages: ["PUBLISHED"] }];

    expect(
      await errorCode(editor.mutation(api.publicAccess.update, { environmentId, models })),
    ).toBe("FORBIDDEN");
    expect(await errorCode(viewer.query(api.publicAccess.get, { environmentId }))).toBe(
      "FORBIDDEN",
    );
    expect(await errorCode(setAccess([{ modelId: "mdl_missing", stages: ["PUBLISHED"] }]))).toBe(
      "VALIDATION_FAILED",
    );
    expect(await errorCode(setAccess([{ modelId: postModel.id, stages: ["QA"] }]))).toBe(
      "VALIDATION_FAILED",
    );

    await setAccess(models);
    expect((await editor.query(api.publicAccess.get, { environmentId })).models).toEqual(models);
    const [entry] = (
      await owner.query(api.audit.list, {
        projectId,
        action: "publicAccess.update",
        paginationOpts: { numItems: 10, cursor: null },
      })
    ).page;
    expect(entry?.details).toEqual({
      before: [],
      after: [{ model: "Post", stages: ["PUBLISHED"] }],
    });

    // Turning everything off makes tokenless requests unauthenticated again.
    await setAccess([]);
    expect((await owner.query(api.publicAccess.get, { environmentId })).models).toEqual([]);
    expect((await graphql("{ posts { title } }")).status).toBe(401);
  });
});
