import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addMember,
  type Backend,
  changeSchema,
  errorCode,
  newBackend,
  postModel,
  type SessionClient,
  setupProject,
  signUp,
} from "../test/setup";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { mcpResource, pkceChallenge, siteUrl } from "./lib/oauth";

/**
 * MCP OAuth (AI-04, lib/oauth.ts, docs/MCP.md): discovery, registration, consent, PKCE code
 * exchange, scopes, refresh and revocation; and the release and asset tools as an OAuth client.
 */

const REDIRECT = "http://127.0.0.1:33418/callback";
const VERIFIER = "a".repeat(20) + "-._~".repeat(4) + "b".repeat(20);

async function registerClient(t: Backend) {
  const response = await t.fetch("/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: "Test agent", redirect_uris: [REDIRECT] }),
  });
  expect(response.status).toBe(201);
  const body = await response.json();
  return body.client_id as string;
}

async function authorize(
  client: SessionClient,
  args: {
    clientId: string;
    environmentId: Id<"environments">;
    scope: "content:read" | "content:write" | "schema:write";
  },
) {
  const redirect = await client.mutation(api.oauth.approve, {
    clientId: args.clientId,
    redirectUri: REDIRECT,
    state: "xyz",
    environmentId: args.environmentId,
    scope: args.scope,
    codeChallenge: await pkceChallenge(VERIFIER),
    codeChallengeMethod: "S256",
    resource: mcpResource(),
  });
  return new URL(redirect);
}

