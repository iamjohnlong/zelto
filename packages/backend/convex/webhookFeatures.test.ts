import { signWebhook, WEBHOOK_PRESETS } from "@zelto/core";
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

/**
 * Webhook sources, payload templates, custom headers, previews and `zelto listen` sessions
 * (docs/WEBHOOKS.md). Signing, filters by model/stage and retries are in webhooks.test.ts.
 */

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

interface Received {
  url: string;
  headers: Headers;
  body: string;
}

function receiver() {
  const received: Received[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      received.push({ url, headers: new Headers(init.headers), body: String(init.body) });
      return new Response("ok", { status: 200 });
    }),
  );
  return received;
}

const webhookSettings = {
  name: "Hook",
  url: "https://hooks.example.com/zelto",
  enabled: true,
  events: ["entry.create", "entry.publish"],
  modelIds: [],
  stages: [],
  includePayload: true,
};

async function setup() {
  vi.useFakeTimers();
  const t = newBackend();
  const project = await setupProject(t);
  await changeSchema(project.owner, project.environmentId, [
    { op: "createModel", model: postModel },
  ]);
  const { token, tokenId } = await project.owner.mutation(api.apiTokens.create, {
    environmentId: project.environmentId,
    name: "Dev laptop",
    permissions: ["content:read", "content:create", "content:publish", "settings:write"],
    stages: ["DRAFT", "PUBLISHED"],
  });
  const run = () => t.finishAllScheduledFunctions(vi.runAllTimers);
  return { t, ...project, token, tokenId, run };
}

/** Creates a Post through the REST API as the token. */
async function createAsToken(t: Backend, token: string, title: string) {
  const response = await t.fetch("/rest/v1/posts", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ title }),
  });
  expect(response.status).toBe(201);
}

describe("webhook sources", () => {
  it("fire only for the sources they watch", async () => {
    const { t, owner, environmentId, token, run } = await setup();
    const received = receiver();
    await owner.mutation(api.webhooks.create, {
      environmentId,
      ...webhookSettings,
      name: "Tokens",
      url: "https://hooks.example.com/tokens",
      events: ["entry.create"],
      sources: ["token"],
    });
    await owner.mutation(api.webhooks.create, {
      environmentId,
      ...webhookSettings,
      name: "Members",
      url: "https://hooks.example.com/members",
      events: ["entry.create"],
      sources: ["member"],
    });
    expect(
      await errorCode(
        owner.mutation(api.webhooks.create, { environmentId, ...webhookSettings, sources: ["x"] }),
      ),
    ).toBe("VALIDATION_FAILED");

    await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title: "By a member" },
    });
    await createAsToken(t, token, "By a token");
    await run();
    const byUrl = Object.fromEntries(
      received.map((request) => [request.url, JSON.parse(request.body)]),
    );
    expect(received).toHaveLength(2);
    expect(byUrl["https://hooks.example.com/members"]).toMatchObject({
      actor: { type: "member" },
      data: { title: "By a member" },
    });
    expect(byUrl["https://hooks.example.com/tokens"]).toMatchObject({
      actor: { type: "token" },
      data: { title: "By a token" },
    });
  });
});

