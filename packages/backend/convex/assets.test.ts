import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addMember,
  changeSchema,
  errorCode,
  field,
  newBackend,
  postModel,
  setupProject,
} from "../test/setup";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** A PNG header for a 640×480 image: enough for the size reader. */
const png = () =>
  new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 2,
    0x80, 0, 0, 1, 0xe0, 8, 6, 0, 0, 0,
  ]);

async function setup() {
  vi.useFakeTimers();
  const t = newBackend();
  const project = await setupProject(t);
  const { owner, environmentId } = project;
  await changeSchema(owner, environmentId, [
    { op: "createModel", model: postModel },
    {
      op: "addField",
      modelId: postModel.id,
      field: field({
        id: "fld_cover",
        apiId: "cover",
        type: "asset",
        config: { allowedMimeTypes: ["image/*"] },
      }),
    },
  ]);
  await owner.mutation(api.environments.updateLocales, {
    environmentId,
    defaultLocale: "en",
    locales: [
      { code: "en", displayName: "English", fallbacks: [] },
      { code: "de", displayName: "German", fallbacks: ["en"] },
    ],
  });
  const upload = async (bytes: Uint8Array<ArrayBuffer>, type: string, fileName: string) => {
    const storageId = await t.run((ctx) => ctx.storage.store(new Blob([bytes], { type })));
    return await owner.mutation(api.assets.create, { environmentId, storageId, fileName });
  };
  return { t, ...project, upload };
}

