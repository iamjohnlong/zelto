import { ConvexError } from "convex/values";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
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
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";

/**
 * Field settings (docs/SCHEMA.md): slug templates (FT-04), JSON Schemas (FT-09), color output
 * (FT-10), code fields (FT-19), asset rules (FS-03/FT-16), migration values (FS-05) and
 * deprecation (FS-08), through the write path and the content APIs.
 */

afterEach(() => {
  vi.useRealTimers();
});

/** The `details.errors` of a VALIDATION_FAILED error thrown by `promise`. */
async function validationErrors(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    const data = error instanceof ConvexError ? error.data : undefined;
    return (data?.details?.errors ?? []) as { path: string; code: string; message: string }[];
  }
  throw new Error("expected the call to fail");
}

const category = {
  id: "mdl_cat",
  apiId: "Category",
  pluralApiId: "Categories",
  displayName: "Category",
  kind: "model" as const,
  fields: [
    field({ id: "fld_cat_name", apiId: "name", type: "string" }),
    field({ id: "fld_cat_slug", apiId: "slug", type: "slug" }),
  ],
};

async function setup(t: Backend) {
  vi.useFakeTimers();
  const project = await setupProject(t);
  const { owner, environmentId } = project;
  await changeSchema(owner, environmentId, [
    { op: "createModel", model: category },
    { op: "createModel", model: postModel },
    {
      op: "addField",
      modelId: postModel.id,
      field: field({
        id: "fld_section",
        apiId: "section",
        type: "reference",
        config: { allowedModelIds: ["mdl_cat"] },
      }),
    },
    {
      op: "addField",
      modelId: postModel.id,
      field: field({
        id: "fld_path",
        apiId: "path",
        type: "slug",
        config: { slugTemplate: "{fld_section.fld_cat_slug}/{fld_title}" },
      }),
    },
    {
      op: "addField",
      modelId: postModel.id,
      field: field({
        id: "fld_settings",
        apiId: "settings",
        type: "json",
        config: {
          jsonSchema: JSON.stringify({
            type: "object",
            properties: { columns: { type: "integer", minimum: 1 } },
            required: ["columns"],
          }),
        },
      }),
    },
    {
      op: "addField",
      modelId: postModel.id,
      field: field({ id: "fld_accent", apiId: "accent", type: "color" }),
    },
    {
      op: "addField",
      modelId: postModel.id,
      field: field({
        id: "fld_snippet",
        apiId: "snippet",
        type: "code",
        searchable: true,
        config: { codeLanguage: "typescript" },
      }),
    },
    {
      op: "addField",
      modelId: postModel.id,
      field: field({
        id: "fld_cover",
        apiId: "cover",
        type: "asset",
        config: { assetRules: { minWidth: 1000 } },
      }),
    },
    {
      op: "addField",
      modelId: postModel.id,
      field: field({
        id: "fld_legacy",
        apiId: "legacy",
        type: "string",
        deprecated: true,
        deprecationReason: "Use title",
      }),
    },
  ]);
  const create = (modelApiId: string, data: Record<string, unknown>) =>
    owner.mutation(api.entries.create, { environmentId, modelApiId, data });
  const get = async (entryId: Id<"entries">) =>
    (
      await owner.query(api.entries.get, {
        entryId,
        stage: "DRAFT",
        locale: "en",
      })
    )?.data ?? null;
  return { ...project, create, get };
}

describe("slug templates (FT-04)", () => {
  it("build the slug from a related entry's field, and follow edits while untouched", async () => {
    const t = newBackend();
    const { owner, create, get } = await setup(t);
    const guides = await create("Category", { name: "Guides", slug: "guides" });
    const post = await create("Post", { title: "Hello World", section: guides });
    expect(await get(post)).toMatchObject({ path: "guides/hello-world" });

    // An edit of a field it reads keeps it in step while it still holds the template's output.
    await owner.mutation(api.entries.update, {
      entryId: post,
      locale: "en",
      data: { title: "Hello Again" },
    });
    expect(await get(post)).toMatchObject({ path: "guides/hello-again" });

    // A slug typed by hand stays.
    await owner.mutation(api.entries.update, {
      entryId: post,
      locale: "en",
      data: { path: "custom/path" },
    });
    await owner.mutation(api.entries.update, {
      entryId: post,
      locale: "en",
      data: { title: "Third" },
    });
    expect(await get(post)).toMatchObject({ path: "custom/path" });

    // Without the related entry, the slug stays empty rather than half-made.
    const orphan = await create("Post", { title: "Orphan" });
    expect((await get(orphan))?.path).toBeUndefined();
  });
});

