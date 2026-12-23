import type { ModelDef } from "@zelto/core";
import { describe, expect, it, vi } from "vitest";
import { changeSchema, errorCode, field, newBackend, setupProject, signUp } from "../test/setup";
import { api } from "./_generated/api";

const ctaModel: ModelDef = {
  id: "mdl_cta",
  apiId: "CallToAction",
  pluralApiId: "CallToActions",
  displayName: "Call to action",
  kind: "component",
  fields: [
    field({ id: "fld_label", apiId: "label", type: "string", validations: { maxLength: 20 } }),
    field({ id: "fld_url", apiId: "url", type: "url" }),
  ],
};

const heroModel: ModelDef = {
  id: "mdl_hero",
  apiId: "Hero",
  pluralApiId: "Heroes",
  displayName: "Hero",
  kind: "component",
  fields: [
    field({ id: "fld_heading", apiId: "heading", type: "string" }),
    field({
      id: "fld_cta",
      apiId: "cta",
      type: "component",
      config: { allowedComponentIds: ["mdl_cta"] },
    }),
  ],
};

async function setup() {
  const t = newBackend();
  const project = await setupProject(t);
  await changeSchema(project.owner, project.environmentId, [
    { op: "createModel", model: ctaModel },
    { op: "createModel", model: heroModel },
  ]);
  return { t, ...project };
}

const heroData = {
  heading: "Launch",
  cta: { component: "CallToAction", data: { label: "Start", url: "https://example.com" } },
};

describe("component presets", () => {
  it("keep a block's data, nested components included, and survive field renames", async () => {
    const { owner, environmentId } = await setup();
    await owner.mutation(api.presets.create, {
      environmentId,
      component: "Hero",
      name: " Launch hero ",
      description: "Big heading",
      data: heroData,
    });
    await changeSchema(owner, environmentId, [
      { op: "updateField", modelId: "mdl_hero", fieldId: "fld_heading", patch: { apiId: "title" } },
    ]);
    expect(await owner.query(api.presets.list, { environmentId })).toMatchObject([
      {
        component: "Hero",
        name: "Launch hero",
        description: "Big heading",
        imageUrl: null,
        data: { title: "Launch", cta: heroData.cta },
      },
    ]);
  });

  it("refuse invalid data, unknown components and pictures that aren't images", async () => {
    const { t, owner, projectId, environmentId } = await setup();
    const base = { environmentId, component: "Hero", name: "Hero" };
    expect(
      await errorCode(
        owner.mutation(api.presets.create, {
          ...base,
          data: { cta: { component: "CallToAction", data: { label: "x".repeat(21) } } },
        }),
      ),
    ).toBe("VALIDATION_FAILED");
    expect(
      await errorCode(owner.mutation(api.presets.create, { ...base, component: "Nope", data: {} })),
    ).toBe("NOT_FOUND");
    const storageId = await t.run((ctx) => ctx.storage.store(new Blob(["%PDF-1.7"])));
    const pdfId = await t.run((ctx) =>
      ctx.db.insert("assets", {
        projectId,
        environmentId,
        storageId,
        fileName: "doc.pdf",
        mimeType: "application/pdf",
        kind: "document",
        size: 8,
        sha256: "x",
        alt: {},
        title: {},
        searchText: "doc.pdf",
        createdBy: "test",
        updatedAt: 0,
      }),
    );
    expect(
      await errorCode(
        owner.mutation(api.presets.create, { ...base, imageAssetId: pdfId, data: {} }),
      ),
    ).toBe("VALIDATION_FAILED");
  });

  it("show a public picture's file, and a signed link to any other", async () => {
    const { t, owner, projectId, environmentId } = await setup();
    const storageId = await t.run((ctx) =>
      ctx.storage.store(new Blob(["x"], { type: "image/png" })),
    );
    const assetId = await t.run((ctx) =>
      ctx.db.insert("assets", {
        projectId,
        environmentId,
        storageId,
        fileName: "hero.png",
        mimeType: "image/png",
        kind: "image",
        size: 1,
        sha256: "x",
        alt: {},
        title: {},
        searchText: "hero.png",
        createdBy: "test",
        updatedAt: 0,
      }),
    );
    await owner.mutation(api.presets.create, {
      environmentId,
      component: "Hero",
      name: "Hero",
      imageAssetId: assetId,
      data: heroData,
    });
    const imageUrl = async () =>
      (await owner.query(api.presets.list, { environmentId }))[0]?.imageUrl ?? "";
    const fileAddress = await t.run((ctx) => ctx.storage.getUrl(storageId));
    expect(await imageUrl()).toBe(fileAddress);
    for (const visibility of ["private", "draft"] as const) {
      await owner.mutation(api.assets.update, { assetId, visibility });
      expect(await imageUrl()).toContain(`/assets/signed/${assetId}/hero.png?exp=`);
    }
  });

  it("go away with their component; viewers can't create them", async () => {
    vi.useFakeTimers();
    const { t, owner, projectId, environmentId } = await setup();
    await owner.mutation(api.presets.create, {
      environmentId,
      component: "CallToAction",
      name: "Docs",
      data: { label: "Docs" },
    });
    const viewer = await signUp(t, "viewer");
    await viewer.mutation(api.instance.ensureMember, {});
    await t.run(async (ctx) => {
      const role = await ctx.db
        .query("roles")
        .withIndex("by_project_key", (q) => q.eq("projectId", projectId).eq("key", "viewer"))
        .unique();
      if (role)
        await ctx.db.insert("projectMembers", {
          projectId,
          userId: viewer.userId,
          roleId: role._id,
        });
    });
    expect(
      await errorCode(
        viewer.mutation(api.presets.create, {
          environmentId,
          component: "CallToAction",
          name: "x",
          data: {},
        }),
      ),
    ).toBe("FORBIDDEN");

    await changeSchema(owner, environmentId, [{ op: "deleteModel", modelId: "mdl_hero" }], true);
    await changeSchema(owner, environmentId, [{ op: "deleteModel", modelId: "mdl_cta" }], true);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await t.run((ctx) => ctx.db.query("componentPresets").collect())).toEqual([]);
    vi.useRealTimers();
  });
});
