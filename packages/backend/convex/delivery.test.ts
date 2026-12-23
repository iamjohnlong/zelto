import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type Backend,
  changeSchema,
  errorCode,
  newBackend,
  postModel,
  setupProject,
} from "../test/setup";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { DeliveryTrace, MAX_PURGE_ATTEMPTS, planCache } from "./lib/delivery";
import { loadSnapshot } from "./lib/snapshot";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

const POSTS = "{ posts { id title } }";

async function setup() {
  vi.useFakeTimers();
  vi.stubEnv("ZELTO_ENCRYPTION_KEY", "test-encryption-key-0123456789abcdef");
  const t = newBackend();
  const project = await setupProject(t);
  const { owner, environmentId } = project;
  await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
  await owner.mutation(api.publicAccess.update, {
    environmentId,
    models: [{ modelId: postModel.id, stages: ["PUBLISHED"] }],
  });
  const publish = async (title: string, slug: string) => {
    const entryId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title, slug },
    });
    await owner.mutation(api.entries.publish, { entryId });
    return entryId;
  };
  const token = async (permissions: string[], stages = ["PUBLISHED"]) =>
    (await owner.mutation(api.apiTokens.create, { environmentId, name: "t", permissions, stages }))
      .token;
  const settings = (overrides: Partial<Parameters<typeof updateArgs>[0]> = {}) =>
    owner.mutation(api.delivery.update, updateArgs({ environmentId, ...overrides }));
  const run = () => t.finishAllScheduledFunctions(vi.runAllTimers);
  return { t, ...project, publish, token, settings, run };
}

function updateArgs(args: {
  environmentId: Id<"environments">;
  enabled?: boolean;
  sMaxAge?: number;
  staleWhileRevalidate?: number;
  cacheTokenReads?: boolean;
  edgePurgeUrl?: string | null;
  edgePurgeSecret?: string | null;
}) {
  return {
    enabled: true,
    sMaxAge: 120,
    staleWhileRevalidate: 600,
    staleIfError: 86_400,
    cacheTokenReads: false,
    edgePurgeUrl: null,
    cloudflareZoneId: null,
    ...args,
  };
}

const graphqlGet = (t: Backend, query: string, headers: Record<string, string> = {}) =>
  t.fetch(`/graphql?project=demo&query=${encodeURIComponent(query)}`, { headers });

const keys = (response: Response) => (response.headers.get("Surrogate-Key") ?? "").split(" ");

/** Answers purge requests with `status` and keeps what arrived. */
function edge(status: (count: number) => number) {
  const received: { url: string; headers: Headers; tags: string[] }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      received.push({
        url,
        headers: new Headers(init.headers),
        tags: JSON.parse(String(init.body)).tags,
      });
      return new Response("{}", { status: status(received.length) });
    }),
  );
  return received;
}

