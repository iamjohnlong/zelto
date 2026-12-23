import { verifyWebhook } from "@zelto/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  changeSchema,
  errorCode,
  newBackend,
  postModel,
  setupProject,
  signUp,
} from "../test/setup";
import { api } from "./_generated/api";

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

/** Answers webhook requests with `status` and keeps what arrived. */
function receiver(status: (count: number) => number) {
  const received: Received[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      received.push({ url, headers: new Headers(init.headers), body: String(init.body) });
      return new Response("thanks", { status: status(received.length) });
    }),
  );
  return received;
}

async function setup() {
  vi.useFakeTimers();
  const t = newBackend();
  const project = await setupProject(t);
  const { owner, environmentId } = project;
  await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
  const addWebhook = (
    overrides: Partial<{
      events: string[];
      modelIds: string[];
      stages: string[];
      url: string;
      headers: { name: string; value: string }[];
    }> = {},
  ) =>
    owner.mutation(api.webhooks.create, {
      environmentId,
      name: "Site rebuild",
      url: "https://hooks.example.com/zelto",
      enabled: true,
      events: ["entry.publish"],
      modelIds: [],
      stages: [],
      includePayload: true,
      ...overrides,
    });
  const run = () => t.finishAllScheduledFunctions(vi.runAllTimers);
  return { t, ...project, addWebhook, run };
}

