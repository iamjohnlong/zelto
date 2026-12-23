import type { ContentRule, FieldAccess } from "@zelto/core";
import { ConvexError } from "convex/values";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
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

const POST = postModel.id;
const READ_WRITE = ["content:read", "content:create", "content:update", "content:publish"];

/** Demo project with en + de, Post (plus a localized `category`) and Page. */
async function setup(t: Backend) {
  const project = await setupProject(t);
  const { owner, environmentId, projectId } = project;
  await owner.mutation(api.environments.updateLocales, {
    environmentId,
    defaultLocale: "en",
    locales: [
      { code: "en", displayName: "English", fallbacks: [] },
      { code: "de", displayName: "German", fallbacks: ["en"] },
    ],
  });
  await changeSchema(owner, environmentId, [
    { op: "createModel", model: postModel },
    {
      op: "addField",
      modelId: POST,
      field: field({ id: "fld_category", apiId: "category", type: "string", localized: true }),
    },
    {
      op: "createModel",
      model: {
        id: "mdl_page",
        apiId: "Page",
        pluralApiId: "Pages",
        displayName: "Page",
        kind: "model",
        fields: [field({ id: "fld_heading", apiId: "heading", type: "string" })],
      },
    },
  ]);
  /** A Post with English and German content, as the owner. */
  const post = async (en: Record<string, unknown>, de: Record<string, unknown>) => {
    const entryId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      locale: "en",
      data: en,
    });
    await owner.mutation(api.entries.update, { entryId, locale: "de", data: de });
    return entryId;
  };
  const role = (
    name: string,
    permissions: string[],
    contentRules?: ContentRule[],
    fieldAccess?: FieldAccess[],
  ) =>
    owner.mutation(api.roles.create, {
      projectId,
      name,
      permissions,
      ...(contentRules ? { contentRules } : {}),
      ...(fieldAccess ? { fieldAccess } : {}),
    });
  return { ...project, post, role };
}

/** Signs up `username` and makes them a member holding `roleId`. */
async function member(
  t: Backend,
  projectId: Id<"projects">,
  roleId: Id<"roles">,
  username: string,
): Promise<SessionClient> {
  const client = await signUp(t, username);
  await client.mutation(api.instance.ensureMember, {});
  await t.run(async (ctx) => {
    await ctx.db.insert("projectMembers", { projectId, userId: client.userId, roleId });
  });
  return client;
}

/** The ConvexError data `promise` fails with. */
async function errorData(promise: Promise<unknown>): Promise<Record<string, unknown>> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ConvexError) return error.data;
    throw error;
  }
  throw new Error("expected the call to fail");
}

