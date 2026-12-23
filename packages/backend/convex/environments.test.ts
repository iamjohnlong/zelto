import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import type { Id } from "./_generated/dataModel";
import { resolveEnvironment } from "./lib/environments";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

/** Post plus a `related` reference to other posts. */
const linkedPost = {
  ...postModel,
  fields: [
    ...postModel.fields,
    field({
      id: "fld_related",
      apiId: "related",
      type: "reference",
      list: true,
      config: { allowedModelIds: ["mdl_post"] },
    }),
  ],
};

async function setup(t: Backend) {
  const project = await setupProject(t);
  await changeSchema(project.owner, project.environmentId, [
    { op: "createModel", model: linkedPost },
  ]);
  return project;
}

async function graphql(t: Backend, token: string, query: string) {
  const response = await t.fetch("/graphql", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query }),
  });
  return await response.json();
}

async function management(t: Backend, token: string, method: string, path: string, body?: unknown) {
  const response = await t.fetch(`/management/v1/${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

describe("environments", () => {
  it("resolves environments by apiId and by alias", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setup(t);
    await owner.mutation(api.environments.promote, { name: "production", environmentId });
    await t.run(async (ctx) => {
      expect((await resolveEnvironment(ctx, projectId, "main"))._id).toBe(environmentId);
      expect((await resolveEnvironment(ctx, projectId, "production"))._id).toBe(environmentId);
    });
    expect(
      await t.run(async (ctx) => errorCode(resolveEnvironment(ctx, projectId, "staging"))),
    ).toBe("NOT_FOUND");
    // Aliases and environments share one namespace.
    expect(
      await errorCode(
        owner.mutation(api.environments.create, {
          projectId,
          apiId: "production",
          displayName: "Production",
        }),
      ),
    ).toBe("CONFLICT");
  });

  it("clones the schema and settings only", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setup(t);
    await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title: "Hello" },
    });
    const { environmentId: cloneId } = await owner.mutation(api.environments.clone, {
      sourceEnvironmentId: environmentId,
      apiId: "staging",
      displayName: "Staging",
      includeContent: false,
      includeVersions: false,
      includeFreezes: false,
    });
    const { snapshot } = await owner.query(api.models.getSnapshot, { environmentId: cloneId });
    expect(snapshot.models.map((model) => model.id)).toEqual(["mdl_post"]);
    const overview = await owner.query(api.environments.overview, { projectId });
    expect(overview.environments.map((env) => [env.apiId, env.clone?.status ?? null])).toEqual([
      ["main", null],
      ["staging", "done"],
    ]);
    const entries = await t.run((ctx) =>
      ctx.db
        .query("entries")
        .withIndex("by_env_model", (q) => q.eq("environmentId", cloneId))
        .collect(),
    );
    expect(entries).toEqual([]);
  });

  it("clones content with references remapped and the published state kept", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setup(t);
    const target = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title: "Target", slug: "target" },
    });
    await owner.mutation(api.entries.publish, { entryId: target });
    const source = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title: "Source", slug: "source", related: [target] },
    });
    await owner.mutation(api.entries.publish, { entryId: source });

    const { environmentId: staging } = await owner.mutation(api.environments.clone, {
      sourceEnvironmentId: environmentId,
      apiId: "staging",
      displayName: "Staging",
      includeContent: true,
      includeVersions: true,
      includeFreezes: false,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const published = await owner.query(api.entries.list, {
      environmentId: staging,
      modelApiId: "Post",
      stage: "PUBLISHED",
      locale: "en",
      paginationOpts: { numItems: 10, cursor: null },
    });
    const byTitle = new Map(published.page.map((entry) => [entry.data.title, entry]));
    const clonedTarget = byTitle.get("Target");
    const clonedSource = byTitle.get("Source");
    expect(clonedTarget && clonedSource).toBeTruthy();
    expect(clonedTarget?.id).not.toBe(target);
    expect(clonedSource?.data.related).toEqual([clonedTarget?.id]);
    // Filters (fieldIndex) and reverse references (entryReferences) work in the clone.
    const bySlug = await owner.query(api.entries.list, {
      environmentId: staging,
      modelApiId: "Post",
      stage: "PUBLISHED",
      locale: "en",
      paginationOpts: { numItems: 10, cursor: null },
      where: { field: "slug", op: "eq", value: "source" },
    });
    expect(bySlug.page.map((entry) => entry.id)).toEqual([clonedSource?.id]);
    const references = await t.run((ctx) =>
      ctx.db
        .query("entryReferences")
        .withIndex("by_to", (q) =>
          q.eq("toEntryId", clonedTarget?.id as Id<"entries">).eq("stage", "PUBLISHED"),
        )
        .collect(),
    );
    expect(references.map((row) => row.fromEntryId)).toEqual([clonedSource?.id]);
    const versions = await owner.query(api.entries.versions, {
      entryId: clonedSource?.id as Id<"entries">,
    });
    expect(versions.length).toBeGreaterThan(0);
    // The source is untouched.
    const original = await owner.query(api.entries.get, {
      entryId: source,
      stage: "PUBLISHED",
      locale: "en",
    });
    expect(original?.data.related).toEqual([target]);
  });

  it("promotes and rolls back an alias atomically, and alias tokens follow it", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setup(t);
    await owner.mutation(api.entries.publish, {
      entryId: await owner.mutation(api.entries.create, {
        environmentId,
        modelApiId: "Post",
        data: { title: "From main" },
      }),
    });
    const { environmentId: staging } = await owner.mutation(api.environments.clone, {
      sourceEnvironmentId: environmentId,
      apiId: "staging",
      displayName: "Staging",
      includeContent: false,
      includeVersions: false,
      includeFreezes: false,
    });
    await owner.mutation(api.entries.publish, {
      entryId: await owner.mutation(api.entries.create, {
        environmentId: staging,
        modelApiId: "Post",
        data: { title: "From staging" },
      }),
    });
    const aliasId = await owner.mutation(api.environments.promote, {
      name: "production",
      environmentId,
    });
    const { token } = await owner.mutation(api.apiTokens.create, {
      environmentId,
      alias: "production",
      name: "Site",
      permissions: ["content:read", "settings:write", "environments:manage"],
      stages: ["PUBLISHED"],
    });
    const titles = async () =>
      (await graphql(t, token, "{ posts { title } }")).data.posts.map(
        (post: { title: string }) => post.title,
      );
    expect(await titles()).toEqual(["From main"]);

    const promoted = await management(t, token, "POST", "aliases/promote", {
      alias: "production",
      environment: "staging",
    });
    expect(promoted).toEqual({
      status: 200,
      body: { alias: "production", environment: "staging", previousEnvironment: "main" },
    });
    expect(await titles()).toEqual(["From staging"]);
    // The token row moved with the alias in the same transaction.
    const row = await t.run(async (ctx) =>
      (await ctx.db.query("apiTokens").collect()).find((candidate) => candidate.alias),
    );
    expect(row?.environmentId).toBe(staging);

    await owner.mutation(api.environments.rollback, { aliasId });
    expect(await titles()).toEqual(["From main"]);
    const history = await owner.query(api.environments.aliasHistory, { aliasId });
    expect(history.map((event) => [event.action, event.from, event.to])).toEqual([
      ["rollback", "staging", "main"],
      ["promote", "main", "staging"],
      ["create", null, "main"],
    ]);
    const listed = await management(t, token, "GET", "environments");
    expect(listed.body.aliases).toMatchObject([
      { name: "production", environment: "main", previousEnvironment: "staging" },
    ]);

    // An alias with tokens following it can't be deleted; nor can the environment it names.
    expect(await errorCode(owner.mutation(api.environments.removeAlias, { aliasId }))).toBe(
      "CONFLICT",
    );
    await owner.mutation(api.environments.promote, { name: "production", environmentId: staging });
    expect(
      await errorCode(owner.mutation(api.environments.remove, { environmentId: staging })),
    ).toBe("CONFLICT");
    expect(await errorCode(owner.mutation(api.environments.remove, { environmentId }))).toBe(
      "CONFLICT",
    );
    const overview = await owner.query(api.environments.overview, { projectId });
    expect(overview.aliases).toMatchObject([{ name: "production", tokens: 1 }]);
  });

  it("limits a token without environments:manage to its own environment", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setup(t);
    const { environmentId: staging } = await owner.mutation(api.environments.clone, {
      sourceEnvironmentId: environmentId,
      apiId: "staging",
      displayName: "Staging",
      includeContent: false,
      includeVersions: false,
      includeFreezes: false,
    });
    await owner.mutation(api.environments.promote, { name: "production", environmentId });
    const tokenFor = async (permissions: string[]) =>
      (
        await owner.mutation(api.apiTokens.create, {
          environmentId: staging,
          name: permissions.join(" "),
          permissions,
          stages: ["PUBLISHED"],
        })
      ).token;
    const limited = await tokenFor(["content:read", "settings:write"]);
    const status = async (token: string, path: string, body: unknown) =>
      (await management(t, token, "POST", path, body)).status;
    const cloneOf = (from: string, apiId: string) => ({
      from,
      apiId,
      includeContent: false,
      includeVersions: false,
    });

    // production points at main: a staging token can't repoint it, roll it back or clone main.
    const promote = await management(t, limited, "POST", "aliases/promote", {
      alias: "production",
      environment: "staging",
    });
    expect(promote.status).toBe(403);
    expect(promote.body.error.message).toContain("environments:manage");
    expect(await status(limited, "environments/clone", cloneOf("main", "copy"))).toBe(403);
    // Its own environment, as a clone source and as an alias target, is fine.
    expect(await status(limited, "aliases/promote", { alias: "qa", environment: "staging" })).toBe(
      200,
    );
    expect(await status(limited, "environments/clone", cloneOf("staging", "copy"))).toBe(202);

    const manager = await tokenFor(["content:read", "settings:write", "environments:manage"]);
    expect(
      await status(manager, "aliases/promote", { alias: "production", environment: "staging" }),
    ).toBe(200);
    expect(await status(limited, "aliases/rollback", { alias: "production" })).toBe(403);
    expect(await status(manager, "environments/clone", cloneOf("main", "copy2"))).toBe(202);
  });

  it("isn't cloned by a token that follows a role limited to some content", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setup(t);
    const permissions = ["content:read", "settings:write", "environments:manage"];
    const { token, tokenId } = await owner.mutation(api.apiTokens.create, {
      environmentId,
      name: "CI",
      permissions,
      stages: ["PUBLISHED"],
    });
    const clone = (apiId: string) =>
      management(t, token, "POST", "environments/clone", {
        from: "main",
        apiId,
        includeContent: false,
        includeVersions: false,
      });
    const roleId = await owner.mutation(api.roles.create, {
      projectId,
      name: "Main only",
      permissions,
      contentRules: [{ actions: ["read"], environments: ["main"] }],
    });
    await t.run((ctx) => ctx.db.patch(tokenId, { roleId }));
    expect((await clone("copy")).status).toBe(403);
    await t.run((ctx) => ctx.db.patch(tokenId, { roleId: undefined }));
    expect((await clone("copy")).status).toBe(202);
  });

  it("deletes an environment that no alias points at, with its content", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setup(t);
    await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title: "Kept" },
    });
    const { environmentId: scratch } = await owner.mutation(api.environments.clone, {
      sourceEnvironmentId: environmentId,
      apiId: "scratch",
      displayName: "Scratch",
      includeContent: true,
      includeVersions: false,
      includeFreezes: false,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    await owner.mutation(api.environments.remove, { environmentId: scratch });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const left = await t.run(async (ctx) => ({
      entries: await ctx.db
        .query("entries")
        .withIndex("by_env_model", (q) => q.eq("environmentId", scratch))
        .collect(),
      models: await ctx.db
        .query("models")
        .withIndex("by_env_modelId", (q) => q.eq("environmentId", scratch))
        .collect(),
    }));
    expect(left).toEqual({ entries: [], models: [] });
    const overview = await owner.query(api.environments.overview, { projectId });
    expect(overview.environments.map((env) => env.apiId)).toEqual(["main"]);
    const main = await owner.query(api.entries.list, {
      environmentId,
      modelApiId: "Post",
      stage: "DRAFT",
      locale: "en",
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(main.page).toHaveLength(1);
  });

  it("proposes the schema diff as a draft changeset in the target", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setup(t);
    const { environmentId: staging } = await owner.mutation(api.environments.clone, {
      sourceEnvironmentId: environmentId,
      apiId: "staging",
      displayName: "Staging",
      includeContent: false,
      includeVersions: false,
      includeFreezes: false,
    });
    await changeSchema(owner, staging, [
      {
        op: "addField",
        modelId: "mdl_post",
        field: field({ id: "fld_summary", apiId: "summary", type: "text" }),
      },
    ]);
    const diff = await owner.query(api.environments.diff, {
      fromEnvironmentId: staging,
      toEnvironmentId: environmentId,
    });
    expect(diff.changes).toEqual(["+ field Post.summary (text)"]);
    expect(diff.destructive).toBe(false);

    const changesetId = await owner.mutation(api.environments.proposeDiff, {
      fromEnvironmentId: staging,
      toEnvironmentId: environmentId,
    });
    const drafts = await owner.query(api.changesets.list, { environmentId, status: "draft" });
    expect(drafts.map((row) => [row._id, row.source])).toEqual([[changesetId, "environment"]]);
    await owner.mutation(api.changesets.apply, {
      changesetId: changesetId as Id<"schemaChangesets">,
      confirmDestructive: false,
    });
    const after = await owner.query(api.environments.diff, {
      fromEnvironmentId: staging,
      toEnvironmentId: environmentId,
    });
    expect(after.ops).toEqual([]);
  });
});
