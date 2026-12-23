import { type ModelDef, newId } from "@zelto/core";
import type { FunctionArgs } from "convex/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addMember,
  addRoleMember,
  type Backend,
  changeSchema,
  errorCode,
  field,
  newBackend,
  type SessionClient,
  setupProject,
  signUp,
} from "../test/setup";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { deleteEntryEverywhere } from "./lib/entryStore";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

const offerModel: ModelDef = {
  id: "mdl_offer",
  apiId: "Offer",
  pluralApiId: "Offers",
  displayName: "Offer",
  kind: "model",
  titleFieldId: "fld_headline",
  variants: true,
  fields: [
    field({
      id: "fld_headline",
      apiId: "headline",
      type: "string",
      required: true,
      localized: true,
      filterable: true,
      variant: true,
    }),
    field({ id: "fld_slug", apiId: "slug", type: "slug", unique: true, filterable: true }),
    field({
      id: "fld_discount",
      apiId: "discount",
      type: "int",
      variant: true,
      validations: { min: 0, max: 90 },
    }),
    field({ id: "fld_body", apiId: "body", type: "text" }),
  ],
};

async function setup(t: Backend) {
  const project = await setupProject(t);
  const { owner, environmentId } = project;
  await changeSchema(owner, environmentId, [{ op: "createModel", model: offerModel }]);
  const segment = (apiId: string) =>
    owner.mutation(api.segments.create, { environmentId, apiId, name: apiId.toUpperCase() });
  const vip = await segment("vip");
  const students = await segment("students");
  const offer = async (slug: string, publish = true) => {
    const entryId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Offer",
      data: { headline: "Spring sale", slug, discount: 10, body: "Everything must go" },
    });
    if (publish) await owner.mutation(api.entries.publish, { entryId });
    return entryId;
  };
  const variant = (
    entryId: Id<"entries">,
    segmentIds: Id<"segments">[],
    data: Record<string, unknown>,
    client: SessionClient = owner,
  ) => client.mutation(api.variants.create, { entryId, segmentIds, data });
  const { token } = await owner.mutation(api.apiTokens.create, {
    environmentId,
    name: "Website",
    permissions: ["content:read"],
    stages: ["PUBLISHED"],
  });
  const graphql = async (query: string) => {
    const response = await t.fetch("/graphql", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query }),
    });
    return await response.json();
  };
  const rest = async (path: string) => {
    const response = await t.fetch(`/rest/v1/${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    return await response.json();
  };
  return { ...project, segments: { vip, students }, offer, variant, graphql, rest };
}

describe("variants", () => {
  it("are drafted, published and unpublished apart from the entry, which reads as before", async () => {
    const t = newBackend();
    const { owner, segments, offer, variant, graphql } = await setup(t);
    const entryId = await offer("spring");
    const variantId = await variant(entryId, [segments.vip], {
      headline: "VIP sale",
      discount: 30,
    });

    const read = (segmentList: string) =>
      graphql(
        `{ offer(where: { slug: "spring" }${segmentList}) { headline discount body variant { id segments } } }`,
      );
    const base = {
      headline: "Spring sale",
      discount: 10,
      body: "Everything must go",
      variant: null,
    };
    // Drafted only: no read shows it yet, and the entry itself is untouched.
    expect((await read(`, segments: ["vip"]`)).data.offer).toEqual(base);
    expect(
      (await owner.query(api.entries.get, { entryId, stage: "DRAFT", locale: "en" }))?.data,
    ).toEqual({
      headline: "Spring sale",
      slug: "spring",
      discount: 10,
      body: "Everything must go",
    });

    await owner.mutation(api.variants.publish, { variantId });
    expect((await read(`, segments: ["vip"]`)).data.offer).toEqual({
      headline: "VIP sale",
      discount: 30,
      body: "Everything must go",
      variant: { id: variantId, segments: ["vip"] },
    });
    expect((await read("")).data.offer).toEqual(base);
    expect((await read(`, segments: ["students", "nobody"]`)).data.offer).toEqual(base);
    // Lists filter and order on the entry's own values; the variant only changes what's shown.
    expect(
      (
        await graphql(
          `{ offers(where: { headline: "Spring sale" }, segments: ["vip"]) { headline } }`,
        )
      ).data.offers,
    ).toEqual([{ headline: "VIP sale" }]);
    expect(
      (await graphql(`{ offers { variants { name segments headline discount } } }`)).data.offers,
    ).toEqual([
      { variants: [{ name: null, segments: ["vip"], headline: "VIP sale", discount: 30 }] },
    ]);

    // A draft edit stays out of the published variant until it's published again.
    await owner.mutation(api.variants.update, { variantId, locale: "en", data: { discount: 40 } });
    expect((await read(`, segments: ["vip"]`)).data.offer.discount).toBe(30);
    await owner.mutation(api.variants.publish, { variantId });
    expect((await read(`, segments: ["vip"]`)).data.offer.discount).toBe(40);
    // null drops the variant's value: the entry's own shows again.
    await owner.mutation(api.variants.update, {
      variantId,
      locale: "en",
      data: { discount: null },
    });
    await owner.mutation(api.variants.publish, { variantId });
    expect((await read(`, segments: ["vip"]`)).data.offer).toMatchObject({
      headline: "VIP sale",
      discount: 10,
    });
    const versions = await t.run((ctx) =>
      ctx.db
        .query("variantVersions")
        .withIndex("by_variant_revision", (q) => q.eq("variantId", variantId))
        .collect(),
    );
    expect(versions.map((row) => `${row.revision}:${row.locale}`)).toEqual([
      "1:*",
      "1:en",
      "2:*",
      "2:en",
      "3:*",
      "3:en",
    ]);

    await owner.mutation(api.variants.unpublish, { variantId });
    expect((await read(`, segments: ["vip"]`)).data.offer).toEqual(base);
    const listed = await owner.query(api.variants.list, { entryId, locale: "en" });
    expect(listed.variants).toMatchObject([
      {
        id: variantId,
        status: "draft",
        documentInStages: ["DRAFT"],
        data: { headline: "VIP sale" },
      },
    ]);

    await owner.mutation(api.variants.remove, { variantId });
    expect((await owner.query(api.variants.list, { entryId, locale: "en" })).variants).toEqual([]);
  });

  it("validates variant values and needs the entry published first", async () => {
    const t = newBackend();
    const { owner, segments, offer, variant } = await setup(t);
    const draftOnly = await offer("draft-only", false);
    expect(
      await errorCode(variant(draftOnly, [segments.vip], { body: "Not a variant field" })),
    ).toBe("VALIDATION_FAILED");
    expect(await errorCode(variant(draftOnly, [segments.vip], { discount: 95 }))).toBe(
      "VALIDATION_FAILED",
    );
    expect(await errorCode(variant(draftOnly, [], { discount: 20 }))).toBe("VALIDATION_FAILED");

    const variantId = await variant(draftOnly, [segments.vip], { discount: 20 });
    expect(await errorCode(owner.mutation(api.variants.publish, { variantId }))).toBe(
      "VALIDATION_FAILED",
    );
    await owner.mutation(api.entries.publish, { entryId: draftOnly });
    // A required field the variant sets must have a value; one it leaves out falls back.
    await owner.mutation(api.variants.update, { variantId, locale: "en", data: { headline: "" } });
    expect(await errorCode(owner.mutation(api.variants.publish, { variantId }))).toBe(
      "VALIDATION_FAILED",
    );
    await owner.mutation(api.variants.update, {
      variantId,
      locale: "en",
      data: { headline: null },
    });
    expect(await owner.mutation(api.variants.publish, { variantId })).toEqual({ revision: 1 });
  });

  it("allow as many variants per entry as the environment sets", async () => {
    const t = newBackend();
    const { owner, environmentId, segments, offer, variant } = await setup(t);
    expect((await owner.query(api.segments.settings, { environmentId })).maxVariantsPerEntry).toBe(
      30,
    );
    expect(
      await errorCode(
        owner.mutation(api.segments.updateSettings, { environmentId, maxVariantsPerEntry: 0 }),
      ),
    ).toBe("VALIDATION_FAILED");
    await owner.mutation(api.segments.updateSettings, { environmentId, maxVariantsPerEntry: 2 });
    const entryId = await offer("spring");
    await variant(entryId, [segments.vip], { discount: 20 });
    await variant(entryId, [segments.students], { discount: 25 });
    expect(await errorCode(variant(entryId, [segments.vip], { discount: 30 }))).toBe(
      "VARIANT_LIMIT",
    );
  });

  it("pick the variant of the first requested segment, then the entry's order, in GraphQL and REST", async () => {
    const t = newBackend();
    const { owner, segments, offer, variant, graphql, rest } = await setup(t);
    const entryId = await offer("spring");
    const forStudents = await variant(entryId, [segments.students], { discount: 15 });
    const forBoth = await variant(entryId, [segments.vip, segments.students], { discount: 35 });
    for (const variantId of [forStudents, forBoth]) {
      await owner.mutation(api.variants.publish, { variantId });
    }
    const discount = async (list: string) =>
      (await graphql(`{ offer(where: { slug: "spring" }, segments: ${list}) { discount } }`)).data
        .offer.discount;
    expect(await discount(`["students"]`)).toBe(15);
    expect(await discount(`["vip", "students"]`)).toBe(35);
    expect(await discount(`["nobody", "students"]`)).toBe(15);
    const matching = await graphql(
      `{ offers { variants(segments: ["vip", "students"]) { id discount } } }`,
    );
    expect(matching.data.offers[0].variants).toEqual([
      { id: forBoth, discount: 35 },
      { id: forStudents, discount: 15 },
    ]);

    const one = await rest(`offers/${entryId}?segments=students,vip`);
    expect(one.data.fields).toMatchObject({ headline: "Spring sale", discount: 15 });
    expect(one.data.variant).toMatchObject({ id: forStudents, segments: ["students"] });
    const plain = await rest(`offers/${entryId}`);
    expect(plain.data.fields.discount).toBe(10);
    expect("variant" in plain.data).toBe(false);
    const listed = await rest("offers?variants=vip");
    expect(listed.data[0].variants).toEqual([
      expect.objectContaining({
        id: forBoth,
        segments: ["vip", "students"],
        fields: expect.objectContaining({ discount: 35 }),
      }),
    ]);
    expect((await rest("offers?variants=*")).data[0].variants).toHaveLength(2);
    expect((await rest("offers?segments=nobody")).data[0].variant).toBeNull();
  });

  it("record a change of the entry and purge its cached reads when a variant is published", async () => {
    vi.useFakeTimers();
    vi.stubEnv("ZELTO_ENCRYPTION_KEY", "test-encryption-key-0123456789abcdef");
    const t = newBackend();
    const { owner, environmentId, segments, offer, variant } = await setup(t);
    const entryId = await offer("spring");
    const received: string[][] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        received.push(JSON.parse(String(init.body)).tags);
        return new Response("{}", { status: 200 });
      }),
    );
    await owner.mutation(api.delivery.update, {
      environmentId,
      enabled: true,
      sMaxAge: 60,
      staleWhileRevalidate: 300,
      staleIfError: 86_400,
      cacheTokenReads: false,
      edgePurgeUrl: "https://cdn.example.com/__zelto/purge",
      edgePurgeSecret: "s3cret",
      cloudflareZoneId: null,
    });
    const run = () => t.finishAllScheduledFunctions(vi.runAllTimers);
    await run();
    received.length = 0;

    const variantId = await variant(entryId, [segments.vip], { discount: 30 });
    await owner.mutation(api.variants.update, { variantId, locale: "en", data: { discount: 35 } });
    await run();
    expect(received).toEqual([]);
    await owner.mutation(api.variants.publish, { variantId });
    await run();
    expect(received.map((tags) => [...tags].sort())).toEqual([
      [`entry:${entryId}`, "m:mdl_offer"].sort(),
    ]);

    const changes = await t.run((ctx) => ctx.db.query("contentChanges").collect());
    expect(changes.slice(-3).map((row) => [row.action, row.stages, row.variantId])).toEqual([
      ["create", ["DRAFT"], variantId],
      ["update", ["DRAFT"], variantId],
      ["publish", ["PUBLISHED"], variantId],
    ]);
  });

  it("follow roles, content rules and field access", async () => {
    const t = newBackend();
    const { owner, projectId, segments, offer, variant } = await setup(t);
    const entryId = await offer("spring");
    const viewer = await addMember(t, projectId, "viewer", "viewer");
    expect(await errorCode(variant(entryId, [segments.vip], { discount: 20 }, viewer))).toBe(
      "FORBIDDEN",
    );

    const roleId = await owner.mutation(api.roles.create, {
      projectId,
      name: "Other offers",
      permissions: ["content:read", "content:update", "content:publish"],
      contentRules: [
        {
          actions: ["update", "publish"],
          modelIds: [offerModel.id],
          where: [{ fieldId: "fld_slug", op: "eq", value: "other" }],
        },
      ],
      fieldAccess: [{ modelId: offerModel.id, fieldId: "fld_discount", access: "readOnly" }],
    });
    const editor = await signUp(t, "editor");
    await editor.mutation(api.instance.ensureMember, {});
    await t.run(async (ctx) => {
      await ctx.db.insert("projectMembers", { projectId, userId: editor.userId, roleId });
    });
    expect(await errorCode(variant(entryId, [segments.vip], { headline: "VIP" }, editor))).toBe(
      "FORBIDDEN",
    );
    const other = await offer("other");
    expect(await errorCode(variant(other, [segments.vip], { discount: 50 }, editor))).toBe(
      "FORBIDDEN",
    );
    const variantId = await variant(other, [segments.vip], { headline: "VIP" }, editor);
    await editor.mutation(api.variants.publish, { variantId });

    const owned = await variant(entryId, [segments.vip], { headline: "VIP" });
    expect(await errorCode(editor.mutation(api.variants.publish, { variantId: owned }))).toBe(
      "FORBIDDEN",
    );

    // A list of locales names at least one configured locale.
    for (const locales of [[], ["*"], ["fr"]]) {
      for (const change of [api.variants.publish, api.variants.unpublish]) {
        expect(await errorCode(editor.mutation(change, { variantId, locales }))).toBe(
          "VALIDATION_FAILED",
        );
        expect(await errorCode(owner.mutation(change, { variantId, locales }))).toBe(
          "VALIDATION_FAILED",
        );
      }
    }
    await editor.mutation(api.variants.unpublish, { variantId, locales: ["en"] });
    await editor.mutation(api.variants.publish, { variantId, locales: ["en"] });
    await editor.mutation(api.variants.unpublish, { variantId });
  });

  it("show only the variants, stages and values a role can read", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId, segments, offer, variant } = await setup(t);
    const entryId = await offer("spring");
    const vip = await variant(entryId, [segments.vip], { headline: "VIP", discount: 50 });
    await variant(entryId, [segments.students], { headline: "Students", discount: 20 });
    await owner.mutation(api.variants.publish, { variantId: vip });
    const list = async (client: SessionClient) =>
      (await client.query(api.variants.list, { entryId, locale: "en" })).variants;
    expect(await list(owner)).toMatchObject([
      { documentInStages: ["DRAFT", "PUBLISHED"], data: { headline: "VIP", discount: 50 } },
      { documentInStages: ["DRAFT"], data: { headline: "Students", discount: 20 } },
    ]);

    const permissions = ["content:read"];
    const where = (fieldId: string, op: "eq" | "not", value: string | number) => ({
      permissions,
      contentRules: [
        { actions: ["read" as const], modelIds: [offerModel.id], where: [{ fieldId, op, value }] },
      ],
    });
    const other = await addRoleMember(
      t,
      owner,
      projectId,
      "other",
      where("fld_slug", "eq", "other"),
    );
    expect(await list(other)).toEqual([]);
    const live = await addRoleMember(t, owner, projectId, "live", {
      permissions,
      contentRules: [{ actions: ["read"], stages: ["PUBLISHED"] }],
    });
    expect(await list(live)).toEqual([]);
    const drafts = await addRoleMember(t, owner, projectId, "drafts", {
      permissions,
      contentRules: [{ actions: ["read"], stages: ["DRAFT"] }],
      fieldAccess: [{ modelId: offerModel.id, fieldId: "fld_discount", access: "hidden" }],
    });
    const [first] = await list(drafts);
    expect(first).toMatchObject({ documentInStages: ["DRAFT"], status: "draft" });
    expect(first?.data).toEqual({ headline: "VIP" });
    // A variant whose own values fall outside the rule is left out.
    const modest = await addRoleMember(
      t,
      owner,
      projectId,
      "modest",
      where("fld_discount", "not", 50),
    );
    expect((await list(modest)).map((item) => item.data.headline)).toEqual(["Students"]);

    const roles = await owner.query(api.roles.list, { projectId });
    const roleId = roles.find((role) => role.name === "modest")?._id;
    if (!roleId) throw new Error("no role");
    const { token } = await owner.mutation(api.apiTokens.create, {
      environmentId,
      name: "Modest",
      permissions,
      stages: ["DRAFT", "PUBLISHED"],
      roleId,
    });
    const read = async (stage: string) => {
      const response = await t.fetch(`/rest/v1/offers/${entryId}?variants=*&stage=${stage}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      return JSON.stringify(await response.json());
    };
    expect(await read("PUBLISHED")).not.toContain("VIP");
    expect(await read("DRAFT")).toContain("Students");
  });

  it("are changed and deleted as the entry's rules allow", async () => {
    const t = newBackend();
    const { owner, projectId, segments, offer, variant } = await setup(t);
    const permissions = ["content:read", "content:update", "content:publish"];
    const spring = await offer("spring");
    const draft = await variant(spring, [segments.vip], { headline: "VIP" });
    const published = await variant(spring, [segments.students], { headline: "Students" });
    await owner.mutation(api.variants.publish, { variantId: published });
    const rename = (client: SessionClient, variantId: Id<"entryVariants">) =>
      client.mutation(api.variants.configure, { variantId, name: "Renamed" });
    const retarget = (
      client: SessionClient,
      variantId: Id<"entryVariants">,
      segmentIds: Id<"segments">[],
    ) => client.mutation(api.variants.configure, { variantId, segmentIds });
    const remove = (client: SessionClient, variantId: Id<"entryVariants">) =>
      client.mutation(api.variants.remove, { variantId });

    const outsider = await addRoleMember(t, owner, projectId, "outsider", {
      permissions,
      contentRules: [
        {
          actions: ["update"],
          modelIds: [offerModel.id],
          where: [{ fieldId: "fld_slug", op: "eq", value: "other" }],
        },
      ],
    });
    expect(await errorCode(rename(outsider, draft))).toBe("FORBIDDEN");
    expect(await errorCode(retarget(outsider, draft, [segments.students]))).toBe("FORBIDDEN");
    expect(await errorCode(remove(outsider, draft))).toBe("FORBIDDEN");

    const contributor = await addMember(t, projectId, "writer", "contributor");
    const stagingOnly = await addRoleMember(t, owner, projectId, "staging-only", {
      permissions,
      publishStages: ["STAGING"],
    });
    const noPublish = await addRoleMember(t, owner, projectId, "no-publish", {
      permissions,
      contentRules: [
        {
          actions: ["publish", "unpublish"],
          modelIds: [offerModel.id],
          where: [{ fieldId: "fld_slug", op: "eq", value: "other" }],
        },
      ],
    });
    for (const client of [contributor, stagingOnly, noPublish]) {
      // The name and the same segments change nothing readers see.
      await rename(client, published);
      await retarget(client, published, [segments.students]);
      await retarget(client, draft, [segments.vip]);
      expect(await errorCode(retarget(client, published, [segments.vip]))).toBe("FORBIDDEN");
      expect(await errorCode(remove(client, published))).toBe("FORBIDDEN");
    }
    await remove(contributor, draft);

    const editor = await addMember(t, projectId, "chief", "editor");
    await retarget(editor, published, [segments.vip, segments.students]);
    await remove(editor, published);
    const left = await owner.query(api.variants.list, { entryId: spring, locale: "en" });
    expect(left.variants).toEqual([]);
  });

  it("follow locale rules in the locales they have content in", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId, segments, offer } = await setup(t);
    await changeSchema(owner, environmentId, [
      {
        op: "addField",
        modelId: offerModel.id,
        field: field({
          id: "fld_story",
          apiId: "story",
          type: "richText",
          localized: true,
          variant: true,
          config: { allowAssetEmbeds: true },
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
    const storageId = await t.run((ctx) =>
      ctx.storage.store(new Blob(["%PDF-1.7"], { type: "application/pdf" })),
    );
    const { assetId } = await owner.mutation(api.assets.create, {
      environmentId,
      storageId,
      fileName: "terms.pdf",
    });
    const limitedTo = (locale: string) =>
      addRoleMember(t, owner, projectId, `only-${locale}`, {
        permissions: ["content:read", "content:update", "content:publish"],
        contentRules: [{ actions: ["update", "publish", "unpublish"], locales: [locale] }],
      });
    const english = await limitedTo("en");
    const german = await limitedTo("de");
    // The entry is English only; its variant has German content.
    const entryId = await offer("spring");
    const create = (client: SessionClient) =>
      client.mutation(api.variants.create, {
        entryId,
        segmentIds: [segments.vip],
        locale: "de",
        data: {
          headline: "Nur für dich",
          story: { type: "doc", content: [{ type: "assetEmbed", attrs: { assetId } }] },
        },
      });
    expect(await errorCode(create(english))).toBe("FORBIDDEN");
    const variantId = await create(german);

    const publish = (client: SessionClient) => client.mutation(api.variants.publish, { variantId });
    const unpublish = (client: SessionClient) =>
      client.mutation(api.variants.unpublish, { variantId });
    const retarget = (client: SessionClient) =>
      client.mutation(api.variants.configure, { variantId, segmentIds: [segments.students] });
    const remove = (client: SessionClient) => client.mutation(api.variants.remove, { variantId });
    const replaceable = (client: SessionClient) => client.query(api.assets.canReplace, { assetId });

    expect(await errorCode(publish(english))).toBe("FORBIDDEN");
    await publish(german);
    expect(await replaceable(english)).toBe(false);
    expect(await replaceable(german)).toBe(true);
    for (const change of [unpublish, retarget, remove]) {
      expect(await errorCode(change(english))).toBe("FORBIDDEN");
    }
    await retarget(german);
    await unpublish(german);
    await publish(german);
    await remove(german);
    const left = await owner.query(api.variants.list, { entryId, locale: "de" });
    expect(left.variants).toEqual([]);
  });

  it("are judged on the entry's shared values where it lacks their locale", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId, segments, offer } = await setup(t);
    await owner.mutation(api.environments.updateLocales, {
      environmentId,
      defaultLocale: "en",
      locales: [
        { code: "en", displayName: "English", fallbacks: [] },
        { code: "de", displayName: "German", fallbacks: ["en"] },
      ],
    });
    const spring = await addRoleMember(t, owner, projectId, "spring", {
      permissions: ["content:read", "content:update", "content:publish"],
      contentRules: [
        {
          actions: ["update", "publish"],
          modelIds: [offerModel.id],
          where: [{ fieldId: "fld_slug", op: "eq", value: "spring" }],
        },
      ],
    });
    const german = async (slug: string) =>
      await owner.mutation(api.variants.create, {
        entryId: await offer(slug),
        segmentIds: [segments.vip],
        locale: "de",
        data: { headline: "Nur für dich" },
      });
    const publish = async (slug: string) =>
      await spring.mutation(api.variants.publish, { variantId: await german(slug) });
    expect(await publish("spring")).toEqual({ revision: 1 });
    expect(await errorCode(publish("summer"))).toBe("FORBIDDEN");
  });

  it("are published in the workflow step of their own locales", async () => {
    const t = newBackend();
    const { owner, environmentId, segments, offer } = await setup(t);
    await owner.mutation(api.environments.updateLocales, {
      environmentId,
      defaultLocale: "en",
      locales: [
        { code: "en", displayName: "English", fallbacks: [] },
        { code: "de", displayName: "German", fallbacks: ["en"] },
      ],
    });
    const entryId = await offer("spring");
    const variantIn = (locale: string, segmentId: Id<"segments">) =>
      owner.mutation(api.variants.create, {
        entryId,
        segmentIds: [segmentId],
        locale,
        data: { headline: "For you" },
      });
    const english = await variantIn("en", segments.students);
    const german = await variantIn("de", segments.vip);
    const step = { color: "#64748b", editable: true, roleKeys: [], tokenIds: [] };
    await owner.mutation(api.workflows.create, {
      environmentId,
      name: "German review",
      modelIds: [offerModel.id],
      overrideRoleKeys: [],
      perLocale: true,
      locales: ["de"],
      steps: [
        { ...step, id: newId("wfs"), apiId: "DRAFT", name: "Draft", publishStages: [] },
        {
          ...step,
          id: newId("wfs"),
          apiId: "APPROVED",
          name: "Approved",
          publishStages: ["PUBLISHED"],
        },
      ],
    });
    expect(await errorCode(owner.mutation(api.variants.publish, { variantId: german }))).toBe(
      "WORKFLOW_REQUIRED",
    );
    await owner.mutation(api.variants.publish, { variantId: english });
  });

  it("go with the entry and with the model's variants", async () => {
    vi.useFakeTimers();
    const t = newBackend();
    const { owner, environmentId, segments, offer, variant } = await setup(t);
    const entryId = await offer("spring");
    const variantId = await variant(entryId, [segments.vip], { headline: "VIP", discount: 20 });
    await owner.mutation(api.variants.publish, { variantId });
    const rows = () =>
      t.run(async (ctx) => ({
        variants: (await ctx.db.query("entryVariants").collect()).length,
        documents: await ctx.db.query("variantDocuments").collect(),
      }));

    // A field that stops varying loses its variant values.
    await changeSchema(
      owner,
      environmentId,
      [
        {
          op: "updateField",
          modelId: offerModel.id,
          fieldId: "fld_discount",
          patch: { variant: null },
        },
      ],
      true,
    );
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const after = await rows();
    expect(after.variants).toBe(1);
    expect(after.documents.every((doc) => !("fld_discount" in doc.data))).toBe(true);
    expect(after.documents.some((doc) => doc.data.fld_headline === "VIP")).toBe(true);

    // Variants off: they're deleted.
    await changeSchema(
      owner,
      environmentId,
      [
        {
          op: "updateField",
          modelId: offerModel.id,
          fieldId: "fld_headline",
          patch: { variant: null },
        },
        { op: "updateModel", modelId: offerModel.id, patch: { variants: null } },
      ],
      true,
    );
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await rows()).toEqual({ variants: 0, documents: [] });

    // Deleting a model's entry deletes its variants with it (lib/entryStore.ts).
    await changeSchema(owner, environmentId, [
      { op: "updateModel", modelId: offerModel.id, patch: { variants: true } },
      {
        op: "updateField",
        modelId: offerModel.id,
        fieldId: "fld_headline",
        patch: { variant: true },
      },
    ]);
    await variant(entryId, [segments.vip], { headline: "Again" });
    await t.run((ctx) => deleteEntryEverywhere(ctx, entryId));
    expect(await rows()).toEqual({ variants: 0, documents: [] });
  });
});

