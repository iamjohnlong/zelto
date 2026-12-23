import type { ContentRule, FieldAccess, ModelDef } from "@zelto/core";
import type { FunctionArgs, FunctionReference, FunctionReturnType } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";

/**
 * What a member or token whose role limits reading (lib/contentRules.ts) gets from everything
 * that isn't a plain read of an entry: other locales, lists of planned work, what's known about
 * an entry, links, searches and page cursors.
 */

/** Index rows a page reads before it comes back short (lib/contentPages.ts). */
const scan = vi.hoisted(() => ({ limit: 1000 }));
vi.mock("./lib/contentQuery", async (importOriginal) => {
  const original = await importOriginal<typeof import("./lib/contentQuery")>();
  return Object.defineProperty({ ...original }, "CANDIDATE_LIMIT", { get: () => scan.limit });
});

beforeEach(() => {
  scan.limit = 1000;
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

const POST = postModel.id;
const HOUR = 60 * 60 * 1000;

/** Posts have a section and an author; authors list the posts that name them. */
const postWithSection: ModelDef = {
  ...postModel,
  fields: [
    ...postModel.fields,
    field({ id: "fld_section", apiId: "section", type: "string", filterable: true }),
    field({
      id: "fld_author",
      apiId: "author",
      type: "reference",
      config: { allowedModelIds: ["mdl_author"] },
    }),
  ],
};
const authorModel: ModelDef = {
  id: "mdl_author",
  apiId: "Author",
  pluralApiId: "Authors",
  displayName: "Author",
  kind: "model",
  titleFieldId: "fld_name",
  fields: [
    field({ id: "fld_name", apiId: "name", type: "string" }),
    field({
      id: "fld_posts",
      apiId: "posts",
      type: "reference",
      list: true,
      config: { allowedModelIds: [POST], inverseOf: { modelId: POST, fieldId: "fld_author" } },
    }),
  ],
};

const NEWS_POSTS: Omit<ContentRule, "actions"> = {
  modelIds: [POST],
  where: [{ fieldId: "fld_section", op: "in", value: ["News"] }],
};
/** Reads and edits the posts of the News section, and every author. */
const NEWS_ONLY: ContentRule[] = [
  { actions: ["read", "readVersions", "update"], ...NEWS_POSTS },
  { actions: ["read", "readVersions", "update"], modelIds: ["mdl_author"] },
];
const hide = (fieldId: string, modelId = POST): FieldAccess => ({
  modelId,
  fieldId,
  access: "hidden",
});

/** Locales en, de and at (falls back to de); one post in News and one in Internal, both by Ada. */
async function setup(t: Backend) {
  const project = await setupProject(t);
  const { owner, projectId, environmentId } = project;
  await owner.mutation(api.environments.updateLocales, {
    environmentId,
    defaultLocale: "en",
    locales: [
      { code: "en", displayName: "English", fallbacks: [] },
      { code: "de", displayName: "German", fallbacks: [] },
      { code: "at", displayName: "Austrian", fallbacks: ["de"] },
    ],
  });
  await changeSchema(owner, environmentId, [
    { op: "createModel", model: postWithSection },
    { op: "createModel", model: authorModel },
  ]);
  const create = (modelApiId: string, data: Record<string, unknown>) =>
    owner.mutation(api.entries.create, { environmentId, modelApiId, data });
  const ada = await create("Author", { name: "Ada" });
  const news = await create("Post", { title: "Election", section: "News", author: ada });
  const internal = await create("Post", {
    title: "Layoffs",
    section: "Internal",
    body: "Forty people",
    author: ada,
  });
  const reader = (contentRules: ContentRule[], fieldAccess: FieldAccess[] = [], name = "reader") =>
    addRoleMember(t, owner, projectId, name, {
      permissions: ["content:read", "content:update"],
      contentRules,
      fieldAccess,
    });
  /** The APIs with a token whose role has these limits. */
  const site = async (contentRules: ContentRule[], fieldAccess: FieldAccess[] = []) => {
    const roleId = await owner.mutation(api.roles.create, {
      projectId,
      name: `Site ${crypto.randomUUID()}`,
      permissions: ["content:read"],
      contentRules,
      fieldAccess,
    });
    const { token } = await owner.mutation(api.apiTokens.create, {
      environmentId,
      name: "Site",
      permissions: ["content:read"],
      stages: ["DRAFT", "PUBLISHED"],
      roleId,
    });
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const rest = async (path: string) => {
      const response = await t.fetch(`/rest/v1/${path}`, { headers });
      return { status: response.status, body: await response.json() };
    };
    const graphql = async (query: string, variables?: Record<string, unknown>) => {
      const body = JSON.stringify({ query, variables });
      return await (await t.fetch("/graphql", { method: "POST", headers, body })).json();
    };
    const management = async (path: string) =>
      await (await t.fetch(`/management/v1/${path}`, { headers })).json();
    const tool = async (name: string) => {
      const params = { name, arguments: {} };
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params });
      const { result } = await (await t.fetch("/mcp", { method: "POST", headers, body })).json();
      return JSON.parse(result.content[0].text);
    };
    return { rest, graphql, management, tool, token };
  };
  return { ...project, create, ada, news, internal, reader, site };
}

