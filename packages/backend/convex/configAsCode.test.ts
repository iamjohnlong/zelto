import { afterEach, describe, expect, it, vi } from "vitest";
import { type Backend, changeSchema, newBackend, postModel, setupProject } from "../test/setup";
import { api } from "./_generated/api";

/** The demo project with Post, and a management client for a token with `permissions`. */
async function setupToken(t: Backend, permissions: string[]) {
  const project = await setupProject(t);
  const { owner, environmentId } = project;
  await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
  const { token, tokenId } = await owner.mutation(api.apiTokens.create, {
    environmentId,
    name: "CI",
    permissions,
    stages: ["DRAFT", "PUBLISHED"],
  });
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await t.fetch(`/management/v1/${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
  return { ...project, call, tokenId };
}

const KEY = "custom-0b7f8b3e-58c8-4f43-9a51-7c7f3f1d2a10";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("config as code: settings", () => {
  it("reads settings with hashes and applies a plan as the token, all or nothing", async () => {
    const t = newBackend();
    const { call, owner, environmentId, projectId, tokenId } = await setupToken(t, [
      "content:read",
      "content:publish",
      "settings:write",
      "members:manage",
    ]);
    const read = await call("GET", "settings");
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({
      project: "demo",
      environment: "main",
      settings: {
        locales: { defaultLocale: "en" },
        stages: [{ apiId: "DRAFT" }, { apiId: "PUBLISHED" }],
        roles: [],
        webhooks: [],
      },
      systemRoles: expect.arrayContaining(["owner", "editor"]),
      tokens: [{ id: tokenId, name: "CI" }],
    });
    const base = read.body.hashes;

    const applied = await call("POST", "settings/apply", {
      base: { stages: base.stages, roles: base.roles, webhooks: base.webhooks },
      changes: [
        { section: "stages", action: "create", apiId: "QA", displayName: "QA", color: "#2563eb" },
        {
          section: "roles",
          action: "create",
          key: KEY,
          name: "QA publisher",
          permissions: ["content:read", "content:publish"],
          // Within the token's own stages: a token can't grant publishing to a stage it can't
          // publish to itself, even one the same plan creates.
          publishStages: ["PUBLISHED"],
          contentRules: [{ actions: ["publish"], modelIds: [postModel.id] }],
          fieldAccess: [],
        },
        {
          section: "webhooks",
          action: "create",
          name: "Deploy",
          url: "https://example.com/hook",
          enabled: true,
          events: ["entry.publish"],
          modelIds: [],
          stages: ["QA"],
          includePayload: false,
          secret: "a-secret-from-an-env-var",
        },
      ],
    });
    expect(applied.status).toBe(200);
    expect(applied.body.hashes.stages).not.toBe(base.stages);
    expect(applied.body.hashes.locales).toBe(base.locales);

    const after = (await call("GET", "settings")).body.settings;
    expect(after.stages.map((stage: { apiId: string }) => stage.apiId)).toEqual([
      "DRAFT",
      "PUBLISHED",
      "QA",
    ]);
    expect(after.roles).toEqual([
      {
        key: KEY,
        name: "QA publisher",
        permissions: ["content:read", "content:publish"],
        publishStages: ["PUBLISHED"],
        contentRules: [{ actions: ["publish"], modelIds: [postModel.id] }],
      },
    ]);
    // The secret came from the config's env var; only its hash is ever read back.
    const secretSha256 = Array.from(
      new Uint8Array(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode("a-secret-from-an-env-var")),
      ),
      (byte) => byte.toString(16).padStart(2, "0"),
    ).join("");
    expect(after.webhooks).toEqual([expect.objectContaining({ name: "Deploy", secretSha256 })]);
    // Audited as the token, through the same functions as the Studio.
    const audit = await owner.query(api.audit.list, {
      projectId,
      paginationOpts: { numItems: 20, cursor: null },
    });
    expect(
      audit.page
        .filter((row) => ["stage.create", "role.create", "webhook.create"].includes(row.action))
        .map((row) => row.actor.id),
    ).toEqual([`token:${tokenId}`, `token:${tokenId}`, `token:${tokenId}`]);

    // The same plan again is stale: the sections changed since its hashes.
    const stale = await call("POST", "settings/apply", {
      base: { stages: base.stages },
      changes: [{ section: "stages", action: "remove", apiId: "QA" }],
    });
    expect(stale).toMatchObject({
      status: 409,
      body: { error: { code: "STALE_CHANGESET", details: { sections: ["stages"] } } },
    });

    // A failing change undoes the ones before it.
    const hashes = applied.body.hashes;
    const failing = await call("POST", "settings/apply", {
      base: { stages: hashes.stages, locales: hashes.locales },
      changes: [
        {
          section: "stages",
          action: "create",
          apiId: "STAGING",
          displayName: "Staging",
          color: "#16a34a",
        },
        { section: "locales", action: "set", defaultLocale: "fr", locales: [] },
      ],
    });
    expect(failing).toMatchObject({ status: 422, body: { error: { code: "VALIDATION_FAILED" } } });
    const environment = await t.run(async (ctx) => await ctx.db.get(environmentId));
    expect(environment?.stages.map((stage) => stage.apiId)).toEqual(["DRAFT", "PUBLISHED", "QA"]);
  });

  it("doesn't move a webhook with secret headers to another origin", async () => {
    vi.stubEnv("ZELTO_ENCRYPTION_KEY", "test-encryption-key-0123456789abcdef");
    const { owner, environmentId, call } = await setupToken(newBackend(), [
      "content:read",
      "settings:write",
    ]);
    const webhook = {
      name: "Deploy",
      url: "https://receiver.example.com/a",
      enabled: true,
      events: ["entry.publish"],
      modelIds: [],
      stages: [],
      includePayload: false,
    };
    const id = await owner.mutation(api.webhooks.create, {
      environmentId,
      ...webhook,
      headers: [{ name: "Authorization", value: "Bearer one" }],
    });
    const apply = async (url: string) => {
      const live = await call("GET", "settings");
      return await call("POST", "settings/apply", {
        base: { webhooks: live.body.hashes.webhooks },
        changes: [{ section: "webhooks", action: "update", id, ...webhook, url }],
      });
    };
    expect((await apply("https://receiver.example.com/b")).status).toBe(200);
    const refused = await apply("https://other.example.com/b");
    expect(refused.status).toBe(422);
    expect(JSON.stringify(refused.body)).toContain("Authorization");
  });

  it("needs the permission each section takes, and no more access than the token has", async () => {
    const t = newBackend();
    const { call } = await setupToken(t, ["content:read", "settings:write"]);
    const { hashes } = (await call("GET", "settings")).body;
    const role = {
      section: "roles",
      action: "create",
      key: KEY,
      name: "Editors",
      permissions: ["content:read"],
      contentRules: [],
      fieldAccess: [],
    };
    const denied = await call("POST", "settings/apply", {
      base: { roles: hashes.roles },
      changes: [role],
    });
    expect(denied).toMatchObject({ status: 403, body: { error: { code: "FORBIDDEN" } } });

    const t2 = newBackend();
    const manager = await setupToken(t2, ["content:read", "settings:write", "members:manage"]);
    const read = (await manager.call("GET", "settings")).body;
    // A token can't hand out permissions it doesn't hold.
    const broader = await manager.call("POST", "settings/apply", {
      base: { roles: read.hashes.roles },
      changes: [{ ...role, permissions: ["content:read", "content:delete"] }],
    });
    expect(broader).toMatchObject({ status: 403, body: { error: { code: "FORBIDDEN" } } });
    // Without settings:read or settings:write, settings can't be read at all.
    const reader = await setupToken(newBackend(), ["content:read"]);
    expect((await reader.call("GET", "settings")).status).toBe(403);
  });

  it("sets up what hands out content only with a token that reads all of it", async () => {
    const t = newBackend();
    const { call, owner, projectId, tokenId } = await setupToken(t, [
      "content:read",
      "settings:write",
    ]);
    const roleId = await owner.mutation(api.roles.create, {
      projectId,
      name: "Limited",
      permissions: ["content:read", "settings:write"],
      fieldAccess: [{ modelId: postModel.id, fieldId: "fld_body", access: "hidden" }],
    });
    const apply = async (change: { section: string } & Record<string, unknown>) => {
      const { hashes } = (await call("GET", "settings")).body;
      return await call("POST", "settings/apply", {
        base: { [change.section]: hashes[change.section] },
        changes: [change],
      });
    };
    const webhook = (includePayload: boolean) => ({
      section: "webhooks",
      action: "create",
      name: "Deploy",
      url: "https://example.com/hook",
      enabled: true,
      events: ["entry.publish"],
      modelIds: [],
      stages: [],
      includePayload,
    });
    const previewUrl = {
      section: "previewUrls",
      action: "create",
      modelId: postModel.id,
      name: "Site",
      template: "https://example.com/{slug}?preview={token}",
    };
    // Following a limited role, then without content:read, then with all it takes.
    await t.run((ctx) => ctx.db.patch(tokenId, { roleId }));
    expect(await apply(webhook(true))).toMatchObject({ status: 403 });
    expect(await apply(previewUrl)).toMatchObject({ status: 403 });
    expect(await apply(webhook(false))).toMatchObject({ status: 200 });
    await t.run((ctx) =>
      ctx.db.patch(tokenId, { roleId: undefined, permissions: ["settings:write"] }),
    );
    expect(await apply(webhook(true))).toMatchObject({ status: 403 });
    expect(await apply(previewUrl)).toMatchObject({ status: 403 });
    // Reading only some stages isn't reading everything.
    const permissions = ["content:read", "settings:write"];
    await t.run((ctx) => ctx.db.patch(tokenId, { permissions, stages: ["PUBLISHED"] }));
    expect(await apply(webhook(true))).toMatchObject({ status: 403 });
    expect(await apply(previewUrl)).toMatchObject({ status: 403 });
    await t.run((ctx) => ctx.db.patch(tokenId, { stages: ["DRAFT", "PUBLISHED"] }));
    expect(await apply(webhook(true))).toMatchObject({ status: 200 });
    expect(await apply(previewUrl)).toMatchObject({ status: 200 });
  });

  it("removes a stage that holds entries only as one who may unpublish them, and confirmed", async () => {
    const t = newBackend();
    const { call, owner, environmentId, tokenId } = await setupToken(t, [
      "content:read",
      "settings:write",
    ]);
    await owner.mutation(api.stages.create, {
      environmentId,
      apiId: "QA",
      displayName: "QA",
      color: "#2563eb",
    });
    const entryId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title: "Hello", slug: "hello" },
    });
    await owner.mutation(api.entries.publish, { entryId, toStage: "QA" });
    const { hashes } = (await call("GET", "settings")).body;
    const remove = { section: "stages", action: "remove", apiId: "QA" };
    const unable = await call("POST", "settings/apply", {
      base: { stages: hashes.stages },
      changes: [remove],
      confirm: true,
    });
    expect(unable).toMatchObject({ status: 403, body: { error: { code: "FORBIDDEN" } } });
    await t.run(async (ctx) => {
      await ctx.db.patch(tokenId, {
        permissions: ["content:read", "content:publish", "settings:write"],
        stages: ["DRAFT", "QA", "PUBLISHED"],
      });
    });
    const refused = await call("POST", "settings/apply", {
      base: { stages: hashes.stages },
      changes: [remove],
    });
    expect(refused).toMatchObject({
      status: 409,
      body: { error: { code: "CONFIRMATION_REQUIRED" } },
    });
    const confirmed = await call("POST", "settings/apply", {
      base: { stages: hashes.stages },
      changes: [remove],
      confirm: true,
    });
    expect(confirmed.status).toBe(200);
  });
});

describe("content migrations", () => {
  it("republishes an entry whose stage holds only the values every locale shares", async () => {
    const t = newBackend();
    const { call, owner, environmentId } = await setupToken(t, [
      "content:read",
      "content:update",
      "content:publish",
    ]);
    const entryId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title: "Hello", slug: "hello", body: "before" },
    });
    await owner.mutation(api.entries.publish, { entryId });
    await owner.mutation(api.entries.unpublish, { entryId, locales: ["en"] });
    const written = await call("POST", "migrations/write", {
      writes: [{ entryId, patches: [{ locale: "en", data: { body: "after" } }], republish: true }],
    });
    expect(written.body.results).toEqual([
      { entryId, status: "updated", republished: ["PUBLISHED"] },
    ]);
    const live = await t.run((ctx) =>
      ctx.db
        .query("entryDocuments")
        .withIndex("by_entry_stage_locale", (q) =>
          q.eq("entryId", entryId).eq("stage", "PUBLISHED"),
        )
        .collect(),
    );
    // The shared values are the new ones, and no locale went live with them.
    expect(live.map((doc) => doc.locale)).toEqual(["*"]);
    expect(live[0]?.data).toMatchObject({ fld_body: "after" });
  });

  it("pages a model, writes patches, republishes unchanged entries and records the run", async () => {
    const t = newBackend();
    const { call, owner, environmentId, projectId } = await setupToken(t, [
      "content:read",
      "content:update",
      "content:publish",
      "content:create",
    ]);
    const published = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title: "Published", slug: "published", body: "one two three" },
    });
    await owner.mutation(api.entries.publish, { entryId: published });
    const edited = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title: "Edited", slug: "edited", body: "four" },
    });
    await owner.mutation(api.entries.publish, { entryId: edited });
    await owner.mutation(api.entries.update, {
      entryId: edited,
      locale: "en",
      data: { body: "4" },
    });

    const started = await call("POST", "migrations/start", { name: "rating", checksum: "c1" });
    expect(started.body).toMatchObject({ action: "start", run: { status: "running" } });
    const runId = started.body.run.id;

    const page = await call("GET", "migrations/entries?model=Post&limit=1");
    expect(page.body.entries).toEqual([
      expect.objectContaining({
        id: published,
        locales: { en: expect.objectContaining({ title: "Published", body: "one two three" }) },
        stages: expect.arrayContaining(["DRAFT", "PUBLISHED"]),
        unchanged: ["PUBLISHED"],
      }),
    ]);
    expect(page.body.isDone).toBe(false);
    const next = await call(
      "GET",
      `migrations/entries?model=Post&limit=10&cursor=${encodeURIComponent(page.body.continueCursor)}`,
    );
    expect(next.body.entries).toEqual([expect.objectContaining({ id: edited, unchanged: [] })]);

    const written = await call("POST", "migrations/write", {
      writes: [
        { entryId: published, patches: [{ locale: "en", data: { rating: 3 } }], republish: true },
        { entryId: edited, patches: [{ locale: "en", data: { rating: 1 } }], republish: true },
        { entryId: edited, patches: [{ locale: "en", data: { rating: "x" } }], republish: false },
      ],
    });
    expect(written.body.results).toEqual([
      { entryId: published, status: "updated", republished: ["PUBLISHED"] },
      { entryId: edited, status: "updated", republished: [] },
      expect.objectContaining({
        entryId: edited,
        status: "failed",
        error: expect.stringMatching(/rating/),
      }),
    ]);
    const live = await owner.query(api.entries.get, {
      entryId: published,
      stage: "PUBLISHED",
      locale: "en",
    });
    expect(live?.data.rating).toBe(3);
    // The edited entry's unpublished draft wasn't published by the migration.
    const editedLive = await owner.query(api.entries.get, {
      entryId: edited,
      stage: "PUBLISHED",
      locale: "en",
    });
    expect(editedLive?.data).toMatchObject({ body: "four" });
    expect(editedLive?.data.rating ?? null).toBeNull();

    const counts = { seen: 2, changed: 2, created: 0, failed: 1, republished: 1 };
    await call("POST", "migrations/checkpoint", { runId, checkpoint: '{"step":0}', counts });
    const finished = await call("POST", "migrations/finish", { runId, counts });
    expect(finished.body.run).toMatchObject({ status: "applied", counts });
    const again = await call("POST", "migrations/start", { name: "rating", checksum: "c1" });
    expect(again.body.action).toBe("skip");
    const forced = await call("POST", "migrations/start", {
      name: "rating",
      checksum: "c1",
      force: true,
    });
    expect(forced.body.action).toBe("start");
    const audit = await owner.query(api.audit.list, {
      projectId,
      paginationOpts: { numItems: 50, cursor: null },
    });
    expect(audit.page.some((row) => row.action === "migration.apply")).toBe(true);
  });

  it("resumes an interrupted run of the same script and abandons one of a changed script", async () => {
    const t = newBackend();
    const { call } = await setupToken(t, ["content:read", "content:update"]);
    const first = (await call("POST", "migrations/start", { name: "m", checksum: "c1" })).body;
    await call("POST", "migrations/checkpoint", {
      runId: first.run.id,
      checkpoint: "here",
      counts: { seen: 1, changed: 0, created: 0, failed: 0, republished: 0 },
    });
    const resumed = await call("POST", "migrations/start", { name: "m", checksum: "c1" });
    expect(resumed.body).toMatchObject({ action: "resume", run: { checkpoint: "here" } });
    const changed = await call("POST", "migrations/start", { name: "m", checksum: "c2" });
    expect(changed.body.action).toBe("start");
    const runs = (await call("GET", "migrations")).body.migrations;
    expect(runs.map((run: { status: string }) => run.status)).toEqual(["running", "abandoned"]);
    // Writing and creating need their own permissions.
    const denied = await call("POST", "migrations/create", {
      creates: [{ model: "Post", data: {} }],
    });
    expect(denied.status).toBe(403);
  });
});