describe("Content API cache headers", () => {
  it("lets shared caches keep public reads, tagged by entry and, for lists, model", async () => {
    const { t, publish, projectId, environmentId, settings } = await setup();
    await settings();
    const entryId = await publish("Hello", "hello");

    const list = await graphqlGet(t, POSTS);
    expect(list.status).toBe(200);
    expect(list.headers.get("Cache-Control")).toBe(
      "public, max-age=0, s-maxage=120, stale-while-revalidate=600, stale-if-error=86400",
    );
    expect(keys(list)).toEqual(
      expect.arrayContaining([
        `p:${projectId}`,
        `e:${environmentId}`,
        "m:mdl_post",
        `entry:${entryId}`,
      ]),
    );
    expect(list.headers.get("Cache-Tag")).toContain(`entry:${entryId}`);

    // CDN-03: one entry carries its own key, not its model's.
    const single = await graphqlGet(t, `{ post(where: { id: "${entryId}" }) { title } }`);
    expect(keys(single)).toContain(`entry:${entryId}`);
    expect(keys(single)).not.toContain("m:mdl_post");
    // Found nothing: publishing a match must refresh it.
    const missing = await graphqlGet(t, `{ post(where: { slug: "nope" }) { title } }`);
    expect(keys(missing)).toContain("m:mdl_post");

    const restOne = await t.fetch(`/rest/v1/posts/${entryId}?project=demo`);
    expect(restOne.headers.get("Cache-Control")).toContain("public");
    expect(keys(restOne)).toContain(`entry:${entryId}`);
    expect(keys(restOne)).not.toContain("m:mdl_post");
    const restList = await t.fetch("/rest/v1/posts?project=demo");
    expect(keys(restList)).toEqual(expect.arrayContaining(["m:mdl_post", `entry:${entryId}`]));
  });

  it("answers a matching If-None-Match with 304", async () => {
    const { t, publish } = await setup();
    await publish("Hello", "hello");
    const first = await graphqlGet(t, POSTS);
    const etag = first.headers.get("ETag");
    expect(etag).toMatch(/^"[\w-]{43}"$/);
    const again = await graphqlGet(t, POSTS, { "If-None-Match": `W/${etag}, "other"` });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe("");
    expect(again.headers.get("ETag")).toBe(etag);
    const changed = await graphqlGet(t, POSTS, { "If-None-Match": '"stale"' });
    expect(changed.status).toBe(200);
  });

  it("never stores draft, release, annotated, feed, error or mutation responses", async () => {
    const { t, publish, token } = await setup();
    await publish("Hello", "hello");
    const reader = await token(["content:read", "content:create"], ["DRAFT", "PUBLISHED"]);
    const auth = { Authorization: `Bearer ${reader}` };
    const noStore = "private, no-store";

    const draft = await graphqlGet(t, "{ posts(stage: DRAFT) { id } }", auth);
    expect(draft.headers.get("Cache-Control")).toBe(noStore);
    const restDraft = await t.fetch("/rest/v1/posts?stage=DRAFT", { headers: auth });
    expect(restDraft.headers.get("Cache-Control")).toBe(noStore);
    const stega = await graphqlGet(t, POSTS, { "X-Zelto-Stega": "1" });
    expect(stega.headers.get("Cache-Control")).toBe(noStore);
    const feed = await graphqlGet(t, "{ changes { cursor } }", auth);
    expect(feed.headers.get("Cache-Control")).toBe(noStore);
    const broken = await graphqlGet(t, "{ posts { nope } }");
    expect(broken.headers.get("Cache-Control")).toBe(noStore);
    const post = await t.fetch("/graphql?project=demo", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: POSTS }),
    });
    expect(post.headers.get("Cache-Control")).toBe(noStore);
    const mutation = await t.fetch("/graphql", {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ query: 'mutation { createPost(data: { title: "x" }) { id } }' }),
    });
    expect(mutation.headers.get("Cache-Control")).toBe(noStore);
  });

  it("keeps token reads private unless the environment opts in, for read-only tokens", async () => {
    const { t, publish, token, settings } = await setup();
    await publish("Hello", "hello");
    const reader = await token(["content:read"]);
    const writer = await token(["content:read", "content:update"]);
    const read = (secret: string) => graphqlGet(t, POSTS, { Authorization: `Bearer ${secret}` });

    const before = await read(reader);
    expect(before.headers.get("Cache-Control")).toBe("private, max-age=0");
    expect(before.headers.get("Zelto-Edge-Cache")).toBeNull();
    expect(before.headers.get("ETag")).not.toBeNull();
    // Private, but it lists its keys for the reader's own cache (never the token's key, and
    // not as `Cache-Tag`, which is for CDNs).
    expect(keys(before).some((key) => key.startsWith("m:"))).toBe(true);
    expect(keys(before).some((key) => key.startsWith("t:"))).toBe(false);
    expect(before.headers.get("Cache-Tag")).toBeNull();

    await settings({ cacheTokenReads: true });
    const opted = await read(reader);
    expect(opted.headers.get("Cache-Control")).toBe("private, max-age=0");
    expect(opted.headers.get("Zelto-Edge-Cache")).toBe(
      "s-maxage=120, stale-while-revalidate=600, stale-if-error=86400",
    );
    expect(keys(opted).some((key) => key.startsWith("t:"))).toBe(true);
    const writes = await read(writer);
    expect(writes.headers.get("Zelto-Edge-Cache")).toBeNull();

    await settings({ enabled: false });
    const off = await graphqlGet(t, POSTS);
    expect(off.headers.get("Cache-Control")).toBe("private, max-age=0");
  });

  it("keeps responses with signed asset URLs out of shared caches", async () => {
    const { t, environmentId } = await setup();
    const cache = await t.run(async (ctx) => {
      const environment = await ctx.db.get(environmentId);
      if (!environment) throw new Error("no environment");
      const trace = new DeliveryTrace();
      trace.read("PUBLISHED", false);
      const args = {
        environment,
        snapshot: await loadSnapshot(ctx, environmentId),
        trace,
        views: new Map(),
        token: null,
        status: 200,
      };
      return [
        await planCache(ctx, { ...args, body: '{"url":"https://x.test/assets/a1/f.png"}' }),
        await planCache(ctx, {
          ...args,
          body: '{"url":"https://x.test/assets/signed/a1/f.png?exp=1&sig=2"}',
        }),
      ];
    });
    expect(cache.map((plan) => plan.mode)).toEqual(["public", "private"]);
  });
});