describe("reading other locales", () => {
  it("takes the locales a request lists only where the rules allow them", async () => {
    const t = newBackend();
    const { owner, create, news, site } = await setup(t);
    await owner.mutation(api.entries.update, {
      entryId: news,
      locale: "de",
      data: { title: "Wahl" },
    });
    const austrians = await site([{ actions: ["read"], locales: ["at"] }]);
    const title = async (locales: string[]) => {
      const { data } = await austrians.graphql(
        "query ($id: ID, $locales: [Locale!]) { post(where: { id: $id }, stage: DRAFT, locales: $locales) { title } }",
        { id: news, locales },
      );
      return data.post?.title;
    };
    // A locale's configured fallbacks come with it; any other has to be readable itself.
    expect(await title(["at", "de"])).toBe("Wahl");
    expect(await title(["at", "en"])).toBeNull();
    expect(await title(["en"])).toBeUndefined();

    const germans = await site([{ actions: ["read"], locales: ["de", "at"] }]);
    const rest = (entryId: Id<"entries">, locale: string) =>
      germans.rest(`posts/${entryId}?stage=DRAFT&locale=${locale}`);
    expect((await rest(news, "at,de,en")).body.data.fields.title).toBe("Wahl");
    const untranslated = await create("Post", { title: "Budget", section: "News" });
    const read = await rest(untranslated, "de,en");
    expect(read.status).toBe(200);
    expect(JSON.stringify(read.body)).not.toContain("Budget");
    expect((await rest(untranslated, "en")).status).toBe(404);
  });
});

describe("lists of planned work", () => {
  it("leave out entries the caller can't read, and say how many a release holds", async () => {
    const t = newBackend();
    const { owner, environmentId, news, internal, reader, site } = await setup(t);
    const member = await reader(NEWS_ONLY);
    const token = await site(NEWS_ONLY);
    const releaseId = await owner.mutation(api.releases.create, { environmentId, name: "Friday" });
    await owner.mutation(api.releases.addItems, {
      releaseId,
      entryIds: [news, internal],
      action: "publish",
    });
    const runAt = Date.now() + HOUR;
    for (const entryId of [news, internal]) {
      await owner.mutation(api.scheduling.schedule, { entryId, action: "publish", runAt });
    }

    const release = await member.query(api.releases.get, { releaseId });
    expect(release?.items.map((item) => item.entry?.title)).toEqual(["Election"]);
    expect(release?.hidden).toBe(1);
    expect((await owner.query(api.releases.get, { releaseId }))?.hidden).toBe(0);

    const agenda = await member.query(api.scheduling.agenda, { environmentId, filter: "pending" });
    const calendar = await member.query(api.scheduling.calendar, {
      environmentId,
      from: Date.now(),
      to: runAt + HOUR,
    });
    for (const items of [agenda, calendar]) {
      expect(items.map((item) => item.kind === "schedule" && item.entry?.title)).toEqual([
        "Election",
      ]);
    }
    const planned = (entryId: Id<"entries">) => member.query(api.scheduling.forEntry, { entryId });
    expect((await planned(news)).schedules).toHaveLength(1);
    expect(await planned(internal)).toEqual({ schedules: [], releases: [] });

    for (const { releases } of [
      await token.management("releases"),
      await token.tool("list_releases"),
    ]) {
      expect(releases).toMatchObject([{ id: releaseId, items: [{ entryId: news }], hidden: 1 }]);
      expect(releases[0].items).toHaveLength(1);
    }
    const { schedules } = await token.management("schedules");
    expect(schedules.map((schedule: { entryId: string }) => schedule.entryId)).toEqual([news]);
  });

  it("show no title when the title field is hidden", async () => {
    const t = newBackend();
    const { owner, environmentId, news, reader } = await setup(t);
    const member = await reader([], [hide("fld_title")]);
    await owner.mutation(api.scheduling.schedule, {
      entryId: news,
      action: "publish",
      runAt: Date.now() + HOUR,
    });
    const agenda = await member.query(api.scheduling.agenda, { environmentId, filter: "pending" });
    expect(agenda.map((item) => item.kind === "schedule" && item.entry)).toEqual([
      { id: news, title: null, modelApiId: "Post", modelName: "Post" },
    ]);
  });
});