describe("JSON Schema (FT-09)", () => {
  it("rejects values that break the field's schema, with paths into the value", async () => {
    const t = newBackend();
    const { create } = await setup(t);
    const errors = await validationErrors(
      create("Post", { title: "Bad", settings: { columns: 0 } }),
    );
    expect(errors).toEqual([
      expect.objectContaining({ path: "settings.columns", code: "jsonSchema" }),
    ]);
    await create("Post", { title: "Good", settings: { columns: 2 } });
  });
});

describe("content API output", () => {
  it("reads colors in every format, code as text, and marks deprecated fields", async () => {
    const t = newBackend();
    const { owner, environmentId, create } = await setup(t);
    const entryId = await create("Post", {
      title: "Colors",
      accent: "#1E293B80",
      snippet: "const a = 1;",
    });
    await owner.mutation(api.entries.publish, { entryId });
    const { token } = await owner.mutation(api.apiTokens.create, {
      environmentId,
      name: "Read",
      permissions: ["content:read"],
      stages: ["PUBLISHED"],
    });
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

    const graphql = await t.fetch("/graphql", {
      method: "POST",
      headers,
      body: JSON.stringify({
        query: "{ posts { accent { hex css rgba { r g b a } } snippet } }",
      }),
    });
    expect(await graphql.json()).toEqual({
      data: {
        posts: [
          {
            accent: {
              hex: "#1e293b80",
              css: "rgb(30 41 59 / 0.502)",
              rgba: { r: 30, g: 41, b: 59, a: 0.502 },
            },
            snippet: "const a = 1;",
          },
        ],
      },
    });
    const sdl = await (await t.fetch("/graphql/schema.graphql", { headers })).text();
    expect(sdl).toContain('legacy: String @deprecated(reason: "Use title")');

    const rest = await (await t.fetch("/rest/v1/posts?select=accent", { headers })).json();
    expect(rest.data[0].fields.accent).toEqual({
      hex: "#1e293b80",
      css: "rgb(30 41 59 / 0.502)",
      rgba: { r: 30, g: 41, b: 59, a: 0.502 },
    });
    const openapi = await (await t.fetch("/rest/v1/openapi.json", { headers })).json();
    const fields = JSON.stringify(openapi);
    expect(fields).toContain('"deprecated":true');
    expect(fields).toContain('"x-code-language":"typescript"');

    // Code fields are searchable text.
    const found = await owner.query(api.entries.search, {
      environmentId,
      modelApiId: "Post",
      stage: "PUBLISHED",
      locale: "en",
      text: "const",
    });
    expect(found.map((entry) => entry.id)).toEqual([entryId]);
  });
});

describe("asset rules (FS-03/FT-16)", () => {
  it("refuse a file that breaks the field's dimensions on write", async () => {
    const t = newBackend();
    const { create, environmentId } = await setup(t);
    const assetId = await t.run(async (ctx) => {
      const storageId = await ctx.storage.store(new Blob(["x"], { type: "image/png" }));
      const project = await ctx.db.query("projects").first();
      if (!project) throw new Error("no project");
      return await ctx.db.insert("assets", {
        projectId: project._id,
        environmentId,
        storageId,
        fileName: "small.png",
        mimeType: "image/png",
        kind: "image",
        size: 1,
        sha256: "x",
        width: 640,
        height: 480,
        alt: {},
        title: {},
        searchText: "small.png",
        createdBy: "test",
        updatedAt: 0,
      });
    });
    const errors = await validationErrors(create("Post", { title: "Cover", cover: assetId }));
    expect(errors).toEqual([
      {
        path: "cover",
        code: "assetRule",
        message: "cover: small.png is 640×480; it must be at least 1000 pixels wide",
      },
    ]);
  });
});

