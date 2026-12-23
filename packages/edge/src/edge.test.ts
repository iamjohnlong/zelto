import { describe, expect, it } from "vitest";
import { cacheKey, type EdgeCache, type Env, handle, PURGE_PATH } from "./edge";

const ORIGIN = "https://origin.test";
const SITE = "https://cdn.test";
const SECRET = "purge-secret";

/** The Cache API in memory, keyed by URL. */
class MemoryCache implements EdgeCache {
  readonly entries = new Map<string, { body: ArrayBuffer; init: ResponseInit }>();
  async match(request: Request) {
    const entry = this.entries.get(request.url);
    return entry && new Response(entry.body.slice(0), entry.init);
  }
  async put(request: Request, response: Response) {
    const headers = new Headers(response.headers);
    this.entries.set(request.url, {
      body: await response.arrayBuffer(),
      init: { status: response.status, headers },
    });
  }
}

/** KV in memory: the get/put the Worker uses. */
function memoryKv() {
  const values = new Map<string, string>();
  const kv = {
    values,
    async get(keys: string[]) {
      return new Map(keys.map((key) => [key, values.get(key) ?? null]));
    },
    async put(key: string, value: string) {
      values.set(key, value);
    },
  };
  return kv;
}

type OriginReply = Response | Error | ((request: Request) => Response);

function setup(options: { kv?: boolean; proxySecret?: string } = {}) {
  const cache = new MemoryCache();
  const kv = memoryKv();
  let now = Date.UTC(2026, 11, 8, 12);
  const requests: Request[] = [];
  let reply: OriginReply = new Response("{}");
  const pending: Promise<unknown>[] = [];
  // The test doubles cover only what the Worker calls on KV and the execution context.
  const env = {
    ORIGIN_URL: ORIGIN,
    PURGE_SECRET: SECRET,
    ...(options.proxySecret ? { PROXY_SECRET: options.proxySecret } : {}),
    ...(options.kv === false ? {} : { PURGE_TAGS: kv as unknown as KVNamespace }),
  } satisfies Env;
  const ctx = {
    waitUntil: (promise: Promise<unknown>) => pending.push(promise),
  } as unknown as ExecutionContext;
  const deps = {
    cache,
    now: () => now,
    fetch: async (request: Request) => {
      requests.push(request);
      if (reply instanceof Error) throw reply;
      return typeof reply === "function" ? reply(request) : reply.clone();
    },
  };
  const get = async (path: string, headers: Record<string, string> = {}) => {
    const response = await handle(new Request(`${SITE}${path}`, { headers }), env, ctx, deps);
    await Promise.all(pending.splice(0));
    return response;
  };
  const purge = (tags: string[], secret = SECRET) =>
    handle(
      new Request(`${SITE}${PURGE_PATH}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${secret}` },
        body: JSON.stringify({ tags }),
      }),
      env,
      ctx,
      deps,
    );
  return {
    cache,
    kv,
    requests,
    get,
    purge,
    origin: (next: OriginReply) => {
      reply = next;
    },
    advance: (seconds: number) => {
      now += seconds * 1000;
    },
  };
}

const publicRead = (body: string, tags = "p:1,e:1,m:post,entry:a", etag = `"${body}"`) =>
  new Response(body, {
    headers: {
      "Cache-Control":
        "public, max-age=0, s-maxage=60, stale-while-revalidate=30, stale-if-error=86400",
      "Cache-Tag": tags,
      ETag: etag,
      "Content-Type": "application/json",
    },
  });

