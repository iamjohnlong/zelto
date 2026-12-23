import type { ModelDef } from "@zelto/core";
import { type BundleEntry, mergeSchemas } from "@zelto/importers";
import { describe, expect, it } from "vitest";
import {
  addMember,
  type Backend,
  changeSchema,
  errorCode,
  field,
  newBackend,
  postModel,
  type SessionClient,
  setupProject,
  signUp,
} from "../test/setup";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";

const authorModel: ModelDef = {
  id: "mdl_author",
  apiId: "Author",
  pluralApiId: "Authors",
  displayName: "Author",
  kind: "model",
  titleFieldId: "fld_name",
  fields: [field({ id: "fld_name", apiId: "name", type: "string", required: true })],
};

/** Post with an author reference, rich text that embeds entries, and a cover image. */
const linkedPost: ModelDef = {
  ...postModel,
  fields: [
    ...postModel.fields,
    field({
      id: "fld_author",
      apiId: "author",
      type: "reference",
      config: { allowedModelIds: ["mdl_author"] },
    }),
    field({
      id: "fld_content",
      apiId: "content",
      type: "richText",
      config: { allowedModelIds: ["mdl_author", "mdl_post"] },
    }),
    field({ id: "fld_cover", apiId: "cover", type: "asset" }),
  ],
};

async function token(
  owner: SessionClient,
  environmentId: Id<"environments">,
  permissions: string[],
) {
  const created = await owner.mutation(api.apiTokens.create, {
    environmentId,
    name: "transfer",
    permissions,
    stages: ["DRAFT", "PUBLISHED"],
  });
  return created.token;
}

/** Calls the management API with a token; the body is the parsed JSON answer. */
type Call = (
  method: string,
  path: string,
  body?: unknown,
  // biome-ignore lint/suspicious/noExplicitAny: test reads arbitrary JSON answers
) => Promise<{ status: number; body: any }>;

function client(t: Backend, secret: string): Call {
  return async (method, path, body) => {
    const response = await t.fetch(`/management/v1/${path}`, {
      method,
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
}

const ALL = ["content:read", "content:create", "content:update", "content:publish", "schema:write"];

/** The demo project: an author, a published post linking to it, and a draft post. */
async function seed(t: Backend) {
  const project = await setupProject(t);
  const { owner, environmentId } = project;
  await changeSchema(owner, environmentId, [
    { op: "createModel", model: authorModel },
    { op: "createModel", model: linkedPost },
  ]);
  const storageId = await t.run((ctx) =>
    ctx.storage.store(new Blob(["cover bytes"], { type: "image/png" })),
  );
  const { assetId } = await owner.mutation(api.assets.create, {
    environmentId,
    storageId,
    fileName: "cover.png",
  });
  const authorId = await owner.mutation(api.entries.create, {
    environmentId,
    modelApiId: "Author",
    data: { name: "Ada" },
  });
  await owner.mutation(api.entries.publish, { entryId: authorId });
  const postId = await owner.mutation(api.entries.create, {
    environmentId,
    modelApiId: "Post",
    data: {
      title: "Engines",
      slug: "engines",
      author: authorId,
      cover: assetId,
      content: {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "By" }] },
          { type: "embed", attrs: { entryId: authorId } },
        ],
      },
    },
  });
  await owner.mutation(api.entries.publish, { entryId: postId });
  // The draft moves on after publishing.
  await owner.mutation(api.entries.update, {
    entryId: postId,
    locale: "en",
    data: { title: "Engines, revised", rating: 5 },
  });
  await owner.mutation(api.entries.create, {
    environmentId,
    modelApiId: "Post",
    data: { title: "Draft only" },
  });
  return { ...project, authorId, postId, assetId };
}

