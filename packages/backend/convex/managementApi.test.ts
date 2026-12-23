import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type Backend,
  changeSchema,
  errorCode,
  field,
  newBackend,
  postModel,
  setupProject,
} from "../test/setup";
import { api } from "./_generated/api";

type Client = Pick<Backend, "fetch">;

async function setup(t: Backend, permissions: string[], extra: { ipAllowlist?: string[] } = {}) {
  const project = await setupProject(t);
  const { owner, environmentId } = project;
  await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
  const { token, tokenId } = await owner.mutation(api.apiTokens.create, {
    environmentId,
    name: "CI",
    permissions,
    stages: ["DRAFT", "PUBLISHED"],
    ...extra,
  });
  return { ...project, token, tokenId };
}

async function gql(
  client: Client,
  token: string,
  query: string,
  variables?: Record<string, unknown>,
) {
  const response = await client.fetch("/management/graphql", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  return { status: response.status, body: await response.json() };
}

async function rest(client: Client, token: string, method: string, path: string, body?: unknown) {
  const response = await client.fetch(`/management/v1/${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

const codeOf = (body: { errors?: { extensions?: { code?: string } }[] }) =>
  body.errors?.[0]?.extensions?.code;

const addStars = {
  op: "addField",
  modelId: postModel.id,
  field: field({ id: "fld_stars", apiId: "stars", type: "int" }),
};

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("stages in the Management API", () => {
  const CONTENT = ["content:read", "content:create", "content:update"];

  it("needs a token that reads DRAFT for whatever shows or changes drafts", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setup(t, ["content:read"]);
    const entryId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title: "Unreleased" },
    });
    await owner.mutation(api.releases.create, { environmentId, name: "Launch" });
    const tokenFor = async (stages: string[]) =>
      (
        await owner.mutation(api.apiTokens.create, {
          environmentId,
          name: stages.join(),
          permissions: CONTENT,
          stages,
        })
      ).token;
    const published = await tokenFor(["PUBLISHED"]);
    const drafts = await tokenFor(["DRAFT", "PUBLISHED"]);
    const file = {
      selection: { kind: "entries", entryIds: [entryId] },
      sourceLocale: "en",
      targetLocale: "en",
      format: "csv",
    };
    const calls: [string, string, unknown?][] = [
      ["GET", "migrations/entries?model=Post"],
      ["POST", "migrations/create", { creates: [{ model: "Post", data: { title: "New" } }] }],
      [
        "POST",
        "migrations/write",
        {
          writes: [
            { entryId, patches: [{ locale: "en", data: { title: "Changed" } }], republish: false },
          ],
        },
      ],
      [
        "POST",
        "import/entries",
        {
          source: "x",
          pass: "create",
          entries: [{ id: "1", model: "Post", documents: { DRAFT: { "*": { title: "In" } } } }],
        },
      ],
      ["GET", "releases"],
      ["GET", "schedules"],
    ];
    for (const [method, path, body] of calls) {
      expect([path, await rest(t, published, method, path, body)]).toMatchObject([
        path,
        {
          status: 403,
          body: { error: { code: "FORBIDDEN", message: "This token can't read the DRAFT stage" } },
        },
      ]);
    }
    const untouched = await owner.query(api.entries.get, { entryId, stage: "DRAFT", locale: "en" });
    expect(untouched?.data.title).toBe("Unreleased");
    for (const [method, path, body] of calls) {
      expect([path, (await rest(t, drafts, method, path, body)).status]).toEqual([path, 200]);
    }
    const changed = await owner.query(api.entries.get, { entryId, stage: "DRAFT", locale: "en" });
    expect(changed?.data.title).toBe("Changed");

    // Translation files hold the texts of drafts too.
    const refusal = { status: 403, body: { error: { code: "FORBIDDEN" } } };
    for (const [path, body] of [
      ["translations/export", file],
      ["translations/preview", { content: "" }],
      ["translations/import", { content: "" }],
    ] as const) {
      expect(await rest(t, published, "POST", path, body)).toMatchObject(refusal);
      expect((await rest(t, drafts, "POST", path, body)).status).not.toBe(403);
    }
  });

  it("names only stages the token reads in migrations, releases and schedules", async () => {
    const t = newBackend();
    const { owner, environmentId, token } = await setup(t, ["content:read"]);
    await owner.mutation(api.stages.create, {
      environmentId,
      apiId: "QA",
      displayName: "QA",
      color: "#D97706",
    });
    const entryId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title: "Hello" },
    });
    await owner.mutation(api.entries.publish, { entryId });
    await owner.mutation(api.entries.publish, { entryId, toStage: "QA" });
    const page = await rest(t, token, "GET", "migrations/entries?model=Post");
    expect(page.body.entries).toMatchObject([
      { stages: ["DRAFT", "PUBLISHED"], unchanged: ["PUBLISHED"] },
    ]);

    const releaseId = await owner.mutation(api.releases.create, { environmentId, name: "Test" });
    const add = (stage: string) =>
      owner.mutation(api.releases.addItems, {
        releaseId,
        entryIds: [entryId],
        action: "unpublish",
        stage,
      });
    await add("QA");
    expect((await rest(t, token, "GET", "releases")).body.releases).toMatchObject([
      { items: [], hidden: 1 },
    ]);
    await add("PUBLISHED");
    expect((await rest(t, token, "GET", "releases")).body.releases).toMatchObject([
      { items: [{ stage: "PUBLISHED" }], hidden: 0 },
    ]);
  });

  it("takes content:read to preview and import translations, which answer draft texts", async () => {
    const t = newBackend();
    const { token } = await setup(t, ["content:update"]);
    for (const path of ["translations/preview", "translations/import"]) {
      const answer = await rest(t, token, "POST", path, { content: "" });
      expect(answer).toMatchObject({
        status: 403,
        body: { error: { message: "This token can't do this: give it content:read" } },
      });
    }
  });
});

describe("lists of tokens", () => {
  it("say where each token may publish and who made it", async () => {
    const t = newBackend();
    const { token, tokenId, owner, projectId } = await setup(t, [
      "content:read",
      "content:publish",
      "settings:write",
    ]);
    const created = await rest(t, token, "POST", "tokens", {
      name: "Child",
      permissions: ["content:read"],
      stages: ["PUBLISHED"],
    });
    expect(created.body.apiToken).toMatchObject({
      publishStages: [],
      createdBy: { kind: "token", id: tokenId, name: "CI" },
    });
    const { body } = await gql(
      t,
      token,
      "{ tokens { name publishStages createdBy { kind id name } } }",
    );
    const ci = {
      name: "CI",
      publishStages: ["PUBLISHED"],
      createdBy: { kind: "user", id: owner.userId, name: "owner" },
    };
    expect(body.data.tokens).toContainEqual(ci);
    expect(await owner.query(api.apiTokens.list, { projectId })).toEqual(
      expect.arrayContaining([expect.objectContaining(ci)]),
    );
  });

  it("refuse a publishing token that could publish nowhere", async () => {
    const t = newBackend();
    const { token } = await setup(t, ["content:read", "content:publish", "settings:write"]);
    const create = (permissions: string[], stages: string[]) =>
      rest(t, token, "POST", "tokens", { name: "New", permissions, stages });
    for (const stages of [["PUBLISHED"], ["DRAFT"]]) {
      expect(await create(["content:read", "content:publish"], stages)).toMatchObject({
        status: 422,
        body: { error: { code: "VALIDATION_FAILED", details: { field: "stages" } } },
      });
      expect((await create(["content:read"], stages)).status).toBe(200);
    }
    expect((await create(["content:publish"], ["DRAFT", "PUBLISHED"])).status).toBe(200);
  });
});

describe("GraphQL Management API", () => {
  it("runs at most 20 root fields a request, and counts each as a call", async () => {
    vi.stubEnv("ZELTO_RATE_LIMIT_MANAGEMENT", "30");
    const t = newBackend();
    const { token } = await setup(t, ["content:read"]);
    const aliases = (count: number, prefix = "a") =>
      Array.from({ length: count }, (_, i) => `${prefix}${i}: viewer { project }`).join(" ");
    const refused = await gql(
      t,
      token,
      `query { ${aliases(10)} ...More ...More } fragment More on Query { ${aliases(11, "b")} }`,
    );
    expect(refused.status).toBe(400);
    expect(codeOf(refused.body)).toBe("BAD_REQUEST");
    // The refused request counted once, this one twenty times.
    const full = await gql(
      t,
      token,
      `query { ${aliases(10)} ...More ...More } fragment More on Query { ${aliases(10, "b")} }`,
    );
    expect(full.status).toBe(200);
    expect(Object.keys(full.body.data)).toHaveLength(20);
    const limited = await gql(t, token, `{ ${aliases(12)} }`);
    expect(limited.status).toBe(429);
    expect(codeOf(limited.body)).toBe("RATE_LIMITED");
  });

  it("reads the token, schema, settings, tokens and environments", async () => {
    const t = newBackend();
    const { token } = await setup(t, ["content:read", "settings:read"]);
    const { status, body } = await gql(
      t,
      token,
      `{
        viewer { project environment schemaVersion token { name permissions ipAllowlist } }
        schema { schemaVersion models { apiId kind fields { apiId type required } } }
        settings { hashes { locales } locales { defaultLocale locales { code } } stages { apiId system } }
        tokens { name prefix stages }
        environments { apiId isPrimary aliases }
        changesets(status: applied) { title status }
      }`,
    );
    expect(status).toBe(200);
    expect(body.errors).toBeUndefined();
    expect(body.data.viewer).toEqual({
      project: "demo",
      environment: "main",
      schemaVersion: 1,
      token: { name: "CI", permissions: ["content:read", "settings:read"], ipAllowlist: [] },
    });
    expect(body.data.schema.models.map((model: { apiId: string }) => model.apiId)).toEqual([
      "Post",
    ]);
    expect(body.data.settings.locales).toEqual({ defaultLocale: "en", locales: [{ code: "en" }] });
    expect(body.data.settings.stages.map((stage: { apiId: string }) => stage.apiId)).toEqual([
      "DRAFT",
      "PUBLISHED",
    ]);
    expect(body.data.tokens).toEqual([
      { name: "CI", prefix: token.slice(0, 12), stages: ["DRAFT", "PUBLISHED"] },
    ]);
    expect(body.data.environments).toEqual([{ apiId: "main", isPrimary: true, aliases: [] }]);
    expect(body.data.changesets).toEqual([{ title: "test change", status: "applied" }]);
  });

  it("supports introspection and serves its SDL without a token", async () => {
    const t = newBackend();
    const { token } = await setup(t, ["content:read"]);
    const introspected = await gql(t, token, "{ __schema { mutationType { name } } }");
    expect(introspected.body.data.__schema.mutationType.name).toBe("Mutation");
    const sdl = await t.fetch("/management/graphql/schema.graphql");
    expect(sdl.status).toBe(200);
    const text = await sdl.text();
    expect(text).toContain("type Query");
    expect(text).toContain("createToken(input: CreateTokenInput!): CreatedToken!");
  });

  it("refuses requests without a valid token", async () => {
    const t = newBackend();
    await setup(t, ["content:read"]);
    const missing = await t.fetch("/management/graphql", {
      method: "POST",
      body: JSON.stringify({ query: "{ viewer { project } }" }),
    });
    expect(missing.status).toBe(401);
    const invalid = await gql(
      t,
      "zlt_notarealtokenatall0000000000000000000000000",
      "{ viewer { project } }",
    );
    expect(invalid.status).toBe(401);
    expect(codeOf(invalid.body)).toBe("UNAUTHENTICATED");
  });

  it("proposes, applies and discards changesets", async () => {
    const t = newBackend();
    const { token } = await setup(t, ["content:read", "schema:write"]);
    const proposed = await gql(
      t,
      token,
      `mutation ($ops: [JSON!]!) { proposeChangeset(ops: $ops, title: "Stars") { id status destructive baseSchemaVersion } }`,
      { ops: [addStars] },
    );
    expect(proposed.body.data.proposeChangeset).toMatchObject({
      status: "draft",
      destructive: false,
      baseSchemaVersion: 1,
    });
    const id = proposed.body.data.proposeChangeset.id;
    const drafts = await gql(t, token, "{ changesets(status: draft) { id title } }");
    expect(drafts.body.data.changesets).toEqual([{ id, title: "Stars" }]);

    const applied = await gql(
      t,
      token,
      `mutation ($id: ID!) { applyChangeset(id: $id) { schemaVersion changeset { status } } }`,
      { id },
    );
    expect(applied.body.data.applyChangeset).toEqual({
      schemaVersion: 2,
      changeset: { status: "applied" },
    });
    const schema = await gql(t, token, "{ schema { models { fields { apiId } } } }");
    expect(
      schema.body.data.schema.models[0].fields.map((f: { apiId: string }) => f.apiId),
    ).toContain("stars");

    // Applying again conflicts; a second draft can be discarded.
    const again = await gql(
      t,
      token,
      `mutation ($id: ID!) { applyChangeset(id: $id) { schemaVersion } }`,
      {
        id,
      },
    );
    expect(codeOf(again.body)).toBe("CONFLICT");
    const second = await gql(
      t,
      token,
      `mutation ($ops: [JSON!]!) { proposeChangeset(ops: $ops) { id } }`,
      { ops: [{ op: "updateModel", modelId: postModel.id, patch: { displayName: "Article" } }] },
    );
    const discarded = await gql(
      t,
      token,
      `mutation ($id: ID!) { discardChangeset(id: $id) { status } }`,
      { id: second.body.data.proposeChangeset.id },
    );
    expect(discarded.body.data.discardChangeset).toEqual({ status: "discarded" });

    const invalid = await gql(
      t,
      token,
      `mutation { proposeChangeset(ops: [{ op: "deleteModel", modelId: "mdl_missing" }]) { id } }`,
    );
    expect(codeOf(invalid.body)).toBe("INVALID_SCHEMA");
  });

  it("applies settings changes and refuses a stale base", async () => {
    const t = newBackend();
    const { token } = await setup(t, ["content:read", "settings:read", "settings:write"]);
    const created = await gql(
      t,
      token,
      `mutation {
        applySettings(changes: [{ createStage: { apiId: "QA", displayName: "QA", color: "#f59e0b" } }]) {
          applied
          hashes { stages }
        }
      }`,
    );
    expect(created.body.errors).toBeUndefined();
    expect(created.body.data.applySettings.applied).toBe(1);
    const stages = await gql(t, token, "{ settings { stages { apiId } } }");
    expect(stages.body.data.settings.stages.map((s: { apiId: string }) => s.apiId)).toContain("QA");

    const stale = await gql(
      t,
      token,
      `mutation {
        applySettings(base: { stages: "0000000000000000" }, changes: [{ removeStage: { apiId: "QA" } }]) { applied }
      }`,
    );
    expect(codeOf(stale.body)).toBe("STALE_CHANGESET");

    const twoFields = await gql(
      t,
      token,
      `mutation { applySettings(changes: [{ removeStage: { apiId: "QA" }, reorderStages: { apiIds: [] } }]) { applied } }`,
    );
    expect(twoFields.body.errors).toBeDefined();
  });

  it("refuses what the token's permissions don't allow", async () => {
    const t = newBackend();
    const { token } = await setup(t, ["content:read"]);
    const propose = await gql(
      t,
      token,
      `mutation ($ops: [JSON!]!) { proposeChangeset(ops: $ops) { id } }`,
      { ops: [addStars] },
    );
    expect(codeOf(propose.body)).toBe("FORBIDDEN");
    const apply = await gql(
      t,
      token,
      `mutation ($ops: [JSON!]!) { applySchema(baseSchemaVersion: 1, ops: $ops) { schemaVersion } }`,
      { ops: [addStars] },
    );
    expect(codeOf(apply.body)).toBe("FORBIDDEN");
    const settings = await gql(t, token, "{ settings { stages { apiId } } }");
    expect(codeOf(settings.body)).toBe("FORBIDDEN");
    const tokens = await gql(t, token, "{ tokens { name } }");
    expect(codeOf(tokens.body)).toBe("FORBIDDEN");
    const create = await gql(
      t,
      token,
      `mutation { createToken(input: { name: "x", permissions: ["content:read"], stages: ["PUBLISHED"] }) { token } }`,
    );
    expect(codeOf(create.body)).toBe("FORBIDDEN");
    const promote = await gql(
      t,
      token,
      `mutation { promoteAlias(alias: "production", environment: "main") { name } }`,
    );
    expect(codeOf(promote.body)).toBe("FORBIDDEN");
    // Reads it may do still answer in the same request.
    const mixed = await gql(t, token, "{ viewer { environment } settings { hashes { stages } } }");
    expect(mixed.body.data).toBeNull();
    expect(codeOf(mixed.body)).toBe("FORBIDDEN");
  });
});

describe("token management over the API", () => {
  it("creates and revokes tokens, never stronger than the caller", async () => {
    const t = newBackend();
    const expiresAt = Date.now() + 30 * 24 * 60 * 60 * 1000;
    const { owner, projectId, environmentId, tokenId } = await setup(t, ["content:read"]);
    await owner.mutation(api.apiTokens.revoke, { tokenId });
    // A token that expires: what it creates expires no later.
    const { token: caller } = await owner.mutation(api.apiTokens.create, {
      environmentId,
      name: "Expiring",
      permissions: ["content:read", "content:create", "settings:read", "settings:write"],
      stages: ["PUBLISHED"],
      expiresAt,
    });

    const created = await gql(
      t,
      caller,
      `mutation { createToken(input: { name: "Site", permissions: ["content:read"], stages: ["PUBLISHED"] }) {
        token apiToken { id name permissions stages expiresAt }
      } }`,
    );
    expect(created.body.errors).toBeUndefined();
    const { token: secret, apiToken } = created.body.data.createToken;
    expect(apiToken).toMatchObject({
      name: "Site",
      permissions: ["content:read"],
      stages: ["PUBLISHED"],
    });
    expect(Date.parse(apiToken.expiresAt)).toBe(expiresAt);
    expect((await rest(t, secret, "GET", "viewer")).body.token.name).toBe("Site");

    const stronger = await rest(t, caller, "POST", "tokens", {
      name: "Schema",
      permissions: ["content:read", "schema:write"],
      stages: ["PUBLISHED"],
    });
    expect(stronger).toMatchObject({ status: 403, body: { error: { code: "FORBIDDEN" } } });
    const drafts = await rest(t, caller, "POST", "tokens", {
      name: "Drafts",
      permissions: ["content:read"],
      stages: ["DRAFT"],
    });
    expect(drafts.body.error.code).toBe("FORBIDDEN");
    const outlives = await rest(t, caller, "POST", "tokens", {
      name: "Later",
      permissions: ["content:read"],
      stages: ["PUBLISHED"],
      expiresAt: new Date(expiresAt + 60_000).toISOString(),
    });
    expect(outlives.body.error.code).toBe("FORBIDDEN");

    const listed = await rest(t, caller, "GET", "tokens");
    expect(listed.body.tokens.map((row: { name: string }) => row.name).sort()).toEqual([
      "Expiring",
      "Site",
    ]);

    const revoked = await gql(
      t,
      caller,
      `mutation ($id: ID!) { revokeToken(id: $id) { id revoked } }`,
      {
        id: apiToken.id,
      },
    );
    expect(revoked.body.data.revokeToken).toEqual({ id: apiToken.id, revoked: true });
    expect((await rest(t, secret, "GET", "viewer")).status).toBe(401);
    const audit = await owner.query(api.audit.list, {
      projectId,
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(audit.page.slice(0, 2).map((row: { action: string }) => row.action)).toEqual([
      "token.revoke",
      "token.create",
    ]);
  });

  it("can't revoke or restrict a token that has permissions the caller lacks", async () => {
    const t = newBackend();
    const { token, owner, environmentId } = await setup(t, ["content:read", "settings:write"]);
    const { tokenId: strongId } = await owner.mutation(api.apiTokens.create, {
      environmentId,
      name: "Deploy",
      permissions: ["content:read", "schema:write"],
      stages: ["PUBLISHED"],
    });
    const revoke = await rest(t, token, "POST", "tokens/revoke", { id: strongId });
    expect(revoke).toMatchObject({ status: 403, body: { error: { code: "FORBIDDEN" } } });
    const restrict = await rest(t, token, "POST", "tokens/ip-allowlist", {
      id: strongId,
      ipAllowlist: ["10.0.0.0/8"],
    });
    expect(restrict.status).toBe(403);
  });
});

describe("IP allowlists", () => {
  const graphqlFrom = (t: Backend, ip: string | null, token: string) =>
    t.withRequestMetadata({ ip }).fetch("/graphql", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query: "{ posts { title } }" }),
    });

  it("lets a token in from listed IPv4 and IPv6 addresses and ranges only", async () => {
    const t = newBackend();
    const { token } = await setup(t, ["content:read"], {
      ipAllowlist: ["203.0.113.0/24", "198.51.100.7", "2001:db8:abcd::/48"],
    });
    for (const ip of [
      "203.0.113.9",
      "198.51.100.7",
      "2001:db8:abcd:1::5",
      "::ffff:203.0.113.200",
    ]) {
      expect((await graphqlFrom(t, ip, token)).status, ip).toBe(200);
    }
    for (const ip of ["203.0.114.1", "198.51.100.8", "2001:db8:abce::1", null]) {
      const response = await graphqlFrom(t, ip, token);
      expect(response.status, String(ip)).toBe(403);
      expect(codeOf(await response.json())).toBe("IP_NOT_ALLOWED");
    }
    // Every entry point that takes the token: REST, management REST and GraphQL, MCP.
    const outside = t.withRequestMetadata({ ip: "192.0.2.1" });
    expect((await rest(outside, token, "GET", "schema")).body.error.code).toBe("IP_NOT_ALLOWED");
    expect((await gql(outside, token, "{ viewer { project } }")).status).toBe(403);
    const posts = await outside.fetch("/rest/v1/posts", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(posts.status).toBe(403);
    const mcp = await outside.fetch("/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect((await mcp.json()).error.data.code).toBe("IP_NOT_ALLOWED");
    const inside = t.withRequestMetadata({ ip: "203.0.113.1" });
    expect((await rest(inside, token, "GET", "schema")).status).toBe(200);
  });

  it("reads the client address from a trusted header or proxy hops when configured", async () => {
    const t = newBackend();
    const { token } = await setup(t, ["content:read"], { ipAllowlist: ["203.0.113.0/24"] });
    const call = (headers: Record<string, string>) =>
      t.withRequestMetadata({ ip: "10.0.0.1" }).fetch("/graphql", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          ...headers,
        },
        body: JSON.stringify({ query: "{ posts { title } }" }),
      });
    // Not configured: headers the client sends don't count.
    expect((await call({ "CF-Connecting-IP": "203.0.113.5" })).status).toBe(403);
    vi.stubEnv("ZELTO_CLIENT_IP_HEADER", "CF-Connecting-IP");
    expect((await call({ "CF-Connecting-IP": "203.0.113.5" })).status).toBe(200);
    vi.stubEnv("ZELTO_CLIENT_IP_HEADER", "");
    vi.stubEnv("ZELTO_TRUSTED_PROXY_HOPS", "1");
    expect((await call({ "X-Forwarded-For": "203.0.113.5, 192.0.2.9" })).status).toBe(403);
    expect((await call({ "X-Forwarded-For": "192.0.2.9, 203.0.113.5" })).status).toBe(200);
    // The edge Worker vouches for the address with the shared secret.
    vi.stubEnv("ZELTO_TRUSTED_PROXY_HOPS", "");
    vi.stubEnv("ZELTO_PROXY_SECRET", "s3cret");
    const edge = (secret: string) =>
      call({ "X-Zelto-Client-IP": "203.0.113.5", "X-Zelto-Proxy-Secret": secret });
    expect((await edge("guess")).status).toBe(403);
    expect((await edge("s3cret")).status).toBe(200);
  });

  it("validates, normalizes and narrows allowlists", async () => {
    const t = newBackend();
    const { owner, token, tokenId } = await setup(t, ["content:read", "settings:write"], {
      ipAllowlist: ["10.0.0.0/8"],
    });
    expect(
      await errorCode(
        owner.mutation(api.apiTokens.setIpAllowlist, { tokenId, ipAllowlist: ["10.0.0.0/33"] }),
      ),
    ).toBe("VALIDATION_FAILED");
    expect(
      await owner.mutation(api.apiTokens.setIpAllowlist, {
        tokenId,
        ipAllowlist: ["10.1.2.3/8", "2001:DB8::1"],
      }),
    ).toEqual(["10.0.0.0/8", "2001:db8::1/128"]);
    const inside = t.withRequestMetadata({ ip: "10.9.9.9" });

    // A restricted token's tokens stay within its ranges, and inherit them by default.
    const inherited = await rest(inside, token, "POST", "tokens", {
      name: "Inherited",
      permissions: ["content:read"],
      stages: ["PUBLISHED"],
    });
    expect(inherited.body.apiToken.ipAllowlist).toEqual(["10.0.0.0/8", "2001:db8::1/128"]);
    const wider = await rest(inside, token, "POST", "tokens", {
      name: "Wider",
      permissions: ["content:read"],
      stages: ["PUBLISHED"],
      ipAllowlist: ["0.0.0.0/0"],
    });
    expect(wider.body.error.code).toBe("FORBIDDEN");
    const open = await rest(inside, token, "POST", "tokens/ip-allowlist", {
      id: inherited.body.apiToken.id,
      ipAllowlist: [],
    });
    expect(open.body.error.code).toBe("FORBIDDEN");
    const narrower = await rest(inside, token, "POST", "tokens/ip-allowlist", {
      id: inherited.body.apiToken.id,
      ipAllowlist: ["10.20.0.0/16"],
    });
    expect(narrower.body.ipAllowlist).toEqual(["10.20.0.0/16"]);

    // Live queries can't see the address, so a restricted token can't subscribe.
    const live = await owner.query(api.graphql.live, { token, query: "{ posts { title } }" });
    expect(JSON.parse(live).errors[0].extensions.code).toBe("IP_NOT_ALLOWED");

    // The Studio clears it: usable from anywhere again.
    expect(
      await owner.mutation(api.apiTokens.setIpAllowlist, { tokenId, ipAllowlist: [] }),
    ).toEqual([]);
    expect((await graphqlFrom(t, "192.0.2.77", token)).status).toBe(200);
  });
});

describe("Management API limits and bookkeeping", () => {
  it("rate limits per token in its own bucket", async () => {
    vi.stubEnv("ZELTO_RATE_LIMIT_MANAGEMENT", "2");
    const t = newBackend();
    const { token } = await setup(t, ["content:read", "settings:read"]);
    expect((await rest(t, token, "GET", "viewer")).status).toBe(200);
    expect((await gql(t, token, "{ viewer { project } }")).status).toBe(200);
    const limited = await t.fetch("/management/v1/tokens", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect((await limited.json()).error.code).toBe("RATE_LIMITED");
    const graphql = await gql(t, token, "{ viewer { project } }");
    expect(graphql.status).toBe(429);
    expect(codeOf(graphql.body)).toBe("RATE_LIMITED");
    // The Content API keeps its own bucket.
    const content = await t.fetch("/graphql", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query: "{ posts { title } }" }),
    });
    expect(content.status).toBe(200);
  });

  it("records the token's last use at most once a minute and counts it as management usage", async () => {
    const t = newBackend();
    const { token, owner, projectId } = await setup(t, ["content:read", "settings:read"]);
    const lastUsed = async () =>
      (await owner.query(api.apiTokens.list, { projectId }))[0]?.lastUsedAt;
    expect(await lastUsed()).toBeUndefined();
    expect((await rest(t, token, "GET", "settings")).status).toBe(200);
    const first = await lastUsed();
    expect(first).toBeTypeOf("number");
    expect((await gql(t, token, "{ tokens { name } }")).status).toBe(200);
    expect(await lastUsed()).toBe(first);

    const usage = await owner.query(api.usage.overview, { projectId });
    const management = usage.api.kinds.find((kind: { kind: string }) => kind.kind === "management");
    expect(management?.values.reduce((sum: number, value: number) => sum + value, 0)).toBe(2);
  });
});
