import { mockModel } from "@convex-dev/agent";
import type { ModelDef } from "@zelto/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addMember,
  changeSchema,
  errorCode,
  field,
  newBackend,
  postModel,
  setupProject,
  signUp,
} from "../test/setup";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";

let model = mockModel({ content: [{ type: "text", text: "unused" }] });
vi.mock("./lib/ai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lib/ai")>()),
  aiModel: () => model,
}));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** A PNG header for a width × height image: enough for the size reader. */
const png = (width: number, height: number, salt = 0) =>
  new Uint8Array([
    0x89,
    0x50,
    0x4e,
    0x47,
    0x0d,
    0x0a,
    0x1a,
    0x0a,
    0,
    0,
    0,
    13,
    0x49,
    0x48,
    0x44,
    0x52,
    0,
    0,
    width >> 8,
    width & 0xff,
    0,
    0,
    height >> 8,
    height & 0xff,
    8,
    6,
    0,
    0,
    salt,
  ]);

const seoModel: ModelDef = {
  id: "mdl_seo",
  apiId: "Seo",
  pluralApiId: "Seos",
  displayName: "SEO",
  kind: "component",
  fields: [field({ id: "fld_ogimage", apiId: "ogImage", displayName: "OG image", type: "asset" })],
};

const pageModel: ModelDef = {
  id: "mdl_page",
  apiId: "Page",
  pluralApiId: "Pages",
  displayName: "Page",
  kind: "model",
  titleFieldId: "fld_name",
  fields: [
    field({ id: "fld_name", apiId: "name", type: "string" }),
    field({
      id: "fld_content",
      apiId: "content",
      displayName: "Content",
      type: "richText",
      config: { allowedModelIds: ["mdl_post"] },
    }),
  ],
};

async function setup() {
  vi.useFakeTimers();
  const t = newBackend();
  const project = await setupProject(t);
  const { owner, environmentId } = project;
  await changeSchema(owner, environmentId, [
    { op: "createModel", model: seoModel },
    { op: "createModel", model: postModel },
    {
      op: "addField",
      modelId: postModel.id,
      field: field({ id: "fld_cover", apiId: "cover", displayName: "Cover", type: "asset" }),
    },
    {
      op: "addField",
      modelId: postModel.id,
      field: field({
        id: "fld_seo",
        apiId: "seo",
        displayName: "SEO",
        type: "component",
        config: { allowedComponentIds: ["mdl_seo"] },
      }),
    },
    { op: "createModel", model: pageModel },
  ]);
  const upload = async (bytes: Uint8Array<ArrayBuffer>, fileName: string, type = "image/png") => {
    const storageId = await t.run((ctx) => ctx.storage.store(new Blob([bytes], { type })));
    return (await owner.mutation(api.assets.create, { environmentId, storageId, fileName }))
      .assetId;
  };
  const list = (args: Record<string, unknown> = {}) =>
    owner.query(api.assets.list, {
      environmentId,
      paginationOpts: { numItems: 50, cursor: null },
      ...args,
    });
  return { t, ...project, upload, list };
}

describe("asset folders", () => {
  it("creates, renames, moves and deletes folders, keeping the tree valid", async () => {
    const { owner, environmentId, upload, list } = await setup();
    const marketing = await owner.mutation(api.assetFolders.create, {
      environmentId,
      name: "Marketing",
    });
    const banners = await owner.mutation(api.assetFolders.create, {
      environmentId,
      name: " Banners ",
      parentId: marketing,
    });
    expect(
      await errorCode(
        owner.mutation(api.assetFolders.create, { environmentId, name: "marketing" }),
      ),
    ).toBe("CONFLICT");
    expect(
      await errorCode(owner.mutation(api.assetFolders.create, { environmentId, name: "a/b" })),
    ).toBe("VALIDATION_FAILED");
    await owner.mutation(api.assetFolders.rename, { folderId: banners, name: "Heroes" });

    // A folder can't move into itself or its own subfolder.
    expect(
      await errorCode(
        owner.mutation(api.assetFolders.move, { folderId: marketing, parentId: banners }),
      ),
    ).toBe("VALIDATION_FAILED");
    await owner.mutation(api.assetFolders.move, { folderId: banners, parentId: null });
    await owner.mutation(api.assetFolders.move, { folderId: marketing, parentId: banners });
    expect(await owner.query(api.assetFolders.list, { environmentId })).toMatchObject([
      { name: "Heroes" },
      { name: "Marketing", parentId: banners },
    ]);

    // Assets go into folders and are listed by folder.
    const hero = await upload(png(10, 10), "hero.png");
    const loose = await upload(png(20, 20), "loose.png");
    await owner.mutation(api.assets.moveMany, { assetIds: [hero], folderId: marketing });
    expect((await list({ folderId: marketing })).page.map((a) => a._id)).toEqual([hero]);
    expect((await list({ folderId: "root" })).page.map((a) => a._id)).toEqual([loose]);

    // Non-empty folders are only deleted by moving their contents up.
    expect(await errorCode(owner.mutation(api.assetFolders.remove, { folderId: banners }))).toBe(
      "CONFLICT",
    );
    await owner.mutation(api.assetFolders.remove, { folderId: marketing, moveContentsUp: true });
    expect((await list({ folderId: banners })).page.map((a) => a._id)).toEqual([hero]);
    await owner.mutation(api.assetFolders.remove, { folderId: banners, moveContentsUp: true });
    expect(await owner.query(api.assetFolders.list, { environmentId })).toEqual([]);
    expect((await list({ folderId: "root" })).page).toHaveLength(2);
  });
});