/** Everything the management API exports, the way the CLI pages through it. */
async function exportAll(call: Call) {
  const header = await call("GET", "export");
  const entries: BundleEntry[] = [];
  for (let cursor: string | null = null; ; ) {
    const page = await call(
      "GET",
      `export/entries?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`,
    );
    entries.push(...page.body.entries);
    if (page.body.isDone) break;
    cursor = page.body.continueCursor;
  }
  const assets = await call("GET", "export/assets?limit=10");
  return { header: header.body, entries, assets: assets.body.assets };
}

// Signing up hashes passwords and seeding writes a lot; these take a few seconds.
describe("export", { timeout: 30_000 }, () => {
  it("pages entries with their documents by stage and locale, keyed by apiId", async () => {
    const t = newBackend();
    const { owner, environmentId, authorId, postId, assetId } = await seed(t);
    const call = client(t, await token(owner, environmentId, ["content:read"]));
    const { header, entries, assets } = await exportAll(call);
    expect(header).toMatchObject({
      project: "demo",
      environment: "main",
      stages: ["DRAFT", "PUBLISHED"],
      settings: { defaultLocale: "en", locales: [{ code: "en" }] },
    });
    expect(header.snapshot.models.map((model: ModelDef) => model.apiId)).toEqual([
      "Author",
      "Post",
    ]);
    expect(entries).toHaveLength(3);
    const post = entries.find((entry) => entry.id === postId);
    expect(post?.model).toBe("Post");
    expect(post?.documents.PUBLISHED?.en).toEqual({ title: "Engines" });
    expect(post?.documents.DRAFT?.en).toEqual({ title: "Engines, revised" });
    expect(post?.documents.DRAFT?.["*"]).toMatchObject({
      slug: "engines",
      author: authorId,
      cover: assetId,
    });
    expect(assets).toEqual([
      expect.objectContaining({
        id: assetId,
        fileName: "cover.png",
        mimeType: "image/png",
        size: 11,
      }),
    ]);
    expect(assets[0].sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(assets[0].url).toEqual(expect.any(String));

    // A token that reads only PUBLISHED exports only that stage.
    const published = await owner.mutation(api.apiTokens.create, {
      environmentId,
      name: "published",
      permissions: ["content:read"],
      stages: ["PUBLISHED"],
    });
    const publishedOnly = await exportAll(client(t, published.token));
    expect(publishedOnly.entries.map((entry) => Object.keys(entry.documents))).toEqual([
      ["PUBLISHED"],
      ["PUBLISHED"],
    ]);
  });

  it("lets members export from the Studio, and hides projects from others", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await seed(t);
    const page = await owner.query(api.transfer.exportEntriesPage, {
      environmentId,
      paginationOpts: { cursor: null, numItems: 10 },
    });
    expect(page.entries).toHaveLength(3);
    const viewer = await addMember(t, projectId, "viewer", "viewer");
    expect((await viewer.query(api.transfer.exportHeader, { environmentId })).stages).toEqual([
      "DRAFT",
      "PUBLISHED",
    ]);
    const stranger = await signUp(t, "stranger");
    expect(await errorCode(stranger.query(api.transfer.exportHeader, { environmentId }))).toBe(
      "NOT_FOUND",
    );
  });
});