describe("webhook templates", () => {
  it("send the rendered body, and log templates that can't render without sending", async () => {
    const { owner, environmentId, run } = await setup();
    const received = receiver();
    const webhookId = await owner.mutation(api.webhooks.create, {
      environmentId,
      ...webhookSettings,
      events: ["entry.publish"],
      template: WEBHOOK_PRESETS.slack.template,
      preset: "slack",
    });
    expect(
      await errorCode(
        owner.mutation(api.webhooks.create, {
          environmentId,
          ...webhookSettings,
          template: '{"__proto__":{"x":1}}',
        }),
      ),
    ).toBe("VALIDATION_FAILED");

    const entryId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title: "Hello" },
    });
    await owner.mutation(api.entries.publish, { entryId });
    await run();
    expect(received).toHaveLength(1);
    const body = JSON.parse(received[0]?.body ?? "{}");
    expect(body.text).toBe("entry.publish: Post Hello");
    expect(body.blocks[0].text.text).toContain(
      `/projects/demo/content/Post/${entryId}?env=main|Hello>`,
    );

    // 200 copies of a 2 KB title: over the 256 KB cap, so nothing is sent.
    const big = Array.from({ length: 200 }, (_, index) => `{{ data.title }}${index}`);
    await owner.mutation(api.webhooks.update, {
      webhookId,
      ...webhookSettings,
      events: ["entry.publish"],
      template: JSON.stringify(big),
    });
    await owner.mutation(api.entries.update, {
      entryId,
      locale: "en",
      data: { title: "x".repeat(2000) },
    });
    await owner.mutation(api.entries.publish, { entryId });
    await run();
    expect(received).toHaveLength(1);
    const failed = await owner.query(api.webhooks.deliveries, {
      webhookId,
      status: "failed",
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(failed.page).toHaveLength(1);
    expect(failed.page[0]?.responseText).toMatch(/couldn't be rendered.*larger than 256 KB/);
    const succeeded = await owner.query(api.webhooks.deliveries, {
      webhookId,
      status: "succeeded",
      event: "entry.publish",
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(succeeded.page).toHaveLength(1);
  });

  it("preview against a sample event and send tests rendered with the template", async () => {
    const { owner, environmentId, run } = await setup();
    const received = receiver();
    await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title: "Sample source" },
    });
    const preview = await owner.query(api.webhooks.preview, {
      environmentId,
      event: "entry.publish",
      template: WEBHOOK_PRESETS.discord.template,
      modelIds: [],
      includePayload: true,
    });
    expect("body" in preview && JSON.parse(preview.body ?? "{}").embeds[0].title).toBe(
      "Sample source",
    );
    const broken = await owner.query(api.webhooks.preview, {
      environmentId,
      event: "entry.publish",
      template: '{"a":"{{ data.title | shout }}"}',
      modelIds: [],
      includePayload: true,
    });
    expect(broken).toMatchObject({ error: expect.stringMatching(/Unknown filter/) });

    const webhookId = await owner.mutation(api.webhooks.create, {
      environmentId,
      ...webhookSettings,
      template: '{"kind":"{{ type }}","title":"{{ data.title }}","test":"{{ test }}"}',
    });
    await owner.mutation(api.webhooks.sendTest, { webhookId });
    await run();
    expect(JSON.parse(received[0]?.body ?? "{}")).toEqual({
      kind: "webhook.test",
      title: "Sample source",
      test: true,
    });
  });
});

/** A member who may change settings, with a role that hides the Post's body. */
async function limitedManager(t: Backend, owner: SessionClient, projectId: Id<"projects">) {
  const roleId = await owner.mutation(api.roles.create, {
    projectId,
    name: "Limited manager",
    permissions: ["content:read", "settings:read", "settings:write"],
    fieldAccess: [{ modelId: postModel.id, fieldId: "fld_body", access: "hidden" }],
  });
  const client = await signUp(t, "limited");
  await client.mutation(api.instance.ensureMember, {});
  await t.run(async (ctx) => {
    await ctx.db.insert("projectMembers", { projectId, userId: client.userId, roleId });
  });
  return Object.assign(client, { roleId });
}

