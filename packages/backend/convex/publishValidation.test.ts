import { EMPTY_BRAND_KIT, type ModelDef } from "@zelto/core";
import { ConvexError } from "convex/values";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  addRoleMember,
  changeSchema,
  field,
  newBackend,
  postModel,
  type SessionClient,
  setupProject,
} from "../test/setup";
import { api } from "./_generated/api";

beforeEach(() => vi.useFakeTimers());

const person: ModelDef = {
  id: "mdl_person",
  apiId: "Person",
  pluralApiId: "People",
  displayName: "Person",
  kind: "model",
  fields: [field({ id: "fld_person_name", apiId: "name", type: "string" })],
};
// Post (localized required title, unique slug) with a reference to a person.
const story: ModelDef = {
  ...postModel,
  fields: [
    ...postModel.fields,
    field({
      id: "fld_lead",
      apiId: "lead",
      displayName: "Lead",
      type: "reference",
      config: { allowedModelIds: ["mdl_person"] },
    }),
  ],
};

describe("publishing (PUB-08)", () => {
  it("reports every problem at once: each locale, unique values and references", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setupProject(t);
    await owner.mutation(api.environments.updateLocales, {
      environmentId,
      defaultLocale: "en",
      locales: [
        { code: "en", displayName: "English", fallbacks: [] },
        { code: "de", displayName: "German", fallbacks: [] },
      ],
    });
    await changeSchema(owner, environmentId, [
      { op: "createModel", model: person },
      { op: "createModel", model: story },
    ]);
    const create = (data: Record<string, unknown>) =>
      owner.mutation(api.entries.create, { environmentId, modelApiId: "Post", data });

    const taken = await create({ title: "First", slug: "same" });
    await owner.mutation(api.entries.publish, { entryId: taken });
    const lead = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Person",
      data: { name: "Ada" },
    });
    // No title in either locale, a slug that's taken, and a lead that's since been deleted.
    const entryId = await create({ slug: "same", lead });
    await owner.mutation(api.entries.update, { entryId, locale: "de", data: { body: "Hallo" } });
    await owner.mutation(api.entries.remove, { entryId: lead });

    const error = await owner.mutation(api.entries.publish, { entryId }).catch((e: unknown) => e);
    const data = error instanceof ConvexError ? error.data : error;
    expect(data).toMatchObject({ code: "VALIDATION_FAILED" });
    expect(data.message).toBe("title is required (and 3 more)");
    expect(data.details.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "title", code: "required", locale: "en" }),
        expect.objectContaining({ path: "title", code: "required", locale: "de" }),
        // Shared values are listed once, without a locale.
        {
          path: "lead",
          code: "type",
          message: "Lead must reference an existing entry of an allowed model",
        },
        { path: "slug", code: "unique", message: "Another entry already uses this slug" },
      ]),
    );
    expect(data.details.errors).toHaveLength(4);

    // Nothing was published.
    const published = await owner.query(api.entries.get, {
      entryId,
      stage: "PUBLISHED",
      locale: "en",
    });
    expect(published).toBeNull();
  });

  it("reports every problem of a variant at once, with the ones it causes in the entry", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setupProject(t);
    await owner.mutation(api.environments.updateLocales, {
      environmentId,
      defaultLocale: "en",
      locales: [
        { code: "en", displayName: "English", fallbacks: [] },
        { code: "de", displayName: "German", fallbacks: [] },
      ],
    });
    const deal: ModelDef = {
      id: "mdl_deal",
      apiId: "Deal",
      pluralApiId: "Deals",
      displayName: "Deal",
      kind: "model",
      variants: true,
      fields: [
        field({
          id: "fld_deal_headline",
          apiId: "headline",
          displayName: "Headline",
          type: "string",
          required: true,
          localized: true,
          variant: true,
        }),
        field({ id: "fld_deal_discount", apiId: "discount", type: "int", variant: true }),
        // Big discounts need terms; the entry has none, which is fine until a variant sets one.
        field({
          id: "fld_deal_terms",
          apiId: "terms",
          displayName: "Terms",
          type: "text",
          config: {
            requiredWhen: {
              match: "all",
              rules: [{ fieldId: "fld_deal_discount", op: "eq", value: 50 }],
            },
          },
        }),
        field({
          id: "fld_deal_story",
          apiId: "story",
          displayName: "Story",
          type: "richText",
          variant: true,
          config: { allowedModelIds: ["mdl_deal"] },
        }),
      ],
    };
    await changeSchema(owner, environmentId, [{ op: "createModel", model: deal }]);
    const create = (headline: string) =>
      owner.mutation(api.entries.create, { environmentId, modelApiId: "Deal", data: { headline } });
    const entryId = await create("Sale");
    await owner.mutation(api.entries.update, {
      entryId,
      locale: "de",
      data: { headline: "Rabatt" },
    });
    await owner.mutation(api.entries.publish, { entryId });
    const gone = await create("Gone");
    const segmentId = await owner.mutation(api.segments.create, {
      environmentId,
      apiId: "vip",
      name: "VIP",
    });
    const story = { type: "doc", content: [{ type: "embed", attrs: { entryId: gone } }] };
    const variantId = await owner.mutation(api.variants.create, {
      entryId,
      segmentIds: [segmentId],
      data: { headline: "", discount: 50, story },
    });
    await owner.mutation(api.variants.update, { variantId, locale: "de", data: { headline: "" } });
    await owner.mutation(api.entries.remove, { entryId: gone });

    const error = await owner.mutation(api.variants.publish, { variantId }).catch((e) => e);
    const data = error instanceof ConvexError ? error.data : error;
    expect(data.code).toBe("VALIDATION_FAILED");
    expect(data.details.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "headline", code: "required", locale: "en" }),
        expect.objectContaining({ path: "headline", code: "required", locale: "de" }),
        // Shared values, once: the entry's terms the discount now requires, and the embed.
        expect.objectContaining({ path: "terms", code: "required" }),
        expect.objectContaining({ path: "story", code: "type" }),
      ]),
    );
    expect(data.details.errors).toHaveLength(4);
  });

  it("tells a limited role about problems it can't see without quoting them", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    await owner.mutation(api.environments.updateLocales, {
      environmentId,
      defaultLocale: "en",
      locales: [
        { code: "en", displayName: "English", fallbacks: [] },
        { code: "de", displayName: "German", fallbacks: [] },
      ],
    });
    await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
    await owner.mutation(api.brandKit.save, {
      environmentId,
      kit: {
        ...EMPTY_BRAND_KIT,
        bannedTerms: [{ term: "falcon" }],
        blockPublishOnBannedTerms: true,
      },
    });
    const permissions = ["content:read", "content:update", "content:publish"];
    const noBody = await addRoleMember(t, owner, projectId, "no-body", {
      permissions,
      fieldAccess: [{ modelId: postModel.id, fieldId: "fld_body", access: "hidden" }],
    });
    const german = await addRoleMember(t, owner, projectId, "german", {
      permissions,
      contentRules: [{ actions: ["read"], locales: ["de"] }],
    });
    const entryId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title: "Project falcon", body: "Codename falcon" },
    });
    const problems = async (client: SessionClient) => {
      const error = await client
        .mutation(api.entries.publish, { entryId })
        .catch((caught: unknown) => caught);
      const data = error instanceof ConvexError ? error.data : error;
      return data.details.errors.map((issue: { path: string; code: string }) => [
        issue.path,
        issue.code,
        JSON.stringify(issue).includes("falcon"),
      ]);
    };
    expect(await problems(owner)).toEqual([
      ["title", "bannedTerm", true],
      ["body", "bannedTerm", true],
    ]);
    expect(await problems(noBody)).toEqual([
      ["title", "bannedTerm", true],
      ["", "hidden", false],
    ]);
    expect(await problems(german)).toEqual([["", "hidden", false]]);
  });
});