describe("import", { timeout: 30_000 }, () => {
  it("copies a project into another: schema, assets, entries, links and stages, and resumes", async () => {
    const t = newBackend();
    const { owner, environmentId, postId, authorId } = await seed(t);
    const exported = await exportAll(
      client(t, await token(owner, environmentId, ["content:read"])),
    );

    const copyId = await owner.mutation(api.projects.create, { name: "Copy", slug: "copy" });
    const [copyEnvironment] = await owner.query(api.environments.listByProject, {
      projectId: copyId,
    });
    if (!copyEnvironment) throw new Error("copy has an environment");
    const call = client(t, await token(owner, copyEnvironment._id, ALL));
    const source = "zelto:demo/main";

    const live = await call("GET", "schema");
    const { ops, conflicts } = mergeSchemas(live.body.snapshot, exported.header.snapshot);
    expect(conflicts).toEqual([]);
    expect(
      (
        await call("POST", "schema/apply", {
          baseSchemaVersion: live.body.schemaVersion,
          ops,
          title: "Import",
        })
      ).status,
    ).toBe(200);

    // The file is uploaded (here: stored directly) and committed; the same file again is a duplicate.
    const [asset] = exported.assets;
    const lookup = await call("POST", "import/assets/lookup", {
      source,
      assets: [{ id: asset.id }],
    });
    expect(lookup.body).toEqual({});
    const storageId = await t.run((ctx) =>
      ctx.storage.store(new Blob(["cover bytes"], { type: "image/png" })),
    );
    const committed = await call("POST", "import/assets", {
      source,
      asset: { id: asset.id, fileName: asset.fileName, alt: { en: "Cover", fr: "ignored" } },
      storageId,
    });
    expect(committed).toMatchObject({ status: 200, body: { duplicate: false } });
    const again = await call("POST", "import/assets/lookup", {
      source,
      assets: [{ id: asset.id }],
    });
    expect(again.body).toEqual({ [asset.id]: committed.body.assetId });

    const run = async (pass: "create" | "link") =>
      (await call("POST", "import/entries", { source, pass, entries: exported.entries })).body;
    const created = await run("create");
    expect(created.map((result: { status: string }) => result.status)).toEqual([
      "created",
      "created",
      "created",
    ]);
    const linked = await run("link");
    expect(linked.map((result: { status: string }) => result.status)).toEqual([
      "linked",
      "linked",
      "skipped",
    ]);

    const newId = (oldId: string) =>
      created.find((result: { id: string }) => result.id === oldId).entryId as Id<"entries">;
    const newPost = newId(postId);
    const newAuthor = newId(authorId);
    const published = await owner.query(api.entries.get, {
      entryId: newPost,
      stage: "PUBLISHED",
      locale: "en",
    });
    expect(published?.data).toMatchObject({
      title: "Engines",
      slug: "engines",
      author: newAuthor,
      cover: committed.body.assetId,
      content: {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "By" }] },
          { type: "embed", attrs: { entryId: newAuthor } },
        ],
      },
    });
    const draft = await owner.query(api.entries.get, {
      entryId: newPost,
      stage: "DRAFT",
      locale: "en",
    });
    expect(draft?.data).toMatchObject({ title: "Engines, revised", rating: 5 });
    // What was only drafted after publishing stays out of the published copy.
    expect(published?.data.rating ?? null).toBeNull();
    const asset2 = await owner.query(api.assets.get, { assetId: committed.body.assetId });
    expect(asset2?.alt).toEqual({ en: "Cover" });

    // Running the import again changes nothing.
    expect((await run("create")).map((result: { status: string }) => result.status)).toEqual([
      "skipped",
      "skipped",
      "skipped",
    ]);
    expect((await run("link")).map((result: { status: string }) => result.status)).toEqual([
      "skipped",
      "skipped",
      "skipped",
    ]);
    const posts = await owner.query(api.entries.list, {
      environmentId: copyEnvironment._id,
      modelApiId: "Post",
      stage: "DRAFT",
      locale: "en",
      paginationOpts: { cursor: null, numItems: 10 },
    });
    expect(posts.page).toHaveLength(2);
  });

  it("reports entries that fail and goes on with the rest", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setupProject(t);
    await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
    const call = client(t, await token(owner, environmentId, ALL));
    const entries: BundleEntry[] = [
      {
        id: "a",
        model: "Post",
        documents: { DRAFT: { "*": { rating: "five" }, en: { title: "Bad" } } },
      },
      { id: "b", model: "Nope", documents: { DRAFT: { "*": {} } } },
      {
        id: "c",
        model: "Post",
        documents: { DRAFT: { "*": {}, en: { title: "Good" }, xx: { title: "Skipped locale" } } },
      },
      // Published without its required title: created as a draft, refused when linking.
      { id: "d", model: "Post", documents: { DRAFT: { "*": {} }, PUBLISHED: { "*": {} } } },
    ];
    const created = (
      await call("POST", "import/entries", { source: "test", pass: "create", entries })
    ).body;
    expect(
      created.map((result: { status: string; error?: string }) => [result.status, result.error]),
    ).toEqual([
      ["failed", "VALIDATION_FAILED: rating: rating must be an integer"],
      ["failed", 'NOT_FOUND: There\'s no model "Nope"'],
      ["created", undefined],
      ["created", undefined],
    ]);
    const linked = (await call("POST", "import/entries", { source: "test", pass: "link", entries }))
      .body;
    expect(linked.map((result: { status: string }) => result.status)).toEqual([
      "failed",
      "failed",
      "skipped",
      "failed",
    ]);
    expect(linked[3].error).toBe("VALIDATION_FAILED: title: title is required");
  });

  it("needs content:publish for variants with published content, like for entries", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setupProject(t);
    await changeSchema(owner, environmentId, [
      {
        op: "createModel",
        model: {
          ...postModel,
          variants: true,
          fields: postModel.fields.map((item) =>
            item.apiId === "title" ? { ...item, variant: true } : item,
          ),
        },
      },
    ]);
    await owner.mutation(api.segments.create, { environmentId, apiId: "vip", name: "VIP" });
    const entry = (stage: string): BundleEntry => ({
      id: "1",
      model: "Post",
      documents: { DRAFT: { "*": { title: "Hello" }, en: {} } },
      variants: [
        {
          id: "v",
          segments: ["vip"],
          documents: { [stage]: { "*": { title: "For VIPs" }, en: {} } },
        },
      ],
    });
    const drafts = ["content:read", "content:create", "content:update"];
    const drafter = client(t, await token(owner, environmentId, drafts));
    const publisher = client(t, await token(owner, environmentId, [...drafts, "content:publish"]));
    const link = { source: "x", pass: "link" };
    const created = await drafter("POST", "import/entries", {
      source: "x",
      pass: "create",
      entries: [entry("PUBLISHED")],
    });
    expect(created.body).toMatchObject([{ status: "created" }]);
    await owner.mutation(api.entries.publish, { entryId: created.body[0].entryId });
    const refused = await drafter("POST", "import/entries", {
      ...link,
      entries: [entry("PUBLISHED")],
    });
    expect(refused).toMatchObject({ status: 403, body: { error: { code: "FORBIDDEN" } } });
    const variants = () =>
      t.run(async (ctx) =>
        (await ctx.db.query("variantDocuments").collect()).map((row) => row.stage),
      );
    expect(await variants()).toEqual([]);
    const linked = await publisher("POST", "import/entries", {
      ...link,
      entries: [entry("PUBLISHED")],
    });
    expect(linked.body).toMatchObject([{ status: "linked" }]);
    expect(await variants()).toContain("PUBLISHED");

    // Draft-only variants need no content:publish.
    const second = { ...entry("DRAFT"), id: "2" };
    await drafter("POST", "import/entries", { source: "x", pass: "create", entries: [second] });
    const drafted = await drafter("POST", "import/entries", { ...link, entries: [second] });
    expect(drafted.body).toMatchObject([{ status: "linked" }]);
  });

  it("commits an upload once, and only one that nothing uses", async () => {
    const t = newBackend();
    const { owner, assetId } = await seed(t);
    const copyId = await owner.mutation(api.projects.create, { name: "Copy", slug: "copy" });
    const [copy] = await owner.query(api.environments.listByProject, { projectId: copyId });
    if (!copy) throw new Error("copy has an environment");
    const importer = client(t, await token(owner, copy._id, ALL));
    const store = (text: string) =>
      t.run((ctx) => ctx.storage.store(new Blob([text], { type: "text/plain" })));
    const commit = (storageId: Id<"_storage"> | undefined) =>
      importer("POST", "import/assets", {
        source: "x",
        asset: { id: "a1", fileName: "a.txt" },
        storageId,
      });
    const exists = (id: Id<"_storage">) =>
      t.run(async (ctx) => (await ctx.db.system.get(id)) !== null);

    const upload = await store("cover bytes");
    const first = await commit(upload);
    expect(first).toMatchObject({ status: 200, body: { duplicate: false } });
    // The same upload again, as after a lost answer.
    expect((await commit(upload)).body).toEqual({ assetId: first.body.assetId, duplicate: true });
    expect(await exists(upload)).toBe(true);
    // The other project's file has the same bytes, but it isn't this caller's upload.
    const source = await t.run((ctx) => ctx.db.get(assetId));
    if (!source?.storageId) throw new Error("the source asset has no file");
    expect((await commit(source.storageId)).body).toMatchObject({ error: { code: "CONFLICT" } });
    expect(await exists(source.storageId)).toBe(true);
    // A second upload of the same bytes is dropped.
    const again = await store("cover bytes");
    expect((await commit(again)).body).toEqual({ assetId: first.body.assetId, duplicate: true });
    expect(await exists(again)).toBe(false);
  });

  it("keeps files that aren't public that way, from the moment they're imported", async () => {
    const t = newBackend();
    const { owner, environmentId, assetId } = await seed(t);
    const call = client(t, await token(owner, environmentId, ALL));
    const exported = async () => (await call("GET", "export/assets?limit=10")).body.assets[0];
    await t.run((ctx) => ctx.db.patch(assetId, { locationCheck: undefined }));
    expect(await exported()).not.toHaveProperty("visibility");
    await owner.mutation(api.assets.update, { assetId, visibility: "draft" });
    expect(await exported()).toMatchObject({ visibility: "draft" });

    const copyId = await owner.mutation(api.projects.create, { name: "Copy", slug: "copy" });
    const [copy] = await owner.query(api.environments.listByProject, { projectId: copyId });
    if (!copy) throw new Error("copy has an environment");
    const importer = client(t, await token(owner, copy._id, ALL));
    const commit = async (id: string, extra: Record<string, unknown>) => {
      const storageId = await t.run((ctx) =>
        ctx.storage.store(new Blob([id], { type: "text/plain" })),
      );
      return await importer("POST", "import/assets", {
        source: "x",
        asset: { id, fileName: `${id}.txt`, ...extra },
        storageId,
      });
    };
    for (const visibility of ["private", "draft"] as const) {
      const { body } = await commit(visibility, { visibility });
      const asset = await owner.query(api.assets.get, { assetId: body.assetId });
      expect(asset).toMatchObject({ visibility, publicUrl: null });
      expect(asset?.url).toContain("/assets/signed/");
      expect((await t.fetch(`/assets/${body.assetId}/a.txt`)).status).toBe(404);
    }
    const plain = await commit("plain", {});
    expect(await owner.query(api.assets.get, { assetId: plain.body.assetId })).toMatchObject({
      visibility: "public",
    });
    expect((await commit("odd", { visibility: "secret" })).status).toBe(400);
  });

  it("needs a token that may write content", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setupProject(t);
    const reader = client(t, await token(owner, environmentId, ["content:read"]));
    const response = await reader("POST", "import/entries", {
      source: "x",
      pass: "create",
      entries: [],
    });
    expect(response).toMatchObject({
      status: 403,
      body: {
        error: {
          code: "FORBIDDEN",
          message: "This token can't do this: give it content:create, content:update",
        },
      },
    });
    expect((await reader("POST", "import/entries", { source: "x" })).status).toBe(400);
    expect((await client(t, "zlt_nope")("GET", "export")).status).toBe(401);
  });
});