describe("migration values (FS-05)", () => {
  it("fill entries without a value when a field becomes required, in every stage", async () => {
    const t = newBackend();
    const { owner, environmentId, create, get } = await setup(t);
    const empty = await create("Post", { title: "Empty" });
    await owner.mutation(api.entries.publish, { entryId: empty });
    const rated = await create("Post", { title: "Rated", rating: 5 });

    expect(
      await errorCode(
        changeSchema(owner, environmentId, [
          {
            op: "updateField",
            modelId: postModel.id,
            fieldId: "fld_rating",
            patch: { required: true },
            migrationValue: "three",
          },
        ]),
      ),
    ).toBe("INVALID_SCHEMA");
    await changeSchema(owner, environmentId, [
      {
        op: "updateField",
        modelId: postModel.id,
        fieldId: "fld_rating",
        patch: { required: true },
        migrationValue: 3,
      },
    ]);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await get(empty)).toMatchObject({ rating: 3 });
    expect(await get(rated)).toMatchObject({ rating: 5 });
    const published = await owner.query(api.entries.get, {
      entryId: empty,
      stage: "PUBLISHED",
      locale: "en",
    });
    expect(published?.data).toMatchObject({ rating: 3 });
  });
});

describe("slug templates: the stored last output", () => {
  it("builds a slug only from what the writer can read", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId, create, get } = await setup(t);
    const open = await create("Category", { name: "Open", slug: "open" });
    const secret = await create("Category", { name: "Secret", slug: "secret" });
    const permissions = ["content:read", "content:create", "content:update"];
    const limited = await addRoleMember(t, owner, projectId, "limited", {
      permissions,
      contentRules: [
        {
          actions: ["read"],
          modelIds: ["mdl_cat"],
          where: [{ fieldId: "fld_cat_slug", op: "not", value: "secret" }],
        },
        { actions: ["read"], modelIds: [postModel.id] },
      ],
    });
    const noSlugs = await addRoleMember(t, owner, projectId, "no-slugs", {
      permissions,
      fieldAccess: [{ modelId: "mdl_cat", fieldId: "fld_cat_slug", access: "hidden" }],
    });
    const noTitles = await addRoleMember(t, owner, projectId, "no-titles", {
      permissions,
      fieldAccess: [{ modelId: postModel.id, fieldId: "fld_title", access: "hidden" }],
    });
    const write = async (client: SessionClient, section: Id<"entries">) =>
      await get(
        await client.mutation(api.entries.create, {
          environmentId,
          modelApiId: "Post",
          data: { title: "Hello", section, settings: { columns: 1 } },
        }),
      );
    expect((await write(limited, open))?.path).toBe("open/hello");
    expect((await write(limited, secret))?.path ?? null).toBeNull();
    expect((await write(noSlugs, open))?.path ?? null).toBeNull();
    expect((await write(owner, secret))?.path).toBe("secret/hello");

    // Nor from the entry's own fields, when an emptied slug is made again.
    const entryId = await create("Post", { title: "Private", section: open });
    const clear = (client: SessionClient) =>
      client.mutation(api.entries.update, {
        entryId,
        locale: "en",
        data: { path: null, slug: null },
      });
    await clear(noTitles);
    const cleared = await get(entryId);
    expect([cleared?.path ?? null, cleared?.slug ?? null]).toEqual([null, null]);
    await clear(owner);
    expect(await get(entryId)).toMatchObject({ path: "open/private", slug: "private" });
  });

  it("keeps following after the referenced entry changed, without rewriting referrers", async () => {
    const t = newBackend();
    const { owner, create, get } = await setup(t);
    const update = (entryId: Id<"entries">, data: Record<string, unknown>) =>
      owner.mutation(api.entries.update, { entryId, locale: "en", data });
    const guides = await create("Category", { name: "Guides", slug: "guides" });
    const post = await create("Post", { title: "Hello World", section: guides });

    // Renaming the category leaves the post's URL alone...
    await update(guides, { slug: "how-to" });
    expect(await get(post)).toMatchObject({ path: "guides/hello-world" });
    // ...and the post's own next save picks it up: the slug is still the template's last output.
    await update(post, { title: "Hello Again" });
    expect(await get(post)).toMatchObject({ path: "how-to/hello-again" });

    // A typed slug stays, even one the template could have made, and when it's sent back as is.
    await update(post, { path: "how-to/typed" });
    await update(post, { title: "Typed", path: "how-to/typed" });
    expect(await get(post)).toMatchObject({ path: "how-to/typed" });
    // Clearing it hands it back to the template.
    await update(post, { path: null });
    expect(await get(post)).toMatchObject({ path: "how-to/typed" });
    await update(post, { title: "Back" });
    expect(await get(post)).toMatchObject({ path: "how-to/back" });

    // A slug typed on create is never the template's.
    const typed = await create("Post", { title: "Mine", section: guides, path: "how-to/mine" });
    await update(typed, { title: "Still mine" });
    expect(await get(typed)).toMatchObject({ path: "how-to/mine" });
  });

  it("survives the trash and an environment clone: both slugs keep following", async () => {
    const t = newBackend();
    const { owner, environmentId, create, get } = await setup(t);
    const guides = await create("Category", { name: "Guides", slug: "guides" });
    const followed = await create("Post", { title: "Followed", section: guides });
    const typed = await create("Post", { title: "Typed", section: guides, path: "by/hand" });

    const { environmentId: staging } = await owner.mutation(api.environments.clone, {
      sourceEnvironmentId: environmentId,
      apiId: "staging",
      displayName: "Staging",
      includeContent: true,
      includeVersions: false,
      includeFreezes: false,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const cloned = await owner.query(api.entries.list, {
      environmentId: staging,
      modelApiId: "Post",
      stage: "DRAFT",
      locale: "en",
      paginationOpts: { numItems: 10, cursor: null },
    });
    for (const entry of cloned.page) {
      await owner.mutation(api.entries.update, {
        entryId: entry.id as Id<"entries">,
        locale: "en",
        data: { title: `${entry.data.title} Two` },
      });
    }
    const after = await owner.query(api.entries.list, {
      environmentId: staging,
      modelApiId: "Post",
      stage: "DRAFT",
      locale: "en",
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(after.page.map((entry) => entry.data.path).sort()).toEqual([
      "by/hand",
      "guides/followed-two",
    ]);

    for (const entryId of [followed, typed]) {
      await owner.mutation(api.entries.remove, { entryId });
      await owner.mutation(api.trash.restore, { entryId, published: false });
      await owner.mutation(api.entries.update, {
        entryId,
        locale: "en",
        data: { title: "Restored" },
      });
    }
    expect(await get(followed)).toMatchObject({ path: "guides/restored" });
    expect(await get(typed)).toMatchObject({ path: "by/hand" });
  });

  it("gives its last segment to a hierarchy's path", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setup(t);
    await changeSchema(owner, environmentId, [
      {
        op: "createModel",
        model: {
          id: "mdl_page",
          apiId: "Page",
          pluralApiId: "Pages",
          displayName: "Page",
          kind: "model",
          hierarchical: true,
          fields: [
            field({ id: "fld_page_title", apiId: "title", type: "string" }),
            field({
              id: "fld_page_slug",
              apiId: "slug",
              type: "slug",
              config: { slugTemplate: "pages/{fld_page_title}" },
            }),
          ],
        },
      },
    ]);
    const page = (title: string) =>
      owner.mutation(api.entries.create, { environmentId, modelApiId: "Page", data: { title } });
    const docs = await page("Docs");
    const install = await page("Install");
    await owner.mutation(api.hierarchy.move, { entryId: install, parentId: docs, index: 0 });
    await owner.mutation(api.entries.publish, { entryId: docs });
    await owner.mutation(api.entries.publish, { entryId: install });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const { token } = await owner.mutation(api.apiTokens.create, {
      environmentId,
      name: "Read",
      permissions: ["content:read"],
      stages: ["PUBLISHED"],
    });
    const response = await t.fetch("/graphql", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query: `{ pages(where: { path: "/docs/install" }) { slug path } }` }),
    });
    expect(await response.json()).toEqual({
      data: { pages: [{ slug: "pages/install", path: "/docs/install" }] },
    });
  });
});