describe("webhooks with entry data", () => {
  it("are set up only by those who may read all of it", async () => {
    const { t, owner, projectId, environmentId } = await setup();
    const limited = await limitedManager(t, owner, projectId);
    const developer = await addMember(t, projectId, "developer", "developer");

    const create = (client: SessionClient, includePayload: boolean) =>
      client.mutation(api.webhooks.create, { environmentId, ...webhookSettings, includePayload });
    expect(await errorCode(create(limited, true))).toBe("FORBIDDEN");
    const webhookId = await create(developer, true);
    // Without entry data, changing settings is enough.
    const plain = await create(limited, false);

    interface Changes {
      name?: string;
      url?: string;
      enabled?: boolean;
      events?: string[];
      modelIds?: string[];
      stages?: string[];
      sources?: string[];
      template?: string;
      includePayload?: boolean;
    }
    const update = (client: SessionClient, id: Id<"webhooks">, changes: Changes) =>
      client.mutation(api.webhooks.update, { webhookId: id, ...webhookSettings, ...changes });
    const refused: Changes[] = [
      { url: "https://elsewhere.example.com/hook" },
      { events: ["entry.update"] },
      { stages: ["PUBLISHED"] },
      { modelIds: [postModel.id] },
      { sources: ["member"] },
      { template: '{"title":"{{ data.title }}"}' },
      { includePayload: false },
    ];
    for (const changes of refused) {
      expect(await errorCode(update(limited, webhookId, changes))).toBe("FORBIDDEN");
    }
    // Renaming and turning it off stay possible; turning it on again takes a full reader.
    await update(limited, webhookId, { name: "Renamed" });
    await update(limited, webhookId, { enabled: false });
    expect(await errorCode(update(limited, webhookId, {}))).toBe("FORBIDDEN");
    await update(developer, webhookId, { url: "https://elsewhere.example.com/hook" });

    await update(limited, plain, { includePayload: false, events: ["entry.update"] });
    expect(await errorCode(update(limited, plain, { includePayload: true }))).toBe("FORBIDDEN");
    await limited.mutation(api.webhooks.remove, { webhookId });
  });

  it("keep their address for as long as logged deliveries hold entry data", async () => {
    const { t, owner, projectId, environmentId } = await setup();
    const limited = await limitedManager(t, owner, projectId);
    const webhookId = await owner.mutation(api.webhooks.create, {
      environmentId,
      ...webhookSettings,
    });
    const without = { webhookId, ...webhookSettings, includePayload: false };
    const move = () =>
      limited.mutation(api.webhooks.update, { ...without, url: "https://new.example.com/hook" });
    const deliveries = () =>
      t.run((ctx) =>
        ctx.db
          .query("webhookDeliveries")
          .withIndex("by_webhook", (q) => q.eq("webhookId", webhookId))
          .collect(),
      );
    const send = () => limited.mutation(api.webhooks.sendTest, { webhookId });
    const deliveryId = await send();
    await owner.mutation(api.webhooks.update, without);
    expect(await errorCode(move())).toBe("FORBIDDEN");
    // A redelivery holds it as well, however old the first one is.
    await limited.mutation(api.webhooks.redeliver, { deliveryId });
    await t.run((ctx) => ctx.db.delete(deliveryId));
    expect(await errorCode(move())).toBe("FORBIDDEN");
    // So does a delivery that doesn't say.
    const [copy] = await deliveries();
    if (!copy) throw new Error("no delivery");
    await t.run((ctx) => ctx.db.patch(copy._id, { entryData: undefined }));
    expect(await errorCode(move())).toBe("FORBIDDEN");
    // With only deliveries without entry data left, the address can change.
    await t.run((ctx) => ctx.db.delete(copy._id));
    await send();
    expect((await deliveries()).map((row) => row.entryData)).toEqual([false]);
    await move();
  });

  it("get header values only from those who may read all of it", async () => {
    vi.stubEnv("ZELTO_ENCRYPTION_KEY", "test-encryption-key-0123456789abcdef");
    const { t, owner, projectId, environmentId } = await setup();
    const limited = await limitedManager(t, owner, projectId);
    const kept = { name: "Authorization" };
    const create = (includePayload: boolean) =>
      owner.mutation(api.webhooks.create, {
        environmentId,
        ...webhookSettings,
        includePayload,
        headers: [{ ...kept, value: "Bearer ours" }],
      });
    const webhookId = await create(true);
    const plain = await create(false);
    const update = (
      client: SessionClient,
      id: Id<"webhooks">,
      headers: { name: string; value?: string }[],
    ) =>
      client.mutation(api.webhooks.update, {
        webhookId: id,
        ...webhookSettings,
        includePayload: id === webhookId,
        headers,
      });
    const changes = [
      [{ ...kept, value: "Bearer theirs" }],
      [kept, { name: "X-Account", value: "theirs" }],
      [],
    ];
    for (const headers of changes) {
      expect(await errorCode(update(limited, webhookId, headers))).toBe("FORBIDDEN");
    }
    await update(limited, webhookId, [kept]);
    for (const headers of changes) await update(limited, plain, headers);
    for (const headers of changes) await update(owner, webhookId, headers);
  });

  it("carry the text people write in tasks; the others get tasks without it", async () => {
    const { owner, environmentId, run } = await setup();
    const received = receiver();
    for (const includePayload of [true, false]) {
      await owner.mutation(api.webhooks.create, {
        environmentId,
        ...webhookSettings,
        url: `https://hooks.example.com/${includePayload ? "full" : "plain"}`,
        events: ["task.create"],
        includePayload,
      });
    }
    await owner.mutation(api.tasks.create, { environmentId, title: "Between us" });
    await run();
    const bodies = new Map(received.map((request) => [request.url, JSON.parse(request.body)]));
    expect(bodies.get("https://hooks.example.com/full").task).toMatchObject({
      title: "Between us",
      status: "open",
    });
    const plain = bodies.get("https://hooks.example.com/plain");
    expect(plain.task).toMatchObject({ status: "open", assignees: [] });
    expect(plain.task).not.toHaveProperty("title");

    // Previews show the same shapes.
    const sample = async (event: string, includePayload: boolean) => {
      const preview = await owner.query(api.webhooks.preview, {
        environmentId,
        event,
        template: null,
        modelIds: [],
        includePayload,
      });
      return JSON.parse("body" in preview ? (preview.body ?? "{}") : "{}");
    };
    for (const [event, block, text] of [
      ["task.create", "task", "title"],
      ["variant.publish", "variant", "name"],
      ["entry.transition", "transition", "comment"],
    ] as const) {
      expect((await sample(event, true))[block]).toHaveProperty(text);
      expect((await sample(event, false))[block]).not.toHaveProperty(text);
    }
  });

  it("show their payloads and answers only to those who may read all content", async () => {
    const { t, owner, projectId, environmentId, run } = await setup();
    receiver();
    const limited = await limitedManager(t, owner, projectId);
    const editor = await addMember(t, projectId, "editor", "editor");
    const webhookId = await owner.mutation(api.webhooks.create, {
      environmentId,
      ...webhookSettings,
    });
    await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title: "Hello", body: "Between us" },
    });
    await run();
    const latest = async (client: SessionClient) => {
      const { page } = await client.query(api.webhooks.deliveries, {
        webhookId,
        paginationOpts: { numItems: 1, cursor: null },
      });
      if (!page[0]) throw new Error("no delivery");
      return page[0];
    };
    const full = await latest(editor);
    expect(full.body).toContain("Between us");
    expect(full.responseText).toBe("ok");
    const partial = await latest(limited);
    expect(partial).toMatchObject({
      event: "entry.create",
      status: "succeeded",
      responseStatus: 200,
    });
    expect(partial).not.toHaveProperty("body");
    expect(partial).not.toHaveProperty("responseText");

    const preview = (client: SessionClient) =>
      client.query(api.webhooks.preview, {
        environmentId,
        event: "entry.create",
        template: null,
        modelIds: [],
        includePayload: true,
      });
    expect(await preview(limited)).toEqual({ hidden: true });
    expect(JSON.stringify(await preview(owner))).toContain("Between us");

    // Redelivery and test sends go to the webhook's own address and answer only an id.
    const deliveryId = partial._id;
    expect(await limited.mutation(api.webhooks.redeliver, { deliveryId })).toBeTypeOf("string");
    expect(await limited.mutation(api.webhooks.sendTest, { webhookId })).toBeTypeOf("string");
  });

  it("show their full URL only to those who may change settings", async () => {
    const { t, owner, projectId, environmentId } = await setup();
    const contributor = await addMember(t, projectId, "contributor", "contributor");
    const url = "https://hooks.example.com/services/T0/B0/key?token=abc";
    await owner.mutation(api.webhooks.create, { environmentId, ...webhookSettings, url });
    const urlFor = async (client: SessionClient) =>
      (await client.query(api.webhooks.list, { environmentId }))[0]?.url;
    expect(await urlFor(owner)).toBe(url);
    expect(await urlFor(contributor)).toBe("https://hooks.example.com");

    // The same for API tokens and the audit log.
    const urlForToken = async (permission: string) => {
      const { token } = await owner.mutation(api.apiTokens.create, {
        environmentId,
        name: permission,
        permissions: [permission],
        stages: ["PUBLISHED"],
      });
      const response = await t.fetch("/management/v1/settings", {
        headers: { Authorization: `Bearer ${token}` },
      });
      return (await response.json()).settings.webhooks[0].url;
    };
    expect(await urlForToken("settings:read")).toBe("https://hooks.example.com");
    expect(await urlForToken("settings:write")).toBe(url);
    const log = await owner.query(api.audit.list, {
      projectId,
      paginationOpts: { numItems: 20, cursor: null },
    });
    expect(log.page.find((row) => row.action === "webhook.create")?.details).toMatchObject({
      url: "https://hooks.example.com",
    });
  });

  it("show receivers' addresses in the audit log and its exports as their origin", async () => {
    const { t, owner, projectId, environmentId } = await setup();
    await t.run(async (ctx) => {
      for (const action of ["webhook.create", "webhook.update", "translationConnector.create"]) {
        await ctx.db.insert("auditLog", {
          projectId,
          actorId: owner.userId,
          action,
          targetType: "webhook",
          targetId: "gone",
          details: { name: "Hook", url: "https://hooks.example.com/services/key" },
        });
      }
    });
    await owner.mutation(api.translations.createConnector, {
      environmentId,
      name: "Agency",
      url: "https://agency.example.com/services/key",
    });
    const log = await owner.query(api.audit.list, {
      projectId,
      paginationOpts: { numItems: 50, cursor: null },
    });
    expect(JSON.stringify(log.page)).not.toContain("services/key");
    expect(log.page.find((row) => row.action === "webhook.update")?.details).toEqual({
      name: "Hook",
      url: "https://hooks.example.com",
    });
    const file = await owner.action(api.audit.exportLog, { projectId, format: "jsonl" });
    expect(file.content).toContain("https://agency.example.com");
    expect(file.content).not.toContain("services/key");
    const stored = await t.run((ctx) =>
      ctx.db
        .query("auditLog")
        .filter((q) => q.eq(q.field("targetType"), "translationConnector"))
        .collect(),
    );
    expect(stored[0]?.details).toMatchObject({ url: "https://agency.example.com" });
  });
});