describe("asset tags and saved searches", () => {
  it("normalizes tags, filters and autocompletes by them, and edits them in bulk", async () => {
    const { owner, environmentId, upload, list } = await setup();
    const sky = await upload(png(10, 10), "sky.png");
    const sea = await upload(png(20, 20), "sea.png");
    await owner.mutation(api.assets.update, { assetId: sky, tags: ["Blue  Sky", "nature"] });
    await owner.mutation(api.assets.tagMany, { assetIds: [sky, sea], add: ["Nature", "hero"] });
    expect((await owner.query(api.assets.get, { assetId: sky }))?.tags).toEqual([
      "blue sky",
      "hero",
      "nature",
    ]);
    expect(await owner.query(api.assetTags.list, { environmentId })).toEqual([
      { tag: "hero", count: 2 },
      { tag: "nature", count: 2 },
      { tag: "blue sky", count: 1 },
    ]);
    expect(await owner.query(api.assetTags.list, { environmentId, prefix: "bl" })).toEqual([
      { tag: "blue sky", count: 1 },
    ]);
    expect((await list({ tags: ["Blue Sky"] })).page.map((a) => a._id)).toEqual([sky]);
    expect((await list({ search: "blue" })).page.map((a) => a._id)).toEqual([sky]);

    await owner.mutation(api.assets.tagMany, { assetIds: [sea], remove: ["hero"] });
    await owner.mutation(api.assetTags.remove, { environmentId, tag: "nature" });
    expect((await list({ tags: ["nature", "hero"] })).page.map((a) => a._id)).toEqual([sky]);
    expect((await owner.query(api.assets.get, { assetId: sea }))?.tags).toEqual([]);
  });

  it("keeps personal saved searches private and shares shared ones", async () => {
    const { t, owner, projectId, environmentId } = await setup();
    const editor = await addMember(t, projectId, "editor", "editor");
    const viewer = await addMember(t, projectId, "viewer", "viewer");
    const mine = await editor.mutation(api.assetSearches.create, {
      environmentId,
      name: "My heroes",
      shared: false,
      filters: { tags: ["Hero"], kind: "image", text: "  launch " },
    });
    await owner.mutation(api.assetSearches.create, {
      environmentId,
      name: "Team images",
      shared: true,
      filters: { kind: "image", folderId: "root" },
    });
    expect(await editor.query(api.assetSearches.list, { environmentId })).toMatchObject([
      { name: "My heroes", mine: true, filters: { tags: ["hero"], text: "launch" } },
      { name: "Team images", mine: false, shared: true },
    ]);
    expect(
      (await viewer.query(api.assetSearches.list, { environmentId })).map((s) => s.name),
    ).toEqual(["Team images"]);
    // Viewers may keep searches for themselves but not share them.
    expect(
      await errorCode(
        viewer.mutation(api.assetSearches.create, {
          environmentId,
          name: "Mine",
          shared: true,
          filters: {},
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(await errorCode(owner.mutation(api.assetSearches.remove, { searchId: mine }))).toBe(
      "NOT_FOUND",
    );
    await editor.mutation(api.assetSearches.remove, { searchId: mine });
    expect(await editor.query(api.assetSearches.list, { environmentId })).toHaveLength(1);
  });
});

describe("asset usage", () => {
  it("finds assets in asset fields, components and through rich text embeds, per stage", async () => {
    const { owner, environmentId, upload } = await setup();
    const cover = await upload(png(10, 10), "cover.png");
    const og = await upload(png(20, 20), "og.png");
    const postId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: {
        title: "Launch",
        cover,
        seo: { component: "Seo", data: { ogImage: og } },
      },
    });
    const pageId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Page",
      data: {
        name: "Home",
        content: {
          type: "doc",
          content: [{ type: "embed", attrs: { entryId: postId } }],
        },
      },
    });
    const usage = (assetId: Id<"assets">) => owner.query(api.assetUsages.usage, { assetId });

    expect(await usage(cover)).toEqual({
      entries: [
        {
          entryId: postId,
          modelApiId: "Post",
          modelName: "Post",
          title: "Launch",
          stages: ["DRAFT"],
          locales: ["*"],
          fields: ["Cover"],
        },
      ],
      embeddedIn: [
        {
          entryId: pageId,
          modelApiId: "Page",
          modelName: "Page",
          title: "Home",
          via: { entryId: postId, modelApiId: "Post", modelName: "Post", title: "Launch" },
          field: "Content",
        },
      ],
      hidden: 0,
    });
    expect((await usage(og)).entries[0]?.fields).toEqual(["SEO › OG image"]);

    await owner.mutation(api.entries.publish, { entryId: postId });
    expect((await usage(cover)).entries[0]?.stages.sort()).toEqual(["DRAFT", "PUBLISHED"]);

    // Taking the asset out of the draft leaves the published usage.
    await owner.mutation(api.entries.update, {
      entryId: postId,
      locale: "en",
      data: { cover: null },
    });
    expect((await usage(cover)).entries[0]?.stages).toEqual(["PUBLISHED"]);
    await owner.mutation(api.entries.unpublish, { entryId: postId });
    expect((await usage(cover)).entries).toEqual([]);
  });

  it("backfills usage rows for documents written before tracking", async () => {
    const { t, owner, environmentId, upload } = await setup();
    const cover = await upload(png(10, 10), "cover.png");
    await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title: "Old", cover },
    });
    await t.run(async (ctx) => {
      for (const row of await ctx.db.query("assetUsages").collect()) await ctx.db.delete(row._id);
    });
    expect((await owner.query(api.assetUsages.usage, { assetId: cover })).entries).toEqual([]);
    await t.mutation(internal.assetUsages.backfill, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect((await owner.query(api.assetUsages.usage, { assetId: cover })).entries).toHaveLength(1);
  });
});