describe("colors in rich text's embedded components (FT-10)", () => {
  it("read as color objects over REST, with and without populate", async () => {
    const t = newBackend();
    const { owner, environmentId, create } = await setup(t);
    await changeSchema(owner, environmentId, [
      {
        op: "createModel",
        model: {
          id: "mdl_callout",
          apiId: "Callout",
          pluralApiId: "Callouts",
          displayName: "Callout",
          kind: "component",
          fields: [field({ id: "fld_tone", apiId: "tone", type: "color" })],
        },
      },
      {
        op: "addField",
        modelId: postModel.id,
        field: field({
          id: "fld_story",
          apiId: "story",
          type: "richText",
          config: { allowedComponentIds: ["mdl_callout"] },
        }),
      },
    ]);
    const entryId = await create("Post", {
      title: "Story",
      story: {
        type: "doc",
        content: [
          { type: "componentEmbed", attrs: { component: "Callout", data: { tone: "#ff0000" } } },
        ],
      },
    });
    await owner.mutation(api.entries.publish, { entryId });
    const { token } = await owner.mutation(api.apiTokens.create, {
      environmentId,
      name: "Read",
      permissions: ["content:read"],
      stages: ["PUBLISHED"],
    });
    const headers = { Authorization: `Bearer ${token}` };
    for (const query of ["select=story", "select=story&populate=1"]) {
      const rest = await (await t.fetch(`/rest/v1/posts?${query}`, { headers })).json();
      expect(rest.data[0].fields.story.content[0].attrs.data.tone).toEqual({
        hex: "#ff0000",
        css: "rgb(255 0 0)",
        rgba: { r: 255, g: 0, b: 0, a: 1 },
      });
    }
  });
});

