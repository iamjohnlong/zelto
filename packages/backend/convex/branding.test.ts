import { describe, expect, it } from "vitest";
import { addMember, errorCode, newBackend, setupProject, signUp } from "../test/setup";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";

const cleared = {
  productName: null,
  accentColor: null,
  logoStorageId: null,
  faviconStorageId: null,
};

describe("Studio theming", () => {
  it("projects override the install's theme; unset values fall back", async () => {
    const t = newBackend();
    const { owner, projectId } = await setupProject(t);
    await owner.mutation(api.branding.update, {
      ...cleared,
      productName: "Acme CMS",
      accentColor: "#E11D48",
    });
    await owner.mutation(api.branding.update, { ...cleared, projectId, accentColor: "#16a34a" });

    // The install's theme is public: the sign-in page reads it signed out.
    expect(await t.query(api.branding.current, {})).toMatchObject({
      productName: "Acme CMS",
      accentColor: "#e11d48",
    });
    expect(await owner.query(api.branding.current, { projectSlug: "demo" })).toMatchObject({
      productName: "Acme CMS",
      accentColor: "#16a34a",
    });
    // Signed out, or not a member: a project's theme stays private.
    expect(await t.query(api.branding.current, { projectSlug: "demo" })).toMatchObject({
      accentColor: "#e11d48",
    });
    const settings = await owner.query(api.branding.settings, { projectId });
    expect(settings).toMatchObject({
      productName: null,
      accentColor: "#16a34a",
      canEdit: true,
      inherited: { productName: "Acme CMS", accentColor: "#e11d48" },
    });

    // Clearing everything deletes the row: defaults again.
    await owner.mutation(api.branding.update, { ...cleared, projectId });
    await owner.mutation(api.branding.update, cleared);
    expect(await owner.query(api.branding.current, { projectSlug: "demo" })).toEqual({
      productName: null,
      accentColor: null,
      logoUrl: null,
      faviconUrl: null,
    });
    expect(await t.run((ctx) => ctx.db.query("branding").collect())).toEqual([]);
  });

  it("checks values, images and who may change them", async () => {
    const t = newBackend();
    const { owner, projectId } = await setupProject(t);
    expect(await owner.mutation(api.branding.update, { ...cleared, accentColor: "red" })).toEqual({
      error: { field: "accentColor", message: "Enter a colour as #rrggbb" },
    });
    expect(
      await owner.mutation(api.branding.update, { ...cleared, productName: "x".repeat(41) }),
    ).toMatchObject({ error: { field: "productName" } });
    const store = (type: string) =>
      t.run((ctx) => ctx.storage.store(new Blob([new Uint8Array([137, 80, 78, 71])], { type })));
    const exists = (id: Id<"_storage">) =>
      t.run(async (ctx) => (await ctx.db.system.get(id)) !== null);

    // A rejected upload is deleted, not left in storage.
    const text = await store("text/plain");
    expect(
      await owner.mutation(api.branding.update, { ...cleared, logoStorageId: text }),
    ).toMatchObject({ error: { field: "logo" } });
    expect(await exists(text)).toBe(false);
    // So is a good upload sent with an invalid value: nothing of that save is kept.
    const orphan = await store("image/png");
    expect(
      await owner.mutation(api.branding.update, {
        ...cleared,
        accentColor: "nope",
        faviconStorageId: orphan,
      }),
    ).toMatchObject({ error: { field: "accentColor" } });
    expect(await exists(orphan)).toBe(false);
    expect(await t.run((ctx) => ctx.db.query("branding").collect())).toEqual([]);

    const png = await store("image/png");
    expect(
      await owner.mutation(api.branding.update, { ...cleared, logoStorageId: png }),
    ).toBeNull();
    expect((await t.query(api.branding.current, {})).logoUrl).toMatch(/^http/);
    // Replacing the logo deletes the old file.
    const next = await store("image/png");
    await owner.mutation(api.branding.update, { ...cleared, logoStorageId: next });
    expect(await exists(png)).toBe(false);

    const member = await signUp(t, "member");
    await member.mutation(api.instance.ensureMember, {});
    expect(await errorCode(member.mutation(api.branding.update, cleared))).toBe("FORBIDDEN");
    expect(await member.query(api.branding.settings, {})).toMatchObject({ canEdit: false });
    const editor = await addMember(t, projectId, "editor", "editor");
    expect(await errorCode(editor.mutation(api.branding.update, { ...cleared, projectId }))).toBe(
      "FORBIDDEN",
    );
  });

  it("gives storage ids only to those who can edit, and takes only files nothing uses", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    const store = (byte: number) =>
      t.run((ctx) =>
        ctx.storage.store(new Blob([new Uint8Array([137, 80, 78, byte])], { type: "image/png" })),
      );
    const exists = (id: Id<"_storage">) =>
      t.run(async (ctx) => (await ctx.db.system.get(id)) !== null);
    const logo = await store(1);
    await owner.mutation(api.branding.update, { ...cleared, logoStorageId: logo });
    const url = expect.stringMatching(/^http/);
    expect((await t.query(api.branding.settings, {})).logo).toEqual({ url });
    expect((await owner.query(api.branding.settings, {})).logo).toEqual({ storageId: logo, url });

    const image = await store(2);
    await owner.mutation(api.assets.create, {
      environmentId,
      storageId: image,
      fileName: "image.png",
    });
    const developer = await addMember(t, projectId, "dev", "developer");
    for (const used of [logo, image]) {
      for (const accentColor of [null, "not a colour"]) {
        const saving = developer.mutation(api.branding.update, {
          ...cleared,
          projectId,
          accentColor,
          logoStorageId: used,
        });
        expect(await errorCode(saving)).toBe("CONFLICT");
      }
      expect(await exists(used)).toBe(true);
    }
    // Their own upload is fine, and saving again keeps it.
    const own = await store(3);
    const theme = { ...cleared, projectId, logoStorageId: own };
    expect(await developer.mutation(api.branding.update, theme)).toBeNull();
    expect(
      await developer.mutation(api.branding.update, { ...theme, productName: "Docs" }),
    ).toBeNull();
    expect(await exists(own)).toBe(true);
    await developer.mutation(api.branding.update, { ...cleared, projectId });
    expect(await exists(own)).toBe(false);
    expect(await exists(logo)).toBe(true);
  });

  it("serves SVG images through a route that keeps them from running, others from storage", async () => {
    const t = newBackend();
    const { owner } = await setupProject(t);
    const store = (body: string, type: string) =>
      t.run((ctx) => ctx.storage.store(new Blob([body], { type })));
    const svg = "<svg xmlns='http://www.w3.org/2000/svg'><script/></svg>";
    const logo = await store(svg, "image/svg+xml");
    const favicon = await store("png", "image/png");
    await owner.mutation(api.branding.update, {
      ...cleared,
      logoStorageId: logo,
      faviconStorageId: favicon,
    });
    const theme = await t.query(api.branding.current, {});
    expect(theme.faviconUrl).toBe(await t.run((ctx) => ctx.storage.getUrl(favicon)));
    const url = new URL(theme.logoUrl ?? "");
    expect(url.href).not.toContain(logo);
    expect((await owner.query(api.branding.settings, {})).logo?.url).toBe(url.href);
    const response = await t.fetch(url.pathname + url.search);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(svg);
    expect(response.headers.get("Content-Type")).toBe("image/svg+xml");
    expect(response.headers.get("Content-Disposition")).toMatch(/^attachment;/);
    expect(response.headers.get("Content-Security-Policy")).toMatch(/^sandbox;/);
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
    // Only the image the theme has now, for those who were given its URL.
    expect((await t.fetch(url.pathname)).status).toBe(404);
    await owner.mutation(api.branding.update, { ...cleared, faviconStorageId: favicon });
    expect((await t.fetch(url.pathname + url.search)).status).toBe(404);
  });

  it("keeps an image used as both logo and favicon until neither is set", async () => {
    const t = newBackend();
    const { owner } = await setupProject(t);
    const image = await t.run((ctx) =>
      ctx.storage.store(new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" })),
    );
    const exists = () => t.run(async (ctx) => (await ctx.db.system.get(image)) !== null);
    await owner.mutation(api.branding.update, {
      ...cleared,
      logoStorageId: image,
      faviconStorageId: image,
    });
    await owner.mutation(api.branding.update, { ...cleared, faviconStorageId: image });
    expect(await exists()).toBe(true);
    await owner.mutation(api.branding.update, cleared);
    expect(await exists()).toBe(false);
  });
});