/** A REST and GraphQL client for an API token. */
function apiClient(t: Backend, token: string) {
  return {
    rest: async (path: string) => {
      const response = await t.fetch(`/rest/v1/${path}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      return { status: response.status, body: await response.json() };
    },
    graphql: async (query: string) => {
      const response = await t.fetch("/graphql", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ query }),
      });
      return await response.json();
    },
  };
}

describe("content rules", () => {
  it("limit a role to one model and locale for create, update and publish", async () => {
    const t = newBackend();
    const { environmentId, projectId, post, role } = await setup(t);
    const roleId = await role("German posts", READ_WRITE, [
      { actions: ["create", "update", "publish"], modelIds: [POST], locales: ["de"] },
    ]);
    const editor = await member(t, projectId, roleId, "german");

    const create = (modelApiId: string, locale: string, data: Record<string, unknown>) =>
      editor.mutation(api.entries.create, { environmentId, modelApiId, locale, data });
    const mine = await create("Post", "de", { title: "Hallo" });
    expect(await errorCode(create("Post", "en", { title: "Hello" }))).toBe("FORBIDDEN");
    expect(await errorCode(create("Page", "de", { heading: "Seite" }))).toBe("FORBIDDEN");

    await editor.mutation(api.entries.update, { entryId: mine, locale: "de", data: { body: "x" } });
    await editor.mutation(api.entries.publish, { entryId: mine });

    const both = await post({ title: "Hello" }, { title: "Hallo" });
    await editor.mutation(api.entries.update, { entryId: both, locale: "de", data: { rating: 2 } });
    const updateEn = editor.mutation(api.entries.update, {
      entryId: both,
      locale: "en",
      data: { title: "Changed" },
    });
    expect(await errorData(updateEn)).toMatchObject({
      code: "FORBIDDEN",
      details: { action: "update", locale: "en" },
    });
    await editor.mutation(api.entries.publish, { entryId: both, locales: ["de"] });
    expect(
      await errorCode(editor.mutation(api.entries.publish, { entryId: both, locales: ["en"] })),
    ).toBe("FORBIDDEN");
    // Every locale by default, so English too.
    expect(await errorCode(editor.mutation(api.entries.publish, { entryId: both }))).toBe(
      "FORBIDDEN",
    );
  });

  it("judge every list of locales to publish or unpublish", async () => {
    const t = newBackend();
    const { owner, projectId, post, role } = await setup(t);
    const entryId = await post({ title: "Hello" }, { title: "Hallo" });
    const stages = () =>
      t.run(async (ctx) =>
        (
          await ctx.db
            .query("entryDocuments")
            .withIndex("by_entry_stage_locale", (q) =>
              q.eq("entryId", entryId).eq("stage", "PUBLISHED"),
            )
            .collect()
        )
          .map((doc) => doc.locale)
          .sort(),
      );
    const pages = await member(
      t,
      projectId,
      await role("Pages", READ_WRITE, [
        { actions: ["publish", "unpublish"], modelIds: ["mdl_page"] },
      ]),
      "pages",
    );
    const german = await member(
      t,
      projectId,
      await role("German", READ_WRITE, [{ actions: ["publish", "unpublish"], locales: ["de"] }]),
      "german",
    );
    // A list names at least one configured locale, for everyone.
    for (const client of [owner, pages, german]) {
      for (const locales of [[], ["*"], ["fr"], ["de", "*"]]) {
        expect(await errorCode(client.mutation(api.entries.publish, { entryId, locales }))).toBe(
          "VALIDATION_FAILED",
        );
        expect(await errorCode(client.mutation(api.entries.unpublish, { entryId, locales }))).toBe(
          "VALIDATION_FAILED",
        );
      }
    }
    expect(await stages()).toEqual([]);

    await german.mutation(api.entries.publish, { entryId, locales: ["de"] });
    expect(await stages()).toEqual(["*", "de"]);
    // English isn't in the stage: the entry as it is there is judged.
    expect(
      await errorCode(pages.mutation(api.entries.unpublish, { entryId, locales: ["en"] })),
    ).toBe("FORBIDDEN");
    await owner.mutation(api.entries.publish, { entryId, locales: ["en", "de"] });
    expect(await errorCode(german.mutation(api.entries.unpublish, { entryId }))).toBe("FORBIDDEN");
    await german.mutation(api.entries.unpublish, { entryId, locales: ["de"] });
    await owner.mutation(api.entries.unpublish, { entryId, locales: ["en"] });
    // Only the shared values are left, which belong to no single locale.
    expect(await stages()).toEqual(["*"]);
    expect(await errorCode(german.mutation(api.entries.unpublish, { entryId }))).toBe("FORBIDDEN");
    expect(await errorCode(pages.mutation(api.entries.unpublish, { entryId }))).toBe("FORBIDDEN");
    await owner.mutation(api.entries.unpublish, { entryId });
    expect(await stages()).toEqual([]);
  });

  it("evaluate where conditions on localized fields in the locale acted on", async () => {
    const t = newBackend();
    const { environmentId, projectId, post, role } = await setup(t);
    const roleId = await role("News desk", READ_WRITE, [
      {
        actions: ["read", "update"],
        modelIds: [POST],
        where: [{ fieldId: "fld_category", op: "eq", value: "News" }],
      },
    ]);
    const desk = await member(t, projectId, roleId, "desk");
    const entryId = await post(
      { title: "Election", category: "News" },
      { title: "Wahl", category: "Sport" },
    );
    await post({ title: "Match", category: "Sport" }, { title: "Spiel", category: "Sport" });

    await desk.mutation(api.entries.update, { entryId, locale: "en", data: { rating: 3 } });
    expect(
      await errorCode(
        desk.mutation(api.entries.update, { entryId, locale: "de", data: { rating: 3 } }),
      ),
    ).toBe("FORBIDDEN");
    // Nor can an edit move the entry out of the rule.
    expect(
      await errorCode(
        desk.mutation(api.entries.update, { entryId, locale: "en", data: { category: "Sport" } }),
      ),
    ).toBe("FORBIDDEN");

    const get = (locale: string) =>
      desk.query(api.entries.get, { entryId, stage: "DRAFT", locale });
    expect((await get("en"))?.data).toMatchObject({ title: "Election" });
    expect(await get("de")).toBeNull();

    // The Studio list leaves out what the role can't read.
    const list = await desk.query(api.entries.list, {
      environmentId,
      modelApiId: "Post",
      stage: "DRAFT",
      locale: "en",
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(list.page.map((view) => view.data.title)).toEqual(["Election"]);
  });

  it("filter what a token with a restricted role reads over GraphQL and REST", async () => {
    const t = newBackend();
    const { owner, environmentId, post, role } = await setup(t);
    const roleId = await role(
      "News readers",
      ["content:read"],
      [
        {
          actions: ["read"],
          modelIds: [POST],
          where: [{ fieldId: "fld_category", op: "in", value: ["News"] }],
        },
      ],
      [{ modelId: POST, fieldId: "fld_body", access: "hidden" }],
    );
    for (const entryId of [
      await post({ title: "Election", category: "News", body: "Secret" }, { title: "Wahl" }),
      await post({ title: "Match", category: "Sport" }, { title: "Spiel" }),
    ]) {
      await owner.mutation(api.entries.publish, { entryId });
    }
    const { token } = await owner.mutation(api.apiTokens.create, {
      environmentId,
      name: "News site",
      permissions: ["content:read"],
      stages: ["PUBLISHED"],
      roleId,
    });
    const client = apiClient(t, token);

    const graphql = await client.graphql("{ posts { title body category } }");
    expect(graphql.data.posts).toEqual([{ title: "Election", body: null, category: "News" }]);
    // Entries the role can't read don't match filters either.
    const filtered = await client.graphql(`{ posts(where: { title: "Match" }) { title } }`);
    expect(filtered.data.posts).toEqual([]);

    const rest = await client.rest("posts");
    expect(rest.body.data).toHaveLength(1);
    expect(rest.body.data[0].fields.title).toBe("Election");
    expect(rest.body.data[0].fields).not.toHaveProperty("body");
    const sport = await owner.query(api.entries.list, {
      environmentId,
      modelApiId: "Post",
      stage: "PUBLISHED",
      locale: "en",
      paginationOpts: { numItems: 10, cursor: null },
    });
    const matchId = sport.page.find((view) => view.data.title === "Match")?.id;
    expect((await client.rest(`posts/${matchId}`)).status).toBe(404);
  });

  it("hide fields from Studio reads and versions, and lock read-only ones", async () => {
    const t = newBackend();
    const { projectId, post, role } = await setup(t);
    const roleId = await role(
      "Copy editor",
      READ_WRITE,
      [],
      [
        { modelId: POST, fieldId: "fld_body", access: "hidden" },
        { modelId: POST, fieldId: "fld_rating", access: "readOnly" },
      ],
    );
    const editor = await member(t, projectId, roleId, "copy");
    const entryId = await post({ title: "Hello", body: "Secret", rating: 4 }, { title: "Hallo" });

    const view = await editor.query(api.entries.get, { entryId, stage: "DRAFT", locale: "en" });
    expect(view?.data).toMatchObject({ title: "Hello", rating: 4 });
    expect(view?.data).not.toHaveProperty("body");

    const update = (data: Record<string, unknown>) =>
      editor.mutation(api.entries.update, { entryId, locale: "en", data });
    expect(await errorData(update({ title: "Hi", rating: 5 }))).toMatchObject({
      code: "FORBIDDEN",
      details: { field: "rating" },
    });
    expect(await errorData(update({ body: "Leak" }))).toMatchObject({
      details: { field: "body", access: "hidden" },
    });
    // Sending a read-only field unchanged, or leaving it out, is fine.
    await update({ title: "Hi", rating: 4 });
    await update({ title: "Hey" });

    await editor.mutation(api.entries.publish, { entryId });
    const version = await editor.query(api.versions.data, {
      entryId,
      locale: "en",
      ref: { kind: "revision", revision: 1, stage: "PUBLISHED" },
    });
    expect(version).toMatchObject({ title: "Hey", rating: 4 });
    expect(version).not.toHaveProperty("body");
    expect(await editor.query(api.contentAccess.forEntry, { entryId, locale: "en" })).toMatchObject(
      { fields: { body: "hidden", rating: "readOnly" }, update: true, publish: ["PUBLISHED"] },
    );
  });

  it("keep a hidden field's value out of restored versions and merged saves", async () => {
    const t = newBackend();
    const { owner, projectId, post, role } = await setup(t);
    const roleId = await role(
      "No body",
      ["content:read", "content:update"],
      [],
      [{ modelId: POST, fieldId: "fld_body", access: "hidden" }],
    );
    const editor = await member(t, projectId, roleId, "nobody");
    const entryId = await post({ title: "First", body: "Secret" }, { title: "Erste" });
    await owner.mutation(api.entries.publish, { entryId });
    await owner.mutation(api.entries.update, {
      entryId,
      locale: "en",
      data: { title: "Second", body: "Secret too" },
    });
    const restore = (fields?: string[]) =>
      editor.mutation(api.versions.restore, {
        entryId,
        locale: "en",
        ref: { kind: "revision", stage: "PUBLISHED", revision: 1 },
        ...(fields ? { fields } : {}),
      });
    expect(await errorCode(restore(["body"]))).toBe("VALIDATION_FAILED");
    expect(await restore(["title"])).toEqual({ title: "First" });
    expect(await restore()).not.toHaveProperty("body");

    // Naming the value it holds is refused like any other, so nobody finds it by guessing.
    const save = (body: unknown) =>
      editor.mutation(api.entries.update, {
        entryId,
        locale: "en",
        data: { title: "Third", body },
        bases: { title: "First", body },
      });
    expect(await errorCode(save("Secret too"))).toBe("FORBIDDEN");
    expect(await errorCode(save("Anything"))).toBe("FORBIDDEN");
    // A form that sends the field empty saves the rest, and gets no body back.
    expect(JSON.stringify(await save(null))).not.toContain("Secret");
    const draft = await owner.query(api.entries.get, { entryId, stage: "DRAFT", locale: "en" });
    expect(draft?.data).toMatchObject({ title: "Third", body: "Secret too" });
  });

  it("report a changed draft only to those who can read the whole draft", async () => {
    const t = newBackend();
    const { owner, projectId, post, role } = await setup(t);
    const entryId = await post({ title: "Hello", body: "Public" }, { title: "Hallo" });
    await owner.mutation(api.entries.publish, { entryId });
    // The draft must be saved later than the publish: move the clock instead of waiting.
    vi.useFakeTimers({ now: Date.now() + 1000 });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    await owner.mutation(api.entries.update, { entryId, locale: "en", data: { body: "Draft" } });
    const changedFor = async (client: SessionClient) =>
      (await client.query(api.entries.get, { entryId, stage: "PUBLISHED", locale: "en" }))?.changed;
    expect(await changedFor(owner)).toBe(true);

    const publishedOnly = await role(
      "Published readers",
      ["content:read"],
      [{ actions: ["read"], stages: ["PUBLISHED"] }],
    );
    expect(await changedFor(await member(t, projectId, publishedOnly, "live"))).toBe(false);
    const bodyHidden = await role(
      "Body hidden",
      ["content:read"],
      [],
      [{ modelId: POST, fieldId: "fld_body", access: "hidden" }],
    );
    expect(await changedFor(await member(t, projectId, bodyHidden, "nobody"))).toBe(false);
  });

  it("never let anyone hand out more than they have", async () => {
    const t = newBackend();
    const { environmentId, projectId, role } = await setup(t);
    const leadRole = await role(
      "Lead",
      ["content:read", "content:update", "members:manage", "settings:write"],
      [{ actions: ["update"], locales: ["de"] }],
      [{ modelId: POST, fieldId: "fld_body", access: "hidden" }],
    );
    const lead = await member(t, projectId, leadRole, "lead");
    const create = (contentRules: ContentRule[], fieldAccess: FieldAccess[]) =>
      lead.mutation(api.roles.create, {
        projectId,
        name: `Role ${Math.random()}`,
        permissions: ["content:read", "content:update"],
        contentRules,
        fieldAccess,
      });
    const hiddenBody: FieldAccess[] = [{ modelId: POST, fieldId: "fld_body", access: "hidden" }];
    expect(await errorCode(create([], hiddenBody))).toBe("FORBIDDEN");
    expect(
      await errorCode(create([{ actions: ["update"], locales: ["de", "en"] }], hiddenBody)),
    ).toBe("FORBIDDEN");
    expect(await errorCode(create([{ actions: ["update"], locales: ["de"] }], []))).toBe(
      "FORBIDDEN",
    );
    // Narrower than the lead's own: one model, German, body hidden.
    await create([{ actions: ["update"], locales: ["de"], modelIds: [POST] }], hiddenBody);

    // Nor a system role, nor a token that ignores the lead's rules.
    const roles = await lead.query(api.roles.list, { projectId });
    const contributor = roles.find((candidate) => candidate.key === "contributor");
    expect(
      await errorCode(
        lead.mutation(api.invitations.create, { projectId, roleId: contributor?._id ?? leadRole }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await errorCode(
        lead.mutation(api.apiTokens.create, {
          environmentId,
          name: "Escape",
          permissions: ["content:read", "content:update"],
          stages: ["DRAFT"],
        }),
      ),
    ).toBe("FORBIDDEN");
    await lead.mutation(api.apiTokens.create, {
      environmentId,
      name: "Same as me",
      permissions: ["content:read", "content:update"],
      stages: ["DRAFT"],
      roleId: leadRole,
    });
  });

  it("let a limited manager change or remove only members as limited as they are", async () => {
    const t = newBackend();
    const { owner, projectId, role } = await setup(t);
    const permissions = ["content:read", "content:update", "content:publish", "members:manage"];
    const german: ContentRule[] = [{ actions: ["update"], locales: ["de"] }];
    const hiddenBody: FieldAccess[] = [{ modelId: POST, fieldId: "fld_body", access: "hidden" }];
    const managers = [
      await member(t, projectId, await role("By rules", permissions, german), "by-rules"),
      await member(t, projectId, await role("By field", permissions, [], hiddenBody), "by-field"),
      await member(
        t,
        projectId,
        await owner.mutation(api.roles.create, {
          projectId,
          name: "By stage",
          permissions,
          publishStages: ["QA"],
        }),
        "by-stage",
      ),
    ];
    const plain = await role("Plain", ["content:read", "content:update", "content:publish"]);
    const reader = await role("Reader", ["content:read"], german, hiddenBody);
    const free = await member(t, projectId, plain, "free");
    for (const manager of managers) {
      expect(
        await errorCode(
          manager.mutation(api.members.changeRole, {
            projectId,
            userId: free.userId,
            roleId: reader,
          }),
        ),
      ).toBe("FORBIDDEN");
      expect(
        await errorCode(manager.mutation(api.members.remove, { projectId, userId: free.userId })),
      ).toBe("FORBIDDEN");
    }
    // Someone as limited as the manager, they may remove; and anyone may leave.
    const limited = await member(t, projectId, reader, "limited");
    await managers[0]?.mutation(api.members.remove, { projectId, userId: limited.userId });
    await free.mutation(api.members.remove, { projectId, userId: free.userId });
    expect((await owner.query(api.members.list, { projectId })).map((row) => row.username)).toEqual(
      ["by-field", "by-rules", "by-stage", "owner"],
    );
  });

  it("let a manager limited to some publish stages edit only roles as limited", async () => {
    const t = newBackend();
    const { owner, projectId } = await setup(t);
    const permissions = ["content:read", "content:update", "content:publish"];
    const create = (name: string, more: string[], publishStages?: string[]) =>
      owner.mutation(api.roles.create, {
        projectId,
        name,
        permissions: [...permissions, ...more],
        ...(publishStages ? { publishStages } : {}),
      });
    const manager = await member(
      t,
      projectId,
      await create("QA lead", ["members:manage"], ["QA"]),
      "qa-lead",
    );
    const everywhere = await create("Everywhere", []);
    const qaOnly = await create("QA only", [], ["QA"]);
    const strip = (role: typeof qaOnly, name: string) =>
      manager.mutation(api.roles.update, { roleId: role, name, permissions: ["content:read"] });
    expect(await errorCode(strip(everywhere, "Everywhere"))).toBe("FORBIDDEN");
    expect(await errorCode(manager.mutation(api.roles.remove, { roleId: everywhere }))).toBe(
      "FORBIDDEN",
    );
    await strip(qaOnly, "QA only");
  });

  it("let a member duplicate, leaving fields they can't change at their initial value", async () => {
    const t = newBackend();
    const { projectId, post, role } = await setup(t);
    const roleId = await role(
      "Copy editor",
      READ_WRITE,
      [],
      [
        { modelId: POST, fieldId: "fld_body", access: "hidden" },
        { modelId: POST, fieldId: "fld_rating", access: "readOnly" },
      ],
    );
    const editor = await member(t, projectId, roleId, "copier");
    const entryId = await post(
      { title: "Hello", body: "Secret", rating: 4, category: "News" },
      { title: "Hallo", category: "Nachrichten" },
    );
    const copyId = await editor.mutation(api.entryCopies.duplicate, { entryId });
    const copy = await t.run(async (ctx) =>
      ctx.db
        .query("entryDocuments")
        .withIndex("by_entry_stage_locale", (q) => q.eq("entryId", copyId).eq("stage", "DRAFT"))
        .collect(),
    );
    const en = copy.find((doc) => doc.locale === "en")?.data;
    expect(en).toMatchObject({ fld_title: expect.any(String), fld_category: "News" });
    expect(copy.some((doc) => "fld_body" in doc.data)).toBe(false);
    expect(copy.find((doc) => doc.locale === "*")?.data.fld_rating ?? null).toBeNull();
    expect(copy.map((doc) => doc.locale).sort()).toEqual(["*", "de", "en"]);
  });

  it("count only readable entries on the project home", async () => {
    const t = newBackend();
    const { owner, environmentId, projectId, post, role } = await setup(t);
    const news = await post({ title: "Election", category: "News" }, { title: "Wahl" });
    await post({ title: "Match", category: "Sport" }, { title: "Spiel" });
    await owner.mutation(api.entries.publish, { entryId: news });
    const roleId = await role(
      "News readers",
      ["content:read"],
      [
        {
          actions: ["read"],
          modelIds: [POST],
          where: [{ fieldId: "fld_category", op: "eq", value: "News" }],
        },
      ],
    );
    const reader = await member(t, projectId, roleId, "reader");
    const stats = (client: SessionClient) =>
      client
        .query(api.dashboard.overview, { environmentId })
        .then((overview) => overview.models.find((model) => model.apiId === "Post"));
    expect(await stats(owner)).toMatchObject({ total: 2, published: 1, draft: 1 });
    expect(await stats(reader)).toMatchObject({ total: 1, published: 1, draft: 0 });
    const overview = await reader.query(api.dashboard.overview, { environmentId });
    expect(overview.recent.map((item) => item.title)).toEqual(["Election"]);
  });

  it("keep a limited role from copying content past them or changing what they name", async () => {
    vi.stubEnv("ZELTO_ENCRYPTION_KEY", "test-encryption-key-0123456789abcdef");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const t = newBackend();
    const { owner, environmentId, projectId, role } = await setup(t);
    const permissions = ["content:read", "settings:read", "settings:write"];
    const rules: ContentRule[] = [{ actions: ["read"], modelIds: [POST] }];
    const limited = await member(t, projectId, await role("Posts", permissions, rules), "limited");
    const manager = await member(t, projectId, await role("Settings", permissions), "manager");
    const [staging, scratch] = [
      await owner.mutation(api.environments.create, {
        projectId,
        apiId: "staging",
        displayName: "Staging",
      }),
      await owner.mutation(api.environments.create, {
        projectId,
        apiId: "scratch",
        displayName: "Scratch",
      }),
    ];
    const url = { environmentId, modelId: POST, name: "Site" };
    const actions: ((client: SessionClient) => Promise<unknown>)[] = [
      (client) =>
        client.mutation(api.environments.update, {
          environmentId: staging,
          displayName: "Staging",
          apiId: "renamed",
        }),
      (client) =>
        client.mutation(api.environments.clone, {
          sourceEnvironmentId: staging,
          apiId: "copy",
          displayName: "Copy",
          includeContent: false,
          includeVersions: false,
          includeFreezes: false,
        }),
      (client) => client.mutation(api.environments.remove, { environmentId: scratch }),
      (client) =>
        client.mutation(api.publicAccess.update, {
          environmentId,
          models: [{ modelId: POST, stages: ["PUBLISHED"] }],
        }),
      (client) =>
        client.mutation(api.previews.createUrl, {
          ...url,
          template: "https://site.example.com/?preview={token}",
        }),
      (client) =>
        client.mutation(api.previews.createUrl, {
          ...url,
          template: "https://site.example.com/{title}",
        }),
      (client) =>
        client.mutation(api.translations.createConnector, {
          environmentId,
          name: "Agency",
          url: "https://agency.example.com/translate",
        }),
      (client) =>
        client.mutation(api.warehouseExports.save, {
          projectId,
          enabled: true,
          endpoint: "https://s3.example.com",
          region: "auto",
          bucket: "exports",
          prefix: "",
          pathStyle: true,
          accessKeyId: "AKIDTEST",
          secretAccessKey: "secret-key-for-tests",
          intervalMinutes: 60,
          environmentIds: [environmentId],
          stages: ["PUBLISHED"],
        }),
    ];
    for (const action of actions) {
      expect(await errorCode(action(limited))).toBe("FORBIDDEN");
      await action(manager);
    }

    // What hands out no content stays open to them.
    await limited.mutation(api.environments.update, {
      environmentId: staging,
      displayName: "Try-outs",
    });
    await limited.mutation(api.environments.create, {
      projectId,
      apiId: "empty",
      displayName: "Empty",
    });
    await limited.mutation(api.previews.createUrl, {
      ...url,
      template: "https://site.example.com/posts/{id}",
    });
    const withToken = (await owner.query(api.previews.listUrls, { environmentId })).find((row) =>
      row.template.includes("{token}"),
    );
    if (!withToken) throw new Error("no preview URL");
    const edit = (template: string) =>
      limited.mutation(api.previews.updateUrl, {
        previewUrlId: withToken._id,
        name: "Website",
        template,
      });
    await edit(withToken.template);
    expect(await errorCode(edit("https://elsewhere.example.com/?preview={token}"))).toBe(
      "FORBIDDEN",
    );
    // Their own previews follow their role.
    const { token } = await limited.mutation(api.previews.startSession, { environmentId });
    expect(token).toMatch(/^zlt_/);
  });

  it("keep a limited role from changing which locales fall back to which", async () => {
    const t = newBackend();
    const { environmentId, projectId, role } = await setup(t);
    const permissions = ["content:read", "settings:read", "settings:write"];
    const rules: ContentRule[] = [{ actions: ["read"], locales: ["de"] }];
    const limited = await member(t, projectId, await role("German", permissions, rules), "limited");
    const manager = await member(t, projectId, await role("Settings", permissions), "manager");
    const english = { code: "en", displayName: "English", fallbacks: [] as string[] };
    const german = { code: "de", displayName: "German", fallbacks: [] as string[] };
    const french = { code: "fr", displayName: "French", fallbacks: [] as string[] };
    const set = (client: SessionClient, ...locales: (typeof german)[]) =>
      client.mutation(api.environments.updateLocales, {
        environmentId,
        defaultLocale: "en",
        locales,
      });
    const toEnglish = { ...german, fallbacks: ["en"] };
    // German falls back to English here. Dropping, adding or reordering fallbacks is refused.
    expect(await errorCode(set(limited, english, german))).toBe("FORBIDDEN");
    await set(manager, english, german);
    expect(await errorCode(set(limited, english, toEnglish))).toBe("FORBIDDEN");
    expect(await errorCode(set(limited, english, german, { ...french, fallbacks: ["en"] }))).toBe(
      "FORBIDDEN",
    );
    // Names, and locales that fall back to nothing, open no content.
    await set(limited, english, { ...german, displayName: "Deutsch" }, french);
    await set(manager, english, toEnglish, { ...french, fallbacks: ["en"] });
  });

  it("limit which role a search engine sync set up by a limited role follows", async () => {
    vi.stubEnv("ZELTO_ENCRYPTION_KEY", "test-encryption-key-0123456789abcdef");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const t = newBackend();
    const { environmentId, projectId, role } = await setup(t);
    const permissions = ["content:read", "settings:read", "settings:write"];
    const hidden: FieldAccess[] = [{ modelId: POST, fieldId: "fld_body", access: "hidden" }];
    const own = await role("Limited", permissions, undefined, hidden);
    const broader = await role("Everything", permissions);
    const limited = await member(t, projectId, own, "limited");
    const manager = await member(t, projectId, broader, "manager");
    const sync = (client: SessionClient, roleId: Id<"roles"> | null) =>
      client.mutation(api.externalSearch.update, {
        environmentId,
        enabled: false,
        provider: "meilisearch",
        url: "https://search.example.com",
        appId: null,
        apiKey: "admin-key",
        indexPattern: "zelto_{project}_{environment}_{locale}",
        stages: ["PUBLISHED"],
        locales: ["en"],
        models: [{ modelId: POST, fieldIds: ["fld_title"] }],
        publicOnly: false,
        roleId,
      });
    expect(await errorCode(sync(limited, null))).toBe("FORBIDDEN");
    expect(await errorCode(sync(limited, broader))).toBe("FORBIDDEN");
    await sync(limited, own);
    await sync(manager, null);
  });

  it("are checked against the schema", async () => {
    const t = newBackend();
    const { role } = await setup(t);
    expect(
      await errorCode(
        role("Bad", ["content:read"], [{ actions: ["read"], modelIds: ["mdl_missing"] }]),
      ),
    ).toBe("VALIDATION_FAILED");
    expect(
      await errorCode(
        role(
          "Bad",
          ["content:read"],
          [{ actions: ["read"], where: [{ fieldId: "fld_category", op: "eq", value: "News" }] }],
        ),
      ),
    ).toBe("VALIDATION_FAILED");
    expect(
      await errorCode(
        role(
          "Bad",
          ["content:read"],
          [
            {
              actions: ["read"],
              modelIds: [POST],
              where: [{ fieldId: "fld_rating", op: "eq", value: "five" }],
            },
          ],
        ),
      ),
    ).toBe("VALIDATION_FAILED");
  });

  it("copy an entry to another environment only for those who can read it here", async () => {
    vi.useFakeTimers();
    onTestFinished(() => void vi.useRealTimers());
    const t = newBackend();
    const { owner, projectId, environmentId, post, role } = await setup(t);
    const { environmentId: stagingId } = await owner.mutation(api.environments.clone, {
      sourceEnvironmentId: environmentId,
      apiId: "staging",
      displayName: "Staging",
      includeContent: false,
      includeVersions: false,
      includeFreezes: false,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const entryId = await post({ title: "Main only", body: "Main text" }, { title: "Nur Main" });
    const copyTo = (client: SessionClient) =>
      client.mutation(api.entryCopies.copyTo, { entryId, targetEnvironmentId: stagingId });
    const draft = (client: SessionClient, id: Id<"entries">, locale: string) =>
      client.query(api.entries.get, { entryId: id, stage: "DRAFT", locale });

    const stagingOnly = await member(
      t,
      projectId,
      await role(
        "Staging",
        ["content:read", "content:create"],
        [{ actions: ["read"], environments: ["staging"] }],
      ),
      "staging-only",
    );
    expect(await errorCode(copyTo(stagingOnly))).toBe("NOT_FOUND");

    const german = await member(
      t,
      projectId,
      await role(
        "German here",
        ["content:read", "content:create", "content:update"],
        [
          { actions: ["read"], environments: ["staging"] },
          { actions: ["read"], environments: ["main"], locales: ["de"] },
        ],
        [{ modelId: POST, fieldId: "fld_body", access: "hidden" }],
      ),
      "german-here",
    );
    const partial = await copyTo(german);
    expect(partial.notes).toEqual([
      "Left out the locales your role can't read",
      "Left out the fields hidden from your role",
    ]);
    const copied = await draft(owner, partial.entryId, "de");
    expect(copied?.localizations).toEqual(["de"]);
    expect(copied?.data).toMatchObject({ title: "Nur Main" });
    expect(copied?.data.body ?? null).toBeNull();

    const full = await copyTo(owner);
    expect(full.notes).toEqual([]);
    expect((await draft(owner, full.entryId, "en"))?.data).toMatchObject({
      title: "Main only",
      body: "Main text",
    });
  });

  it("follow a copy into a project where the member isn't limited", async () => {
    const t = newBackend();
    const { owner, projectId, post, role } = await setup(t);
    const otherProject = await owner.mutation(api.projects.create, { name: "B", slug: "b" });
    const [other] = await owner.query(api.environments.listByProject, { projectId: otherProject });
    if (!other) throw new Error("no environment");
    await changeSchema(owner, other._id, [{ op: "createModel", model: postModel }]);
    const news = await post({ title: "News", body: "Secret", category: "News" }, { title: "Neu" });
    const sport = await post({ title: "Sport", category: "Sport" }, { title: "Sport" });
    const editor = await member(
      t,
      projectId,
      await role(
        "News readers",
        ["content:read"],
        [
          {
            actions: ["read"],
            modelIds: [POST],
            locales: ["en"],
            where: [{ fieldId: "fld_category", op: "eq", value: "News" }],
          },
        ],
        [{ modelId: POST, fieldId: "fld_body", access: "hidden" }],
      ),
      "news-reader",
    );
    await t.run(async (ctx) => {
      const admin = await ctx.db
        .query("roles")
        .withIndex("by_project_key", (q) => q.eq("projectId", otherProject).eq("key", "admin"))
        .unique();
      if (!admin) throw new Error("no admin role");
      await ctx.db.insert("projectMembers", {
        projectId: otherProject,
        userId: editor.userId,
        roleId: admin._id,
      });
    });
    const copyTo = (entryId: Id<"entries">) =>
      editor.mutation(api.entryCopies.copyTo, { entryId, targetEnvironmentId: other._id });
    expect(await errorCode(copyTo(sport))).toBe("NOT_FOUND");
    const { entryId } = await copyTo(news);
    const copy = await editor.query(api.entries.get, { entryId, stage: "DRAFT", locale: "en" });
    expect(copy?.data).toMatchObject({ title: "News" });
    expect(copy?.data.body ?? null).toBeNull();
  });

  it("duplicate only the locales a member can read", async () => {
    const t = newBackend();
    const { owner, projectId, post, role } = await setup(t);
    const roleId = await role("German reader", READ_WRITE, [
      { actions: ["read"], locales: ["de"] },
    ]);
    const german = await member(t, projectId, roleId, "de-copier");
    const none = await member(
      t,
      projectId,
      await role("No posts", READ_WRITE, [{ actions: ["read"], modelIds: ["mdl_page"] }]),
      "no-posts",
    );
    const entryId = await post({ title: "Hello" }, { title: "Hallo" });
    const copyId = await german.mutation(api.entryCopies.duplicate, { entryId });
    const copy = await owner.query(api.entries.get, {
      entryId: copyId,
      stage: "DRAFT",
      locale: "de",
    });
    expect(copy?.localizations).toEqual(["de"]);
    expect(copy?.data.title).toBe("Hallo (copy)");

    expect(await errorCode(none.mutation(api.entryCopies.duplicate, { entryId }))).toBe(
      "NOT_FOUND",
    );
    expect(await none.mutation(api.entryCopies.duplicateMany, { entryIds: [entryId] })).toEqual({
      succeeded: [],
      failed: [{ entryId, message: "Entry not found" }],
    });
  });

  it("copy the default locale into others only for those who can read it", async () => {
    const t = newBackend();
    const { environmentId, owner, projectId, post, role } = await setup(t);
    const entryId = await post({ title: "Hello", category: "News" }, { title: "Hallo" });
    const copy = (client: SessionClient, fieldApiIds: string[]) =>
      client.mutation(api.localization.copyToLocales, {
        entryId,
        fieldApiIds,
        mode: "overwrite",
        locales: ["de"],
      });
    const german = await member(
      t,
      projectId,
      await role("German only", READ_WRITE, [{ actions: ["read", "update"], locales: ["de"] }]),
      "german-only",
    );
    expect(await errorCode(copy(german, ["title"]))).toBe("NOT_FOUND");

    const limited = await member(
      t,
      projectId,
      await role(
        "No categories",
        READ_WRITE,
        [],
        [{ modelId: POST, fieldId: "fld_category", access: "hidden" }],
      ),
      "no-categories",
    );
    expect(await errorCode(copy(limited, ["category"]))).toBe("NOT_FOUND");
    expect(await copy(limited, ["title"])).toEqual([{ locale: "de", fields: ["title"] }]);
    expect(await copy(owner, ["title", "category"])).toEqual([
      { locale: "de", fields: ["title", "category"] },
    ]);
    const views = await owner.query(api.entries.list, {
      environmentId,
      modelApiId: "Post",
      stage: "DRAFT",
      locale: "de",
      paginationOpts: { numItems: 5, cursor: null },
    });
    expect(views.page[0]?.data).toMatchObject({ title: "Hello", category: "News" });
  });

  it("tell a locale changed only for fields the member can see", async () => {
    const t = newBackend();
    const { owner, projectId, post, role } = await setup(t);
    const entryId = await post(
      { title: "Hello", body: "Text", category: "News" },
      { title: "Hallo", category: "Neues" },
    );
    await owner.mutation(api.entries.publish, { entryId });
    const limited = await member(
      t,
      projectId,
      await role(
        "No body or category",
        READ_WRITE,
        [],
        [
          { modelId: POST, fieldId: "fld_body", access: "hidden" },
          { modelId: POST, fieldId: "fld_category", access: "hidden" },
        ],
      ),
      "no-body",
    );
    const statuses = async (client: SessionClient) =>
      (await client.query(api.localization.localeStatus, { entryId })).map((row) => row.status);
    const update = (locale: string, data: Record<string, unknown>) =>
      owner.mutation(api.entries.update, { entryId, locale, data });
    await update("de", { category: "Sport" });
    expect(await statuses(owner)).toEqual(["published", "changed"]);
    expect(await statuses(limited)).toEqual(["published", "published"]);
    await update("en", { body: "Other text" });
    expect(await statuses(owner)).toEqual(["changed", "changed"]);
    expect(await statuses(limited)).toEqual(["published", "published"]);
    await update("de", { title: "Guten Tag" });
    expect(await statuses(limited)).toEqual(["published", "changed"]);
  });
});