describe("reference and asset checks on save", () => {
  it("cover only what the save changed; publishing reports the rest", async () => {
    const t = newBackend();
    const { owner, environmentId, create, get } = await setup(t);
    await changeSchema(owner, environmentId, [
      {
        op: "createModel",
        model: {
          id: "mdl_card",
          apiId: "Card",
          pluralApiId: "Cards",
          displayName: "Card",
          kind: "component",
          fields: [
            field({ id: "fld_card_label", apiId: "label", type: "string" }),
            field({
              id: "fld_card_link",
              apiId: "link",
              type: "reference",
              config: { allowedModelIds: ["mdl_cat"] },
            }),
          ],
        },
      },
      {
        op: "addField",
        modelId: postModel.id,
        field: field({
          id: "fld_cards",
          apiId: "cards",
          type: "component",
          list: true,
          config: { allowedComponentIds: ["mdl_card"] },
        }),
      },
    ]);
    const gone = await create("Category", { name: "Gone", slug: "gone" });
    const kept = await create("Category", { name: "Kept", slug: "kept" });
    const post = await create("Post", {
      title: "Cards",
      section: gone,
      cards: [{ component: "Card", data: { label: "Old", link: gone } }],
    });
    await owner.mutation(api.entries.remove, { entryId: gone });
    const update = (data: Record<string, unknown>) =>
      owner.mutation(api.entries.update, { entryId: post, locale: "en", data });
    type Card = { id?: string; component: string; data: Record<string, unknown> };
    const cards = async () => ((await get(post))?.cards ?? []) as Card[];

    // The whole form sent back, another field of the old item edited, an item added: all saved.
    const [old] = await cards();
    if (!old) throw new Error("the card wasn't stored");
    await update({ title: "Cards 2", section: gone, cards: [old] });
    await update({
      cards: [
        { ...old, data: { ...old.data, label: "Renamed" } },
        { component: "Card", data: { label: "New", link: kept } },
      ],
    });
    expect((await cards()).map((card) => card.data.label)).toEqual(["Renamed", "New"]);

    // What the save itself sets is still checked, with its path.
    const current = await cards();
    expect(
      await validationErrors(
        update({ cards: [...current, { component: "Card", data: { label: "Bad", link: gone } }] }),
      ),
    ).toEqual([expect.objectContaining({ path: "cards[2].link", code: "type" })]);

    // Publishing checks everything.
    const errors = await validationErrors(owner.mutation(api.entries.publish, { entryId: post }));
    expect(errors.map((error) => error.path).sort()).toEqual(["cards[0].link", "section"]);
  });
});
