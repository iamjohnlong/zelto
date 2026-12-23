import { describe, expect, it } from "vitest";
import {
  type Backend,
  changeSchema,
  field,
  newBackend,
  postModel,
  setupProject,
} from "../test/setup";
import { api } from "./_generated/api";

async function setupApi(t: Backend, stages: string[] = ["PUBLISHED"]) {
  const project = await setupProject(t);
  const { owner, environmentId } = project;
  await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
  await owner.mutation(api.environments.updateLocales, {
    environmentId,
    defaultLocale: "en",
    locales: [
      { code: "en", displayName: "English", fallbacks: [] },
      { code: "de", displayName: "German", fallbacks: ["en"] },
    ],
  });
  const post = async (data: Record<string, unknown>, publish: boolean) => {
    const entryId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data,
    });
    if (publish) await owner.mutation(api.entries.publish, { entryId });
    return entryId;
  };
  const { token, tokenId } = await owner.mutation(api.apiTokens.create, {
    environmentId,
    name: "Website",
    permissions: ["content:read"],
    stages,
  });
  const request = async (query: string, variables?: Record<string, unknown>, bearer = token) => {
    const response = await t.fetch("/graphql", {
      method: "POST",
      headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    return { status: response.status, body: await response.json() };
  };
  return { ...project, post, request, token, tokenId };
}

describe("GraphQL Content API", () => {
  it("lists published entries with filters, ordering and paging", async () => {
    const t = newBackend();
    const { post, request } = await setupApi(t);
    await post({ title: "Beta", rating: 2 }, true);
    await post({ title: "Alpha", rating: 5 }, true);
    await post({ title: "Gamma", rating: 9 }, false);

    const ordered = await request("{ posts(orderBy: title_ASC) { title slug stage } }");
    expect(ordered.body).toEqual({
      data: {
        posts: [
          { title: "Alpha", slug: "alpha", stage: "PUBLISHED" },
          { title: "Beta", slug: "beta", stage: "PUBLISHED" },
        ],
      },
    });

    const filtered = await request(
      `query ($prefix: String) { posts(where: { title_starts_with: $prefix }) { title } }`,
      { prefix: "B" },
    );
    expect(filtered.body.data.posts).toEqual([{ title: "Beta" }]);

    const paged = await request("{ posts(orderBy: title_DESC, first: 1, skip: 1) { title } }");
    expect(paged.body.data.posts).toEqual([{ title: "Alpha" }]);

    const unique = await request(`{ post(where: { slug: "alpha" }) { title documentInStages } }`);
    expect(unique.body.data.post).toEqual({
      title: "Alpha",
      documentInStages: ["PUBLISHED"],
    });
  });

  it("falls back through the requested locales", async () => {
    const t = newBackend();
    const { post, request } = await setupApi(t);
    await post({ title: "Hello" }, true);
    const german = await request("{ posts(locales: [de, en]) { title locale } }");
    expect(german.body.data.posts).toEqual([{ title: "Hello", locale: "de" }]);
  });

  it("filters by enum value and resolves references", async () => {
    const t = newBackend();
    const { owner, environmentId, post, request } = await setupApi(t);
    await changeSchema(owner, environmentId, [
      {
        op: "createEnumeration",
        enumeration: {
          id: "enm_category",
          apiId: "Category",
          displayName: "Category",
          values: [
            { id: "val_news", apiId: "News", displayName: "News" },
            { id: "val_guide", apiId: "Guide", displayName: "Guide" },
          ],
        },
      },
      {
        op: "createModel",
        model: {
          id: "mdl_author",
          apiId: "Author",
          pluralApiId: "Authors",
          displayName: "Author",
          kind: "model",
          fields: [field({ id: "fld_name", apiId: "name", type: "string" })],
        },
      },
      {
        op: "addField",
        modelId: postModel.id,
        field: field({
          id: "fld_category",
          apiId: "category",
          type: "enum",
          filterable: true,
          config: { enumerationId: "enm_category" },
        }),
      },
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
    await post({ title: "Launch", category: "News", author: authorId }, true);
    await post({ title: "How to", category: "Guide" }, true);

    const news = await request(
      "{ posts(where: { category: News }) { title category author { name } } }",
    );
    expect(news.body).toEqual({
      data: { posts: [{ title: "Launch", category: "News", author: { name: "Ada" } }] },
    });
  });

  it("only reads the stages the token allows", async () => {
    const t = newBackend();
    const { post, request } = await setupApi(t);
    await post({ title: "Draft only" }, false);
    const drafts = await request("{ posts(stage: DRAFT) { title } }");
    expect(drafts.body.errors[0].extensions.code).toBe("FORBIDDEN");
    expect(drafts.body.data).toEqual(null);
  });

  it("rejects unknown and revoked tokens", async () => {
    const t = newBackend();
    const { owner, request, tokenId } = await setupApi(t);
    const unknown = await request("{ posts { title } }", undefined, "zlt_notarealtoken");
    expect(unknown.status).toBe(401);

    expect((await request("{ posts { title } }")).status).toBe(200);
    await owner.mutation(api.apiTokens.revoke, { tokenId });
    const revoked = await request("{ posts { title } }");
    expect(revoked.status).toBe(401);
    expect(revoked.body.errors[0].extensions.code).toBe("UNAUTHENTICATED");
  });

  it("never lists token secrets", async () => {
    const t = newBackend();
    const { owner, projectId, token } = await setupApi(t);
    const tokens = await owner.query(api.apiTokens.list, { projectId });
    expect(tokens).toHaveLength(1);
    expect(JSON.stringify(tokens)).not.toContain(token);
    expect(tokens[0]?.prefix).toBe(token.slice(0, 12));
  });

  it("serves the same request as a live query, with the token's stage limits", async () => {
    const t = newBackend();
    const { post, token } = await setupApi(t);
    await post({ title: "Live" }, true);
    await post({ title: "Unpublished" }, false);
    const live = async (query: string) =>
      JSON.parse(await t.query(api.graphql.live, { token, query }));

    expect(await live("{ posts { title } }")).toEqual({ data: { posts: [{ title: "Live" }] } });
    expect((await live("{ posts(stage: DRAFT) { title } }")).errors[0].extensions.code).toBe(
      "FORBIDDEN",
    );
    const unknown = JSON.parse(
      await t.query(api.graphql.live, { token: "zlt_unknown_token", query: "{ posts { title } }" }),
    );
    expect(unknown.errors[0].extensions.code).toBe("UNAUTHENTICATED");
  });

  it("lets members read every stage in the Studio playground", async () => {
    const t = newBackend();
    const { owner, environmentId, post } = await setupApi(t);
    await post({ title: "Draft only" }, false);
    const body = await owner.query(api.graphql.studio, {
      environmentId,
      query: "query Drafts($stage: Stage) { posts(stage: $stage) { title stage } }",
      variables: JSON.stringify({ stage: "DRAFT" }),
    });
    expect(JSON.parse(body)).toEqual({
      data: { posts: [{ title: "Draft only", stage: "DRAFT" }] },
    });
  });
});
