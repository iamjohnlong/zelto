import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type Backend,
  changeSchema,
  field,
  newBackend,
  postModel,
  setupProject,
} from "../test/setup";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { sha256Hex } from "./lib/persistedQueries";

const POST = postModel.id;

/** Project with Post (plus a `category`) and Page, and helpers to call the HTTP API. */
async function setup(t: Backend) {
  const project = await setupProject(t);
  const { owner, environmentId, projectId } = project;
  await changeSchema(owner, environmentId, [
    { op: "createModel", model: postModel },
    {
      op: "addField",
      modelId: POST,
      field: field({ id: "fld_category", apiId: "category", type: "string" }),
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
  const post = (data: Record<string, unknown>) =>
    owner.mutation(api.entries.create, { environmentId, modelApiId: "Post", data });
  const token = async (
    stages: string[],
    options: { permissions?: string[]; roleId?: Id<"roles"> } = {},
  ) =>
    (
      await owner.mutation(api.apiTokens.create, {
        environmentId,
        name: "Test",
        permissions: options.permissions ?? ["content:read"],
        stages,
        ...(options.roleId ? { roleId: options.roleId } : {}),
      })
    ).token;
  const get = async (path: string, secret?: string) => {
    const response = await t.fetch(path, {
      headers: secret ? { Authorization: `Bearer ${secret}` } : {},
    });
    const text = await response.text();
    const json = response.headers.get("Content-Type")?.startsWith("application/json");
    return { status: response.status, body: json ? JSON.parse(text) : text };
  };
  const send = async (path: string, body: unknown, secret?: string) => {
    const response = await t.fetch(path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  /** Every change the token sees, following cursors page by page. */
  const feed = async (secret: string, limit = 2) => {
    const changes: { action: string; id: string; stages: string[]; cursor: string }[] = [];
    let since: string | undefined;
    for (;;) {
      const page = await get(
        `/rest/v1/changes?limit=${limit}${since ? `&since=${since}` : ""}`,
        secret,
      );
      expect(page.status).toBe(200);
      changes.push(...page.body.data);
      since = page.body.cursor;
      if (!page.body.hasMore) return { changes, cursor: since };
    }
  };
  return { ...project, owner, environmentId, projectId, post, token, get, send, feed };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("change feed", () => {
  it("lists every write in commit order, page by page", async () => {
    const t = newBackend();
    const { owner, post, token, feed, get, environmentId } = await setup(t);
    const a = await post({ title: "A" });
    const b = await post({ title: "B" });
    await owner.mutation(api.entries.update, { entryId: a, locale: "en", data: { rating: 2 } });
    await owner.mutation(api.entries.publish, { entryId: a });
    await owner.mutation(api.entries.unpublish, { entryId: a });
    await owner.mutation(api.entries.remove, { entryId: b });
    await owner.mutation(api.trash.restore, { entryId: b, published: false });
    await owner.mutation(api.entries.remove, { entryId: b });
    await owner.mutation(api.trash.purge, { entryId: b });

    const secret = await token(["DRAFT", "PUBLISHED"]);
    const { changes, cursor } = await feed(secret, 2);
    expect(changes.map((change) => [change.action, change.id])).toEqual([
      ["create", a],
      ["create", b],
      ["update", a],
      ["publish", a],
      ["unpublish", a],
      ["delete", b],
      ["restore", b],
      ["delete", b],
      ["purge", b],
    ]);
    const sequences = changes.map((change) => Number(change.cursor.split(".")[1]));
    expect(sequences).toEqual([...sequences].sort((x, y) => x - y));
    expect(new Set(sequences).size).toBe(sequences.length);
    expect(changes[3]).toMatchObject({ model: "Post", stages: ["PUBLISHED"], locales: ["en"] });

    // Reading on from the last cursor gives only what's new.
    const c = await post({ title: "C" });
    const next = await get(`/rest/v1/changes?since=${cursor}`, secret);
    expect(next.body.data.map((change: { id: string }) => change.id)).toEqual([c]);
    expect(next.body.hasMore).toBe(false);

    // The same feed over GraphQL, and as a member in the playground.
    const graphql = await owner.query(api.graphql.studio, {
      environmentId,
      query: `{ changes(since: "${cursor}") { changes { action id } cursor hasMore } }`,
    });
    expect(JSON.parse(graphql).data.changes.changes).toEqual([{ action: "create", id: c }]);
  });

  it("leaves out stages the token can't read", async () => {
    const t = newBackend();
    const { owner, post, token, feed } = await setup(t);
    const published = await post({ title: "Live" });
    await owner.mutation(api.entries.publish, { entryId: published });
    const draftOnly = await post({ title: "Draft" });
    await owner.mutation(api.entries.remove, { entryId: draftOnly });
    await owner.mutation(api.entries.remove, { entryId: published });

    const { changes } = await feed(await token(["PUBLISHED"]));
    expect(changes.map((change) => [change.action, change.id, change.stages])).toEqual([
      ["publish", published, ["PUBLISHED"]],
      ["delete", published, ["PUBLISHED"]],
    ]);
  });

  it("leaves out entries the token's content rules hide", async () => {
    const t = newBackend();
    const { owner, projectId, post, token, feed } = await setup(t);
    const roleId = await owner.mutation(api.roles.create, {
      projectId,
      name: "News readers",
      permissions: ["content:read"],
      contentRules: [
        {
          actions: ["read"],
          modelIds: [POST],
          where: [{ fieldId: "fld_category", op: "in", value: ["News"] }],
        },
      ],
    });
    const news = await post({ title: "Election", category: "News" });
    const sport = await post({ title: "Match", category: "Sport" });
    await post({ title: "Unpublished news", category: "News" });
    for (const entryId of [news, sport]) await owner.mutation(api.entries.publish, { entryId });
    await owner.mutation(api.entries.unpublish, { entryId: news });

    const { changes } = await feed(await token(["PUBLISHED"], { roleId }));
    expect(changes.map((change) => [change.action, change.id])).toEqual([
      ["publish", news],
      ["unpublish", news],
    ]);
  });

  it("isn't readable as a live query with a token limited to some addresses", async () => {
    const t = newBackend();
    const { owner, environmentId, post, token } = await setup(t);
    await post({ title: "Unreleased" });
    const limited = await owner.mutation(api.apiTokens.create, {
      environmentId,
      name: "restricted",
      permissions: ["content:read"],
      stages: ["DRAFT", "PUBLISHED"],
      ipAllowlist: ["203.0.113.0/24"],
    });
    const refused = JSON.parse(await t.query(api.changes.feed, { token: limited.token }));
    expect(refused).toMatchObject({ error: { code: "IP_NOT_ALLOWED" } });
    const open = await token(["DRAFT", "PUBLISHED"]);
    expect(JSON.parse(await t.query(api.changes.feed, { token: open })).data).toHaveLength(1);

    // Over HTTP the address is checked, so an allowed one still reads the feed.
    vi.stubEnv("ZELTO_CLIENT_IP_HEADER", "X-Real-IP");
    const from = async (ip: string) =>
      (
        await t.fetch("/rest/v1/changes", {
          headers: { Authorization: `Bearer ${limited.token}`, "X-Real-IP": ip },
        })
      ).status;
    expect(await from("203.0.113.7")).toBe(200);
    expect(await from("198.51.100.9")).toBe(403);
  });

  it("answers CURSOR_EXPIRED once changes after the cursor are purged", async () => {
    vi.useFakeTimers();
    const t = newBackend();
    const { post, token, get, feed } = await setup(t);
    const secret = await token(["DRAFT"]);
    const start = (await get("/rest/v1/changes", secret)).body.cursor;
    await post({ title: "Old" });
    vi.advanceTimersByTime(31 * 24 * 60 * 60 * 1000);
    const recent = await post({ title: "Recent" });
    await t.mutation(internal.changes.purgeExpired, {});

    const expired = await get(`/rest/v1/changes?since=${start}`, secret);
    expect(expired.status).toBe(410);
    expect(expired.body.error.code).toBe("CURSOR_EXPIRED");
    // Without a cursor the feed starts at the oldest change it kept.
    expect((await feed(secret)).changes.map((change) => change.id)).toEqual([recent]);
    expect((await get("/rest/v1/changes?since=nonsense", secret)).status).toBe(400);
  });
});

describe("persisted queries", () => {
  it("run by id or Apollo hash, refuse mismatched or unknown ids, and lock down ad-hoc queries", async () => {
    const t = newBackend();
    const { owner, environmentId, post, token, get, send } = await setup(t);
    const entryId = await post({ title: "Hello" });
    await owner.mutation(api.entries.publish, { entryId });
    const secret = await token(["PUBLISHED"]);
    const query = "{ posts { title } }";
    const hash = await owner.mutation(api.persistedQueries.register, {
      environmentId,
      query,
      name: "Posts",
    });
    expect(hash).toBe(await sha256Hex(query));

    const byId = await get(`/graphql?id=${hash}`, secret);
    expect(byId.body).toEqual({ data: { posts: [{ title: "Hello" }] } });
    const apollo = await send(
      "/graphql",
      { extensions: { persistedQuery: { version: 1, sha256Hash: hash } } },
      secret,
    );
    expect(apollo.body.data.posts).toHaveLength(1);

    const mismatch = await send(
      "/graphql",
      { query: "{ pages { heading } }", extensions: { persistedQuery: { sha256Hash: hash } } },
      secret,
    );
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.errors[0].extensions.code).toBe("PERSISTED_QUERY_HASH_MISMATCH");
    const unknown = await get(`/graphql?id=${"0".repeat(64)}`, secret);
    expect(unknown.status).toBe(404);
    expect(unknown.body.errors[0].message).toBe("PersistedQueryNotFound");

    await owner.mutation(api.persistedQueries.setLockdown, { environmentId, enabled: true });
    const adHoc = await send("/graphql", { query: "{ pages { heading } }" }, secret);
    expect(adHoc.status).toBe(403);
    expect(adHoc.body.errors[0].extensions.code).toBe("PERSISTED_QUERY_REQUIRED");
    // The registered text itself still runs, as does the id; the playground is exempt.
    expect((await send("/graphql", { query }, secret)).status).toBe(200);
    expect((await get(`/graphql?id=${hash}`, secret)).status).toBe(200);
    const studio = await owner.query(api.graphql.studio, {
      environmentId,
      query: "{ pages { heading } }",
    });
    expect(JSON.parse(studio).data).toEqual({ pages: [] });
  });

  it("are pushed and pruned through the management API", async () => {
    const t = newBackend();
    const { token, get, send } = await setup(t);
    const admin = await token(["PUBLISHED"], { permissions: ["settings:write"] });
    const reader = await token(["PUBLISHED"]);
    const first = "query Posts { posts { title } }";
    const second = "query Pages { pages { heading } }";

    const pushed = await send(
      "/management/v1/persisted-queries",
      { queries: [{ query: first }, { query: second, name: "pages" }] },
      admin,
    );
    expect(pushed.status).toBe(200);
    expect(pushed.body.registered).toEqual([
      { hash: await sha256Hex(first), name: "Posts", created: true },
      { hash: await sha256Hex(second), name: "pages", created: true },
    ]);
    const wrong = await send(
      "/management/v1/persisted-queries",
      { queries: [{ query: first, hash: "a".repeat(64) }] },
      admin,
    );
    expect(wrong.body.error).toMatchObject({ code: "HASH_MISMATCH", details: { index: 0 } });
    const broken = "{ posts { title }";
    const single = await send(
      "/management/v1/persisted-queries",
      { queries: [{ query: broken }] },
      admin,
    );
    expect(single.body.error.message).toMatch(/^This query isn't valid GraphQL/);
    const many = await send(
      "/management/v1/persisted-queries",
      { queries: [{ query: first }, { query: broken }] },
      admin,
    );
    expect(many.body.error.message).toMatch(/^Query 2 isn't valid GraphQL/);
    expect(
      (await send("/management/v1/persisted-queries", { queries: [{ query: first }] }, reader))
        .status,
    ).toBe(403);

    const pruned = await send(
      "/management/v1/persisted-queries",
      { queries: [{ query: first }], prune: true },
      admin,
    );
    expect(pruned.body).toMatchObject({
      registered: [{ created: false }],
      pruned: [await sha256Hex(second)],
    });
    const listed = await get("/management/v1/persisted-queries", admin);
    expect(listed.body.queries.map((row: { name: string }) => row.name)).toEqual(["Posts"]);
  });
});

describe("agent endpoints", () => {
  it("describe only what the caller can read", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId, token, get } = await setup(t);
    await owner.mutation(api.publicAccess.update, {
      environmentId,
      models: [{ modelId: POST, stages: ["PUBLISHED"] }],
    });

    const publicSdl = await get("/graphql/schema.graphql?project=demo");
    expect(publicSdl.status).toBe(200);
    expect(publicSdl.body).toContain("type Post ");
    expect(publicSdl.body).not.toContain("type Page ");
    expect(publicSdl.body).not.toContain("changes(");
    const publicLlms = await get("/llms.txt?project=demo&environment=main");
    expect(publicLlms.body).toContain("### Post (`Post`)");
    expect(publicLlms.body).not.toContain("(`Page`)");
    expect((await get("/llms.txt?project=nope")).status).toBe(401);

    const roleId = await owner.mutation(api.roles.create, {
      projectId,
      name: "No bodies",
      permissions: ["content:read"],
      fieldAccess: [{ modelId: POST, fieldId: "fld_body", access: "hidden" }],
    });
    const secret = await token(["PUBLISHED"], { roleId });
    const sdl = await get("/graphql/schema.graphql", secret);
    expect(sdl.body).toContain("type Page ");
    expect(sdl.body).toMatch(/changes\(\s+since: String[\s\S]*first: Int\s+\): ContentChangePage!/);
    const llms = await get("/llms.txt", secret);
    expect(llms.body).toContain("(`Page`)");
    expect(llms.body).toContain("- `title`: `String`");
    expect(llms.body).not.toContain("- `body`:");
    expect(llms.body).toContain("Authorization: Bearer <token>");
  });
});