describe("CDN purges", () => {
  it("purge an entry and its model's lists on publish, not on draft edits", async () => {
    const { owner, publish, settings, run, environmentId } = await setup();
    const received = edge(() => 200);
    await settings({
      edgePurgeUrl: "https://cdn.example.com/__zelto/purge",
      edgePurgeSecret: "s3cret",
    });
    const entryId = await publish("Hello", "hello");
    await run();
    expect(received).toHaveLength(1);
    expect(received[0]?.url).toBe("https://cdn.example.com/__zelto/purge");
    expect(received[0]?.headers.get("Authorization")).toBe("Bearer s3cret");
    expect(received[0]?.tags.sort()).toEqual([`entry:${entryId}`, "m:mdl_post"].sort());

    await owner.mutation(api.entries.update, { entryId, locale: "en", data: { body: "draft" } });
    await run();
    expect(received).toHaveLength(1);

    await owner.mutation(api.entries.unpublish, { entryId });
    await run();
    expect(received).toHaveLength(2);

    await changeSchema(owner, environmentId, [
      { op: "updateModel", modelId: postModel.id, patch: { displayName: "Article" } },
    ]);
    await run();
    expect(received[2]?.tags).toEqual([`e:${environmentId}`]);

    const purges = await owner.query(api.delivery.purges, { environmentId });
    expect(purges.map((purge) => purge.status)).toEqual(["done", "done", "done"]);
    expect(purges[2]?.reasons).toEqual(["entry.publish"]);
  });

  it("keep their secret on the same origin, and ask for it again on another", async () => {
    const { owner, settings, run, environmentId } = await setup();
    const received = edge(() => 200);
    const url = "https://cdn.example.com/__zelto/purge";
    await settings({ edgePurgeUrl: url, edgePurgeSecret: "s3cret" });
    await settings({ edgePurgeUrl: "https://cdn.example.com/purge" });
    const purge = async () => {
      await owner.mutation(api.delivery.purgeNow, { environmentId, kind: "test" });
      await run();
      return received.at(-1)?.headers.get("Authorization");
    };
    expect(await purge()).toBe("Bearer s3cret");

    await expect(
      settings({ edgePurgeUrl: "https://other.example.com/purge" }),
    ).rejects.toMatchObject({
      data: { code: "VALIDATION_FAILED", details: { field: "edgePurgeSecret" } },
    });
    // Not in two steps either: without its URL, the secret has no address it was saved for.
    await settings({ edgePurgeUrl: null });
    expect(await errorCode(settings({ edgePurgeUrl: "https://other.example.com/purge" }))).toBe(
      "VALIDATION_FAILED",
    );

    await settings({ edgePurgeUrl: "https://other.example.com/purge", edgePurgeSecret: "new" });
    expect(await purge()).toBe("Bearer new");
  });

  it("retry failed purges with growing delays, then give up", async () => {
    const { publish, settings, run, owner, environmentId } = await setup();
    const flaky = edge((count) => (count < 3 ? 503 : 200));
    await settings({
      edgePurgeUrl: "https://cdn.example.com/__zelto/purge",
      edgePurgeSecret: "s",
    });
    await publish("Hello", "hello");
    await run();
    expect(flaky).toHaveLength(3);
    let [purge] = await owner.query(api.delivery.purges, { environmentId });
    expect(purge).toMatchObject({ status: "done", attempts: 3 });

    const down = edge(() => 500);
    await publish("Again", "again");
    await run();
    expect(down).toHaveLength(MAX_PURGE_ATTEMPTS);
    [purge] = await owner.query(api.delivery.purges, { environmentId });
    expect(purge?.status).toBe("failed");
    expect(purge?.lastError).toContain("edge: {}");
  });

  it("sends a test purge only when a target is configured, and checks settings", async () => {
    const { t, owner, settings, run, environmentId } = await setup();
    expect(
      await errorCode(owner.mutation(api.delivery.purgeNow, { environmentId, kind: "test" })),
    ).toBe("VALIDATION_FAILED");
    expect(await errorCode(settings({ sMaxAge: -1 }))).toBe("VALIDATION_FAILED");
    expect(await errorCode(settings({ edgePurgeUrl: "ftp://x" }))).toBe("VALIDATION_FAILED");

    const received = edge(() => 200);
    await settings({
      edgePurgeUrl: "https://cdn.example.com/__zelto/purge",
      edgePurgeSecret: "s",
    });
    const read = await owner.query(api.delivery.get, { environmentId });
    expect(read).toMatchObject({ hasEdgePurgeSecret: true, sMaxAge: 120 });
    expect(JSON.stringify(read)).not.toContain('"s"');
    await owner.mutation(api.delivery.purgeNow, { environmentId, kind: "test" });
    await run();
    expect(received[0]?.tags).toEqual([`test:${environmentId}`]);

    // Back to the defaults without a target: nothing is stored any more.
    await settings({ sMaxAge: 60, staleWhileRevalidate: 300, edgePurgeSecret: null });
    expect(await t.run((ctx) => ctx.db.query("deliverySettings").collect())).toEqual([]);
  });
});