/** A quote block: its text is translated, its author shared. */
const quote: ModelDef = {
  id: "mdl_quote",
  apiId: "Quote",
  pluralApiId: "Quotes",
  displayName: "Quote",
  kind: "component",
  fields: [
    field({ id: "fld_q_text", apiId: "text", type: "text", localized: true }),
    field({ id: "fld_q_author", apiId: "author", type: "string" }),
  ],
};
/** Shared blocks with translated text, and a block list of its own per locale. */
const page: ModelDef = {
  id: "mdl_page",
  apiId: "Page",
  pluralApiId: "Pages",
  displayName: "Page",
  kind: "model",
  fields: [
    field({ id: "fld_p_title", apiId: "title", type: "string", localized: true }),
    field({
      id: "fld_p_blocks",
      apiId: "blocks",
      type: "component",
      list: true,
      config: { allowedComponentIds: ["mdl_quote"] },
    }),
    field({
      id: "fld_p_aside",
      apiId: "aside",
      type: "component",
      list: true,
      localized: true,
      config: { allowedComponentIds: ["mdl_quote"] },
    }),
  ],
};
const quoteItem = (id: string, data: Record<string, unknown>) => ({ id, component: "Quote", data });

async function withGerman(owner: SessionClient, environmentId: Id<"environments">) {
  await owner.mutation(api.environments.updateLocales, {
    environmentId,
    defaultLocale: "en",
    locales: [
      { code: "en", displayName: "English", fallbacks: [] },
      { code: "de", displayName: "German", fallbacks: ["en"] },
    ],
  });
}