describe("someone else's scheduled action", () => {
  it("is moved or cancelled only by who could do it, and its scheduler is told", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId, news, internal } = await setup(t);
    const publisher = (username: string, contentRules: ContentRule[]) =>
      addRoleMember(t, owner, projectId, username, {
        permissions: ["content:read", "content:publish"],
        contentRules,
      });
    const newsPublisher = await publisher("news", [
      {
        actions: ["publish"],
        modelIds: [POST],
        where: [{ fieldId: "fld_section", op: "eq", value: "News" }],
      },
    ]);
    // Schedules anything, but reads only News.
    const planner = await publisher("planner", NEWS_ONLY.slice(0, 1));
    const plan = (entryId: Id<"entries">) =>
      planner.mutation(api.scheduling.schedule, {
        entryId,
        action: "publish",
        runAt: Date.now() + HOUR,
      });
    const runAt = Date.now() + 2 * HOUR;
    const secret = await plan(internal);
    for (const refused of [
      newsPublisher.mutation(api.scheduling.cancel, { scheduleId: secret }),
      newsPublisher.mutation(api.scheduling.reschedule, { scheduleId: secret, runAt }),
    ]) {
      expect(await errorCode(refused)).toBe("FORBIDDEN");
    }
    expect(await t.run((ctx) => ctx.db.get(secret))).toMatchObject({
      status: "pending",
      createdBy: planner.userId,
    });
    const told = async () =>
      (await planner.query(api.notifications.list, {})).filter(
        (row) => row.kind === "scheduleChanged",
      );
    expect(await told()).toEqual([]);

    await newsPublisher.mutation(api.scheduling.reschedule, {
      scheduleId: await plan(news),
      runAt,
    });
    await newsPublisher.mutation(api.scheduling.cancel, { scheduleId: await plan(news) });
    // Told without the title of an entry they can't read.
    await owner.mutation(api.scheduling.cancel, { scheduleId: secret });
    const messages = await told();
    expect(messages.map((row) => row.excerpt)).toEqual([
      "Your scheduled publish of an entry was cancelled by owner",
      "Your scheduled publish of “Election” was cancelled by news",
      "Your scheduled publish of “Election” was moved to another time by news, and runs as them",
    ]);
    expect(messages.map((row) => ("entryId" in row ? row.entryId : null))).toEqual([
      null,
      news,
      news,
    ]);
    // Your own needs nothing more, and tells nobody.
    const own = await plan(news);
    await planner.mutation(api.scheduling.cancel, { scheduleId: own });
    expect(await told()).toHaveLength(3);
    expect(
      await owner.query(api.scheduling.agenda, { environmentId, filter: "pending" }),
    ).toHaveLength(1);
  });
});

describe("problems of planned work", () => {
  it("leave out hidden fields and unreadable locales", async () => {
    const t = newBackend();
    const { owner, environmentId, news, reader, site } = await setup(t);
    const english: ContentRule[] = [{ actions: ["read"], locales: ["en"] }];
    const member = await reader(english, [hide("fld_body")]);
    const token = await site(english, [hide("fld_body")]);
    const releaseId = await owner.mutation(api.releases.create, { environmentId, name: "Friday" });
    await owner.mutation(api.releases.addItems, {
      releaseId,
      entryIds: [news],
      action: "publish",
    });
    const scheduleId = await owner.mutation(api.scheduling.schedule, {
      entryId: news,
      action: "publish",
      runAt: Date.now() + HOUR,
    });
    const issue = (path: string, message: string, locale?: string) => ({
      path,
      code: "bannedTerm",
      message,
      ...(locale ? { locale } : {}),
    });
    const secrets = [
      issue("body", "“Falcon” is banned"),
      issue("title", "“Falke” is banned", "de"),
    ];
    const open = issue("title", "“Eagle” is banned", "en");
    const store = (errors: object[]) =>
      t.run(async (ctx) => {
        const error = {
          code: "VALIDATION_FAILED",
          message: "“Falcon” is banned (and 1 more)",
          details: { locale: "de", errors },
        };
        const [item] = await ctx.db.query("releaseItems").collect();
        if (!item) throw new Error("no item");
        await ctx.db.patch(item._id, { status: "failed", error, problem: error });
        await ctx.db.patch(releaseId, {
          status: "failed",
          runAt: Date.now(),
          error: { code: error.code, message: `Nothing was published: ${error.message}` },
        });
        await ctx.db.patch(scheduleId, { status: "failed", error });
      });
    const seenBy = async (client: SessionClient) => [
      await client.query(api.releases.get, { releaseId }),
      await client.query(api.releases.list, { environmentId }),
      await client.query(api.scheduling.agenda, { environmentId, filter: "failed" }),
    ];

    await store([...secrets, open]);
    const seen = await seenBy(member);
    const listed = [await token.management("releases"), await token.tool("list_releases")];
    for (const answer of [seen, listed]) {
      expect(JSON.stringify(answer)).not.toMatch(/Falcon|Falke|"de"/);
      expect(JSON.stringify(answer)).toContain("Eagle");
      expect(JSON.stringify(answer)).toContain("some of them in content you can't read");
    }
    expect(JSON.stringify(await seenBy(owner))).toMatch(/Falcon.*Falke/);

    await store(secrets);
    expect(JSON.stringify(await seenBy(member))).toContain(
      "The entry has problems in content you can't read",
    );
    // Problems that are all readable are shown as they are.
    await t.run(async (ctx) => {
      const error = {
        code: "VALIDATION_FAILED",
        message: open.message,
        details: { errors: [open] },
      };
      await ctx.db.patch(scheduleId, { error });
    });
    const [agenda] = await member.query(api.scheduling.agenda, { environmentId, filter: "failed" });
    expect(agenda?.error?.message).toBe("“Eagle” is banned");
  });
});