describe("webhook headers", () => {
  it("are sealed, sent, kept when edited without a value, and can't replace Zelto's", async () => {
    vi.stubEnv("ZELTO_ENCRYPTION_KEY", "test-encryption-key-0123456789abcdef");
    const { t, owner, environmentId, run } = await setup();
    const received = receiver();
    const webhookId = await owner.mutation(api.webhooks.create, {
      environmentId,
      ...webhookSettings,
      events: ["entry.create"],
      headers: [{ name: "Authorization", value: "Bearer s3cret" }],
    });
    const stored = await t.run(async (ctx) => (await ctx.db.get(webhookId))?.headers);
    expect(stored?.[0]?.value).toMatch(/^v1\./);
    const [listed] = await owner.query(api.webhooks.list, { environmentId });
    expect(listed?.headers).toEqual([{ name: "Authorization" }]);
    expect(
      await errorCode(
        owner.mutation(api.webhooks.update, {
          webhookId,
          ...webhookSettings,
          headers: [{ name: "Zelto-Signature", value: "forged" }],
        }),
      ),
    ).toBe("VALIDATION_FAILED");
    await owner.mutation(api.webhooks.update, {
      webhookId,
      ...webhookSettings,
      events: ["entry.create"],
      headers: [{ name: "Authorization" }, { name: "X-Team", value: "web" }],
    });
    await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title: "Hi" },
    });
    await run();
    expect(received[0]?.headers.get("Authorization")).toBe("Bearer s3cret");
    expect(received[0]?.headers.get("X-Team")).toBe("web");
  });
});

