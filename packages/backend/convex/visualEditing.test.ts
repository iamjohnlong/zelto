import {
  clean,
  decodeSources,
  encodeSource,
  hasStega,
  type SourceRef,
} from "@zelto/visual-editing/stega";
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

const hero = {
  id: "mdl_hero",
  apiId: "Hero",
  pluralApiId: "Heroes",
  displayName: "Hero",
  kind: "component" as const,
  fields: [
    field({ id: "fld_heading", apiId: "heading", type: "string" }),
    field({ id: "fld_tagline", apiId: "tagline", type: "string", config: { stega: false } }),
    field({ id: "fld_link", apiId: "link", type: "url" }),
  ],
};

async function setup(t: Backend) {
  const project = await setupProject(t);
  const { owner, environmentId } = project;
  await changeSchema(owner, environmentId, [
    { op: "createModel", model: hero },
    { op: "createModel", model: postModel },
    {
      op: "addField",
      modelId: postModel.id,
      field: field({
        id: "fld_blocks",
        apiId: "blocks",
        type: "component",
        list: true,
        config: { allowedComponentIds: [hero.id] },
      }),
    },
  ]);
  const entryId = await owner.mutation(api.entries.create, {
    environmentId,
    modelApiId: "Post",
    data: {
      title: "Hello",
      body: "Some text",
      publishedOn: "2026-12-08",
      rating: 4,
      blocks: [
        {
          component: "Hero",
          data: { heading: "Big news", tagline: "Kept plain", link: "https://example.com" },
        },
      ],
    },
  });
  await owner.mutation(api.entries.publish, { entryId });
  const preview = await owner.mutation(api.previews.startSession, { environmentId });
  const { token: published } = await owner.mutation(api.apiTokens.create, {
    environmentId,
    name: "Website",
    permissions: ["content:read"],
    stages: ["PUBLISHED"],
  });
  const graphql = async (
    query: string,
    options: { token?: string; headers?: Record<string, string>; path?: string } = {},
  ) => {
    const response = await t.fetch(options.path ?? "/graphql", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(options.token ? { Authorization: `Bearer ${options.token}` } : {}),
        ...options.headers,
      },
      body: JSON.stringify({ query }),
    });
    const text = await response.text();
    return { status: response.status, text, body: JSON.parse(text) };
  };
  return { ...project, entryId, previewToken: preview.token, published, graphql };
}

const QUERY = `{ posts { title body slug publishedOn rating blocks { id heading tagline link } } }`;
const STEGA = { "X-Zelto-Stega": "1" };

