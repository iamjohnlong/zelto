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

async function setupManagement(t: Backend, permissions: string[]) {
  const project = await setupProject(t);
  const { owner, environmentId } = project;
  await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
  const { token } = await owner.mutation(api.apiTokens.create, {
    environmentId,
    name: "CI",
    permissions,
    stages: ["PUBLISHED"],
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await t.fetch(`/management/v1/${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
  return { ...project, call };
}

const addRating = {
  op: "addField",
  modelId: postModel.id,
  field: field({ id: "fld_stars", apiId: "stars", type: "int" }),
};

describe("management API", () => {
  it("reads the schema and applies ops made against its version, as the token", async () => {
    const t = newBackend();
    const { call, owner, environmentId } = await setupManagement(t, [
      "content:read",
      "schema:write",
    ]);
    const schema = await call("GET", "schema");
    expect(schema.body).toMatchObject({ project: "demo", environment: "main", schemaVersion: 1 });
    expect(schema.body.snapshot.models.map((model: { apiId: string }) => model.apiId)).toEqual([
      "Post",
    ]);

    const applied = await call("POST", "schema/apply", {
      baseSchemaVersion: 1,
      ops: [addRating],
      title: "Add stars",
    });
    expect(applied).toMatchObject({ status: 200, body: { schemaVersion: 2 } });
    const changesets = await owner.query(api.changesets.list, { environmentId });
    expect(changesets[0]).toMatchObject({
      title: "Add stars",
      source: "code",
      status: "applied",
      createdBy: expect.stringMatching(/^token:/),
    });

    // A plan made against version 1 is stale now.
    const stale = await call("POST", "schema/apply", { baseSchemaVersion: 1, ops: [] });
    expect(stale).toMatchObject({ status: 409, body: { error: { code: "STALE_CHANGESET" } } });
  });

  it("applies nothing for a token that follows a role limited to some content", async () => {
    const t = newBackend();
    const permissions = ["content:read", "schema:write"];
    const { call, owner, projectId, environmentId } = await setupManagement(t, permissions);
    const roleId = await owner.mutation(api.roles.create, {
      projectId,
      name: "Limited",
      permissions,
      contentRules: [{ actions: ["read"], modelIds: [postModel.id] }],
    });
    const follow = (role: typeof roleId | undefined) =>
      t.run(async (ctx) => {
        for (const token of await ctx.db.query("apiTokens").collect()) {
          await ctx.db.patch(token._id, { roleId: role });
        }
      });
    const plan = { baseSchemaVersion: 1, ops: [addRating], title: "Add stars" };
    await follow(roleId);
    expect(await call("POST", "schema/apply", plan)).toMatchObject({
      status: 403,
      body: { error: { code: "FORBIDDEN" } },
    });
    expect(
      (await owner.query(api.changesets.list, { environmentId })).map((row) => row.title),
    ).not.toContain("Add stars");
    await follow(undefined);
    expect((await call("POST", "schema/apply", plan)).status).toBe(200);
  });

  it("refuse destructive and invalid plans before writing anything", async () => {
    const t = newBackend();
    const { call, owner, environmentId } = await setupManagement(t, [
      "content:read",
      "schema:write",
    ]);
    const drop = { op: "deleteField", modelId: postModel.id, fieldId: "fld_rating" };
    const refused = await call("POST", "schema/apply", { baseSchemaVersion: 1, ops: [drop] });
    expect(refused).toMatchObject({
      status: 409,
      body: { error: { code: "CONFIRMATION_REQUIRED", details: { ops: [drop] } } },
    });
    const invalid = await call("POST", "schema/apply", {
      baseSchemaVersion: 1,
      ops: [{ ...addRating, field: { ...addRating.field, apiId: "title" } }],
    });
    expect(invalid).toMatchObject({ status: 422, body: { error: { code: "INVALID_SCHEMA" } } });
    const malformed = await call("POST", "schema/apply", {
      baseSchemaVersion: 1,
      ops: [{ op: "dropEverything" }],
    });
    expect(malformed.status).toBe(400);
    // Only the setup's changeset exists.
    expect(await owner.query(api.changesets.list, { environmentId })).toHaveLength(1);

    const confirmed = await call("POST", "schema/apply", {
      baseSchemaVersion: 1,
      ops: [drop],
      confirmDestructive: true,
    });
    expect(confirmed.body.schemaVersion).toBe(2);
  });

  it("need a token that can change the schema to apply", async () => {
    const t = newBackend();
    const { call } = await setupManagement(t, ["content:read"]);
    expect((await call("GET", "schema")).status).toBe(200);
    const denied = await call("POST", "schema/apply", { baseSchemaVersion: 1, ops: [addRating] });
    expect(denied).toMatchObject({ status: 403, body: { error: { code: "FORBIDDEN" } } });
    const anonymous = await t.fetch("/management/v1/schema");
    expect(anonymous.status).toBe(401);
  });
});
