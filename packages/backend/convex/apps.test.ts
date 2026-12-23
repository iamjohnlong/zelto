import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addMember,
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
import { api, internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { authenticateToken } from "./lib/apiTokens";

const MANIFEST_URL = "https://apps.example.com/hello/manifest.json";

const manifest = {
  id: "hello",
  name: "Hello",
  permissions: ["content:read", "content:update"],
  locations: [
    { type: "field", path: "/field.html", fieldTypes: ["int"] },
    { type: "sidebar", path: "/sidebar.html", title: "Words" },
  ],
  config: [{ key: "maxStars", label: "Stars", type: "number", default: 5 }],
};

/** Serves `body` at the manifest URL (through the SSRF guard's fetch). */
function serveManifest(body: unknown) {
  const fetch = vi.fn(async () =>
    Response.json(body, { headers: { "Content-Type": "application/json" } }),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function install(
  client: SessionClient,
  projectId: Id<"projects">,
  environmentId: Id<"environments">,
  body: { permissions: string[] } & Record<string, unknown> = manifest,
) {
  serveManifest(body);
  return await client.action(api.apps.install, {
    projectId,
    manifestUrl: MANIFEST_URL,
    scopes: body.permissions as never,
    environmentIds: [environmentId],
    config: {},
  });
}

const tokensOf = (t: Backend, installationId: Id<"appInstallations">) =>
  t.run(async (ctx) =>
    ctx.db
      .query("apiTokens")
      .withIndex("by_app_installation", (q) => q.eq("appInstallationId", installationId))
      .collect(),
  );

/** A member whose custom role holds `permissions`. */
async function memberWith(
  t: Backend,
  projectId: Id<"projects">,
  name: string,
  permissions: string[],
) {
  const client = await signUp(t, name);
  await client.mutation(api.instance.ensureMember, {});
  await t.run(async (ctx) => {
    const roleId = await ctx.db.insert("roles", {
      projectId,
      key: name,
      name,
      system: false,
      permissions,
    });
    await ctx.db.insert("projectMembers", { projectId, userId: client.userId, roleId });
  });
  return client;
}

describe("installing apps", () => {
  it("installs from a manifest URL with config defaults, an audited token and no secrets kept", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    const preview = await (async () => {
      serveManifest(manifest);
      return await owner.action(api.apps.previewManifest, { projectId, url: MANIFEST_URL });
    })();
    expect(preview.manifest.baseUrl).toBe("https://apps.example.com/hello/");

    const { installationId, token } = await install(owner, projectId, environmentId);
    expect(token).toMatch(/^zlt_/);
    const [installed] = await owner.query(api.apps.list, { projectId });
    expect(installed).toMatchObject({
      _id: installationId,
      config: { maxStars: 5 },
      scopes: ["content:read", "content:update"],
      environmentIds: [environmentId],
      fieldCount: 0,
    });
    expect(installed?.tokenPrefix).toBe(token.slice(0, 12));
    // The app's token is listed with the API tokens, by the app's name.
    const tokens = await owner.query(api.apiTokens.list, { projectId });
    expect(tokens).toEqual([
      expect.objectContaining({
        name: "App: Hello",
        permissions: ["content:read", "content:update"],
        appInstallationId: installationId,
      }),
    ]);
    const actions = await t.run(async (ctx) =>
      (await ctx.db.query("auditLog").collect()).map((row) => row.action),
    );
    expect(actions).toEqual(expect.arrayContaining(["app.install", "token.create"]));

    // Members see the app where it's available; the config travels with it.
    const viewer = await addMember(t, projectId, "viewer", "viewer");
    const available = await viewer.query(api.apps.forEnvironment, { environmentId });
    expect(available.installations.map((app) => app.manifest.id)).toEqual(["hello"]);
  });

  it("refuses bad manifests, changed permissions, private hosts and a second install", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    serveManifest({
      ...manifest,
      locations: [{ type: "field", path: "/f", fieldTypes: ["star"] }],
    });
    expect(
      await errorCode(owner.action(api.apps.previewManifest, { projectId, url: MANIFEST_URL })),
    ).toBe("VALIDATION_FAILED");
    expect(
      await errorCode(
        owner.action(api.apps.previewManifest, { projectId, url: "http://127.0.0.1:3004/m.json" }),
      ),
    ).toBe("VALIDATION_FAILED");
    // Consent was given to other permissions than the manifest asks for now.
    serveManifest({ ...manifest, permissions: ["content:read", "content:publish"] });
    expect(
      await errorCode(
        owner.action(api.apps.install, {
          projectId,
          manifestUrl: MANIFEST_URL,
          scopes: ["content:read"],
          environmentIds: [environmentId],
          config: {},
        }),
      ),
    ).toBe("CONFLICT");
    await install(owner, projectId, environmentId);
    expect(await errorCode(install(owner, projectId, environmentId))).toBe("CONFLICT");
    // Installing needs settings:write.
    const editor = await addMember(t, projectId, "editor", "editor");
    expect(await errorCode(install(editor, projectId, environmentId))).toBe("FORBIDDEN");
  });
});

describe("installing apps with a limited role", () => {
  it("is refused, since everyone who uses the app lends it their own access", async () => {
    const t = newBackend();
    const { projectId, environmentId } = await setupProject(t);
    const permissions = ["settings:read", "settings:write", "content:read"];
    const limited = await memberWith(t, projectId, "limited", permissions);
    await t.run(async (ctx) => {
      const role = await ctx.db
        .query("roles")
        .withIndex("by_project_key", (q) => q.eq("projectId", projectId).eq("key", "limited"))
        .unique();
      if (role) await ctx.db.patch(role._id, { contentRules: [{ actions: ["read"] }] });
    });
    expect(await errorCode(install(limited, projectId, environmentId))).toBe("FORBIDDEN");
    const manager = await memberWith(t, projectId, "manager", permissions);
    await install(manager, projectId, environmentId);
  });
});

describe("app token scopes", () => {
  it("grants the scopes the installer holds, and each session what its user holds too", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    // Can install apps but only read content: the app's update and publish scopes aren't granted.
    const integrator = await memberWith(t, projectId, "integrator", [
      "settings:read",
      "settings:write",
      "content:read",
    ]);
    const asking = {
      ...manifest,
      permissions: ["content:read", "content:update", "content:publish"],
    };
    const limited = await install(integrator, projectId, environmentId, asking);
    const [own] = await tokensOf(t, limited.installationId);
    expect(own?.permissions).toEqual(["content:read"]);
    // The owner holds everything, but a session never exceeds the installation's token.
    const capped = await owner.mutation(api.apps.startSession, {
      installationId: limited.installationId,
      environmentId,
    });
    expect(capped.scopes).toEqual(["content:read"]);

    await owner.mutation(api.apps.uninstall, { installationId: limited.installationId });
    const full = await install(owner, projectId, environmentId, asking);
    const sessionOf = async (client: SessionClient) => {
      const session = await client.mutation(api.apps.startSession, {
        installationId: full.installationId,
        environmentId,
      });
      const row = (await tokensOf(t, full.installationId)).find(
        (token) => token.prefix === session.token.slice(0, 12),
      );
      return { scopes: session.scopes, permissions: row?.permissions, kind: row?.kind, row };
    };
    const contributor = await addMember(t, projectId, "writer", "contributor");
    const viewer = await addMember(t, projectId, "viewer", "viewer");
    expect(await sessionOf(contributor)).toMatchObject({
      scopes: ["content:read", "content:update"],
      permissions: ["content:read", "content:update"],
      kind: "appSession",
    });
    const viewing = await sessionOf(viewer);
    expect(viewing.permissions).toEqual(["content:read"]);
    expect(viewing.row?.expiresAt).toBeGreaterThan(Date.now());
    // Session tokens aren't listed with the API tokens.
    const listed = await owner.query(api.apiTokens.list, { projectId });
    expect(listed.map((token) => token.name)).toEqual(["App: Hello"]);
  });

  it("gives assets:read no access through the API, unlike content:read", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
    const status = async (permissions: string[]) => {
      const app = await install(owner, projectId, environmentId, { ...manifest, permissions });
      const { installationId } = app;
      const session = await owner.mutation(api.apps.startSession, {
        installationId,
        environmentId,
      });
      const read = async (token: string) =>
        (
          await t.fetch("/rest/v1/posts?stage=DRAFT", {
            headers: { Authorization: `Bearer ${token}` },
          })
        ).status;
      const statuses = [await read(app.token), await read(session.token)];
      await owner.mutation(api.apps.uninstall, { installationId });
      return statuses;
    };
    expect(await status(["assets:read"])).toEqual([403, 403]);
    expect(await status(["assets:read", "content:read"])).toEqual([200, 200]);
  });

  it("changes an app's settings only for roles with full access to content", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
    const { installationId } = await install(owner, projectId, environmentId);
    const admin = await memberWith(t, projectId, "admin2", ["content:read", "settings:write"]);
    const configure = () =>
      admin.mutation(api.apps.configure, {
        installationId,
        config: { maxStars: 7 },
        environmentIds: [environmentId],
      });
    await configure();
    await t.run(async (ctx) => {
      const role = await ctx.db
        .query("roles")
        .withIndex("by_project_key", (q) => q.eq("projectId", projectId).eq("key", "admin2"))
        .unique();
      if (!role) throw new Error("no role");
      await ctx.db.patch(role._id, {
        contentRules: [{ actions: ["read"], modelIds: [postModel.id] }],
      });
    });
    expect(await errorCode(configure())).toBe("FORBIDDEN");
  });

  it("keeps only the permissions an app's scopes give when tokens are brought in line", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    const { installationId } = await install(owner, projectId, environmentId, {
      ...manifest,
      permissions: ["assets:read", "content:update"],
    });
    await t.run(async (ctx) => {
      const token = await ctx.db.query("apiTokens").first();
      if (token) await ctx.db.patch(token._id, { permissions: ["content:read", "content:update"] });
    });
    await t.mutation(internal.maintenance.limitTokenStages, {});
    expect((await tokensOf(t, installationId))[0]?.permissions).toEqual(["content:update"]);
  });

  it("stops sessions when the app's token is revoked, until a new one is issued", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    vi.useFakeTimers();
    const { installationId } = await install(owner, projectId, environmentId);
    const session = await owner.mutation(api.apps.startSession, { installationId, environmentId });
    const works = () =>
      t.run(async (ctx) => (await authenticateToken(ctx, session.token)) !== null);
    expect(await works()).toBe(true);
    const [own] = (await tokensOf(t, installationId)).filter((token) => !token.kind);
    if (!own) throw new Error("no app token");
    vi.advanceTimersByTime(1000);
    await owner.mutation(api.apiTokens.revoke, { tokenId: own._id });
    // At once, before the job that deletes it.
    expect(await works()).toBe(false);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await tokensOf(t, installationId)).toEqual([]);
    expect(
      await errorCode(owner.mutation(api.apps.startSession, { installationId, environmentId })),
    ).toBe("FORBIDDEN");
    const [listed] = await owner.query(api.apps.list, { projectId });
    expect(listed?.tokenPrefix).toBeNull();

    const secret = await owner.mutation(api.apps.reissueToken, { installationId });
    expect((await owner.query(api.apps.list, { projectId }))[0]?.tokenPrefix).toBe(
      secret.slice(0, 12),
    );
    await owner.mutation(api.apps.startSession, { installationId, environmentId });
  });
});