describe("a release perspective", () => {
  it("reads a planned draft only for a role that reads it in DRAFT", async () => {
    const t = newBackend();
    const { owner, environmentId, news, create, site } = await setup(t);
    await owner.mutation(api.entries.publish, { entryId: news });
    await owner.mutation(api.entries.update, {
      entryId: news,
      locale: "en",
      data: { title: "Recount" },
    });
    const fresh = await create("Post", { title: "Scoop", section: "News" });
    const releaseId = await owner.mutation(api.releases.create, { environmentId, name: "Friday" });
    await owner.mutation(api.releases.addItems, {
      releaseId,
      entryIds: [news, fresh],
      action: "publish",
    });
    const titles = async (contentRules: ContentRule[], locales = ["en"]) => {
      const { data } = await (await site(contentRules)).graphql(
        "query ($release: ID, $locales: [Locale!]) { posts(stage: PUBLISHED, release: $release, locales: $locales, orderBy: title_ASC) { title } }",
        { release: releaseId, locales },
      );
      return data.posts.map((post: { title: string | null }) => post.title);
    };
    expect(await titles([{ actions: ["read"], stages: ["PUBLISHED"] }])).toEqual(["Election"]);
    expect(await titles([{ actions: ["read"], stages: ["PUBLISHED", "DRAFT"] }])).toEqual([
      "Recount",
      "Scoop",
    ]);
    // Every locale that's read has to be readable in the draft.
    const german: ContentRule[] = [
      { actions: ["read"], stages: ["PUBLISHED"] },
      { actions: ["read"], stages: ["DRAFT"], locales: ["de"] },
    ];
    expect(await titles(german, ["de", "en"])).toEqual(["Election"]);
    // Conditions are judged on the draft's content.
    const newsDrafts: ContentRule[] = [
      { actions: ["read"], stages: ["PUBLISHED"] },
      {
        actions: ["read"],
        stages: ["DRAFT"],
        modelIds: [POST],
        where: [{ fieldId: "fld_title", op: "eq", value: "Scoop" }],
      },
    ];
    expect(await titles(newsDrafts)).toEqual(["Election", "Scoop"]);
  });
});