describe("variants outside the entry editor", () => {
  /** An Offer published with a VIP variant published over its headline, plus a drafted one. */
  async function seeded(t: Backend) {
    const project = await setup(t);
    const { owner, segments, offer, variant } = project;
    const entryId = await offer("spring");
    const vipId = await variant(entryId, [segments.vip], { headline: "VIP sale", discount: 30 });
    await owner.mutation(api.variants.publish, { variantId: vipId });
    await variant(entryId, [segments.students], { discount: 50 });
    await owner.mutation(api.segments.updateSettings, {
      environmentId: project.environmentId,
      maxVariantsPerEntry: 5,
    });
    return { ...project, entryId, vipId };
  }

  /** The env's variants as (segments, stage, locale, data) rows, ids left out. */
  const variantRows = (t: Backend, environmentId: Id<"environments">) =>
    t.run(async (ctx) => {
      const segments = new Map(
        (
          await ctx.db
            .query("segments")
            .withIndex("by_env_apiId", (q) => q.eq("environmentId", environmentId))
            .collect()
        ).map((row) => [row._id as string, row.apiId]),
      );
      const variants = await ctx.db
        .query("entryVariants")
        .withIndex("by_env_model", (q) => q.eq("environmentId", environmentId))
        .collect();
      const rows = [];
      for (const variant of variants) {
        const docs = await ctx.db
          .query("variantDocuments")
          .withIndex("by_variant_stage_locale", (q) => q.eq("variantId", variant._id))
          .collect();
        rows.push({
          segments: variant.segmentIds.map((id) => segments.get(id)),
          docs: docs.map((doc) => `${doc.stage}/${doc.locale}:${JSON.stringify(doc.data)}`).sort(),
        });
      }
      return rows;
    });

  it("are copied by environment clones with their segments, documents and versions", async () => {
    vi.useFakeTimers();
    const t = newBackend();
    const { owner, environmentId } = await seeded(t);
    const { environmentId: staging } = await owner.mutation(api.environments.clone, {
      sourceEnvironmentId: environmentId,
      apiId: "staging",
      displayName: "Staging",
      includeContent: true,
      includeVersions: true,
      includeFreezes: false,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const segments = await owner.query(api.segments.list, { environmentId: staging });
    expect(segments.map((segment) => [segment.apiId, segment.name])).toEqual([
      ["students", "STUDENTS"],
      ["vip", "VIP"],
    ]);
    expect(await owner.query(api.segments.settings, { environmentId: staging })).toMatchObject({
      maxVariantsPerEntry: 5,
    });
    expect(await variantRows(t, staging)).toEqual(await variantRows(t, environmentId));
    const versions = await t.run((ctx) => ctx.db.query("variantVersions").collect());
    expect(versions.filter((row) => row.environmentId === staging)).toHaveLength(2);

    // The clone's reads apply its own copy.
    const [published] = (
      await owner.query(api.entries.list, {
        environmentId: staging,
        modelApiId: "Offer",
        stage: "PUBLISHED",
        locale: "en",
        paginationOpts: { numItems: 10, cursor: null },
      })
    ).page;
    if (!published) throw new Error("the clone has the entry");
    const { variants } = await owner.query(api.variants.list, {
      entryId: published.id,
      locale: "en",
    });
    expect(variants.map((row) => row.segments.map((segment) => segment.apiId))).toEqual([
      ["vip"],
      ["students"],
    ]);
  });

  it("use the files their rich text embeds, in each stage they're in", async () => {
    vi.useFakeTimers();
    const t = newBackend();
    const { owner, projectId, environmentId, segments, offer, variant } = await setup(t);
    await changeSchema(owner, environmentId, [
      {
        op: "addField",
        modelId: offerModel.id,
        field: field({
          id: "fld_story",
          apiId: "story",
          type: "richText",
          variant: true,
          config: { allowAssetEmbeds: true },
        }),
      },
    ]);
    const contributor = await addMember(t, projectId, "contributor", "contributor");
    const storageId = await t.run((ctx) =>
      ctx.storage.store(new Blob(["%PDF-1.7"], { type: "application/pdf" })),
    );
    const { assetId } = await owner.mutation(api.assets.create, {
      environmentId,
      storageId,
      fileName: "terms.pdf",
    });
    const replaceable = () => contributor.query(api.assets.canReplace, { assetId });
    const usedIn = async (of: Id<"assets">) =>
      (await owner.query(api.assetUsages.usage, { assetId: of })).entries.map((use) => [
        use.entryId,
        use.stages.sort(),
      ]);

    const entryId = await offer("spring");
    const variantId = await variant(entryId, [segments.vip], {
      story: { type: "doc", content: [{ type: "assetEmbed", attrs: { assetId } }] },
    });
    expect(await usedIn(assetId)).toEqual([[entryId, ["DRAFT"]]]);
    expect(await replaceable()).toBe(true);

    await owner.mutation(api.variants.publish, { variantId });
    // The entry's own saves leave its variants' uses alone.
    await owner.mutation(api.entries.update, {
      entryId,
      locale: "en",
      data: { body: "Last chance" },
    });
    await owner.mutation(api.entries.publish, { entryId });
    expect(await usedIn(assetId)).toEqual([[entryId, ["DRAFT", "PUBLISHED"]]]);
    expect(await replaceable()).toBe(false);

    // Rows from before they were tracked come back with the backfill.
    await t.run(async (ctx) => {
      for (const row of await ctx.db.query("assetUsages").collect()) await ctx.db.delete(row._id);
    });
    expect(await replaceable()).toBe(true);
    await t.mutation(internal.assetUsages.backfill, {});
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await replaceable()).toBe(false);

    // A clone's variant embeds the clone's own file.
    const { environmentId: staging } = await owner.mutation(api.environments.clone, {
      sourceEnvironmentId: environmentId,
      apiId: "staging",
      displayName: "Staging",
      includeContent: true,
      includeVersions: false,
      includeFreezes: false,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const copy = await t.run(async (ctx) =>
      (await ctx.db.query("assets").collect()).find((asset) => asset.environmentId === staging),
    );
    if (!copy) throw new Error("the clone has the file");
    expect((await usedIn(copy._id)).map(([, stages]) => stages)).toEqual([["DRAFT", "PUBLISHED"]]);
    expect(await usedIn(assetId)).toHaveLength(1);

    // A variant shows only while its entry does.
    await owner.mutation(api.entries.unpublish, { entryId });
    expect(await usedIn(assetId)).toEqual([[entryId, ["DRAFT"]]]);
    expect(await replaceable()).toBe(true);
    await owner.mutation(api.entries.publish, { entryId });
    expect(await replaceable()).toBe(false);

    await owner.mutation(api.variants.unpublish, { variantId });
    expect(await usedIn(assetId)).toEqual([[entryId, ["DRAFT"]]]);
    expect(await replaceable()).toBe(true);
    await owner.mutation(api.variants.remove, { variantId });
    expect(await usedIn(assetId)).toEqual([]);
  });

  it("are exported only where the exporter's role can read them", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await seeded(t);
    const variantsFor = async (role: Omit<FunctionArgs<typeof api.roles.create>, "projectId">) => {
      const roleId = await owner.mutation(api.roles.create, { projectId, ...role });
      const { token } = await owner.mutation(api.apiTokens.create, {
        environmentId,
        name: role.name,
        permissions: role.permissions,
        stages: ["DRAFT", "PUBLISHED"],
        roleId,
      });
      const response = await t.fetch("/management/v1/export/entries?limit=50", {
        headers: { Authorization: `Bearer ${token}` },
      });
      const { entries } = await response.json();
      expect(entries).toHaveLength(1);
      return entries[0].variants;
    };
    const permissions = ["content:read"];
    const vip = { "*": { discount: 30 }, en: { headline: "VIP sale" } };
    // The students' variant shows a discount of 50, which the rule doesn't cover.
    expect(
      await variantsFor({
        name: "No half price",
        permissions,
        contentRules: [
          {
            actions: ["read"],
            modelIds: [offerModel.id],
            where: [{ fieldId: "fld_discount", op: "not", value: 50 }],
          },
        ],
      }),
    ).toEqual([
      { id: expect.any(String), segments: ["vip"], documents: { DRAFT: vip, PUBLISHED: vip } },
    ]);
    expect(
      await variantsFor({
        name: "No discounts",
        permissions,
        fieldAccess: [{ modelId: offerModel.id, fieldId: "fld_discount", access: "hidden" }],
      }),
    ).toMatchObject([
      { segments: ["vip"], documents: { DRAFT: { "*": {}, en: { headline: "VIP sale" } } } },
      { segments: ["students"], documents: { DRAFT: { "*": {}, en: {} } } },
    ]);
  });

  it("travel in export bundles and are recreated on import, published where they were", async () => {
    const t = newBackend();
    const { owner, environmentId } = await seeded(t);
    const call = async (
      environment: Id<"environments">,
      permissions: string[],
      method: string,
      path: string,
      body?: unknown,
    ) => {
      const { token } = await owner.mutation(api.apiTokens.create, {
        environmentId: environment,
        name: "transfer",
        permissions,
        stages: ["DRAFT", "PUBLISHED"],
      });
      const response = await t.fetch(`/management/v1/${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return await response.json();
    };
    const header = await call(environmentId, ["content:read"], "GET", "export");
    expect(header.settings).toMatchObject({
      segments: [
        { apiId: "students", name: "STUDENTS" },
        { apiId: "vip", name: "VIP" },
      ],
      maxVariantsPerEntry: 5,
    });
    const page = await call(environmentId, ["content:read"], "GET", "export/entries?limit=50");
    const [exported] = page.entries;
    expect(exported.variants).toEqual([
      {
        id: expect.any(String),
        segments: ["vip"],
        documents: {
          DRAFT: { "*": { discount: 30 }, en: { headline: "VIP sale" } },
          PUBLISHED: { "*": { discount: 30 }, en: { headline: "VIP sale" } },
        },
      },
      {
        id: expect.any(String),
        segments: ["students"],
        documents: { DRAFT: { "*": { discount: 50 }, en: {} } },
      },
    ]);

    const copyId = await owner.mutation(api.projects.create, { name: "Copy", slug: "copy" });
    const [copy] = await owner.query(api.environments.listByProject, { projectId: copyId });
    if (!copy) throw new Error("copy has an environment");
    await changeSchema(owner, copy._id, [{ op: "createModel", model: offerModel }]);
    const all = [
      "content:read",
      "content:create",
      "content:update",
      "content:publish",
      "settings:write",
    ];
    // Without the segments, the variants can't be recreated: the entry is reported.
    const source = "zelto:test";
    const importAs = (pass: string) =>
      call(copy._id, all, "POST", "import/entries", { source, pass, entries: page.entries });
    expect((await importAs("create"))[0].status).toBe("created");
    const failed = await importAs("link");
    expect(failed[0]).toMatchObject({ status: "failed", error: expect.stringContaining("vip") });

    expect(
      await call(copy._id, all, "POST", "import/segments", {
        segments: header.settings.segments,
        maxVariantsPerEntry: 5,
      }),
    ).toEqual({ created: 2, matched: 0 });
    // A failed link leaves the entry unlinked, so the next run finishes it.
    await t.run(async (ctx) => {
      for (const row of await ctx.db.query("importMappings").collect()) {
        if (row.environmentId === copy._id) await ctx.db.patch(row._id, { linked: false });
      }
    });
    await t.run(async (ctx) => {
      for (const row of await ctx.db.query("entryVariants").collect()) {
        if (row.environmentId === copy._id) await ctx.db.delete(row._id);
      }
    });
    expect((await importAs("link"))[0].status).toBe("linked");
    expect(await variantRows(t, copy._id)).toEqual(await variantRows(t, environmentId));
    expect(await owner.query(api.segments.settings, { environmentId: copy._id })).toMatchObject({
      maxVariantsPerEntry: 5,
    });
  });

  it("fire variant webhooks and show in the activity feed", async () => {
    vi.useFakeTimers();
    const t = newBackend();
    const { owner, environmentId, segments, offer, variant } = await setup(t);
    const received: { url: string; body: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        received.push({ url: String(url), body: String(init.body) });
        return new Response("ok", { status: 200 });
      }),
    );
    const plainUrl = "https://hooks.example.com/variants";
    const fullUrl = "https://hooks.example.com/variants-with-data";
    for (const url of [plainUrl, fullUrl]) {
      await owner.mutation(api.webhooks.create, {
        environmentId,
        name: "Personalization",
        url,
        enabled: true,
        events: ["variant.publish", "variant.unpublish", "variant.delete"],
        modelIds: [],
        stages: [],
        includePayload: url === fullUrl,
      });
    }
    const entryId = await offer("spring");
    const variantId = await variant(entryId, [segments.vip, segments.students], {
      headline: "Members' sale",
    });
    await owner.mutation(api.variants.publish, { variantId });
    await owner.mutation(api.variants.unpublish, { variantId });
    await owner.mutation(api.variants.remove, { variantId });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(received).toHaveLength(6);
    // Deliveries go out side by side, so they arrive in any order.
    const byType = (url: string) =>
      Object.fromEntries(
        received
          .filter((request) => request.url === url)
          .map((request) => JSON.parse(request.body))
          .map((event) => [event.type, event]),
      );
    const entry = { id: entryId, model: "Offer" };
    const target = { id: variantId, segments: ["vip", "students"] };
    // The variant's name is text people write: only webhooks with entry data get it.
    for (const [url, variant] of [
      [plainUrl, target],
      [fullUrl, { ...target, name: null }],
    ] as const) {
      const events = byType(url);
      expect(events).toMatchObject({
        "variant.publish": { entry: { ...entry, stage: "PUBLISHED", locales: ["en"] } },
        "variant.unpublish": { entry: { ...entry, stage: "PUBLISHED" } },
        "variant.delete": { entry: { ...entry, stage: null } },
      });
      for (const type of ["variant.publish", "variant.unpublish", "variant.delete"]) {
        expect(events[type].variant).toEqual(variant);
      }
    }

    const feed = await owner.query(api.activity.list, {
      environmentId,
      scope: { kind: "entry", entryId },
    });
    expect(feed.items.slice(0, 3).map((item) => item.summary)).toEqual([
      "deleted variant VIP, STUDENTS",
      "unpublished variant VIP, STUDENTS from Published",
      "published variant VIP, STUDENTS to Published (en)",
    ]);
  });
});