describe("replacing files", () => {
  it("keeps the id and URL, recomputes metadata and keeps the old file as history", async () => {
    const { t, owner, environmentId, upload } = await setup();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("ok")),
    );
    for (const includePayload of [true, false]) {
      await owner.mutation(api.webhooks.create, {
        environmentId,
        name: "Asset sync",
        url: "https://hooks.example.com/assets",
        enabled: true,
        events: ["asset.replace"],
        modelIds: [],
        stages: [],
        includePayload,
      });
    }
    const assetId = await upload(png(640, 480), "hero.png");
    await owner.mutation(api.assets.update, {
      assetId,
      tags: ["hero"],
      alt: "A hill",
      locale: "en",
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const before = await owner.query(api.assets.get, { assetId });

    const replacement = await t.run((ctx) =>
      ctx.storage.store(new Blob([png(1200, 800, 7)], { type: "image/png" })),
    );
    await owner.mutation(api.assets.replaceFile, {
      assetId,
      storageId: replacement,
      fileName: "hero-v2.png",
      focalPoint: { x: 0.3, y: 0.4 },
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    // The `asset.replace` webhook carries both files' hashes, and their names with entry data.
    const deliveries = await t.run((ctx) => ctx.db.query("webhookDeliveries").collect());
    expect(deliveries.map((delivery) => delivery.event)).toEqual([
      "asset.replace",
      "asset.replace",
    ]);
    const files = {
      id: assetId,
      mimeType: "image/png",
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      previousSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    };
    expect(deliveries.map((delivery) => JSON.parse(delivery.body).asset)).toEqual([
      { ...files, fileName: "hero-v2.png", previousFileName: "hero.png" },
      files,
    ]);
    const after = await owner.query(api.assets.get, { assetId });
    expect(after).toMatchObject({
      _id: assetId,
      fileName: "hero-v2.png",
      width: 1200,
      height: 800,
      tags: ["hero"],
      alt: { en: "A hill" },
      focalPoint: { x: 0.3, y: 0.4 },
      focalPointAuto: true,
      previousFiles: [{ fileName: "hero.png", size: before?.size }],
    });
    expect(after?.url).not.toBe(before?.url);
    // The stable URL only depends on the id and file name.
    expect(after?.publicUrl).toMatch(new RegExp(`/assets/${assetId}/hero-v2\\.png$`));
    expect(await t.run((ctx) => ctx.db.system.query("_storage").collect())).toHaveLength(2);

    // The same file again, or another kind of file, is refused.
    const same = await t.run((ctx) =>
      ctx.storage.store(new Blob([png(1200, 800, 7)], { type: "image/png" })),
    );
    expect(
      await errorCode(owner.mutation(api.assets.replaceFile, { assetId, storageId: same })),
    ).toBe("VALIDATION_FAILED");
    const pdf = await t.run((ctx) =>
      ctx.storage.store(new Blob(["%PDF-1.7"], { type: "application/pdf" })),
    );
    expect(
      await errorCode(owner.mutation(api.assets.replaceFile, { assetId, storageId: pdf })),
    ).toBe("VALIDATION_FAILED");

    // Deleting the asset deletes its history too.
    await owner.mutation(api.assets.remove, { assetId });
    await t.run(async (ctx) => {
      for (const file of await ctx.db.system.query("_storage").collect()) {
        if (file._id === same || file._id === pdf) await ctx.storage.delete(file._id);
      }
    });
    expect(await t.run((ctx) => ctx.db.system.query("_storage").collect())).toHaveLength(0);
  });
});

describe("replacing a live file", () => {
  it("needs content:publish once an entry outside DRAFT uses the asset", async () => {
    const { t, owner, projectId, environmentId, upload } = await setup();
    const contributor = await addMember(t, projectId, "contributor", "contributor");
    const editor = await addMember(t, projectId, "editor", "editor");
    const store = (salt: number) =>
      t.run((ctx) => ctx.storage.store(new Blob([png(30, 30, salt)], { type: "image/png" })));
    await changeSchema(owner, environmentId, [
      {
        op: "addField",
        modelId: pageModel.id,
        field: field({
          id: "fld_body",
          apiId: "body",
          type: "richText",
          config: { allowAssetEmbeds: true },
        }),
      },
    ]);
    const cover = await upload(png(10, 10), "cover.png");
    const embedded = await upload(png(20, 20), "embedded.png");
    const postId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title: "Launch", cover },
    });
    const pageId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Page",
      data: {
        name: "Home",
        body: { type: "doc", content: [{ type: "assetEmbed", attrs: { assetId: embedded } }] },
      },
    });

    // Only drafts use them: a contributor fixes their own upload.
    for (const [salt, assetId] of [cover, embedded].entries()) {
      expect(await contributor.query(api.assets.canReplace, { assetId })).toBe(true);
      await contributor.mutation(api.assets.replaceFile, {
        assetId,
        storageId: await store(salt + 1),
      });
    }

    await owner.mutation(api.entries.publish, { entryId: postId });
    await owner.mutation(api.entries.publish, { entryId: pageId });
    for (const [salt, assetId] of [cover, embedded].entries()) {
      const before = await t.run((ctx) => ctx.db.get(assetId));
      const storageId = await store(salt + 3);
      expect(await contributor.query(api.assets.canReplace, { assetId })).toBe(false);
      await expect(
        contributor.mutation(api.assets.replaceFile, { assetId, storageId }),
      ).rejects.toMatchObject({
        data: { code: "FORBIDDEN", message: expect.stringContaining("content:publish") },
      });
      expect(
        await errorCode(
          contributor.action(api.assetUploads.start, {
            environmentId,
            fileName: "new.png",
            contentType: "image/png",
            size: 100,
            replaceAssetId: assetId,
          }),
        ),
      ).toBe("FORBIDDEN");
      expect((await t.run((ctx) => ctx.db.get(assetId)))?.sha256).toBe(before?.sha256);

      expect(await editor.query(api.assets.canReplace, { assetId })).toBe(true);
      await editor.mutation(api.assets.replaceFile, { assetId, storageId });
      expect((await t.run((ctx) => ctx.db.get(assetId)))?.storageId).toBe(storageId);
    }

    await owner.mutation(api.entries.unpublish, { entryId: postId });
    expect(await contributor.query(api.assets.canReplace, { assetId: cover })).toBe(true);
  });

  it("follows the role's publish stages and content rules, saying only yes or no", async () => {
    const { t, owner, projectId, environmentId, upload } = await setup();
    await owner.mutation(api.environments.updateLocales, {
      environmentId,
      defaultLocale: "en",
      locales: [
        { code: "en", displayName: "English", fallbacks: [] },
        { code: "de", displayName: "German", fallbacks: ["en"] },
      ],
    });
    await owner.mutation(api.stages.create, {
      environmentId,
      apiId: "QA",
      displayName: "QA",
      color: "#D97706",
    });
    await changeSchema(owner, environmentId, [
      {
        op: "addField",
        modelId: postModel.id,
        field: field({ id: "fld_photo", apiId: "photo", type: "asset", localized: true }),
      },
      {
        op: "addField",
        modelId: pageModel.id,
        field: field({ id: "fld_hero", apiId: "hero", type: "asset" }),
      },
    ]);
    const permissions = ["content:read", "content:update", "content:publish"];
    const memberWith = async (username: string, limits: Record<string, unknown>) => {
      const roleId = await owner.mutation(api.roles.create, {
        projectId,
        name: username,
        permissions,
        ...limits,
      });
      const client = await signUp(t, username);
      await client.mutation(api.instance.ensureMember, {});
      await t.run((ctx) =>
        ctx.db.insert("projectMembers", { projectId, userId: client.userId, roleId }),
      );
      return client;
    };
    const qa = await memberWith("qa", { publishStages: ["QA"] });
    const german = await memberWith("german", {
      contentRules: [{ actions: ["read", "publish"], modelIds: [postModel.id], locales: ["de"] }],
    });
    const can = (client: typeof qa, assetId: Id<"assets">) =>
      client.query(api.assets.canReplace, { assetId });
    let salt = 0;
    const replace = async (client: typeof qa, assetId: Id<"assets">) => {
      salt += 1;
      const storageId = await t.run((ctx) =>
        ctx.storage.store(new Blob([png(30, 30, salt)], { type: "image/png" })),
      );
      await client.mutation(api.assets.replaceFile, { assetId, storageId });
    };

    const shared = await upload(png(1, 1), "shared.png");
    const photo = await upload(png(2, 2), "photo.png");
    const hero = await upload(png(3, 3), "hero.png");
    const postId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      locale: "en",
      data: { title: "Hello", cover: shared },
    });
    await owner.mutation(api.entries.update, {
      entryId: postId,
      locale: "de",
      data: { title: "Hallo", photo },
    });
    const pageId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Page",
      data: { name: "Secret plans", hero },
    });

    // Only drafts: both may.
    for (const client of [qa, german]) expect(await can(client, shared)).toBe(true);
    await owner.mutation(api.entries.publish, { entryId: postId, toStage: "QA" });
    expect(await can(qa, shared)).toBe(true);
    await replace(qa, shared);
    await owner.mutation(api.entries.publish, { entryId: postId });
    await owner.mutation(api.entries.publish, { entryId: pageId });

    expect(await can(qa, shared)).toBe(false);
    expect(await errorCode(replace(qa, shared))).toBe("FORBIDDEN");
    // Used in German alone; the shared cover shows in English too.
    expect(await can(german, photo)).toBe(true);
    await replace(german, photo);
    expect(await can(german, shared)).toBe(false);
    expect(await errorCode(replace(german, shared))).toBe("FORBIDDEN");
    // An entry they can't read: nothing about it in the answer.
    expect(await can(german, hero)).toBe(false);
    await expect(replace(german, hero)).rejects.toMatchObject({
      data: {
        code: "FORBIDDEN",
        message: "This file is live in content your role can't publish, so you can't replace it",
      },
    });

    // Who can fetch a live file follows the same rules, and a limited role never opens one up.
    const allowed = (client: typeof qa, assetId: Id<"assets">) =>
      client.query(api.assets.allowedVisibilities, { assetId });
    const show = (
      client: typeof qa,
      assetId: Id<"assets">,
      visibility: "public" | "private" | "draft",
    ) => client.mutation(api.assets.update, { assetId, visibility });
    expect(await allowed(owner, shared)).toEqual(["private", "draft", "public"]);
    expect(await allowed(qa, shared)).toEqual(["public"]);
    expect(await errorCode(show(qa, shared, "private"))).toBe("FORBIDDEN");
    expect(await allowed(german, hero)).toEqual(["public"]);
    expect(await errorCode(show(german, hero, "private"))).toBe("FORBIDDEN");
    expect(await allowed(german, photo)).toEqual(["private", "draft", "public"]);
    await show(german, photo, "draft");
    expect(await allowed(german, photo)).toEqual(["private", "draft"]);
    expect(await errorCode(show(german, photo, "public"))).toBe("FORBIDDEN");
    await show(german, photo, "private");
    expect(await errorCode(show(german, photo, "draft"))).toBe("FORBIDDEN");
    // Everything but the visibility can change still.
    await german.mutation(api.assets.update, { assetId: photo, visibility: "private", alt: "A" });
    // Unused, so nobody publishes it: still not for a limited role to open up.
    const unused = await upload(png(4, 4), "unused.png");
    await show(qa, unused, "private");
    expect(await errorCode(show(german, unused, "public"))).toBe("FORBIDDEN");
    await show(qa, unused, "public");
    await show(owner, photo, "public");

    // More uses than are checked: refused for a limited role, whatever they are.
    await t.run(async (ctx) => {
      const use = (await ctx.db.query("assetUsages").collect()).find(
        (row) => row.assetId === photo && row.stage === "PUBLISHED",
      );
      const entry = await ctx.db.get(postId);
      if (!use || !entry) throw new Error("the photo isn't used");
      const { _id, _creationTime, ...row } = use;
      const { _id: _e, _creationTime: _c, ...copy } = entry;
      for (let i = 0; i < 200; i++) {
        await ctx.db.insert("assetUsages", {
          ...row,
          entryId: await ctx.db.insert("entries", copy),
        });
      }
    });
    expect(await can(german, photo)).toBe(false);
    expect(await can(owner, photo)).toBe(true);
  });
});