describe("long lists of planned work", () => {
  /** `client` calling `list` when a query may only read this many index ranges. */
  const within = <Query extends FunctionReference<"query">>(
    client: SessionClient,
    databaseQueries: number,
    list: Query,
    args: FunctionArgs<Query>,
  ): Promise<FunctionReturnType<Query>> =>
    client.run(
      async (ctx) => await ctx.runQuery(list, args, { transactionLimits: { databaseQueries } }),
    );

  it("show the first entries of a release too big to read, and how many more there are", async () => {
    const t = newBackend();
    const { owner, environmentId, create, reader } = await setup(t);
    const member = await reader(NEWS_ONLY);
    const entryIds: Id<"entries">[] = [];
    for (let index = 0; index < 60; index += 1) {
      entryIds.push(await create("Post", { title: `Post ${index}`, section: "News" }));
    }
    const releaseId = await owner.mutation(api.releases.create, { environmentId, name: "Big" });
    await owner.mutation(api.releases.addItems, { releaseId, entryIds, action: "publish" });
    // The last one has a problem: it's shown whatever else fits.
    await t.run(async (ctx) => {
      const items = await ctx.db.query("releaseItems").collect();
      const last = items.at(-1);
      if (last) {
        await ctx.db.patch(last._id, { problem: { code: "VALIDATION_FAILED", message: "No" } });
      }
    });
    for (const client of [owner, member]) {
      const whole = await client.query(api.releases.get, { releaseId });
      expect(whole).toMatchObject({ more: 0, hidden: 0 });
      expect(whole?.items).toHaveLength(60);
      const part = await within(client, 120, api.releases.get, { releaseId });
      expect(part?.items.length).toBeGreaterThan(5);
      expect(part?.more).toBeGreaterThan(0);
      expect((part?.items.length ?? 0) + (part?.more ?? 0)).toBe(60);
      expect(part?.items.at(-1)?.entryId).toBe(entryIds.at(-1));
      expect(part?.release.itemCount).toBe(60);
    }
  });

  it("find what the caller can read behind what they can't", async () => {
    const t = newBackend();
    const { owner, environmentId, create, news, reader, site } = await setup(t);
    const member = await reader(NEWS_ONLY);
    const soon = Date.now() + HOUR;
    for (let index = 0; index < 30; index += 1) {
      const entryId = await create("Post", { title: `Memo ${index}`, section: "Internal" });
      await owner.mutation(api.scheduling.schedule, {
        entryId,
        action: "publish",
        runAt: soon + index,
      });
    }
    await owner.mutation(api.scheduling.schedule, {
      entryId: news,
      action: "publish",
      runAt: soon + HOUR,
    });
    const first = { environmentId, filter: "pending" as const, limit: 5 };
    const titles = async (client: SessionClient) =>
      (await client.query(api.scheduling.agenda, first)).map(
        (item) => item.kind === "schedule" && item.entry?.title,
      );
    expect(await titles(member)).toEqual(["Election"]);
    expect(await titles(owner)).toEqual(["Memo 0", "Memo 1", "Memo 2", "Memo 3", "Memo 4"]);
    const { schedules } = await (await site(NEWS_ONLY)).management("schedules");
    expect(schedules.map((row: { entryId: string }) => row.entryId)).toEqual([news]);
    // The search for them is bounded.
    expect(await within(member, 60, api.scheduling.agenda, first)).toEqual([]);
  });

  it("fill releases still to run first when a token's request can't read every item", async () => {
    const t = newBackend();
    const { owner, environmentId, create, site } = await setup(t);
    const { management, tool, token } = await site(NEWS_ONLY);
    const entryIds: Id<"entries">[] = [];
    for (let index = 0; index < 20; index += 1) {
      entryIds.push(await create("Post", { title: `Post ${index}`, section: "News" }));
    }
    const release = async (name: string, status: "done" | "open", items: Id<"entries">[]) => {
      const releaseId = await owner.mutation(api.releases.create, { environmentId, name });
      await owner.mutation(api.releases.addItems, {
        releaseId,
        entryIds: items,
        action: "publish",
      });
      await t.run(async (ctx) => await ctx.db.patch(releaseId, { status }));
    };
    await release("Next", "open", entryIds.slice(0, 10));
    await release("Past", "done", entryIds.slice(10));
    // The same entries again: each is judged once per request.
    await release("Again", "open", entryIds.slice(0, 10));

    type Listed = { name: string; items: unknown[]; hidden: number; truncated: boolean };
    const summary = ({ releases }: { releases: Listed[] }) =>
      Object.fromEntries(releases.map((row) => [row.name, [row.items.length, row.truncated]]));
    const everything = { Next: [10, false], Past: [10, false], Again: [10, false] };
    expect(summary(await management("releases"))).toEqual(everything);
    expect(summary(await tool("list_releases"))).toEqual(everything);

    const limits = { transactionLimits: { databaseQueries: 60 } };
    const [studio, agent] = await t.run(async (ctx) => [
      JSON.parse((await ctx.runQuery(internal.management.releases, { token }, limits)).body),
      await ctx.runQuery(internal.mcpTools.listReleases, { token }, limits),
    ]);
    for (const listed of [studio, agent]) {
      const { Next, Again, Past } = summary(listed);
      expect([Next, Again]).toEqual([
        [10, false],
        [10, false],
      ]);
      expect(Past?.[0]).toBeLessThan(10);
      expect(Past?.[1]).toBe(true);
    }
  });
});