describe("zelto listen", () => {
  async function startSession(t: Backend, token: string) {
    const response = await t.fetch("/management/v1/webhooks/listen", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ forward: "http://localhost:3001/api/webhook", models: ["Post"] }),
    });
    expect(response.status).toBe(200);
    const session: { webhookId: Id<"webhooks">; secret: string; events: string[] } =
      await response.json();
    return session;
  }

  it("queues deliveries for the CLI instead of sending them, and logs its reports", async () => {
    const { t, owner, environmentId, token, run } = await setup();
    const received = receiver();
    const { webhookId, secret } = await startSession(t, token);
    expect(secret).toMatch(/^whsec_/);

    const entryId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title: "Local" },
    });
    await owner.mutation(api.entries.publish, { entryId });
    await t.finishInProgressScheduledFunctions();
    expect(received).toHaveLength(0);

    const pending = await t.query(api.webhookListeners.pending, { token, webhookId });
    expect(pending?.deliveries.map((delivery) => delivery.event)).toEqual([
      "entry.create",
      "entry.publish",
    ]);
    // Only the token's own session is readable.
    const { token: other } = await owner.mutation(api.apiTokens.create, {
      environmentId,
      name: "Other",
      permissions: ["settings:write"],
      stages: ["PUBLISHED"],
    });
    expect(await t.query(api.webhookListeners.pending, { token: other, webhookId })).toBeNull();

    // The CLI signs with the session's secret, forwards, and reports.
    const [first, second] = pending?.deliveries ?? [];
    expect(await signWebhook(secret, 1, first?.body ?? "")).toMatch(/^t=1,v1=/);
    await t.mutation(api.webhookListeners.report, {
      token,
      webhookId,
      deliveryId: first?._id ?? ("" as Id<"webhookDeliveries">),
      ok: true,
      responseStatus: 204,
      durationMs: 12,
    });
    await t.mutation(api.webhookListeners.report, {
      token,
      webhookId,
      deliveryId: second?._id ?? ("" as Id<"webhookDeliveries">),
      ok: false,
      responseText: "connect ECONNREFUSED",
      durationMs: 3,
    });
    const after = await t.query(api.webhookListeners.pending, { token, webhookId });
    expect(after?.deliveries).toEqual([]);
    const log = await owner.query(api.webhooks.deliveries, {
      webhookId,
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(log.page.map((delivery) => delivery.status).sort()).toEqual(["failed", "succeeded"]);

    // Listen sessions aren't configuration.
    const settings = await t.fetch("/management/v1/settings", {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect((await settings.json()).settings.webhooks).toEqual([]);
    await run();
  });

  it("stay alive while the CLI beats, and end when it stops", async () => {
    const { t, owner, environmentId, token } = await setup();
    receiver();
    const { webhookId } = await startSession(t, token);

    vi.advanceTimersByTime(60_000);
    expect(await t.mutation(api.webhookListeners.heartbeat, { token, webhookId })).toBeTypeOf(
      "number",
    );
    // Past the first end (90 s): the heartbeat moved it.
    vi.advanceTimersByTime(40_000);
    await t.finishInProgressScheduledFunctions();
    expect(await t.query(api.webhookListeners.pending, { token, webhookId })).not.toBeNull();

    // No more beats: the session ends, its webhook goes, events no longer queue.
    vi.advanceTimersByTime(60_000);
    await t.finishInProgressScheduledFunctions();
    expect(await t.query(api.webhookListeners.pending, { token, webhookId })).toBeNull();
    expect(await t.mutation(api.webhookListeners.heartbeat, { token, webhookId })).toBeNull();
    expect(await owner.query(api.webhooks.list, { environmentId })).toEqual([]);

    // Stopping ends a session at once.
    const second = await startSession(t, token);
    await t.mutation(api.webhookListeners.stop, { token, webhookId: second.webhookId });
    expect(await owner.query(api.webhooks.list, { environmentId })).toEqual([]);
  });

  it("need a token that may change settings and read all content", async () => {
    const { t, owner, projectId, environmentId } = await setup();
    const { roleId } = await limitedManager(t, owner, projectId);
    const listen = async (
      permissions: string[],
      role?: Id<"roles">,
      stages = ["DRAFT", "PUBLISHED"],
    ) => {
      const { token } = await owner.mutation(api.apiTokens.create, {
        environmentId,
        name: "ci",
        permissions,
        stages,
        ...(role ? { roleId: role } : {}),
      });
      const response = await t.fetch("/management/v1/webhooks/listen", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ forward: "http://localhost:3001/api/webhook" }),
      });
      return { status: response.status, body: await response.json() };
    };
    for (const permission of ["content:read", "settings:write"]) {
      expect(await listen([permission])).toMatchObject({
        status: 403,
        body: { error: { message: expect.stringContaining("settings:write and content:read") } },
      });
    }
    const both = ["content:read", "settings:write"];
    expect(await listen(both, roleId)).toMatchObject({
      status: 403,
      body: { error: { message: expect.stringContaining("role limited to some content") } },
    });
    expect(await listen(both, undefined, ["PUBLISHED"])).toMatchObject({
      status: 403,
      body: { error: { message: expect.stringContaining("reads every stage") } },
    });
    expect((await listen(both)).status).toBe(200);
  });

  it("end when the token may no longer read all content", async () => {
    const { t, owner, environmentId, token, tokenId } = await setup();
    const { webhookId } = await startSession(t, token);
    await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title: "Hello" },
    });
    const pending = () => t.query(api.webhookListeners.pending, { token, webhookId });
    expect((await pending())?.deliveries).toHaveLength(1);
    await t.run((ctx) => ctx.db.patch(tokenId, { permissions: ["settings:write"] }));
    expect(await pending()).toBeNull();
  });
});