describe("content source maps", () => {
  it("encodes the text fields of draft reads with preview tokens, and nothing else", async () => {
    const t = newBackend();
    const { graphql, previewToken, entryId } = await setup(t);
    const { status, body, text } = await graphql(QUERY, { token: previewToken, headers: STEGA });
    expect(status).toBe(200);
    const [post] = body.data.posts;
    const ref = (path: string): SourceRef => ({
      studio: "http://localhost:3000",
      project: "demo",
      environment: "main",
      model: "Post",
      entry: entryId,
      path,
      locale: "en",
    });
    expect(decodeSources(post.title)).toEqual([ref("title")]);
    expect(decodeSources(post.body)).toEqual([ref("body")]);
    // Blocks are named by their item id, so the path survives reordering.
    expect(decodeSources(post.blocks[0].heading)).toEqual([
      ref(`blocks[id=${clean(post.blocks[0].id)}].heading`),
    ]);
    // Slugs, dates, numbers, URLs and opted-out fields stay as they are.
    expect(post.slug).toBe("hello");
    expect(post.publishedOn).toBe("2026-12-08");
    expect(post.rating).toBe(4);
    expect(post.blocks[0].link).toBe("https://example.com");
    expect(post.blocks[0].tagline).toBe("Kept plain");
    // Cleaned, it's the plain response.
    const plain = await graphql(QUERY, { token: previewToken });
    expect(hasStega(plain.text)).toBe(false);
    expect(clean(body)).toEqual(plain.body);
    expect(hasStega(text)).toBe(true);
  });

  it("never encodes published or public reads", async () => {
    const t = newBackend();
    const { graphql, previewToken, published, owner, environmentId } = await setup(t);
    // A preview token reading PUBLISHED.
    const live = await graphql(`{ posts(stage: PUBLISHED) { title body blocks { heading } } }`, {
      token: previewToken,
      headers: STEGA,
    });
    expect(live.body.data.posts[0].title).toBe("Hello");
    expect(hasStega(live.text)).toBe(false);
    // A published-only token.
    const site = await graphql(QUERY, { token: published, headers: STEGA });
    expect(site.body.data.posts[0].title).toBe("Hello");
    expect(hasStega(site.text)).toBe(false);
    // Public reads, even of drafts.
    await owner.mutation(api.publicAccess.update, {
      environmentId,
      models: [{ modelId: postModel.id, stages: ["PUBLISHED", "DRAFT"] }],
    });
    for (const stage of ["PUBLISHED", "DRAFT"]) {
      const open = await graphql(`{ posts(stage: ${stage}) { title body } }`, {
        path: "/graphql?project=demo",
        headers: { ...STEGA, "X-Zelto-Source-Map": "1" },
      });
      expect(open.status).toBe(200);
      expect(open.body.data.posts[0].title).toBe("Hello");
      expect(hasStega(open.text)).toBe(false);
      expect(open.body.extensions).toBeUndefined();
    }
  });

  it("asks through the request body and the live query too", async () => {
    const t = newBackend();
    const { previewToken, published } = await setup(t);
    const viaBody = await t.fetch("/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${previewToken}` },
      body: JSON.stringify({
        query: "{ posts { title } }",
        extensions: { zelto: { stega: true } },
      }),
    });
    expect(decodeSources((await viaBody.json()).data.posts[0].title)).toHaveLength(1);

    const live = (token: string) =>
      t.query(api.graphql.live, { token, query: "{ posts { title } }", stega: true });
    expect(hasStega(await live(previewToken))).toBe(true);
    expect(hasStega(await live(published))).toBe(false);
  });

  it("returns a plain source map for the other fields when asked", async () => {
    const t = newBackend();
    const { graphql, previewToken, entryId } = await setup(t);
    const { body } = await graphql(QUERY, {
      token: previewToken,
      headers: { "X-Zelto-Source-Map": "1" },
    });
    const map = body.extensions.zeltoSourceMap;
    expect(map["posts.0.slug"]).toMatchObject({
      entry: entryId,
      model: "Post",
      path: "slug",
      type: "slug",
      locale: "en",
    });
    expect(map["posts.0.blocks.0.link"]).toMatchObject({
      path: `blocks[id=${body.data.posts[0].blocks[0].id}].link`,
      type: "url",
    });
    expect(map["posts.0.blocks"]).toMatchObject({ path: "blocks", type: "component" });
    expect(map["posts.0.slug"].href).toContain(`/projects/demo/content/Post/${entryId}?`);
    // Text fields aren't in it, and without `stega` they're plain.
    expect(map["posts.0.title"]).toBeUndefined();
    expect(body.data.posts[0].title).toBe("Hello");
  });

  it("encodes REST reads the same way", async () => {
    const t = newBackend();
    const { previewToken, published, entryId } = await setup(t);
    const rest = async (token: string, query: string) => {
      const response = await t.fetch(`/rest/v1/posts?${query}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      return { text: await response.text(), status: response.status };
    };
    const draft = await rest(previewToken, "stega=1&sourceMap=1");
    expect(draft.status).toBe(200);
    const body = JSON.parse(draft.text);
    const [entry] = body.data;
    expect(decodeSources(entry.fields.title)[0]).toMatchObject({ entry: entryId, path: "title" });
    const blockId = entry.fields.blocks[0].id;
    expect(decodeSources(entry.fields.blocks[0].data.heading)[0]).toMatchObject({
      path: `blocks[id=${blockId}].heading`,
    });
    expect(entry.fields.slug).toBe("hello");
    expect(body.sourceMap["data[0].fields.slug"]).toMatchObject({ path: "slug", type: "slug" });
    expect(body.sourceMap["data[0].fields.blocks[0].data.link"]).toMatchObject({
      path: `blocks[id=${blockId}].link`,
    });

    for (const [token, query] of [
      [published, "stega=1&sourceMap=1"],
      [previewToken, "stage=PUBLISHED&stega=1&sourceMap=1"],
      [previewToken, ""],
    ] as const) {
      const read = await rest(token, query);
      expect(hasStega(read.text)).toBe(false);
      expect(JSON.parse(read.text).data[0].fields.title).toBe("Hello");
    }
  });

  it("returns no markers but its own, whatever the stored text carries", async () => {
    const t = newBackend();
    const { owner, environmentId, graphql, previewToken } = await setup(t);
    await changeSchema(owner, environmentId, [
      {
        op: "addField",
        modelId: postModel.id,
        field: field({ id: "fld_article", apiId: "article", type: "richText" }),
      },
      {
        op: "addField",
        modelId: postModel.id,
        field: field({ id: "fld_extra", apiId: "extra", type: "json" }),
      },
    ]);
    const typed = encodeSource("Typed", {
      studio: "https://other.example",
      project: "demo",
      environment: "main",
      model: "Post",
      entry: "x",
      path: "title",
      locale: "en",
    });
    const entryId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: {
        title: `${typed} title`,
        slug: "typed",
        body: typed,
        article: {
          type: "doc",
          content: [{ type: "paragraph", content: [{ type: "text", text: `${typed} words` }] }],
        },
        extra: { note: typed },
        blocks: [{ component: "Hero", data: { heading: typed, tagline: typed } }],
      },
    });
    const { body } = await graphql(
      `{ post(where: { id: "${entryId}" }) {
        title body extra article { json html text } blocks { heading tagline }
      } }`,
      { token: previewToken, headers: STEGA },
    );
    expect(body.errors).toBeUndefined();
    const { post } = body.data;
    expect(decodeSources(post.title)).toMatchObject([{ entry: entryId, path: "title" }]);
    expect(clean(post.title)).toBe("Typed title");
    expect(decodeSources(post.body)).toMatchObject([{ entry: entryId, path: "body" }]);
    expect(decodeSources(post.blocks[0].heading)).toMatchObject([{ entry: entryId }]);
    expect(post.blocks[0].tagline).toBe("Typed");
    expect(post.extra).toEqual({ note: "Typed" });
    expect(post.article.text).toBe("Typed words");
    expect(hasStega(JSON.stringify(post.article))).toBe(false);

    const response = await t.fetch(`/rest/v1/posts/${entryId}?stega=1`, {
      headers: { Authorization: `Bearer ${previewToken}` },
    });
    const { fields } = (await response.json()).data;
    expect(decodeSources(fields.title)).toMatchObject([{ entry: entryId, path: "title" }]);
    expect(fields.blocks[0].data.tagline).toBe("Typed");
    expect(hasStega(JSON.stringify([fields.article, fields.extra]))).toBe(false);
  });

  it("only lets text fields opt out", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setup(t);
    await expect(
      changeSchema(owner, environmentId, [
        {
          op: "addField",
          modelId: postModel.id,
          field: field({ id: "fld_count", apiId: "count", type: "int", config: { stega: false } }),
        },
      ]),
    ).rejects.toMatchObject({ data: { code: "INVALID_SCHEMA" } });
  });
});