describe("what's known about one entry", () => {
  it("is nothing to a member who can't read it", async () => {
    const t = newBackend();
    const { owner, environmentId, news, internal, reader } = await setup(t);
    const member = await reader(NEWS_ONLY);
    await owner.mutation(api.workflows.create, {
      environmentId,
      name: "Review",
      modelIds: [POST],
      overrideRoleKeys: ["owner"],
    });
    for (const entryId of [news, internal]) {
      await owner.mutation(api.presence.heartbeat, { entryId, session: entryId, field: "body" });
    }
    const about = async (entryId: Id<"entries">) => ({
      locales: (await member.query(api.localization.localeStatus, { entryId })).length,
      step: (await member.query(api.workflows.entryState, { entryId })) !== null,
      lastEdit: (await member.query(api.coEditing.lastEdit, { entryId })) !== null,
      here: (await member.query(api.presence.list, { entryId })).map((person) => person.field),
    });
    expect(await about(news)).toEqual({ locales: 3, step: true, lastEdit: true, here: ["body"] });
    expect(await about(internal)).toEqual({ locales: 0, step: false, lastEdit: false, here: [] });

    const withoutBody = await reader(NEWS_ONLY, [hide("fld_body")], "nobody");
    expect(await withoutBody.query(api.presence.list, { entryId: news })).toMatchObject([
      { username: "owner", field: null },
    ]);
  });

  it("keeps the history of an entry from a member who can't read it", async () => {
    const t = newBackend();
    const { owner, news, internal, reader } = await setup(t);
    for (const entryId of [news, internal]) await owner.mutation(api.entries.publish, { entryId });
    // No rule names Read versions: a version still takes reading the entry.
    const member = await reader([{ actions: ["read"], ...NEWS_POSTS }]);
    const first = { kind: "revision" as const, revision: 1, stage: "PUBLISHED" };
    const history = async (entryId: Id<"entries">) => {
      const data = (ref: typeof first | { kind: "draft" }) =>
        member.query(api.versions.data, { entryId, locale: "en", ref });
      return {
        draft: (await data({ kind: "draft" }))?.title,
        first: (await data(first))?.title,
        versions: (await member.query(api.entries.versions, { entryId })).length > 0,
        snapshots: (await member.query(api.entries.draftHistory, { entryId })).length > 0,
      };
    };
    expect(await history(news)).toEqual({
      draft: "Election",
      first: "Election",
      versions: true,
      snapshots: true,
    });
    expect(await history(internal)).toEqual({
      draft: undefined,
      first: undefined,
      versions: false,
      snapshots: false,
    });
    const restore = (entryId: Id<"entries">) =>
      member.mutation(api.versions.restore, { entryId, locale: "en", ref: first });
    expect(await errorCode(restore(internal))).toBe("NOT_FOUND");
    expect(await restore(news)).toMatchObject({ title: "Election" });

    // An entry that moved out of the rules takes its history along.
    await owner.mutation(api.entries.update, {
      entryId: news,
      locale: "en",
      data: { section: "Internal" },
    });
    await owner.mutation(api.entries.publish, { entryId: news });
    expect((await history(news)).first).toBeUndefined();
  });

  it("replaces text without telling whether a guess at hidden text was right", async () => {
    const t = newBackend();
    const { owner, environmentId, news, internal, reader } = await setup(t);
    await owner.mutation(api.entries.update, {
      entryId: news,
      locale: "en",
      data: { body: "Forty votes" },
    });
    const member = await reader([{ actions: ["read"], ...NEWS_POSTS }], [hide("fld_body")]);
    const guess = async (client: SessionClient, entryId: Id<"entries">, text: string) => {
      const matches = [{ occurrence: 0, text, before: "", after: "" }];
      const { results } = await client.mutation(api.findReplace.apply, {
        environmentId,
        query: { find: text, replace: text.toUpperCase(), regex: false, flags: "" },
        entries: [{ entryId, locale: null, fields: [{ field: "body", matches }] }],
      });
      return results[0];
    };
    const skipped = { entryId: news, locale: null, replaced: 0, skipped: 1 };
    expect(await guess(member, news, "Forty votes")).toEqual(skipped);
    expect(await guess(member, news, "Sixty votes")).toEqual(skipped);
    const right = await guess(member, internal, "Forty people");
    expect(right).toMatchObject({ replaced: 0, error: { code: "NOT_FOUND" } });
    expect(await guess(member, internal, "Sixty people")).toEqual(right);
    expect(await guess(owner, news, "Forty votes")).toMatchObject({ replaced: 1, skipped: 0 });
  });

  it("names a match of find & replace by a title the member can read", async () => {
    const t = newBackend();
    const { owner, environmentId, news, reader } = await setup(t);
    await owner.mutation(api.entries.update, {
      entryId: news,
      locale: "de",
      data: { title: "Wahl" },
    });
    const member = await reader([{ actions: ["read", "update"], locales: ["de"] }]);
    const found = await member.query(api.findReplace.scan, {
      environmentId,
      modelApiId: "Post",
      fieldApiIds: ["title"],
      locales: ["en", "de"],
      query: { find: "a", replace: "o", regex: false, flags: "" },
      paginationOpts: { numItems: 10, cursor: null },
      limit: 10,
    });
    expect(found.matches.map((match) => match.title)).toEqual(["Wahl"]);
  });
});