async function exchange(t: Backend, fields: Record<string, string>) {
  const response = await t.fetch("/oauth/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  });
  return { status: response.status, body: await response.json() };
}

/** Connects a client at `scope` and returns its tokens and an MCP caller. */
async function connect(
  t: Backend,
  client: SessionClient,
  environmentId: Id<"environments">,
  scope: "content:read" | "content:write" | "schema:write",
) {
  const clientId = await registerClient(t);
  const redirect = await authorize(client, { clientId, environmentId, scope });
  const tokens = await exchange(t, {
    grant_type: "authorization_code",
    code: redirect.searchParams.get("code") ?? "",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_verifier: VERIFIER,
    resource: mcpResource(),
  });
  expect(tokens.status).toBe(200);
  const access: string = tokens.body.access_token;
  let id = 0;
  const mcp = async (
    method: string,
    params?: unknown,
    token = access,
    headers: Record<string, string> = {},
  ) => {
    id += 1;
    const response = await t.fetch("/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }),
    });
    return {
      status: response.status,
      challenge: response.headers.get("WWW-Authenticate"),
      body: response.status === 202 ? null : await response.json(),
    };
  };
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const reply = await mcp("tools/call", { name, arguments: args });
    const text: string | undefined = reply.body?.result?.content?.[0]?.text;
    return {
      ...reply,
      isError: reply.body?.result?.isError,
      data: text?.startsWith("{") ? JSON.parse(text) : text,
    };
  };
  return { clientId, tokens: tokens.body, access, mcp, call };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("MCP OAuth", () => {
  it("serves protected resource and authorization server metadata, and challenges without a token", async () => {
    const t = newBackend();
    const resource = await (await t.fetch("/.well-known/oauth-protected-resource/mcp")).json();
    expect(resource).toMatchObject({
      resource: mcpResource(),
      authorization_servers: [siteUrl()],
      scopes_supported: ["content:read", "content:write", "schema:write"],
    });
    const server = await (await t.fetch("/.well-known/oauth-authorization-server")).json();
    expect(server).toMatchObject({
      issuer: siteUrl(),
      code_challenge_methods_supported: ["S256"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
    const unauthenticated = await t.fetch("/mcp", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get("WWW-Authenticate")).toContain(
      `resource_metadata="${siteUrl()}/.well-known/oauth-protected-resource/mcp"`,
    );
    const forged = await t.fetch("/mcp", {
      method: "POST",
      headers: { Authorization: "Bearer zlt_not-a-real-token-at-all-xxxxxxxxxxxxxxxx" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(forged.status).toBe(401);
  });

  it("refuses bad registrations and unregistered redirects", async () => {
    const t = newBackend();
    const bad = await t.fetch("/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "Evil", redirect_uris: ["http://evil.example/cb"] }),
    });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toBe("invalid_client_metadata");
    const { owner, environmentId } = await setupProject(t);
    const clientId = await registerClient(t);
    expect(
      await errorCode(
        owner.mutation(api.oauth.approve, {
          clientId,
          redirectUri: "https://elsewhere.example/cb",
          environmentId,
          scope: "content:read",
          codeChallenge: await pkceChallenge(VERIFIER),
          codeChallengeMethod: "S256",
        }),
      ),
    ).toBe("VALIDATION_FAILED");
    // Without PKCE the person is sent back with an error, and no code.
    const plain = new URL(
      await owner.mutation(api.oauth.approve, {
        clientId,
        redirectUri: REDIRECT,
        environmentId,
        scope: "content:read",
        codeChallenge: "",
        codeChallengeMethod: "plain",
      }),
    );
    expect(plain.searchParams.get("error")).toBe("invalid_request");
    expect(plain.searchParams.get("code")).toBeNull();
    const denied = new URL(
      await owner.mutation(api.oauth.deny, { clientId, redirectUri: REDIRECT, state: "s" }),
    );
    expect(denied.searchParams.get("error")).toBe("access_denied");
    expect(denied.searchParams.get("state")).toBe("s");
  });

  it("exchanges a code once with PKCE, enforces the access level, refreshes and revokes", async () => {
    const t = newBackend();
    const { owner, environmentId, projectId } = await setupProject(t);
    await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
    const clientId = await registerClient(t);
    const redirect = await authorize(owner, { clientId, environmentId, scope: "content:read" });
    expect(redirect.searchParams.get("state")).toBe("xyz");
    expect(redirect.searchParams.get("iss")).toBe(siteUrl());
    const code = redirect.searchParams.get("code") ?? "";
    const base = {
      grant_type: "authorization_code",
      code,
      client_id: clientId,
      redirect_uri: REDIRECT,
    };

    // A wrong verifier uses the code up: it can't be retried with the right one.
    const wrong = await exchange(t, { ...base, code_verifier: "z".repeat(50) });
    expect(wrong.body.error).toBe("invalid_grant");
    expect((await exchange(t, { ...base, code_verifier: VERIFIER })).body.error).toBe(
      "invalid_grant",
    );

    const { access, tokens, mcp, call } = await connect(t, owner, environmentId, "content:read");
    expect(tokens).toMatchObject({ token_type: "Bearer", scope: "content:read" });
    const listed = await mcp("tools/list");
    expect(listed.status).toBe(200);
    const names = listed.body.result.tools.map((tool: { name: string }) => tool.name);
    expect(names).toContain("find_entries");
    expect(names).not.toContain("create_entry");

    // Beyond the level: 403 insufficient_scope, naming the level to ask for.
    const write = await call("create_entry", { model: "Post", data: { title: "No" } });
    expect(write.status).toBe(403);
    expect(write.challenge).toContain('error="insufficient_scope"');
    expect(write.challenge).toContain('scope="content:write"');

    // The token is for the MCP server only.
    const rest = await t.fetch("/rest/v1/posts", {
      headers: { Authorization: `Bearer ${access}` },
    });
    expect(rest.status).toBe(401);

    // It's listed among the project's tokens, as the client's connection.
    const listedTokens = await owner.query(api.apiTokens.list, { projectId });
    expect(listedTokens.find((token) => token.oauth)?.oauth).toMatchObject({
      clientName: "Test agent",
      scope: "content:read",
      userId: owner.userId,
    });

    // Refreshing replaces both tokens.
    const refreshed = await exchange(t, {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: "mcp_another-client",
    });
    expect(refreshed.body.error).toBe("invalid_grant");
    const grants = await owner.query(api.oauth.myGrants, {});
    expect(grants).toHaveLength(1);
    const own = await t.run(
      async (ctx) =>
        (await ctx.db.query("apiTokens").collect()).find((row) => row.oauth)?.oauth?.clientId,
    );
    const renewed = await exchange(t, {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: own ?? "",
    });
    expect(renewed.status).toBe(200);
    expect((await mcp("tools/list", undefined, access)).status).toBe(401);
    expect((await mcp("tools/list", undefined, renewed.body.access_token)).status).toBe(200);
    const replay = await exchange(t, {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: own ?? "",
    });
    expect(replay.body.error).toBe("invalid_grant");

    // Revoking ends the grant.
    const revoked = await t.fetch("/oauth/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: renewed.body.refresh_token }).toString(),
    });
    expect(revoked.status).toBe(200);
    expect((await mcp("tools/list", undefined, renewed.body.access_token)).status).toBe(401);
    expect(await owner.query(api.oauth.myGrants, {})).toHaveLength(0);
  });

  it("never grants more than the person holds", async () => {
    const t = newBackend();
    const { projectId, environmentId } = await setupProject(t);
    const viewer = await addMember(t, projectId, "viewer", "viewer");
    const options = await viewer.query(api.oauth.consentOptions, {});
    expect(options[0]?.levels).toEqual(["content:read"]);
    const clientId = await registerClient(t);
    expect(
      await errorCode(authorize(viewer, { clientId, environmentId, scope: "content:write" })),
    ).toBe("FORBIDDEN");
  });

  it("publishes only to the stages the person may, as their role is now", async () => {
    const t = newBackend();
    const { owner, environmentId, projectId } = await setupProject(t);
    await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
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
    const role = {
      name: "Publisher",
      permissions: [
        "content:read",
        "content:create",
        "content:update",
        "content:delete",
        "content:publish",
      ],
    };
    const roleId = await owner.mutation(api.roles.create, {
      projectId,
      ...role,
      publishStages: ["QA"],
    });
    const member = await addMember(t, projectId, "quinn", "viewer");
    const setRole = (id: Id<"roles">) =>
      t.run(async (ctx) => {
        const row = await ctx.db
          .query("projectMembers")
          .withIndex("by_project_user", (q) =>
            q.eq("projectId", projectId).eq("userId", member.userId),
          )
          .unique();
        if (row) await ctx.db.patch(row._id, { roleId: id });
      });
    await setRole(roleId);
    const connection = await connect(t, member, environmentId, "content:write");
    const publish = async (to: string, token?: string) => {
      const reply = await connection.mcp(
        "tools/call",
        { name: "publish_entry", arguments: { model: "Post", id: entryId, to } },
        token,
      );
      return reply.body.result.isError as boolean;
    };
    expect(await publish("PUBLISHED")).toBe(true);
    expect(await owner.query(api.entries.get, { entryId, stage: "PUBLISHED", locale: "en" })).toBe(
      null,
    );
    expect(await publish("QA")).toBe(false);

    // Lifting the limit reaches the connection with its next refresh, narrowing it at once.
    await owner.mutation(api.roles.update, { roleId, ...role });
    const renewed = await exchange(t, {
      grant_type: "refresh_token",
      refresh_token: connection.tokens.refresh_token,
      client_id: connection.clientId,
    });
    const access: string = renewed.body.access_token;
    expect(await publish("PUBLISHED", access)).toBe(false);
    const narrower = await owner.mutation(api.roles.create, {
      projectId,
      ...role,
      name: "QA only",
      publishStages: ["QA"],
    });
    await setRole(narrower);
    expect(await publish("PUBLISHED", access)).toBe(true);
    expect(await publish("QA", access)).toBe(false);
  });

  it("has only the access the person has now, before any refresh", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
    const entryId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title: "Hello" },
    });
    const member = await addMember(t, projectId, "mona", "editor");
    const { call, mcp } = await connect(t, member, environmentId, "content:write");
    const entry = { model: "Post", id: entryId };
    expect((await call("publish_entry", entry)).isError).toBe(false);
    const readTitle = async () =>
      JSON.stringify((await call("get_entry", { ...entry, stage: "DRAFT" })).data);
    expect(await readTitle()).toContain("Hello");

    const membership = await t.run(async (ctx) =>
      ctx.db
        .query("projectMembers")
        .withIndex("by_project_user", (q) =>
          q.eq("projectId", projectId).eq("userId", member.userId),
        )
        .unique(),
    );
    if (!membership) throw new Error("no member");
    // A role that only reads, and doesn't see titles.
    const roleId = await owner.mutation(api.roles.create, {
      projectId,
      name: "Reader",
      permissions: ["content:read"],
      fieldAccess: [{ modelId: postModel.id, fieldId: "fld_title", access: "hidden" }],
    });
    await t.run((ctx) => ctx.db.patch(membership._id, { roleId }));
    const refused = await call("unpublish_entry", entry);
    expect(refused.status).toBe(403);
    expect(refused.challenge).toContain("insufficient_scope");
    const read = await call("get_entry", { ...entry, stage: "DRAFT" });
    expect(read.isError).toBe(false);
    expect(JSON.stringify(read.data)).not.toContain("Hello");

    await t.run((ctx) => ctx.db.delete(membership._id));
    expect((await mcp("tools/list")).status).toBe(401);
  });

  it("doesn't limit an instance owner by the custom role they also have", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
    const roleId = await owner.mutation(api.roles.create, {
      projectId,
      name: "QA reader",
      permissions: ["content:read"],
      publishStages: ["QA"],
      fieldAccess: [{ modelId: postModel.id, fieldId: "fld_title", access: "hidden" }],
    });
    const connected = async (client: SessionClient) => {
      await t.run(async (ctx) => {
        const row = await ctx.db
          .query("projectMembers")
          .withIndex("by_project_user", (q) =>
            q.eq("projectId", projectId).eq("userId", client.userId),
          )
          .unique();
        if (row) await ctx.db.patch(row._id, { roleId });
        else await ctx.db.insert("projectMembers", { projectId, userId: client.userId, roleId });
      });
      await connect(t, client, environmentId, "content:read");
      return await t.run(
        async (ctx) =>
          (await ctx.db.query("apiTokens").collect()).find(
            (token) => token.oauth?.userId === client.userId,
          )?.roleId ?? null,
      );
    };
    expect(await connected(owner)).toBeNull();
    expect(await connected(await addMember(t, projectId, "rita", "viewer"))).toBe(roleId);
  });

  it("connects someone who may publish to none of the stages without publishing", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
    const member = await addMember(t, projectId, "quinn", "editor");
    const names = async () => {
      const { mcp } = await connect(t, member, environmentId, "content:write");
      const { tools } = (await mcp("tools/list")).body.result;
      return tools.map((tool: { name: string }) => tool.name);
    };
    expect(await names()).toContain("publish_entry");
    const permissions = ["read", "create", "update", "delete", "publish"].map(
      (p) => `content:${p}`,
    );
    const roleId = await owner.mutation(api.roles.create, {
      projectId,
      name: "Elsewhere",
      permissions,
      publishStages: ["QA"],
    });
    await t.run(async (ctx) => {
      const row = await ctx.db
        .query("projectMembers")
        .withIndex("by_project_user", (q) =>
          q.eq("projectId", projectId).eq("userId", member.userId),
        )
        .unique();
      if (row) await ctx.db.patch(row._id, { roleId });
    });
    const limited = await names();
    expect(limited).toContain("update_entry");
    expect(limited).not.toContain("publish_entry");
  });

  it("enforces a connection's IP allowlist at /mcp", async () => {
    vi.stubEnv("ZELTO_CLIENT_IP_HEADER", "X-Real-IP");
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    const { mcp } = await connect(t, owner, environmentId, "content:read");
    const listed = await owner.query(api.apiTokens.list, { projectId });
    const connection = listed.find((row) => row.oauth);
    if (!connection) throw new Error("no connection");
    await owner.mutation(api.apiTokens.setIpAllowlist, {
      tokenId: connection._id,
      ipAllowlist: ["203.0.113.0/24"],
    });
    const from = (ip: string) => mcp("tools/list", undefined, undefined, { "X-Real-IP": ip });
    const outside = await from("198.51.100.9");
    expect(outside.status).toBe(403);
    expect(outside.body.error.data.code).toBe("IP_NOT_ALLOWED");
    expect((await from("203.0.113.7")).status).toBe(200);
  });

  it("refresh follows the person's current custom role", async () => {
    const t = newBackend();
    const { owner, environmentId, projectId } = await setupProject(t);
    await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
    const role = (name: string, fieldId: string) =>
      owner.mutation(api.roles.create, {
        projectId,
        name,
        permissions: ["content:read"],
        fieldAccess: [{ modelId: postModel.id, fieldId, access: "hidden" }],
      });
    const wide = await role("Wide", "fld_slug");
    const narrow = await role("Narrow", "fld_title");
    const member = await addMember(t, projectId, "rita", "viewer");
    const setRole = (roleId: Id<"roles">) =>
      t.run(async (ctx) => {
        const row = await ctx.db
          .query("projectMembers")
          .withIndex("by_project_user", (q) =>
            q.eq("projectId", projectId).eq("userId", member.userId),
          )
          .unique();
        if (row) await ctx.db.patch(row._id, { roleId });
      });
    await setRole(wide);
    const { clientId, tokens } = await connect(t, member, environmentId, "content:read");
    const tokenRole = () =>
      t.run(
        async (ctx) => (await ctx.db.query("apiTokens").collect()).find((row) => row.oauth)?.roleId,
      );
    expect(await tokenRole()).toBe(wide);

    let refreshToken: string = tokens.refresh_token;
    const refresh = async () => {
      const renewed = await exchange(t, {
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId,
      });
      expect(renewed.status).toBe(200);
      refreshToken = renewed.body.refresh_token;
    };
    await setRole(narrow);
    await refresh();
    expect(await tokenRole()).toBe(narrow);
    // A system role doesn't restrict: the token follows no custom role any more.
    const viewer = await t.run(async (ctx) =>
      ctx.db
        .query("roles")
        .withIndex("by_project_key", (q) => q.eq("projectId", projectId).eq("key", "viewer"))
        .unique(),
    );
    if (!viewer) throw new Error("no viewer role");
    await setRole(viewer._id);
    await refresh();
    // (`t.run` hands back an absent value as null.)
    expect(await tokenRole()).toBeNull();
  });

  it("revokes the grant when a rotated-away refresh token comes back", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setupProject(t);
    const { clientId, tokens, mcp } = await connect(t, owner, environmentId, "content:read");
    const refresh = (refreshToken: string) =>
      exchange(t, {
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId,
      });
    // Someone with a copy refreshes first; the stolen chain keeps going.
    const stolen = await refresh(tokens.refresh_token);
    expect(stolen.status).toBe(200);
    const again = await refresh(stolen.body.refresh_token);
    expect(again.status).toBe(200);
    // The legitimate client presents its (now retired) token: the whole grant ends.
    const reused = await refresh(tokens.refresh_token);
    expect(reused.body.error).toBe("invalid_grant");
    expect((await refresh(again.body.refresh_token)).body.error).toBe("invalid_grant");
    expect((await mcp("tools/list", undefined, again.body.access_token)).status).toBe(401);
    expect(await owner.query(api.oauth.myGrants, {})).toHaveLength(0);
  });

  it("cuts a deactivated admin off: refresh fails, OAuth and API tokens stop working", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setupProject(t);
    await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
    const admin = await signUp(t, "ada");
    await admin.mutation(api.instance.ensureMember, {});
    await t.run(async (ctx) => {
      const row = await ctx.db
        .query("instanceMembers")
        .withIndex("by_user", (q) => q.eq("userId", admin.userId))
        .unique();
      if (row) await ctx.db.patch(row._id, { role: "admin" });
    });
    const { clientId, tokens, access, mcp } = await connect(
      t,
      admin,
      environmentId,
      "schema:write",
    );
    const { token } = await admin.mutation(api.apiTokens.create, {
      environmentId,
      name: "Ada's server",
      permissions: ["content:read"],
      stages: ["PUBLISHED"],
    });
    const rest = (secret: string) =>
      t.fetch("/rest/v1/posts", { headers: { Authorization: `Bearer ${secret}` } });
    expect((await rest(token)).status).toBe(200);

    await owner.mutation(api.organization.deactivate, { userId: admin.userId });
    const refreshed = await exchange(t, {
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token,
      client_id: clientId,
    });
    expect(refreshed.body.error).toBe("invalid_grant");
    expect((await mcp("tools/list", undefined, access)).status).toBe(401);
    expect((await rest(token)).status).toBe(401);
    // One audit entry per revoked token, so admins see what stopped working.
    const revocations = await t.run(async (ctx) =>
      (await ctx.db.query("auditLog").collect()).filter((row) => row.action === "token.revoke"),
    );
    expect(revocations.map((row) => row.details)).toEqual(
      expect.arrayContaining([
        { name: "Ada's server", reason: "user.deactivate" },
        expect.objectContaining({ reason: "user.deactivate" }),
      ]),
    );
    expect(revocations).toHaveLength(2);
  });

  it("runs a scheduled release only while the person who connected may still publish", async () => {
    vi.useFakeTimers();
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
    const memberRow = (userId: string) =>
      t.run(async (ctx) =>
        ctx.db
          .query("projectMembers")
          .withIndex("by_project_user", (q) => q.eq("projectId", projectId).eq("userId", userId))
          .unique(),
      );
    const plan = async (client: SessionClient, title: string) => {
      const entryId = await owner.mutation(api.entries.create, {
        environmentId,
        modelApiId: "Post",
        data: { title },
      });
      const { call } = await connect(t, client, environmentId, "content:write");
      const release = (await call("create_release", { name: title })).data.id;
      await call("add_to_release", { release, entries: [entryId], action: "publish" });
      const runAt = new Date(Date.now() + 60_000).toISOString();
      expect((await call("schedule_release", { release, runAt })).isError).toBe(false);
      return entryId;
    };
    const [stays, leaves, demoted] = await Promise.all(
      ["stays", "leaves", "demoted"].map((name) => addMember(t, projectId, name, "editor")),
    );
    if (!stays || !leaves || !demoted) throw new Error("no members");
    const kept = await plan(stays, "kept");
    const gone = await plan(leaves, "gone");
    const lost = await plan(demoted, "lost");
    const [left, viewing] = [await memberRow(leaves.userId), await memberRow(demoted.userId)];
    await t.run(async (ctx) => {
      const viewer = await ctx.db
        .query("roles")
        .withIndex("by_project_key", (q) => q.eq("projectId", projectId).eq("key", "viewer"))
        .unique();
      if (!left || !viewing || !viewer) throw new Error("no member");
      await ctx.db.delete(left._id);
      await ctx.db.patch(viewing._id, { roleId: viewer._id });
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const live = async (entryId: Id<"entries">) =>
      (await owner.query(api.entries.get, { entryId, stage: "PUBLISHED", locale: "en" })) !== null;
    expect([await live(kept), await live(gone), await live(lost)]).toEqual([true, false, false]);
  });

  it("works releases as the client, audited as its token", async () => {
    vi.useFakeTimers();
    const t = newBackend();
    const { owner, environmentId, projectId } = await setupProject(t);
    await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
    const reader = await connect(t, owner, environmentId, "content:read");
    expect((await reader.call("create_release", { name: "Launch" })).status).toBe(403);

    const { call } = await connect(t, owner, environmentId, "content:write");
    const entry = await call("create_entry", { model: "Post", data: { title: "Hello" } });
    const entryId: string = entry.data.data.id;
    const created = await call("create_release", { name: "Launch" });
    expect(created.isError).toBe(false);
    const releaseId: string = created.data.id;
    const added = await call("add_to_release", {
      release: releaseId,
      entries: [entryId],
      action: "publish",
    });
    expect(added.data).toMatchObject({ added: 1 });
    const bad = await call("add_to_release", {
      release: releaseId,
      entries: [entryId],
      action: "publish",
      stage: "DRAFT",
    });
    expect(bad.isError).toBe(true);
    expect(bad.data.error.code).toBe("VALIDATION_FAILED");
    const later = new Date(Date.now() + 3_600_000).toISOString();
    const scheduled = await call("schedule_release", { release: releaseId, runAt: later });
    expect(scheduled.data.status).toBe("scheduled");
    const listed = await call("list_releases");
    expect(listed.data.releases[0]).toMatchObject({ name: "Launch", status: "scheduled" });
    expect((await call("run_release", { release: releaseId })).data.status).toBe("running");
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    // (The fake clock ran past the access token's hour, so read the result directly.)
    const done = await t.run(async (ctx) => (await ctx.db.query("releases").first())?.status);
    expect(done).toBe("done");

    const actions = await t.run(async (ctx) =>
      (await ctx.db.query("auditLog").collect())
        .filter((row) => row.projectId === projectId && row.actorId.startsWith("token:"))
        .map((row) => row.action),
    );
    expect(actions).toEqual(
      expect.arrayContaining([
        "release.create",
        "release.item.add",
        "release.schedule",
        "release.run",
        "entry.publish",
      ]),
    );
  });

  it("lists, gets, uploads and updates assets as the client", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setupProject(t);
    const png = Uint8Array.from(
      atob(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      ),
      (char) => char.charCodeAt(0),
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () => new Response(png, { status: 200, headers: { "Content-Type": "image/png" } }),
      ),
    );
    const reader = await connect(t, owner, environmentId, "content:read");
    expect(
      (await reader.call("upload_asset_from_url", { url: "https://x.test/a.png" })).status,
    ).toBe(403);
    const { call } = await connect(t, owner, environmentId, "content:write");
    const uploaded = await call("upload_asset_from_url", {
      url: "https://cdn.test/photos/cat.png",
    });
    expect(uploaded.isError).toBe(false);
    expect(uploaded.data).toMatchObject({
      duplicate: false,
      asset: { fileName: "cat.png", mimeType: "image/png", kind: "image" },
    });
    const assetId: string = uploaded.data.asset.id;
    const updated = await call("update_asset", { id: assetId, alt: "A cat", tags: ["pets"] });
    expect(updated.data).toMatchObject({ alt: { en: "A cat" }, tags: ["pets"] });
    const found = await call("list_assets", { tags: ["pets"] });
    expect(found.data.assets.map((asset: { id: string }) => asset.id)).toEqual([assetId]);
    expect((await call("get_asset", { id: assetId })).data.fileName).toBe("cat.png");
    const audited = await t.run(async (ctx) =>
      (await ctx.db.query("auditLog").collect())
        .filter((row) => row.targetId === assetId)
        .map((row) => [row.action, row.actorId.startsWith("token:")]),
    );
    expect(audited).toEqual(
      expect.arrayContaining([
        ["asset.create", true],
        ["asset.update", true],
      ]),
    );
  });
});