describe("asset library", () => {
  it("stores uploads, reads image sizes and returns duplicates instead of copies", async () => {
    const { t, owner, environmentId, upload } = await setup();
    const first = await upload(png(), "image/png", "cover.png");
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const asset = await owner.query(api.assets.get, { assetId: first.assetId });
    expect(asset).toMatchObject({
      fileName: "cover.png",
      mimeType: "image/png",
      kind: "image",
      width: 640,
      height: 480,
    });
    expect(asset?.url).toMatch(/^https?:\/\//);

    const again = await upload(png(), "image/png", "copy.png");
    expect(again).toEqual({ assetId: first.assetId, duplicate: true });
    expect(await t.run((ctx) => ctx.db.system.query("_storage").collect())).toHaveLength(1);

    const page = await owner.query(api.assets.list, {
      environmentId,
      kind: "image",
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(page.page.map((item) => item._id)).toEqual([first.assetId]);

    await owner.mutation(api.assets.remove, { assetId: first.assetId });
    expect(await owner.query(api.assets.get, { assetId: first.assetId })).toBeNull();
    expect(await t.run((ctx) => ctx.db.system.query("_storage").collect())).toHaveLength(0);
  });

  it("returns the same asset, with its file, when an upload is committed twice", async () => {
    const { t, owner, environmentId } = await setup();
    const storageId = await t.run((ctx) =>
      ctx.storage.store(new Blob(["notes"], { type: "text/plain" })),
    );
    const args = { environmentId, storageId, fileName: "notes.txt" };
    const first = await owner.mutation(api.assets.create, args);
    expect(await owner.mutation(api.assets.create, args)).toEqual({
      assetId: first.assetId,
      duplicate: true,
    });
    expect(await t.run(async (ctx) => (await ctx.storage.get(storageId)) !== null)).toBe(true);
  });

  it("takes only uploads nothing uses: no other project's file, no theme's", async () => {
    const { t, owner, upload } = await setup();
    const { assetId } = await upload(new TextEncoder().encode("ours"), "text/plain", "ours.txt");
    const asset = await t.run((ctx) => ctx.db.get(assetId));
    const logo = await t.run((ctx) => ctx.storage.store(new Blob([png()], { type: "image/png" })));
    await owner.mutation(api.branding.update, {
      productName: null,
      accentColor: null,
      logoStorageId: logo,
      faviconStorageId: null,
    });
    const otherId = await owner.mutation(api.projects.create, { name: "Other", slug: "other" });
    const [other] = await owner.query(api.environments.listByProject, { projectId: otherId });
    if (!other || !asset?.storageId) throw new Error("the fixtures are incomplete");
    const editor = await addMember(t, otherId, "other-editor", "editor");
    const store = (text: string) =>
      t.run((ctx) => ctx.storage.store(new Blob([text], { type: "text/plain" })));
    const theirs = await editor.mutation(api.assets.create, {
      environmentId: other._id,
      storageId: await store("theirs"),
      fileName: "theirs.txt",
    });
    // Holds the same bytes as the other project's file, so it would count as its duplicate.
    await editor.mutation(api.assets.create, {
      environmentId: other._id,
      storageId: await store("ours"),
      fileName: "same.txt",
    });
    const exists = (id: Id<"_storage">) =>
      t.run(async (ctx) => (await ctx.db.system.get(id)) !== null);
    for (const storageId of [asset.storageId, logo]) {
      const args = { storageId, fileName: "taken.txt" };
      expect(
        await errorCode(editor.mutation(api.assets.create, { ...args, environmentId: other._id })),
      ).toBe("CONFLICT");
      expect(
        await errorCode(
          editor.mutation(api.assets.replaceFile, { ...args, assetId: theirs.assetId }),
        ),
      ).toBe("CONFLICT");
      expect(await exists(storageId)).toBe(true);
    }
    // A fresh upload replaces the file; the one it replaced can't be claimed back by id.
    const before = await t.run((ctx) => ctx.db.get(theirs.assetId));
    await editor.mutation(api.assets.replaceFile, {
      assetId: theirs.assetId,
      storageId: await store("theirs, revised"),
    });
    if (!before?.storageId) throw new Error("the asset has no file");
    expect(
      await errorCode(
        editor.mutation(api.assets.replaceFile, {
          assetId: theirs.assetId,
          storageId: before.storageId,
        }),
      ),
    ).toBe("CONFLICT");
    expect(await exists(before.storageId)).toBe(true);
  });

  it("checks asset fields' file types and serves assets through GraphQL", async () => {
    const { t, owner, environmentId, upload } = await setup();
    const pdf = await upload(new TextEncoder().encode("%PDF-1.7"), "application/pdf", "doc.pdf");
    const image = await upload(png(), "image/png", "cover.png");
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(
      await errorCode(
        owner.mutation(api.entries.create, {
          environmentId,
          modelApiId: "Post",
          data: { title: "Doc", cover: pdf.assetId },
        }),
      ),
    ).toBe("VALIDATION_FAILED");

    const entryId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title: "Hello", cover: image.assetId },
    });
    await owner.mutation(api.entries.publish, { entryId });
    await owner.mutation(api.assets.update, {
      assetId: image.assetId,
      locale: "en",
      alt: "A sunset",
      focalPoint: { x: 0.25, y: 0.75 },
    });
    const { token } = await owner.mutation(api.apiTokens.create, {
      environmentId,
      name: "Site",
      permissions: ["content:read"],
      stages: ["PUBLISHED"],
    });
    const read = async () =>
      JSON.parse(
        await t.query(api.graphql.live, {
          token,
          query: `{ post(where: { slug: "hello" }, locales: [de, en]) {
            cover { fileName width height alt focalPoint { x y } url thumb: url(transform: { width: 200, height: 100, format: WEBP }) }
          } assets(kind: IMAGE) { fileName } }`,
        }),
      );

    const plain = await read();
    expect(plain.data.post.cover).toMatchObject({
      fileName: "cover.png",
      width: 640,
      height: 480,
      alt: "A sunset",
      focalPoint: { x: 0.25, y: 0.75 },
    });
    // Without imgproxy, transforms fall back to the original file.
    expect(plain.data.post.cover.thumb).toBe(plain.data.post.cover.url);
    expect(plain.data.assets).toEqual([{ fileName: "cover.png" }]);

    vi.stubEnv("IMGPROXY_URL", "https://img.example.com");
    vi.stubEnv("IMGPROXY_KEY", "736563726574");
    vi.stubEnv("IMGPROXY_SALT", "68656C6C6F");
    const signed = (await read()).data.post.cover.thumb;
    expect(signed).toMatch(
      /^https:\/\/img\.example\.com\/[\w-]{43}\/rs:fill:200:100:0\/g:fp:0\.25:0\.75\/[\w-]+\.webp$/,
    );
  });

  it("imports files from a URL", async () => {
    const { owner, environmentId } = await setup();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(png(), { headers: { "content-type": "image/png" } })),
    );
    const result = await owner.action(api.assets.importFromUrl, {
      environmentId,
      url: "https://example.com/images/sky%20line.png",
    });
    const asset = await owner.query(api.assets.get, { assetId: result.assetId });
    expect(asset).toMatchObject({ fileName: "sky line.png", mimeType: "image/png" });
    expect(
      await errorCode(owner.action(api.assets.importFromUrl, { environmentId, url: "ftp://x/y" })),
    ).toBe("VALIDATION_FAILED");
  });
});
