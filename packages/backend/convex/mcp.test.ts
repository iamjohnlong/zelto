import { describe, expect, it } from "vitest";
import {
  type Backend,
  changeSchema,
  field,
  newBackend,
  postModel,
  setupProject,
} from "../test/setup";
import { api } from "./_generated/api";

async function setupMcp(t: Backend, permissions: string[]) {
  const project = await setupProject(t);
  const { owner, environmentId } = project;
  await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
  const { token } = await owner.mutation(api.apiTokens.create, {
    environmentId,
    name: "Agent",
    permissions,
    stages: ["DRAFT", "PUBLISHED"],
  });
  let id = 0;
  const rpc = async (method: string, params?: unknown) => {
    id += 1;
    const response = await t.fetch("/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }),
    });
    return await response.json();
  };
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const { result } = await rpc("tools/call", { name, arguments: args });
    const text: string = result.content[0].text;
    // Results are JSON, except short messages like a deletion's.
    return { isError: result.isError, data: text.startsWith("{") ? JSON.parse(text) : text };
  };
  return { ...project, token, rpc, call };
}

const ALL = [
  "content:read",
  "content:create",
  "content:update",
  "content:delete",
  "content:publish",
  "schema:write",
];

describe("MCP server", () => {
  it("initializes and lists only the tools the token may use", async () => {
    const t = newBackend();
    const { rpc, token } = await setupMcp(t, ["content:read"]);
    const init = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    expect(init.result).toMatchObject({
      protocolVersion: "2025-06-18",
      serverInfo: { name: "zelto" },
      capabilities: { tools: {} },
    });
    const notified = await t.fetch("/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    expect(notified.status).toBe(202);

    const { result } = await rpc("tools/list");
    expect(result.tools.map((tool: { name: string }) => tool.name)).toEqual([
      "get_schema",
      "list_terms",
      "find_entries",
      "get_entry",
      "list_releases",
      "list_assets",
      "get_asset",
    ]);
    // A tool beyond the token's permissions: 403 insufficient_scope (docs/MCP.md).
    const denied = await rpc("tools/call", { name: "create_entry", arguments: {} });
    expect(denied.error.code).toBe(-32003);
  });

  it("answers a batch of up to 20 messages and refuses a larger one", async () => {
    const t = newBackend();
    const { token } = await setupMcp(t, ["content:read"]);
    const batch = async (size: number) => {
      const response = await t.fetch("/mcp", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(
          Array.from({ length: size }, (_, id) => ({ jsonrpc: "2.0", id, method: "ping" })),
        ),
      });
      return { status: response.status, body: await response.json() };
    };
    const full = await batch(20);
    expect(full.status).toBe(200);
    expect(full.body).toHaveLength(20);
    expect(await batch(21)).toMatchObject({
      status: 400,
      body: { jsonrpc: "2.0", id: null, error: { code: -32600 } },
    });
  });

  it("reads and writes content through the same rules as the APIs", async () => {
    const t = newBackend();
    const { call } = await setupMcp(t, ALL);
    const schema = await call("get_schema");
    expect(schema.data.models[0]).toMatchObject({ apiId: "Post", titleField: "title" });

    const created = await call("create_entry", { model: "Post", data: { title: "From an agent" } });
    expect(created.isError).toBe(false);
    const id = created.data.data.id;
    expect(created.data.data.fields.slug).toBe("from-an-agent");

    const invalid = await call("update_entry", {
      model: "Post",
      id,
      data: { publishedOn: "June" },
    });
    expect(invalid).toMatchObject({
      isError: true,
      data: { error: { code: "VALIDATION_FAILED" } },
    });

    await call("publish_entry", { model: "Post", id });
    const found = await call("find_entries", {
      model: "Post",
      where: { title_contains: "agent" },
      select: ["title"],
    });
    expect(found.data.data).toMatchObject([
      { id, stage: "PUBLISHED", fields: { title: "From an agent" } },
    ]);

    expect((await call("delete_entry", { model: "Post", id })).isError).toBe(false);
    const missing = await call("get_entry", { model: "Post", id, stage: "DRAFT" });
    expect(missing).toMatchObject({ isError: true, data: { error: { code: "NOT_FOUND" } } });
  });

  it("answers writes with ids only, unless the token reads content", async () => {
    const t = newBackend();
    const { call, owner, environmentId } = await setupMcp(t, [
      "content:create",
      "content:update",
      "content:publish",
    ]);
    const id = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title: "Unreleased" },
    });
    expect((await call("update_entry", { model: "Post", id, data: {} })).data).toEqual({
      data: { id },
    });
    const storageId = await t.run((ctx) => ctx.storage.store(new Blob(["a"])));
    const { assetId } = await owner.mutation(api.assets.create, {
      environmentId,
      storageId,
      fileName: "plan.txt",
    });
    expect((await call("update_asset", { id: assetId, title: "Plan" })).data).toEqual({
      id: assetId,
    });
    const release = await call("create_release", { name: "Launch" });
    expect(release.data).toEqual({ id: expect.any(String), name: "Launch", status: "open" });
    const added = await call("add_to_release", {
      release: release.data.id,
      entries: [id],
      action: "publish",
    });
    expect(added.data.release).not.toHaveProperty("items");
  });

  it("plans releases only for a token that reads DRAFT", async () => {
    const t = newBackend();
    const { call } = await setupMcp(t, ["content:read"]);
    expect((await call("list_releases")).data).toEqual({ releases: [] });
    await t.run(async (ctx) => {
      const token = await ctx.db.query("apiTokens").first();
      if (token) await ctx.db.patch(token._id, { stages: ["PUBLISHED"] });
    });
    const refused = await call("list_releases");
    expect(refused.isError).toBe(true);
    expect(refused.data.error.message).toBe("This token can't read the DRAFT stage");
  });

  it("only proposes schema changes, for a person to apply", async () => {
    const t = newBackend();
    const { call, owner, environmentId } = await setupMcp(t, ALL);
    const proposed = await call("propose_schema_change", {
      title: "Add a subtitle",
      ops: [
        {
          op: "addField",
          modelId: postModel.id,
          field: field({ id: "fld_subtitle", apiId: "subtitle", type: "string" }),
        },
      ],
    });
    expect(proposed).toMatchObject({ isError: false, data: { destructive: false } });
    const [draft] = await owner.query(api.changesets.list, { environmentId, status: "draft" });
    expect(draft).toMatchObject({ title: "Add a subtitle", source: "agent" });
    const schema = await call("get_schema");
    expect(schema.data.models[0].fields.map((f: { apiId: string }) => f.apiId)).not.toContain(
      "subtitle",
    );

    const bad = await call("propose_schema_change", { title: "x", ops: [{ op: "nonsense" }] });
    expect(bad.isError).toBe(true);
  });

  it("describes taxonomies with their terms and hierarchical models, and lists all terms", async () => {
    const t = newBackend();
    const { call, owner, environmentId } = await setupMcp(t, ["content:read"]);
    await changeSchema(owner, environmentId, [
      { op: "createTaxonomy", taxonomy: { id: "tax_topics", apiId: "Topics", displayName: "T" } },
      {
        op: "createModel",
        model: {
          id: "mdl_doc",
          apiId: "Doc",
          pluralApiId: "Docs",
          displayName: "Doc",
          kind: "model",
          hierarchical: true,
          fields: [
            field({
              id: "fld_topic",
              apiId: "topic",
              type: "taxonomy",
              filterable: true,
              config: { taxonomyId: "tax_topics", leafOnly: true },
            }),
          ],
        },
      },
    ]);
    const term = (apiId: string, parentId: string | null) =>
      owner.mutation(api.taxonomies.createTerm, {
        environmentId,
        taxonomyId: "tax_topics",
        parentId,
        name: apiId,
        apiId,
      });
    const tech = await term("tech", null);
    const web = await term("web", tech);

    const schema = (await call("get_schema")).data;
    const doc = schema.models.find((model: { apiId: string }) => model.apiId === "Doc");
    expect(doc).toMatchObject({
      hierarchical: true,
      fields: [{ apiId: "topic", type: "taxonomy", taxonomy: "Topics", leafOnly: true }],
    });
    expect(schema.taxonomies).toEqual([
      {
        apiId: "Topics",
        terms: [
          { id: tech, apiId: "tech", name: "tech", parentId: null },
          { id: web, apiId: "web", name: "web", parentId: tech },
        ],
        truncated: false,
      },
    ]);
    expect(schema.taxonomyIds).toEqual({ Topics: "tax_topics" });

    const listed = await call("list_terms", { taxonomy: "Topics" });
    expect(listed.data.terms.map((t2: { apiId: string }) => t2.apiId)).toEqual(["tech", "web"]);
    expect((await call("list_terms", { taxonomy: "Nope" })).isError).toBe(true);
  });
});