describe("webhooks", () => {
  it("send signed events that match their filters, with the entry's data", async () => {
    const { owner, environmentId, addWebhook, run } = await setup();
    const received = receiver(() => 200);
    const webhookId = await addWebhook();

    const entryId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title: "Hello" },
    });
    await run();
    expect(received).toHaveLength(0);

    await owner.mutation(api.entries.publish, { entryId });
    await run();
    expect(received).toHaveLength(1);
    const [request] = received;
    const [webhook] = await owner.query(api.webhooks.list, { environmentId });
    const secret = webhook?.secret ?? "";
    expect(
      await verifyWebhook({
        secret,
        signature: request?.headers.get("Zelto-Signature"),
        body: request?.body ?? "",
      }),
    ).toBe(true);
    expect(request?.headers.get("Zelto-Event")).toBe("entry.publish");
    expect(JSON.parse(request?.body ?? "{}")).toMatchObject({
      type: "entry.publish",
      environment: "main",
      entry: { id: entryId, model: "Post", stage: "PUBLISHED", locales: ["en"] },
      data: { title: "Hello", slug: "hello" },
    });

    const page = await owner.query(api.webhooks.deliveries, {
      webhookId,
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(page.page).toMatchObject([
      { event: "entry.publish", status: "succeeded", attempts: 1, responseStatus: 200 },
    ]);
  });

  it("keep their header values on the same origin, and ask for them again on another", async () => {
    vi.stubEnv("ZELTO_ENCRYPTION_KEY", "test-encryption-key-0123456789abcdef");
    const { owner, addWebhook, run } = await setup();
    const received = receiver(() => 200);
    const settings = {
      name: "Build",
      enabled: true,
      events: ["entry.publish"],
      modelIds: [],
      stages: [],
      includePayload: false,
    };
    const webhookId = await addWebhook({
      url: "https://receiver.example.com/a",
      headers: [{ name: "Authorization", value: "Bearer one" }],
    });
    const update = (url: string, headers?: { name: string; value?: string }[]) =>
      owner.mutation(api.webhooks.update, {
        webhookId,
        ...settings,
        url,
        ...(headers ? { headers } : {}),
      });
    const sent = async () => {
      await owner.mutation(api.webhooks.sendTest, { webhookId });
      await run();
      return received.at(-1)?.headers.get("Authorization");
    };

    await update("https://receiver.example.com/b", [{ name: "Authorization" }]);
    expect(await sent()).toBe("Bearer one");

    for (const url of [
      "https://other.example.com/b",
      "http://receiver.example.com/b",
      "https://receiver.example.com:8443/b",
    ]) {
      await expect(update(url, [{ name: "Authorization" }])).rejects.toMatchObject({
        data: { code: "VALIDATION_FAILED", details: { field: "headers" } },
      });
      // Leaving the headers out keeps them too.
      expect(await errorCode(update(url))).toBe("VALIDATION_FAILED");
    }
    expect(await sent()).toBe("Bearer one");

    await update("https://other.example.com/b", [{ name: "Authorization", value: "Bearer two" }]);
    expect(await sent()).toBe("Bearer two");
    // Without the header there's nothing to give again.
    await update("https://third.example.com/b", []);
    expect(await sent()).toBeNull();
  });

  it("skip stages they don't watch, and refuse unknown models and stages", async () => {
    const { owner, environmentId, addWebhook, run } = await setup();
    const received = receiver(() => 200);
    expect(await errorCode(addWebhook({ modelIds: ["mdl_missing"] }))).toBe("VALIDATION_FAILED");
    expect(await errorCode(addWebhook({ stages: ["NOPE"] }))).toBe("VALIDATION_FAILED");
    // Literal private addresses and local names are refused on save, unless allowed.
    for (const url of [
      "http://127.0.0.1:3001/hook",
      "http://localhost/hook",
      "http://[::1]/hook",
      // Spellings of the same addresses and names.
      "http://[::ffff:127.0.0.1]/hook",
      "http://[::ffff:a9fe:a9fe]/hook",
      "http://2130706433/hook",
      "http://0177.0.0.1/hook",
      "http://0x7f.1/hook",
      "http://127.0.0.1./hook",
      "http://localhost./hook",
      "http://metadata.google.internal./hook",
    ]) {
      expect(await errorCode(addWebhook({ url }))).toBe("VALIDATION_FAILED");
    }
    vi.stubEnv("ZELTO_REMOTE_ALLOW_PRIVATE", "1");
    await addWebhook({ url: "http://10.0.0.5/hook", events: ["entry.delete"] });
    vi.unstubAllEnvs();
    await addWebhook({ events: ["entry.create", "entry.publish"], stages: ["PUBLISHED"] });
    const entryId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title: "Hello" },
    });
    await owner.mutation(api.entries.publish, { entryId });
    await run();
    expect(received.map((request) => JSON.parse(request.body).type)).toEqual(["entry.publish"]);
  });

  it("retry failures with backoff, then give up; redelivery sends the same body again", async () => {
    const { owner, environmentId, addWebhook, run } = await setup();
    const received = receiver(() => 500);
    const webhookId = await addWebhook();
    const entryId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title: "Hello" },
    });
    await owner.mutation(api.entries.publish, { entryId });
    await run();
    expect(received).toHaveLength(6);
    const [delivery] = (
      await owner.query(api.webhooks.deliveries, {
        webhookId,
        paginationOpts: { numItems: 10, cursor: null },
      })
    ).page;
    expect(delivery).toMatchObject({
      status: "failed",
      attempts: 6,
      responseStatus: 500,
      responseText: "thanks",
    });

    vi.unstubAllGlobals();
    const retried = receiver(() => 202);
    if (!delivery) throw new Error("no delivery");
    await owner.mutation(api.webhooks.redeliver, { deliveryId: delivery._id });
    await run();
    expect(retried.map((request) => request.body)).toEqual([delivery.body]);
  });

  it("can only be managed by members who manage settings", async () => {
    const { t, projectId, environmentId } = await setup();
    const editor = await signUp(t, "editor");
    await editor.mutation(api.instance.ensureMember, {});
    await t.run(async (ctx) => {
      const role = await ctx.db
        .query("roles")
        .withIndex("by_project_key", (q) => q.eq("projectId", projectId).eq("key", "editor"))
        .unique();
      if (role)
        await ctx.db.insert("projectMembers", {
          projectId,
          userId: editor.userId,
          roleId: role._id,
        });
    });
    expect(
      await errorCode(
        editor.mutation(api.webhooks.create, {
          environmentId,
          name: "x",
          url: "https://x.dev",
          enabled: true,
          events: ["entry.publish"],
          modelIds: [],
          stages: [],
          includePayload: false,
        }),
      ),
    ).toBe("FORBIDDEN");
  });
});