describe("issuing an app's token again", () => {
  const asking = {
    ...manifest,
    permissions: ["content:read", "content:update", "content:publish"],
  };
  const SETTINGS = ["settings:read", "settings:write"];
  const prefixes = async (t: Backend, installationId: Id<"appInstallations">) =>
    (await tokensOf(t, installationId)).map((token) => token.prefix);
  const limit = (
    t: Backend,
    projectId: Id<"projects">,
    name: string,
    fields: Partial<Doc<"roles">>,
  ) =>
    t.run(async (ctx) => {
      const role = await ctx.db
        .query("roles")
        .withIndex("by_project_key", (q) => q.eq("projectId", projectId).eq("key", name))
        .unique();
      if (role) await ctx.db.patch(role._id, fields);
    });

  it("needs everything the app's token may do, and keeps the old token when refused", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
    const { installationId } = await install(owner, projectId, environmentId, asking);
    const before = await prefixes(t, installationId);

    const settings = await memberWith(t, projectId, "settings", ["content:read", ...SETTINGS]);
    expect(await errorCode(settings.mutation(api.apps.reissueToken, { installationId }))).toBe(
      "FORBIDDEN",
    );
    const qa = await memberWith(t, projectId, "qa", [...asking.permissions, ...SETTINGS]);
    await limit(t, projectId, "qa", { publishStages: ["QA"] });
    expect(await errorCode(qa.mutation(api.apps.reissueToken, { installationId }))).toBe(
      "FORBIDDEN",
    );
    const partial = await memberWith(t, projectId, "partial", [...asking.permissions, ...SETTINGS]);
    await limit(t, projectId, "partial", {
      fieldAccess: [{ modelId: postModel.id, fieldId: "fld_title", access: "hidden" }],
    });
    expect(await errorCode(partial.mutation(api.apps.reissueToken, { installationId }))).toBe(
      "FORBIDDEN",
    );
    expect(await prefixes(t, installationId)).toEqual(before);

    const full = await memberWith(t, projectId, "full", [...asking.permissions, ...SETTINGS]);
    const secret = await full.mutation(api.apps.reissueToken, { installationId });
    expect(await prefixes(t, installationId)).toEqual([secret.slice(0, 12)]);
  });

  it("limits sessions to the stages both the person and the app's token publish to", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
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
    const publish = async (token: string, to: string) =>
      (
        await t.fetch(`/rest/v1/posts/${entryId}/publish`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ to }),
        })
      ).status;
    const qa = await memberWith(t, projectId, "qa", [...asking.permissions, ...SETTINGS]);
    await limit(t, projectId, "qa", { publishStages: ["QA"] });
    const session = async (client: SessionClient, installationId: Id<"appInstallations">) =>
      (await client.mutation(api.apps.startSession, { installationId, environmentId })).token;

    const byOwner = await install(owner, projectId, environmentId, asking);
    expect(await publish(await session(qa, byOwner.installationId), "PUBLISHED")).toBe(403);
    expect(await publish(await session(qa, byOwner.installationId), "QA")).toBe(200);
    expect(await publish(await session(owner, byOwner.installationId), "PUBLISHED")).toBe(200);
    await owner.mutation(api.apps.uninstall, { installationId: byOwner.installationId });

    const byQa = await install(qa, projectId, environmentId, asking);
    expect(await publish(byQa.token, "PUBLISHED")).toBe(403);
    expect(await publish(await session(owner, byQa.installationId), "PUBLISHED")).toBe(403);
    expect(await publish(await session(owner, byQa.installationId), "QA")).toBe(200);
  });
});