/** A fresh project with the exported schema and en/de, and a token that imports into it. */
async function copyProject(owner: SessionClient, t: Backend, snapshot: unknown) {
  const copyId = await owner.mutation(api.projects.create, { name: "Copy", slug: "copy" });
  const [copyEnvironment] = await owner.query(api.environments.listByProject, {
    projectId: copyId,
  });
  if (!copyEnvironment) throw new Error("copy has an environment");
  await withGerman(owner, copyEnvironment._id);
  const call = client(t, await token(owner, copyEnvironment._id, ALL));
  const live = await call("GET", "schema");
  const { ops } = mergeSchemas(live.body.snapshot, snapshot as never);
  await call("POST", "schema/apply", { baseSchemaVersion: live.body.schemaVersion, ops });
  const importAll = async (source: string, entries: BundleEntry[]) => {
    for (const pass of ["create", "link"] as const) {
      const results = (await call("POST", "import/entries", { source, pass, entries })).body;
      expect(results.map((result: { status: string }) => result.status)).not.toContain("failed");
    }
    return (await call("POST", "import/entries", { source, pass: "create", entries })).body.map(
      (result: { entryId: Id<"entries"> }) => result.entryId,
    ) as Id<"entries">[];
  };
  return { environmentId: copyEnvironment._id, importAll };
}