describe("private assets", () => {
  async function privateSetup() {
    const base = await setup();
    const { t, owner, environmentId, upload } = base;
    const assetId = await upload(png(10, 10), "secret.png");
    // Images are served once the location check has run (docs/ASSETS.md).
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const postId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title: "Launch", cover: assetId },
    });
    await owner.mutation(api.entries.publish, { entryId: postId });
    await owner.mutation(api.publicAccess.update, {
      environmentId,
      models: [{ modelId: postModel.id, stages: ["PUBLISHED"] }],
    });
    const { token } = await owner.mutation(api.apiTokens.create, {
      environmentId,
      name: "Site",
      permissions: ["content:read"],
      stages: ["PUBLISHED"],
    });
    const graphql = async (withToken: boolean) => {
      const response = await t.fetch("/graphql?project=demo", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(withToken ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({
          query: "{ posts { title cover { url private tags folder } } }",
        }),
      });
      return (await response.json()).data.posts[0];
    };
    return { ...base, assetId, postId, graphql };
  }

  it("is never exposed to tokenless reads, and tokens get signed URLs", async () => {
    const { owner, assetId, graphql } = await privateSetup();
    const open = await graphql(false);
    expect(open.cover.url).toMatch(new RegExp(`/assets/${assetId}/secret\\.png$`));
    expect(open.cover.private).toBe(false);

    await owner.mutation(api.assets.update, { assetId, visibility: "private" });
    expect((await graphql(false)).cover).toBeNull();
    const signed = await graphql(true);
    expect(signed.cover.private).toBe(true);
    expect(signed.cover.url).toContain(`/assets/signed/${assetId}/secret.png?exp=`);
    expect((await owner.query(api.assets.get, { assetId }))?.publicUrl).toBeNull();

    // "Private until published": public once a published entry uses it.
    await owner.mutation(api.assets.update, { assetId, visibility: "draft" });
    expect((await graphql(false)).cover.private).toBe(false);
  });

  it("needs content:publish to change visibility", async () => {
    const { t, projectId, assetId } = await privateSetup();
    const contributor = await addMember(t, projectId, "writer", "contributor");
    expect(
      await errorCode(contributor.mutation(api.assets.update, { assetId, visibility: "private" })),
    ).toBe("FORBIDDEN");
  });

  it("serves signed URLs until they expire, and refuses tampered ones", async () => {
    const { t, owner, assetId } = await privateSetup();
    await owner.mutation(api.assets.update, { assetId, visibility: "private" });
    // Just past the start of a minute, where rounding the expiry up adds the least.
    vi.setSystemTime(Math.ceil(Date.now() / 60_000) * 60_000 + 735);
    const before = Date.now();
    const { url, expiresAt } = await owner.mutation(api.assets.createSignedUrl, { assetId });
    const path = url.slice(url.indexOf("/assets/"));
    expect(expiresAt - before).toBeGreaterThanOrEqual(15 * 60 * 1000);
    expect(expiresAt - Date.now()).toBeLessThanOrEqual(16 * 60 * 1000);

    const ok = await t.fetch(path);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("Content-Type")).toBe("image/png");
    expect(ok.headers.get("Cache-Control")).toBe("private, no-store");
    expect(new Uint8Array(await ok.arrayBuffer())).toEqual(png(10, 10));

    expect((await t.fetch(path.replace(/sig=[^&]+/, "sig=forged"))).status).toBe(403);
    const otherExpiry = path.replace(/exp=(\d+)/, (_, exp) => `exp=${Number(exp) + 600}`);
    expect((await t.fetch(otherExpiry)).status).toBe(403);
    // The stable URL doesn't serve private assets.
    expect((await t.fetch(`/assets/${assetId}/secret.png`)).status).toBe(404);

    vi.setSystemTime(expiresAt + 1000);
    expect((await t.fetch(path)).status).toBe(403);
  });

  it("gives the files of an asset made private a new address, and leaves a clone's alone", async () => {
    const { t, owner, assetId } = await privateSetup();
    const replacement = await t.run((ctx) =>
      ctx.storage.store(new Blob([png(20, 20)], { type: "image/png" })),
    );
    await owner.mutation(api.assets.replaceFile, { assetId, storageId: replacement });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const filesOf = async (id: Id<"assets">) =>
      await t.run(async (ctx) => {
        const row = await ctx.db.get(id);
        return [row?.storageId, ...(row?.previousFiles ?? []).map((file) => file.storageId)];
      });
    const exists = async (id: Id<"_storage"> | undefined) =>
      await t.run(async (ctx) => id !== undefined && (await ctx.db.system.get(id)) !== null);
    const [current, previous] = await filesOf(assetId);
    // A clone shares the current file; replaced files stay with the source.
    const cloneId = await t.run(async (ctx) => {
      const row = await ctx.db.get(assetId);
      if (!row) throw new Error("no asset");
      const { _id, _creationTime, previousFiles: _previous, ...copy } = row;
      return await ctx.db.insert("assets", copy);
    });

    await owner.mutation(api.assets.update, { assetId, visibility: "private" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const moved = await filesOf(assetId);
    expect(moved).toHaveLength(2);
    expect(moved).not.toContain(current);
    expect(moved).not.toContain(previous);
    expect(await Promise.all(moved.map(exists))).toEqual([true, true]);
    expect(await exists(previous)).toBe(false);
    expect(await filesOf(cloneId)).toEqual([current]);
    expect(await exists(current)).toBe(true);
    expect((await t.run((ctx) => ctx.db.get(assetId)))?.retiring).toBeUndefined();

    // The clone's address goes when the clone is made private too.
    await owner.mutation(api.assets.update, { assetId: cloneId, visibility: "private" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await exists(current)).toBe(false);
  });

  it("leaves a file that was public only to assets that are", async () => {
    const { t, owner, assetId } = await privateSetup();
    const clone = async () =>
      await t.run(async (ctx) => {
        const row = await ctx.db.get(assetId);
        if (!row) throw new Error("no asset");
        const { _id, _creationTime, ...copy } = row;
        return await ctx.db.insert("assets", copy);
      });
    const fileOf = async (id: Id<"assets">) =>
      await t.run(async (ctx) => (await ctx.db.get(id))?.storageId);
    const setVisibility = async (id: Id<"assets">, visibility: "public" | "private") => {
      await owner.mutation(api.assets.update, { assetId: id, visibility });
      await t.finishAllScheduledFunctions(vi.runAllTimers);
    };
    await setVisibility(assetId, "private");
    const [privateClone, publicClone] = [await clone(), await clone()];
    const shared = await fileOf(assetId);
    await setVisibility(assetId, "public");
    await setVisibility(publicClone, "public");
    expect(await fileOf(privateClone)).toBe(shared);

    await setVisibility(assetId, "private");
    expect(await fileOf(publicClone)).toBe(shared);
    const files = [await fileOf(assetId), await fileOf(privateClone), shared];
    expect(new Set(files).size).toBe(3);

    // Deleting a public asset leaves no private one at its file either.
    const last = await t.run(async (ctx) => {
      const row = await ctx.db.get(publicClone);
      if (!row) throw new Error("no asset");
      const { _id, _creationTime, ...copy } = row;
      return await ctx.db.insert("assets", { ...copy, visibility: "private", ownAddress: true });
    });
    await owner.mutation(api.assets.remove, { assetId: publicClone });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await fileOf(last)).not.toBe(shared);
    expect(await t.run(async (ctx) => shared && (await ctx.db.system.get(shared)) !== null)).toBe(
      false,
    );
  });

  it("streams a part of a file by reading up to its end, without slicing the file", async () => {
    const { t, owner, upload } = await privateSetup();
    const bytes = Uint8Array.from({ length: 300_000 }, (_, i) => (i * 7 + (i >> 12)) % 251);
    const assetId = await upload(bytes, "film.mp4", "video/mp4");
    await owner.mutation(api.assets.update, { assetId, visibility: "private" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const { url } = await owner.mutation(api.assets.createSignedUrl, { assetId });
    const path = url.slice(url.indexOf("/assets/"));
    let read = 0;
    const slice = vi.spyOn(Blob.prototype, "slice");
    const stream = vi.spyOn(Blob.prototype, "stream").mockImplementation(
      () =>
        new ReadableStream({
          pull(controller) {
            if (read >= bytes.length) return controller.close();
            controller.enqueue(bytes.slice(read, read + 10_000));
            read += 10_000;
          },
        }),
    );
    for (const [range, start, end] of [
      ["bytes=0-", 0, 299_999],
      ["bytes=5-9", 5, 9],
      ["bytes=9990-20005", 9_990, 20_005],
      ["bytes=-7", 299_993, 299_999],
      ["bytes=250000-999999", 250_000, 299_999],
    ] as const) {
      read = 0;
      const response = await t.fetch(path, { headers: { Range: range } });
      expect(response.status).toBe(206);
      expect(response.headers.get("Content-Range")).toBe(`bytes ${start}-${end}/300000`);
      expect(response.headers.get("Content-Length")).toBe(String(end - start + 1));
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes.slice(start, end + 1));
      // A stream reads one chunk ahead.
      expect(read).toBeLessThanOrEqual(end + 20_001);
    }
    expect(slice).not.toHaveBeenCalled();
    slice.mockRestore();
    stream.mockRestore();
  });

  it("moves the file of a copy made before the source's file had moved", async () => {
    const { t, owner, assetId, environmentId } = await privateSetup();
    const original = await t.run(async (ctx) => {
      const storageId = (await ctx.db.get(assetId))?.storageId;
      if (!storageId) throw new Error("no file");
      // Made private a moment ago: the move hasn't run yet.
      await ctx.db.patch(assetId, {
        visibility: "private",
        retiring: { files: [{ storageId }], since: Date.now() },
      });
      return storageId;
    });
    const { environmentId: copyId } = await owner.mutation(api.environments.clone, {
      sourceEnvironmentId: environmentId,
      apiId: "staging",
      displayName: "Staging",
      includeContent: true,
      includeVersions: false,
      includeFreezes: false,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const copy = await t.run((ctx) =>
      ctx.db
        .query("assets")
        .withIndex("by_env", (q) => q.eq("environmentId", copyId))
        .unique(),
    );
    expect(copy?.visibility).toBe("private");
    expect(copy?.storageId).not.toBe(original);
    expect(copy?.retiring).toBeUndefined();
    await t.action(internal.assetMigration.relocate, { assetId });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.run((ctx) => ctx.db.system.get(original))).toBeNull();
  });

  it("tries a failed move again, then reports it on the health page", async () => {
    const { t, owner, projectId, assetId } = await privateSetup();
    // A file in a bucket the deployment can't reach.
    await t.run((ctx) =>
      ctx.db.patch(assetId, { storageId: undefined, objectKey: "assets/x/secret.png" }),
    );
    const failing = vi.fn(async () => {
      throw new Error("unreachable");
    });
    vi.stubEnv("R2_BUCKET", "files");
    vi.stubEnv("R2_ENDPOINT", "http://127.0.0.1:9");
    vi.stubEnv("R2_ACCESS_KEY_ID", "key");
    vi.stubEnv("R2_SECRET_ACCESS_KEY", "secret");
    vi.stubGlobal("fetch", failing);
    await owner.mutation(api.assets.update, { assetId, visibility: "private" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(failing).toHaveBeenCalledTimes(5);
    const report = await owner.query(api.health.details, { projectId });
    expect(report.checks.find((check) => check.id === "privateFiles")).toMatchObject({
      status: "error",
      issues: [{ message: "1 asset at an old address (last: secret.png: unreachable)" }],
    });
    // Public again, nothing has to move anymore.
    await owner.mutation(api.assets.update, { assetId, visibility: "public" });
    const after = await owner.query(api.health.details, { projectId });
    expect(after.checks.find((check) => check.id === "privateFiles")?.status).toBe("ok");
  });

  it("streams a private-until-published file while it's live, whole or in part", async () => {
    const { t, owner, assetId, postId } = await privateSetup();
    await owner.mutation(api.assets.update, { assetId, visibility: "draft" });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const path = `/assets/${assetId}/secret.png`;
    const live = await t.fetch(path, { redirect: "manual" });
    expect(live.status).toBe(200);
    expect(live.headers.get("Cache-Control")).toBe("public, max-age=300");
    expect(new Uint8Array(await live.arrayBuffer())).toEqual(png(10, 10));
    const part = await t.fetch(path, { headers: { Range: "bytes=2-5" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("Content-Range")).toBe(`bytes 2-5/${png(10, 10).length}`);
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(png(10, 10).slice(2, 6));
    expect((await owner.query(api.assets.get, { assetId }))?.url).toContain("/assets/signed/");
    await owner.mutation(api.entries.unpublish, { entryId: postId });
    expect((await t.fetch(path, { redirect: "manual" })).status).toBe(404);
  });

  it("serves only safe types inline, with nosniff and a sandbox CSP", async () => {
    const { t, owner, upload } = await privateSetup();
    const served = async (bytes: string, fileName: string, type: string) => {
      const assetId = await upload(new TextEncoder().encode(bytes), fileName, type);
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      const { url } = await owner.mutation(api.assets.createSignedUrl, { assetId });
      return (await t.fetch(url.slice(url.indexOf("/assets/")))).headers;
    };
    const html = await served("<script>alert(1)</script>", "x.html", "text/html");
    expect(html.get("Content-Disposition")).toBe("attachment; filename*=UTF-8''x.html");
    expect(html.get("X-Content-Type-Options")).toBe("nosniff");
    expect(html.get("Content-Security-Policy")).toMatch(/^sandbox; default-src 'none'/);
    const svg = await served("<svg xmlns='http://www.w3.org/2000/svg'/>", "x.svg", "image/svg+xml");
    expect(svg.get("Content-Disposition")).toMatch(/^attachment;/);
    // Still typed as SVG, so the Studio's <img> previews show it.
    expect(svg.get("Content-Type")).toBe("image/svg+xml");
    const pdf = await served("%PDF-1.4", "x.pdf", "application/pdf");
    expect(pdf.get("Content-Disposition")).toMatch(/^inline;/);
    expect(pdf.get("X-Content-Type-Options")).toBe("nosniff");
  });
});

describe("AI for assets", () => {
  it("suggests new, normalized tags from the image without saving them", async () => {
    const { owner, upload } = await setup();
    const assetId = await upload(png(10, 10), "beach.png");
    await owner.mutation(api.assets.update, { assetId, tags: ["beach"] });
    model = mockModel({
      content: [
        {
          type: "text",
          text: JSON.stringify({ tags: ["Beach", "Summer  Sun", "summer sun", "ocean, waves"] }),
        },
      ],
    });
    expect(await owner.action(api.assetAi.suggestTags, { assetId })).toEqual([
      "summer sun",
      "ocean waves",
    ]);
    expect((await owner.query(api.assets.get, { assetId }))?.tags).toEqual(["beach"]);
    const prompt = JSON.stringify("doGenerateCalls" in model ? model.doGenerateCalls : null);
    expect(prompt).toContain("Prefer these existing tags where they fit: beach");

    model = mockModel({
      content: [{ type: "text", text: JSON.stringify({ x: 1.4, y: 0.25 }) }],
    });
    expect(await owner.action(api.assetAi.suggestFocalPoint, { assetId })).toEqual({
      x: 1,
      y: 0.25,
    });
  });
});