describe("edge cache", () => {
  it("tells the origin the client's address only with the proxy secret", async () => {
    const spoofed = {
      "CF-Connecting-IP": "203.0.113.5",
      "X-Zelto-Client-IP": "10.0.0.1",
      "X-Zelto-Proxy-Secret": "guess",
    };
    const plain = setup();
    await plain.get("/graphql?query=1", spoofed);
    expect(plain.requests[0]?.headers.get("X-Zelto-Client-IP")).toBeNull();
    expect(plain.requests[0]?.headers.get("X-Zelto-Proxy-Secret")).toBeNull();
    const vouching = setup({ proxySecret: "s3cret" });
    await vouching.get("/graphql?query=1", spoofed);
    expect(vouching.requests[0]?.headers.get("X-Zelto-Client-IP")).toBe("203.0.113.5");
    expect(vouching.requests[0]?.headers.get("X-Zelto-Proxy-Secret")).toBe("s3cret");
  });

  it("serves a fresh copy from the cache, then a stale one while it refreshes", async () => {
    const edge = setup();
    edge.origin(publicRead("v1"));
    const first = await edge.get("/graphql?query=a");
    expect(first.headers.get("X-Zelto-Cache")).toBe("MISS");
    expect(await first.text()).toBe("v1");
    expect(edge.requests[0]?.url).toBe(`${ORIGIN}/graphql?query=a`);

    edge.advance(10);
    const hit = await edge.get("/graphql?query=a");
    expect(hit.headers.get("X-Zelto-Cache")).toBe("HIT");
    expect(hit.headers.get("Age")).toBe("10");
    expect(hit.headers.get("Cache-Control")).toContain("s-maxage=60");
    expect(hit.headers.get("X-Zelto-Policy")).toBeNull();
    expect(await hit.text()).toBe("v1");
    expect(edge.requests).toHaveLength(1);

    const conditional = await edge.get("/graphql?query=a", { "If-None-Match": '"v1"' });
    expect(conditional.status).toBe(304);

    // Past s-maxage, inside stale-while-revalidate: the old copy now, a new one stored.
    edge.advance(60);
    edge.origin(publicRead("v2"));
    const stale = await edge.get("/graphql?query=a");
    expect(stale.headers.get("X-Zelto-Cache")).toBe("STALE");
    expect(await stale.text()).toBe("v1");
    expect(edge.requests).toHaveLength(2);
    const renewed = await edge.get("/graphql?query=a");
    expect(renewed.headers.get("X-Zelto-Cache")).toBe("HIT");
    expect(await renewed.text()).toBe("v2");
  });

  it("revalidates with the stored ETag and keeps the body on 304", async () => {
    const edge = setup();
    edge.origin(publicRead("v1"));
    await edge.get("/rest/v1/posts");
    edge.advance(120);
    edge.origin((request) => {
      expect(request.headers.get("If-None-Match")).toBe('"v1"');
      const fresh = publicRead("");
      return new Response(null, { status: 304, headers: fresh.headers });
    });
    const expired = await edge.get("/rest/v1/posts");
    expect(expired.headers.get("X-Zelto-Cache")).toBe("EXPIRED");
    expect(await expired.text()).toBe("v1");
    const hit = await edge.get("/rest/v1/posts");
    expect(hit.headers.get("X-Zelto-Cache")).toBe("HIT");
  });

  it("serves stale copies when the origin fails, up to stale-if-error", async () => {
    const edge = setup();
    edge.origin(publicRead("v1"));
    await edge.get("/graphql?query=a");
    edge.advance(3600);

    edge.origin(new Response("down", { status: 503 }));
    const onError = await edge.get("/graphql?query=a");
    expect(onError.headers.get("X-Zelto-Cache")).toBe("STALE-IF-ERROR");
    expect(await onError.text()).toBe("v1");

    edge.origin(new Error("The operation timed out"));
    const onTimeout = await edge.get("/graphql?query=a");
    expect(onTimeout.status).toBe(200);
    expect(onTimeout.headers.get("X-Zelto-Cache")).toBe("STALE-IF-ERROR");

    edge.advance(86_400);
    edge.origin(new Response("down", { status: 503 }));
    const tooOld = await edge.get("/graphql?query=a");
    expect(tooOld.status).toBe(503);
  });

  it("purges by surrogate key across the cache, with the shared secret", async () => {
    const edge = setup();
    edge.origin(publicRead("list", "p:1,e:1,m:post,entry:a,entry:b"));
    await edge.get("/graphql?query=list");
    edge.origin(publicRead("other", "p:1,e:1,entry:c"));
    await edge.get("/graphql?query=other");

    expect((await edge.purge(["entry:b"], "wrong")).status).toBe(401);
    edge.advance(1);
    const purged = await edge.purge(["entry:b"]);
    expect(purged.status).toBe(200);
    expect(edge.kv.values.has("purge:entry:b")).toBe(true);

    edge.advance(1);
    edge.origin(publicRead("list v2", "p:1,e:1,m:post,entry:a,entry:b"));
    const list = await edge.get("/graphql?query=list");
    expect(list.headers.get("X-Zelto-Cache")).toBe("PURGED");
    expect(await list.text()).toBe("list v2");
    const other = await edge.get("/graphql?query=other");
    expect(other.headers.get("X-Zelto-Cache")).toBe("HIT");

    // Still a stale-if-error copy: a purged response beats an error page.
    edge.advance(1);
    await edge.purge(["e:1"]);
    edge.advance(1);
    edge.origin(new Response("down", { status: 502 }));
    expect((await edge.get("/graphql?query=other")).headers.get("X-Zelto-Cache")).toBe(
      "STALE-IF-ERROR",
    );
  });

  it("needs KV to purge", async () => {
    const edge = setup({ kv: false });
    expect((await edge.purge(["e:1"])).status).toBe(501);
  });

  it("keeps token reads out unless the origin allows them, keyed by token", async () => {
    const edge = setup();
    const token = { Authorization: "Bearer one" };
    edge.origin(publicRead("public"));
    const bypass = await edge.get("/graphql?query=a", token);
    expect(bypass.headers.get("X-Zelto-Cache")).toBe("BYPASS");
    expect(edge.cache.entries.size).toBe(0);

    edge.origin(
      new Response("mine", {
        headers: {
          "Cache-Control": "private, max-age=0",
          "Zelto-Edge-Cache": "s-maxage=60, stale-while-revalidate=0, stale-if-error=60",
          "Cache-Tag": "t:one,entry:a",
        },
      }),
    );
    await edge.get("/graphql?query=a", token);
    const again = await edge.get("/graphql?query=a", token);
    expect(again.headers.get("X-Zelto-Cache")).toBe("HIT");
    expect(again.headers.get("Zelto-Edge-Cache")).toBeNull();
    expect(again.headers.get("Cache-Control")).toBe("private, max-age=0");
    const otherToken = await edge.get("/graphql?query=a", { Authorization: "Bearer two" });
    expect(otherToken.headers.get("X-Zelto-Cache")).toBe("MISS");
    const anonymous = await edge.get("/graphql?query=a");
    expect(anonymous.headers.get("X-Zelto-Cache")).not.toBe("HIT");
  });

  it("sets the cache key parameter itself, whatever the caller sends under its name", async () => {
    const edge = setup();
    const german = { "Zelto-Locales": "de" };
    const key = await cacheKey(
      new Request(`${SITE}/rest/v1/posts?project=demo`, { headers: german }),
    );
    const { search } = new URL(key.url);
    expect(search).toMatch(/^\?project=demo&__zelto_key=[0-9a-f]{32}$/);

    edge.origin(publicRead("english"));
    for (const sent of [search, search.replace("__zelto_key", "__zelto%5Fkey")]) {
      await edge.get(`/rest/v1/posts${sent}`);
      expect(edge.requests.at(-1)?.url).toBe(`${ORIGIN}/rest/v1/posts?project=demo`);
    }
    expect([...edge.cache.entries.keys()]).toEqual([`${SITE}/rest/v1/posts?project=demo`]);

    edge.origin(publicRead("deutsch"));
    const read = await edge.get("/rest/v1/posts?project=demo", german);
    expect(read.headers.get("X-Zelto-Cache")).toBe("MISS");
    expect(await read.text()).toBe("deutsch");
    // The Worker's own key still finds its copy again.
    const again = await edge.get("/rest/v1/posts?project=demo", german);
    expect(again.headers.get("X-Zelto-Cache")).toBe("HIT");
  });

  it("drops the cache key parameter from writes too", async () => {
    let forwarded: Request | undefined;
    await handle(
      new Request(`${SITE}/graphql?__zelto_key=x&project=demo`, { method: "POST", body: "{}" }),
      { ORIGIN_URL: ORIGIN },
      { waitUntil: () => undefined } as unknown as ExecutionContext,
      {
        cache: new MemoryCache(),
        fetch: async (request) => {
          forwarded = request;
          return new Response("posted");
        },
        now: () => 0,
      },
    );
    expect(forwarded?.url).toBe(`${ORIGIN}/graphql?project=demo`);
    expect(await forwarded?.text()).toBe("{}");
  });

  it("forwards every other query string unchanged", async () => {
    const edge = setup();
    const search = "?q=a+b%20c&empty&x=%7e&&filter[a]=1&__zelto_keys=2";
    await edge.get(`/rest/v1/posts${search}`);
    await edge.get(`/rest/v1/posts${search}&__zelto_key=1`);
    expect(edge.requests.map((request) => request.url)).toEqual([
      `${ORIGIN}/rest/v1/posts${search}`,
      `${ORIGIN}/rest/v1/posts${search}`,
    ]);
  });

  it("sends every request to the origin's host, whatever its path looks like", async () => {
    const paths = [
      ["/rest/v1/posts?project=demo", "/rest/v1/posts?project=demo"],
      ["//other.example/x?a=1", "//other.example/x?a=1"],
      ["/\\other.example/x", "//other.example/x"],
      ["/.//other.example/x", "//other.example/x"],
      ["///other.example/x", "///other.example/x"],
      ["/%2F%2Fother.example/x", "/%2F%2Fother.example/x"],
      ["//user@other.example:8443/x", "//user@other.example:8443/x"],
      [`/${PURGE_PATH}`, `/${PURGE_PATH}`],
    ] as const;
    // Only the origin's host counts, not a path in its setting.
    for (const origin of [ORIGIN, `${ORIGIN}/`, `${ORIGIN}/ignored?too`]) {
      for (const method of ["GET", "POST"]) {
        for (const [sent, forwarded] of paths) {
          const asked: Request[] = [];
          await handle(
            new Request(`${SITE}${sent}`, {
              method,
              headers: { "CF-Connecting-IP": "203.0.113.5" },
              ...(method === "POST" ? { body: "{}" } : {}),
            }),
            { ORIGIN_URL: origin, PROXY_SECRET: "s3cret", PURGE_SECRET: SECRET },
            { waitUntil: () => undefined } as unknown as ExecutionContext,
            {
              cache: new MemoryCache(),
              fetch: async (request) => {
                asked.push(request);
                return new Response("{}");
              },
              now: () => 0,
            },
          );
          expect(asked.map(({ url }) => url)).toEqual([`${ORIGIN}${forwarded}`]);
          expect(asked[0]?.headers.get("X-Zelto-Proxy-Secret")).toBe("s3cret");
        }
      }
    }
    // The purge path itself is answered here and never forwarded.
    const edge = setup();
    expect((await edge.purge(["e:1"])).status).toBe(200);
    expect((await edge.get(PURGE_PATH)).status).toBe(405);
    expect(edge.requests).toEqual([]);
  });

  it("keeps a renewed token read only while the origin still allows it", async () => {
    const token = { Authorization: "Bearer one" };
    const allowed = {
      "Cache-Control": "private, max-age=0",
      "Zelto-Edge-Cache": "s-maxage=60, stale-while-revalidate=0, stale-if-error=60",
      ETag: '"v1"',
    };
    const { "Zelto-Edge-Cache": _allowed, ...withdrawn } = allowed;
    const edge = setup();
    edge.origin(new Response("mine", { headers: allowed }));
    await edge.get("/graphql?query=a", token);

    edge.advance(61);
    edge.origin(new Response(null, { status: 304, headers: allowed }));
    expect((await edge.get("/graphql?query=a", token)).headers.get("X-Zelto-Cache")).toBe(
      "EXPIRED",
    );
    const hit = await edge.get("/graphql?query=a", token);
    expect(hit.headers.get("X-Zelto-Cache")).toBe("HIT");
    expect(await hit.text()).toBe("mine");
    expect(edge.requests).toHaveLength(2);

    edge.advance(61);
    edge.origin(
      new Response(null, {
        status: 304,
        headers: { ...withdrawn, "Cache-Control": "private, no-store" },
      }),
    );
    for (const asked of [3, 4]) {
      const read = await edge.get("/graphql?query=a", token);
      expect(await read.text()).toBe("mine");
      expect(read.headers.get("X-Zelto-Cache")).not.toBe("HIT");
      expect(read.headers.get("Cache-Control")).toBe("private, no-store");
      expect(read.headers.get("X-Zelto-Policy")).toBeNull();
      expect(edge.requests).toHaveLength(asked);
    }
  });

  it("keeps a public copy's own lifetime when a 304 leaves out Cache-Control", async () => {
    const edge = setup();
    edge.origin(publicRead("v1"));
    await edge.get("/graphql?query=a");
    edge.advance(120);
    edge.origin(new Response(null, { status: 304, headers: { ETag: '"v1"' } }));
    await edge.get("/graphql?query=a");
    expect((await edge.get("/graphql?query=a")).headers.get("X-Zelto-Cache")).toBe("HIT");
    edge.advance(61);
    const stale = await edge.get("/graphql?query=a");
    expect(stale.headers.get("X-Zelto-Cache")).toBe("STALE");
    expect(stale.headers.get("Cache-Control")).toContain("s-maxage=60");
  });

  it("never stores private, no-store or errored responses, and passes writes through", async () => {
    const edge = setup();
    edge.origin(new Response("draft", { headers: { "Cache-Control": "private, no-store" } }));
    await edge.get("/graphql?query=draft");
    edge.origin(new Response("bad", { status: 500, headers: publicRead("x").headers }));
    await edge.get("/graphql?query=bad");
    expect(edge.cache.entries.size).toBe(0);

    edge.origin(new Response("{}", { status: 200 }));
    const post = await handle(
      new Request(`${SITE}/graphql`, { method: "POST", body: "{}" }),
      { ORIGIN_URL: ORIGIN },
      { waitUntil: () => undefined } as unknown as ExecutionContext,
      { cache: edge.cache, fetch: async () => new Response("posted"), now: () => 0 },
    );
    expect(await post.text()).toBe("posted");
  });
});