describe("counts", () => {
  it("leave out what a limited role can't read, or aren't given to it", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId, news, internal, reader } = await setup(t);
    const reading = { environmentId };
    const stages = async (client: SessionClient) =>
      (await client.query(api.stages.list, reading)).map((stage) => stage.entries);
    const member = await reader(NEWS_ONLY);
    const noBodies = await reader([], [hide("fld_body")], "nobodies");
    expect(await stages(owner)).toEqual([3, 0]);
    expect(await stages(noBodies)).toEqual([3, 0]);
    expect(await stages(member)).toEqual([null, null]);

    for (const [entryId, field] of [
      [news, "title"],
      [news, "body"],
      [internal, "title"],
    ] as const) {
      const dueAt = Date.now() + 1000;
      await owner.mutation(api.tasks.create, { ...reading, title: "Late", entryId, field, dueAt });
    }
    await t.run(async (ctx) => {
      const of = { projectId, environmentId, preset: "contentHealth" as const };
      const agentId = await ctx.db.insert("contentAgents", {
        ...of,
        enabled: true,
        modelIds: [],
        fields: [],
        targetLocales: [],
        onlyEmpty: false,
        collectInRelease: false,
        updatedBy: owner.userId,
        updatedAt: Date.now(),
      });
      const runId = await ctx.db.insert("agentRuns", {
        ...of,
        agentId,
        trigger: "manual",
        startedBy: owner.userId,
        scope: "All",
        status: "done",
        entryIds: [news, internal],
        processed: 2,
        suggestions: 0,
        findings: 3,
        usage: { calls: 0, inputTokens: 0, outputTokens: 0 },
        errors: [],
        finishedAt: Date.now(),
      });
      for (const [entryId, fieldId] of [
        [news, "fld_title"],
        [news, "fld_body"],
        [internal, "fld_title"],
      ] as const) {
        await ctx.db.insert("agentSuggestions", {
          ...of,
          runId,
          agentId,
          entryId,
          modelId: POST,
          locale: "en",
          fieldId,
          kind: "finding",
          severity: "warning",
          title: "Empty field",
          reasoning: "It's empty",
          brandWarnings: [],
          problems: [],
          status: "pending",
        });
      }
    });
    const later = Date.now() + 200 * 24 * 60 * 60 * 1000;
    const now = vi.spyOn(Date, "now").mockReturnValue(later);
    const health = async (client: SessionClient) => {
      const { run, stale, overdueTasks } = await client.query(
        api.dashboardWidgets.contentHealth,
        reading,
      );
      return { open: run?.open, top: run?.top[0]?.count, stale: stale.count, overdueTasks };
    };
    const [forOwner, forMember, withoutBody] = await Promise.all(
      [owner, member, noBodies].map(health),
    );
    now.mockRestore();
    expect(forOwner).toEqual({ open: 3, top: 3, stale: 3, overdueTasks: 3 });
    expect(forMember).toEqual({ open: 2, top: 2, stale: 2, overdueTasks: 2 });
    expect(withoutBody).toEqual({ open: 2, top: 2, stale: 3, overdueTasks: 2 });
  });
});

describe("links between entries", () => {
  it("skip owners the reader can't read, and hidden sides of a two-way reference", async () => {
    const t = newBackend();
    const { ada, news, internal, reader, site } = await setup(t);
    const member = await reader(NEWS_ONLY);
    const linked = await member.query(api.inverseLinks.list, {
      entryId: ada,
      field: "posts",
      stage: "DRAFT",
    });
    expect(linked.ids).toEqual([news]);

    const query =
      "{ authors(stage: DRAFT) { name posts { title } postsConnection { aggregate { count } } } }";
    const all = await (await site([])).graphql(query);
    expect(all.data.authors[0].posts).toHaveLength(2);
    const without = await site([], [hide("fld_posts", "mdl_author")]);
    expect((await without.graphql(query)).data.authors).toEqual([
      { name: "Ada", posts: [], postsConnection: { aggregate: { count: 0 } } },
    ]);
    // A filter on the hidden side would tell who's linked.
    const filtered = await without.graphql(
      `{ authors(stage: DRAFT, where: { posts_some: { id: "${internal}" } }) { name } }`,
    );
    expect(filtered.errors).toHaveLength(1);
  });
});