describe("translated components", { timeout: 30_000 }, () => {
  it("export each locale's own inner values by item id and import them back", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setupProject(t);
    await withGerman(owner, environmentId);
    await changeSchema(owner, environmentId, [
      { op: "createModel", model: quote },
      { op: "createModel", model: page },
    ]);
    const entryId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Page",
      data: {
        title: "Home",
        blocks: [
          quoteItem("cmp_one", { text: "One", author: "Ada" }),
          quoteItem("cmp_two", { text: "Two", author: "Bob" }),
        ],
        aside: [quoteItem("cmp_hello", { text: "Hello", author: "Cy" })],
      },
    });
    await owner.mutation(api.entries.update, {
      entryId,
      locale: "de",
      data: {
        title: "Start",
        blocks: [
          quoteItem("cmp_one", { text: "Eins", author: "Ada" }),
          quoteItem("cmp_two", { author: "Bob" }),
        ],
        aside: [quoteItem("cmp_hallo", { text: "Hallo" }), quoteItem("cmp_welt", { text: "Welt" })],
      },
    });
    await owner.mutation(api.entries.publish, { entryId });
    // The draft moves on in German after publishing.
    await owner.mutation(api.entries.update, {
      entryId,
      locale: "de",
      data: {
        blocks: [
          quoteItem("cmp_one", { text: "Eins!", author: "Ada" }),
          quoteItem("cmp_two", { text: "Zwei", author: "Bob" }),
        ],
      },
    });

    const exported = await exportAll(
      client(t, await token(owner, environmentId, ["content:read"])),
    );
    const [entry] = exported.entries;
    expect(exported.entries).toHaveLength(1);
    // "*" holds the shared items without their translated text; each locale its own values.
    expect(entry?.documents.PUBLISHED).toEqual({
      "*": {
        blocks: [quoteItem("cmp_one", { author: "Ada" }), quoteItem("cmp_two", { author: "Bob" })],
      },
      en: {
        title: "Home",
        blocks: [quoteItem("cmp_one", { text: "One" }), quoteItem("cmp_two", { text: "Two" })],
        aside: [quoteItem("cmp_hello", { text: "Hello", author: "Cy" })],
      },
      de: {
        title: "Start",
        blocks: [quoteItem("cmp_one", { text: "Eins" }), quoteItem("cmp_two", {})],
        aside: [quoteItem("cmp_hallo", { text: "Hallo" }), quoteItem("cmp_welt", { text: "Welt" })],
      },
    });

    const copy = await copyProject(owner, t, exported.header.snapshot);
    const [copyId] = await copy.importAll("zelto:demo/main", exported.entries);
    if (!copyId) throw new Error("the entry was imported");
    for (const stage of ["DRAFT", "PUBLISHED"]) {
      for (const locale of ["en", "de"]) {
        const read = (id: Id<"entries">) =>
          owner.query(api.entries.get, { entryId: id, stage, locale });
        expect((await read(copyId))?.data, `${stage} ${locale}`).toEqual(
          (await read(entryId))?.data,
        );
      }
    }
    // Fallback still works: the published German second block reads the English text.
    const publishedDe = await owner.query(api.entries.get, {
      entryId: copyId,
      stage: "PUBLISHED",
      locale: "de",
    });
    expect(publishedDe?.data.blocks).toEqual([
      quoteItem("cmp_one", { text: "Eins", author: "Ada" }),
      quoteItem("cmp_two", { text: "Two", author: "Bob" }),
    ]);
  });

  it("reads older bundles: items get ids, inner values in * are the default locale's", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setupProject(t);
    await changeSchema(owner, environmentId, [
      { op: "createModel", model: quote },
      { op: "createModel", model: page },
    ]);
    const snapshot = await owner.query(api.models.getSnapshot, { environmentId });
    const copy = await copyProject(owner, t, snapshot.snapshot);
    // A version 3 entry: components without ids, every inner value in "*".
    const blocks = [{ component: "Quote", data: { text: "One", author: "Ada" } }];
    const [copyId] = await copy.importAll("v3", [
      {
        id: "old",
        model: "Page",
        documents: {
          DRAFT: { "*": { blocks }, en: { title: "Home" }, de: { title: "Start" } },
          PUBLISHED: { "*": { blocks }, en: { title: "Home" }, de: { title: "Start" } },
        },
      },
    ]);
    if (!copyId) throw new Error("the entry was imported");
    const read = (stage: string, locale: string) =>
      owner.query(api.entries.get, { entryId: copyId, stage, locale });
    const draft = (await read("DRAFT", "en"))?.data.blocks as { id: string }[];
    expect(draft[0]?.id).toMatch(/^cmp_[a-z0-9]{12}$/);
    // The same item in both stages, and German falls back to the English text.
    expect((await read("PUBLISHED", "de"))?.data.blocks).toEqual([
      quoteItem(draft[0]?.id ?? "", { text: "One", author: "Ada" }),
    ]);
    const docs = await t.run((ctx) =>
      ctx.db
        .query("entryDocuments")
        .withIndex("by_entry_stage_locale", (q) => q.eq("entryId", copyId).eq("stage", "DRAFT"))
        .collect(),
    );
    // Only English holds the text: German has no value of its own.
    expect(JSON.stringify(docs.find((doc) => doc.locale === "de")?.data)).not.toContain("One");
  });
});