describe("field assignments", () => {
  async function setup(t: Backend) {
    const project = await setupProject(t);
    const tags = field({ id: "fld_scores", apiId: "scores", type: "int", list: true });
    await changeSchema(project.owner, project.environmentId, [
      { op: "createModel", model: { ...postModel, fields: [...postModel.fields, tags] } },
    ]);
    const { installationId } = await install(
      project.owner,
      project.projectId,
      project.environmentId,
    );
    const assign = (
      fieldId: string,
      installation: Id<"appInstallations"> | null = installationId,
    ) =>
      project.owner.mutation(api.apps.assignField, {
        environmentId: project.environmentId,
        modelId: postModel.id,
        fieldId,
        installationId: installation,
      });
    return { ...project, installationId, assign };
  }

  it("assigns a field location to fields of a type it takes", async () => {
    const t = newBackend();
    const { owner, environmentId, installationId, assign } = await setup(t);
    await assign("fld_rating");
    await assign("fld_rating");
    expect((await owner.query(api.apps.forEnvironment, { environmentId })).assignments).toEqual([
      { installationId, modelId: postModel.id, fieldId: "fld_rating" },
    ]);
    // Back to the built-in editor.
    await assign("fld_rating", null);
    expect((await owner.query(api.apps.forEnvironment, { environmentId })).assignments).toEqual([]);
  });

  it("refuses other types, lists, unknown fields, apps without a field location and non-builders", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId, assign } = await setup(t);
    expect(await errorCode(assign("fld_body"))).toBe("VALIDATION_FAILED");
    expect(await errorCode(assign("fld_scores"))).toBe("VALIDATION_FAILED");
    expect(await errorCode(assign("fld_missing"))).toBe("NOT_FOUND");
    const sidebarOnly = await install(owner, projectId, environmentId, {
      ...manifest,
      id: "words",
      name: "Words",
      locations: [{ type: "sidebar", path: "/s.html", title: "Words" }],
    });
    expect(await errorCode(assign("fld_rating", sidebarOnly.installationId))).toBe(
      "VALIDATION_FAILED",
    );
    const editor = await addMember(t, projectId, "editor", "editor");
    expect(
      await errorCode(
        editor.mutation(api.apps.assignField, {
          environmentId,
          modelId: postModel.id,
          fieldId: "fld_rating",
          installationId: null,
        }),
      ),
    ).toBe("FORBIDDEN");
  });

  it("uninstalling removes the app's assignments and revokes its tokens", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId, installationId, assign } = await setup(t);
    await assign("fld_rating");
    await owner.mutation(api.apps.startSession, { installationId, environmentId });
    expect(await tokensOf(t, installationId)).toHaveLength(2);
    await owner.mutation(api.apps.uninstall, { installationId });
    expect(await owner.query(api.apps.list, { projectId })).toEqual([]);
    expect(await tokensOf(t, installationId)).toEqual([]);
    const left = await t.run(async (ctx) => ctx.db.query("appFieldAssignments").collect());
    expect(left).toEqual([]);
    expect(await owner.query(api.apiTokens.list, { projectId })).toEqual([]);
    const actions = await t.run(async (ctx) =>
      (await ctx.db.query("auditLog").collect()).map((row) => row.action),
    );
    expect(actions).toEqual(expect.arrayContaining(["app.uninstall", "token.revoke"]));
  });
});