describe("searching", () => {
  it("doesn't look in text that's hidden from the reader", async () => {
    const t = newBackend();
    const { owner, environmentId, reader, site } = await setup(t);
    const member = await reader([], [hide("fld_body")]);
    const search = async (client: SessionClient, text: string) => {
      const views = await client.query(api.entries.search, {
        environmentId,
        modelApiId: "Post",
        stage: "DRAFT",
        locale: "en",
        text,
      });
      return views.map((view) => view.data.title);
    };
    expect(await search(owner, "forty")).toEqual(["Layoffs"]);
    expect(await search(member, "forty")).toEqual([]);
    expect(await search(member, "layoffs")).toEqual(["Layoffs"]);

    const token = await site([], [hide("fld_body")]);
    const matches = async (word: string) => {
      const query = `{ posts(stage: DRAFT, where: { _search: "${word}" }) { title } }`;
      return (await token.graphql(query)).data.posts;
    };
    expect(await matches("forty")).toEqual([]);
    expect(await matches("layoffs")).toEqual([{ title: "Layoffs" }]);
  });

  it("refuses to sort or filter on a hidden field, in saved views too", async () => {
    const t = newBackend();
    const { owner, environmentId, reader } = await setup(t);
    const member = await reader([], [hide("fld_section")]);
    const sorted = member.query(api.contentTable.rows, {
      environmentId,
      modelApiId: "Post",
      stage: "DRAFT",
      locale: "en",
      filters: [],
      sort: { field: "fld_section", direction: "asc" },
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(await errorCode(sorted)).toBe("VALIDATION_FAILED");

    const viewId = await owner.mutation(api.views.create, {
      environmentId,
      modelApiId: "Post",
      name: "Internal",
      shared: true,
      config: {
        columns: [],
        sort: { field: "updatedAt", direction: "desc" },
        filters: [{ field: "fld_section", op: "eq", value: "Internal" }],
      },
    });
    const file = (client: SessionClient) =>
      client.mutation(api.translations.exportFile, {
        environmentId,
        format: "csv",
        selection: { kind: "model", modelApiId: "Post", viewId },
        sourceLocale: "en",
        targetLocale: "de",
      });
    expect(await errorCode(file(member))).toBe("VALIDATION_FAILED");
    expect((await file(owner)).entries).toBe(1);
  });
});

interface Page {
  edges: { node: { title: string } }[];
  pageInfo: { hasNextPage: boolean; endCursor: string };
}

describe("lists read by position", () => {
  it("pass over entries the reader can't read before counting", async () => {
    const t = newBackend();
    const { create, site } = await setup(t);
    for (const [title, section] of [
      ["Ballots", "News"],
      ["Cutbacks", "Internal"],
      ["Debate", "Internal"],
      ["Exit polls", "News"],
    ]) {
      await create("Post", { title, section, publishedOn: "2026-03-01" });
    }
    const token = await site(NEWS_ONLY);
    // One at a time: a gap would say where an unreadable entry sorts.
    const each = async (orderBy: string) => {
      const titles: string[] = [];
      for (let skip = 0; skip < 4; skip++) {
        const { data } = await token.graphql(
          "query ($orderBy: PostOrderByInput, $skip: Int) { posts(stage: DRAFT, orderBy: $orderBy, first: 1, skip: $skip) { title } }",
          { orderBy, skip },
        );
        titles.push(...data.posts.map((post: { title: string }) => post.title));
      }
      return titles;
    };
    expect(await each("slug_ASC")).toEqual(["Ballots", "Election", "Exit polls"]);
    expect(await each("slug_DESC")).toEqual(["Exit polls", "Election", "Ballots"]);
    expect(await each("updatedAt_ASC")).toEqual(["Election", "Ballots", "Exit polls"]);
  });
});

describe("cursors of short pages", () => {
  it("go on from an entry the reader can't read without holding its value", async () => {
    const t = newBackend();
    const { create, site } = await setup(t);
    for (const day of ["01", "02", "03", "04"]) {
      const section = day === "04" ? "News" : "Internal";
      await create("Post", { title: `Post ${day}`, section, publishedOn: `2026-03-${day}` });
    }
    const token = await site(NEWS_ONLY);
    const read = async (after: string | null) =>
      await token.graphql(
        "query ($after: String) { postsConnection(stage: DRAFT, orderBy: publishedOn_ASC, first: 1, after: $after) { edges { node { title } } pageInfo { hasNextPage endCursor } } }",
        { after },
      );
    scan.limit = 2;
    const titles: string[] = [];
    const cursors: string[] = [];
    let after: string | null = null;
    for (let page = 0; page < 10; page++) {
      const { edges, pageInfo }: Page = (await read(after)).data.postsConnection;
      titles.push(...edges.map((edge) => edge.node.title));
      if (!pageInfo.hasNextPage) break;
      after = pageInfo.endCursor;
      if (edges.length === 0) cursors.push(pageInfo.endCursor);
    }
    expect(titles).toEqual(["Election", "Post 04"]);
    expect(cursors.length).toBeGreaterThan(0);
    for (const cursor of cursors) {
      expect(atob(cursor.replace(/-/g, "+").replace(/_/g, "/"))).not.toContain("2026-03");
    }

    // Once the entry a page stopped at changes, its place in the list is gone.
    await t.run(async (ctx) => {
      for (const row of await ctx.db.query("fieldIndex").collect()) await ctx.db.delete(row._id);
    });
    const [stale] = cursors;
    expect((await read(stale ?? null)).errors[0].extensions.code).toBe("BAD_REQUEST");
  });
});
