import type { ModelDef } from "@zelto/core";
import type { FunctionArgs } from "convex/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addMember,
  changeSchema,
  directOutbound,
  errorCode,
  field,
  newBackend,
  postModel,
  setupProject,
} from "../test/setup";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { searchEngine } from "./lib/searchAdapters";
import type { IndexSettings, SearchDocument } from "./lib/searchAdapters/types";
import {
  buildSearchDocument,
  checkIndexPattern,
  defaultSearchFieldIds,
  searchIndexName,
  searchIndexSettings,
  searchUrl,
} from "./lib/searchMapping";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

interface Received {
  method: string;
  url: URL;
  headers: Headers;
  body: string;
}

/** Stubs `fetch` with `answer` and keeps every request. */
function stubFetch(answer: (request: Received) => { status?: number; body: unknown }) {
  const received: Received[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL, init: RequestInit) => {
      const request = {
        method: init.method ?? "GET",
        url: new URL(String(input)),
        headers: new Headers(init.headers),
        body: typeof init.body === "string" ? init.body : "",
      };
      received.push(request);
      const { status = 200, body } = answer(request);
      return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
    }),
  );
  return received;
}

const SETTINGS: IndexSettings = {
  searchable: ["title", "slug", "text"],
  facets: ["model", "stage", "locale", "entryId", "category"],
  sortable: ["updatedAt", "publishedAt"],
  types: {
    entryId: "string",
    model: "string",
    stage: "string",
    locale: "string",
    title: "string",
    slug: "string",
    url: "string",
    text: "string",
    updatedAt: "int",
    publishedAt: "int",
    category: "string",
  },
  language: "ja",
};

const DOCUMENT: SearchDocument = {
  id: "e1_PUBLISHED_ja",
  entryId: "e1",
  model: "Post",
  stage: "PUBLISHED",
  locale: "ja",
  title: "東京",
  slug: "tokyo",
  url: null,
  text: "本文",
  updatedAt: 1_700_000_000,
  publishedAt: null,
  category: "travel",
};

const QUERY = {
  q: "tokio",
  filters: { stage: "PUBLISHED", category: ["travel", "food"] },
  facets: ["category"],
  limit: 10,
  offset: 20,
};

describe("search adapters", () => {
  it("Meilisearch: index tasks, settings with the locale, documents and search", async () => {
    let task = 0;
    const received = stubFetch((request) => {
      if (request.url.pathname.startsWith("/tasks/")) {
        return { body: { status: "succeeded" } };
      }
      if (request.url.pathname.endsWith("/search")) {
        return {
          body: {
            hits: [{ ...DOCUMENT }],
            estimatedTotalHits: 1,
            facetDistribution: { category: { travel: 1 } },
          },
        };
      }
      return { status: 202, body: { taskUid: ++task } };
    });
    const index = searchEngine("meilisearch", {
      url: "https://search.example.com/",
      apiKey: "admin-key",
      outbound: directOutbound,
    }).index("posts_ja");
    await index.configure(SETTINGS);
    await index.upsert([DOCUMENT]);
    await index.delete(["e2_PUBLISHED_ja"]);
    await index.clear();
    const result = await index.search(QUERY);

    const calls = received
      .filter((request) => !request.url.pathname.startsWith("/tasks/"))
      .map((request) => `${request.method} ${request.url.pathname}${request.url.search}`);
    expect(calls).toEqual([
      "POST /indexes",
      "PATCH /indexes/posts_ja/settings",
      "POST /indexes/posts_ja/documents?primaryKey=id",
      "POST /indexes/posts_ja/documents/delete-batch",
      "DELETE /indexes/posts_ja/documents",
      "POST /indexes/posts_ja/search",
    ]);
    expect(received[0]?.headers.get("Authorization")).toBe("Bearer admin-key");
    expect(JSON.parse(received[0]?.body ?? "")).toEqual({ uid: "posts_ja", primaryKey: "id" });
    const settings = received.find((request) => request.url.pathname.endsWith("/settings"));
    expect(JSON.parse(settings?.body ?? "")).toEqual({
      searchableAttributes: ["title", "slug", "text"],
      filterableAttributes: [
        "model",
        "stage",
        "locale",
        "entryId",
        "category",
        "updatedAt",
        "publishedAt",
      ],
      sortableAttributes: ["updatedAt", "publishedAt"],
      localizedAttributes: [{ attributePatterns: ["title", "slug", "text"], locales: ["jpn"] }],
    });
    const search = received.find((request) => request.url.pathname.endsWith("/search"));
    expect(JSON.parse(search?.body ?? "")).toEqual({
      q: "tokio",
      limit: 10,
      offset: 20,
      filter: 'stage = "PUBLISHED" AND category IN ["travel", "food"]',
      facets: ["category"],
    });
    expect(result).toEqual({
      hits: [
        {
          id: "e1_PUBLISHED_ja",
          entryId: "e1",
          model: "Post",
          stage: "PUBLISHED",
          locale: "ja",
          title: "東京",
          slug: "tokyo",
          url: null,
          updatedAt: 1_700_000_000,
          publishedAt: null,
          category: "travel",
        },
      ],
      total: 1,
      facets: { category: { travel: 1 } },
    });
  });

  it("Meilisearch: an existing index is fine, a failed task is an error", async () => {
    stubFetch((request) => {
      if (request.url.pathname === "/tasks/1") {
        return {
          body: { status: "failed", error: { code: "index_already_exists", message: "exists" } },
        };
      }
      if (request.url.pathname === "/tasks/2") return { body: { status: "succeeded" } };
      if (request.url.pathname === "/tasks/3") {
        return {
          body: { status: "failed", error: { code: "invalid_document_id", message: "bad id" } },
        };
      }
      const taskUid = request.url.pathname === "/indexes" ? 1 : request.method === "PATCH" ? 2 : 3;
      return { status: 202, body: { taskUid } };
    });
    const index = searchEngine("meilisearch", {
      url: "https://search.example.com",
      apiKey: "k",
      outbound: directOutbound,
    }).index("posts");
    await index.configure({ ...SETTINGS, language: null });
    await expect(index.upsert([DOCUMENT])).rejects.toThrow("bad id");
  });

  it("Typesense: creates the collection, imports JSON lines, deletes by filter", async () => {
    const received = stubFetch((request) => {
      if (request.method === "GET" && request.url.pathname === "/collections/posts") {
        return { status: 404, body: { message: "Not found" } };
      }
      if (request.url.pathname.endsWith("/import")) {
        return { body: '{"success":true}' };
      }
      if (request.url.pathname.endsWith("/search")) {
        return {
          body: {
            found: 3,
            hits: [{ document: { ...DOCUMENT } }],
            facet_counts: [{ field_name: "category", counts: [{ value: "travel", count: 3 }] }],
          },
        };
      }
      return { body: {} };
    });
    const index = searchEngine("typesense", {
      url: "https://search.example.com",
      apiKey: "ts-key",
      outbound: directOutbound,
    }).index("posts");
    await index.configure(SETTINGS);
    await index.upsert([DOCUMENT]);
    await index.delete(["a_PUBLISHED_en", "b_PUBLISHED_en"]);
    await index.clear();
    const result = await index.search(QUERY);

    expect(received.map((request) => `${request.method} ${request.url.pathname}`)).toEqual([
      "GET /collections/posts",
      "POST /collections",
      "POST /collections/posts/documents/import",
      "DELETE /collections/posts/documents",
      "DELETE /collections/posts/documents",
      "GET /collections/posts/documents/search",
    ]);
    expect(received[0]?.headers.get("X-TYPESENSE-API-KEY")).toBe("ts-key");
    const created = JSON.parse(received[1]?.body ?? "");
    expect(created.name).toBe("posts");
    expect(created.default_sorting_field).toBe("updatedAt");
    expect(created.fields).toContainEqual({
      name: "category",
      type: "string",
      facet: true,
      optional: true,
    });
    expect(created.fields).toContainEqual({
      name: "text",
      type: "string",
      locale: "ja",
    });
    expect(created.fields).toContainEqual({ name: "updatedAt", type: "int64", sort: true });
    expect(created.fields).toContainEqual({
      name: "url",
      type: "string",
      optional: true,
      index: false,
    });
    expect(received[2]?.url.searchParams.get("action")).toBe("upsert");
    // Nulls are left out: Typesense takes a missing optional field.
    expect(JSON.parse(received[2]?.body ?? "")).not.toHaveProperty("url");
    expect(received[3]?.url.searchParams.get("filter_by")).toBe(
      "id:[`a_PUBLISHED_en`,`b_PUBLISHED_en`]",
    );
    expect(received[4]?.url.searchParams.get("truncate")).toBe("true");
    const search = received[5]?.url.searchParams;
    expect(search?.get("q")).toBe("tokio");
    expect(search?.get("query_by")).toBe("title,slug,text");
    expect(search?.get("filter_by")).toBe("stage:=`PUBLISHED` && category:=[`travel`,`food`]");
    expect(search?.get("facet_by")).toBe("category");
    expect(search?.get("page")).toBe("3");
    expect(result.total).toBe(3);
    expect(result.facets).toEqual({ category: { travel: 3 } });
    expect(result.hits[0]).toMatchObject({ id: "e1_PUBLISHED_ja", title: "東京" });
  });

  it("Typesense: a changed field is dropped and added again; a refused document is an error", async () => {
    const received = stubFetch((request) => {
      if (request.method === "GET") {
        return {
          body: {
            name: "posts",
            fields: [
              ...Object.entries(SETTINGS.types)
                .filter(([name]) => name !== "category")
                .map(([name]) => ({ name, type: name.endsWith("At") ? "int64" : "string" })),
              { name: "category", type: "string[]", facet: true, optional: true },
            ],
          },
        };
      }
      if (request.url.pathname.endsWith("/import")) {
        return { body: '{"success":false,"error":"Bad field"}' };
      }
      return { body: {} };
    });
    const index = searchEngine("typesense", {
      url: "https://search.example.com",
      apiKey: "k",
      outbound: directOutbound,
    }).index("posts");
    await index.configure({ ...SETTINGS, language: null });
    const patch = received.find((request) => request.method === "PATCH");
    const changes = JSON.parse(patch?.body ?? "").fields;
    expect(changes).toContainEqual({ name: "category", drop: true });
    expect(changes).toContainEqual({
      name: "category",
      type: "string",
      facet: true,
      optional: true,
    });
    await expect(index.upsert([DOCUMENT])).rejects.toThrow("Bad field");
  });

  it("Algolia: batches with objectID, settings with languages, search on the DSN host", async () => {
    const received = stubFetch((request) =>
      request.url.pathname.endsWith("/query")
        ? { body: { hits: [{ ...DOCUMENT, objectID: DOCUMENT.id }], nbHits: 1, facets: {} } }
        : { body: { taskID: 1 } },
    );
    const index = searchEngine("algolia", {
      appId: "ABC123",
      apiKey: "algolia-key",
      outbound: directOutbound,
    }).index("posts");
    await index.configure(SETTINGS);
    await index.upsert([DOCUMENT]);
    await index.delete(["e2_PUBLISHED_ja"]);
    await index.clear();
    const result = await index.search(QUERY);

    expect(received.map((request) => `${request.method} ${request.url.href}`)).toEqual([
      "PUT https://abc123.algolia.net/1/indexes/posts/settings",
      "POST https://abc123.algolia.net/1/indexes/posts/batch",
      "POST https://abc123.algolia.net/1/indexes/posts/batch",
      "POST https://abc123.algolia.net/1/indexes/posts/clear",
      "POST https://abc123-dsn.algolia.net/1/indexes/posts/query",
    ]);
    expect(received[0]?.headers.get("X-Algolia-Application-Id")).toBe("ABC123");
    expect(received[0]?.headers.get("X-Algolia-API-Key")).toBe("algolia-key");
    expect(JSON.parse(received[0]?.body ?? "")).toEqual({
      searchableAttributes: ["title", "slug", "text"],
      attributesForFaceting: [
        "model",
        "filterOnly(stage)",
        "filterOnly(locale)",
        "filterOnly(entryId)",
        "category",
      ],
      indexLanguages: ["ja"],
      queryLanguages: ["ja"],
    });
    expect(JSON.parse(received[1]?.body ?? "")).toEqual({
      requests: [{ action: "updateObject", body: { ...DOCUMENT, objectID: DOCUMENT.id } }],
    });
    expect(JSON.parse(received[2]?.body ?? "")).toEqual({
      requests: [{ action: "deleteObject", body: { objectID: "e2_PUBLISHED_ja" } }],
    });
    expect(JSON.parse(received[4]?.body ?? "")).toEqual({
      query: "tokio",
      offset: 20,
      length: 10,
      filters: 'stage:"PUBLISHED" AND (category:"travel" OR category:"food")',
      facets: ["category"],
    });
    expect(result.hits[0]).not.toHaveProperty("objectID");
    expect(result.hits[0]).not.toHaveProperty("text");
  });

  it("refuses private engine addresses unless ZELTO_REMOTE_ALLOW_PRIVATE is set", async () => {
    stubFetch(() => ({ body: { taskUid: 1 } }));
    const local = searchEngine("meilisearch", {
      url: "http://localhost:7700",
      apiKey: "k",
      outbound: directOutbound,
    });
    await expect(local.index("posts").clear()).rejects.toThrow("local name");
    vi.stubEnv("ZELTO_REMOTE_ALLOW_PRIVATE", "1");
    stubFetch((request) =>
      request.url.pathname.startsWith("/tasks/")
        ? { body: { status: "succeeded" } }
        : { body: { taskUid: 1 } },
    );
    await expect(local.index("posts").clear()).resolves.toBeUndefined();
  });
});

const ARTICLE: ModelDef = {
  id: "mdl_article",
  apiId: "Article",
  pluralApiId: "Articles",
  displayName: "Article",
  kind: "model",
  titleFieldId: "fld_a_title",
  fields: [
    field({ id: "fld_a_title", apiId: "title", type: "string", searchable: true }),
    field({ id: "fld_a_slug", apiId: "slug", type: "slug" }),
    field({ id: "fld_a_body", apiId: "body", type: "richText", searchable: true }),
    field({ id: "fld_a_kind", apiId: "kind", type: "enum", config: { enumerationId: "enm_k" } }),
    field({
      id: "fld_a_topics",
      apiId: "topics",
      type: "taxonomy",
      list: true,
      config: { taxonomyId: "tax_t" },
    }),
    field({ id: "fld_a_on", apiId: "publishedOn", type: "date", filterable: true }),
    field({ id: "fld_a_featured", apiId: "featured", type: "boolean" }),
    field({ id: "fld_a_text", apiId: "text", type: "string" }),
    field({ id: "fld_a_secret", apiId: "notes", type: "text" }),
    field({ id: "fld_a_meta", apiId: "meta", type: "json" }),
  ],
};

describe("search document mapping", () => {
  it("maps title, slug, text, facets, term paths and dates", () => {
    const fieldIds = defaultSearchFieldIds(ARTICLE, { models: [ARTICLE], enumerations: [] });
    // Not searchable text and JSON aren't synced unless chosen.
    expect(fieldIds).not.toContain("fld_a_secret");
    expect(fieldIds).not.toContain("fld_a_meta");
    expect(fieldIds).toContain("fld_a_topics");
    const document = buildSearchDocument({
      entryId: "e1",
      model: ARTICLE,
      fields: ARTICLE.fields.filter((candidate) => fieldIds.includes(candidate.id)),
      snapshot: { models: [ARTICLE], enumerations: [] },
      stage: "PUBLISHED",
      locale: "en",
      data: {
        title: "Hello",
        slug: "hello",
        body: {
          type: "doc",
          content: [{ type: "paragraph", content: [{ type: "text", text: "Rich words" }] }],
        },
        kind: "news",
        topics: ["trm_phones"],
        publishedOn: "2026-12-01",
        featured: true,
        text: "plain",
        notes: "never sent",
      },
      updatedAt: 1_765_000_000_123,
      publishedAt: null,
      url: "https://example.com/hello",
      termPaths: new Map([["trm_phones", "electronics/phones"]]),
    });
    expect(document).toEqual({
      id: "e1_PUBLISHED_en",
      entryId: "e1",
      model: "Article",
      stage: "PUBLISHED",
      locale: "en",
      title: "Hello",
      slug: "hello",
      url: "https://example.com/hello",
      text: "Rich words",
      updatedAt: 1_765_000_000,
      publishedAt: null,
      kind: "news",
      topics: ["electronics", "electronics/phones"],
      publishedOn: Date.UTC(2026, 11, 1) / 1000,
      featured: true,
    });
  });

  it("stores a field named like a built-in attribute under field_<apiId>, and finds type clashes", () => {
    const fields = ARTICLE.fields.filter((candidate) => candidate.id === "fld_a_text");
    const { settings } = searchIndexSettings([{ model: ARTICLE, fields }], null);
    expect(settings.types.field_text).toBe("string");
    const clash: ModelDef = {
      ...ARTICLE,
      id: "mdl_other",
      apiId: "Other",
      fields: [field({ id: "fld_o_kind", apiId: "kind", type: "int" })],
    };
    const { conflicts } = searchIndexSettings(
      [
        { model: ARTICLE, fields: ARTICLE.fields.filter((f) => f.id === "fld_a_kind") },
        { model: clash, fields: clash.fields },
      ],
      null,
    );
    expect(conflicts[0]).toContain("Other.kind");
  });

  it("fills the preview URL template without the preview token", () => {
    expect(
      searchUrl("https://example.com/blog/{slug}?locale={locale}&preview={token}", {
        slug: "hello world",
        locale: "en",
      }),
    ).toBe("https://example.com/blog/hello%20world?locale=en");
    expect(searchUrl("https://example.com/{token}/{slug}", { slug: "a" })).toBe(
      "https://example.com//a",
    );
  });

  it("names indexes from the pattern", () => {
    expect(checkIndexPattern("zelto_{project}_{locale}")).toBeNull();
    expect(checkIndexPattern("x_{tenant}")).toContain("{tenant}");
    expect(checkIndexPattern("a b")).toContain("letters");
    expect(
      searchIndexName("t_{project}_{environment}_{stage}_{locale}", {
        project: "demo",
        environment: "main",
        stage: "PUBLISHED",
        locale: "pt-BR",
        model: "Post",
      }),
    ).toBe("t_demo_main_published_pt-br");
  });
});

/** An in-memory Meilisearch: indexes of documents, tasks that succeed at once. */
function fakeMeilisearch(options: { failNext?: () => boolean } = {}) {
  const indexes = new Map<string, Map<string, Record<string, unknown>>>();
  let task = 0;
  const received = stubFetch((request) => {
    const path = request.url.pathname;
    if (path.startsWith("/tasks/")) return { body: { status: "succeeded" } };
    if (options.failNext?.()) return { status: 503, body: { message: "Meilisearch is down" } };
    const [, , uid, ...rest] = path.split("/");
    const tail = rest.join("/");
    if (path === "/indexes") {
      const body = JSON.parse(request.body);
      if (!indexes.has(body.uid)) indexes.set(body.uid, new Map());
    } else if (uid && tail === "documents" && request.method === "POST") {
      const documents = indexes.get(uid) ?? new Map();
      for (const document of JSON.parse(request.body)) documents.set(document.id, document);
      indexes.set(uid, documents);
    } else if (uid && tail === "documents/delete-batch") {
      for (const id of JSON.parse(request.body)) indexes.get(uid)?.delete(id);
    } else if (uid && tail === "documents" && request.method === "DELETE") {
      indexes.get(uid)?.clear();
    } else if (uid && tail === "search") {
      const body = JSON.parse(request.body);
      const hits = [...(indexes.get(uid)?.values() ?? [])].filter((document) =>
        String(document.title ?? "")
          .toLowerCase()
          .includes(String(body.q).toLowerCase()),
      );
      return { body: { hits, estimatedTotalHits: hits.length, facetDistribution: {} } };
    }
    return { status: 202, body: { taskUid: ++task } };
  });
  return { indexes, received };
}

const INDEX = "zelto_demo_main_en";

type SyncSettings = Omit<FunctionArgs<typeof api.externalSearch.update>, "environmentId">;

async function setupSync() {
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
  const create = (title: string, slug: string) =>
    owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title, slug, body: `${title} body` },
    });
  const publish = async (title: string, slug: string) => {
    const entryId = await create(title, slug);
    await owner.mutation(api.entries.publish, { entryId });
    return entryId;
  };
  const configure = (overrides: Partial<SyncSettings> = {}) =>
    owner.mutation(api.externalSearch.update, {
      environmentId,
      enabled: true,
      provider: "meilisearch",
      url: "https://search.example.com",
      appId: null,
      apiKey: "admin-key",
      indexPattern: "zelto_{project}_{environment}_{locale}",
      stages: ["PUBLISHED"],
      locales: ["en"],
      models: [{ modelId: postModel.id, fieldIds: ["fld_title", "fld_slug", "fld_body"] }],
      publicOnly: true,
      roleId: null,
      ...overrides,
    });
  const run = () => t.finishAllScheduledFunctions(vi.runAllTimers);
  const state = () =>
    t.run(async (ctx) => {
      const config = await ctx.db.query("searchSyncConfigs").first();
      return config
        ? await ctx.db
            .query("searchSyncStates")
            .withIndex("by_config", (q) => q.eq("configId", config._id))
            .unique()
        : null;
    });
  return { t, ...project, create, publish, configure, run, state };
}

const titles = (indexes: Map<string, Map<string, Record<string, unknown>>>) =>
  [...(indexes.get(INDEX)?.values() ?? [])].map((document) => document.title).sort();

describe("search sync", () => {
  it("reindexes on setup, then follows the change feed: publish, unpublish, delete", async () => {
    const { owner, environmentId, create, publish, configure, run, state } = await setupSync();
    const engine = fakeMeilisearch();
    const first = await publish("Hello world", "hello-world");
    await create("Draft only", "draft-only");

    await configure();
    await run();
    expect(titles(engine.indexes)).toEqual(["Hello world"]);
    const document = engine.indexes.get(INDEX)?.get(`${first}_PUBLISHED_en`);
    expect(document).toMatchObject({
      model: "Post",
      stage: "PUBLISHED",
      locale: "en",
      slug: "hello-world",
      text: "Hello world body",
    });
    const synced = await state();
    expect(synced?.reindex).toBeUndefined();
    expect(synced?.lastReindexAt).toBeTypeOf("number");

    const second = await publish("Second post", "second-post");
    await run();
    expect(titles(engine.indexes)).toEqual(["Hello world", "Second post"]);
    // The cursor is the feed's newest change.
    const feed = await owner.query(api.externalSearch.get, { environmentId });
    expect(feed.status).toMatchObject({ state: "synced", backlog: 0, attempts: 0 });
    const cursor = (await state())?.cursor ?? "";
    await owner.mutation(api.entries.unpublish, { entryId: first });
    await run();
    expect(titles(engine.indexes)).toEqual(["Second post"]);
    expect(Number((await state())?.cursor?.split(".")[1])).toBeGreaterThan(
      Number(cursor.split(".")[1]),
    );

    await owner.mutation(api.entries.remove, { entryId: second });
    await run();
    expect(titles(engine.indexes)).toEqual([]);
  });

  it("retries a failed batch after a delay and records the error", async () => {
    const { publish, configure, run, state } = await setupSync();
    let failures = 0;
    let failing = false;
    const engine = fakeMeilisearch({
      failNext: () => {
        if (!failing) return false;
        failing = false;
        failures++;
        return true;
      },
    });
    await configure();
    await run();
    failing = true;
    await publish("Retried", "retried");
    await run();
    expect(failures).toBe(1);
    expect(titles(engine.indexes)).toEqual(["Retried"]);
    const after = await state();
    expect(after?.attempts).toBe(0);
    expect(after?.errors).toHaveLength(1);
    expect(after?.errors[0]?.message).toContain("503");
  });

  it("reindexes when its cursor expired", async () => {
    const { t, publish, configure, run, state } = await setupSync();
    const engine = fakeMeilisearch();
    await configure();
    await run();
    const before = (await state())?.lastReindexAt ?? 0;
    // A cursor the feed no longer serves (here: from another environment).
    await t.run(async (ctx) => {
      const row = await ctx.db.query("searchSyncStates").first();
      if (row) await ctx.db.patch(row._id, { cursor: "gone.5" });
    });
    vi.advanceTimersByTime(1000);
    await publish("After expiry", "after-expiry");
    await run();
    const after = await state();
    expect(after?.lastReindexAt).toBeGreaterThan(before);
    expect(after?.cursor?.startsWith("gone")).toBe(false);
    const clears = engine.received.filter(
      (request) => request.method === "DELETE" && request.url.pathname.endsWith("/documents"),
    );
    expect(clears).toHaveLength(2);
    expect(titles(engine.indexes)).toEqual(["After expiry"]);
  });

  it("sends only public content, and leaves out fields hidden from the followed role", async () => {
    const { owner, projectId, environmentId, publish, configure, run } = await setupSync();
    const engine = fakeMeilisearch();
    await publish("Visible", "visible");
    await owner.mutation(api.publicAccess.update, { environmentId, models: [] });
    await configure();
    await run();
    expect(titles(engine.indexes)).toEqual([]);

    const roleId: Id<"roles"> = await owner.mutation(api.roles.create, {
      projectId,
      name: "Search",
      permissions: ["content:read"],
      fieldAccess: [{ modelId: postModel.id, fieldId: "fld_body", access: "hidden" }],
    });
    await configure({ publicOnly: false, roleId });
    await run();
    expect(titles(engine.indexes)).toEqual(["Visible"]);
    expect([...(engine.indexes.get(INDEX)?.values() ?? [])][0]?.text).toBe("");
  });

  it("checks the configuration and who may change it", async () => {
    const { t, projectId, environmentId, configure } = await setupSync();
    expect(await errorCode(configure({ url: "http://localhost:7700" }))).toBe("VALIDATION_FAILED");
    expect(await errorCode(configure({ stages: [] }))).toBe("VALIDATION_FAILED");
    expect(await errorCode(configure({ indexPattern: "idx_{tenant}" }))).toBe("VALIDATION_FAILED");
    expect(
      await errorCode(
        configure({ models: [{ modelId: postModel.id, fieldIds: ["fld_title", "fld_nope"] }] }),
      ),
    ).toBe("VALIDATION_FAILED");
    vi.stubEnv("ZELTO_REMOTE_ALLOW_PRIVATE", "1");
    fakeMeilisearch();
    await configure({ url: "http://localhost:7700" });

    const editor = await addMember(t, projectId, "editor", "editor");
    expect(await errorCode(editor.mutation(api.externalSearch.reindex, { environmentId }))).toBe(
      "FORBIDDEN",
    );
  });

  it("keeps the keys on the same host, and asks for both again on another", async () => {
    const { configure } = await setupSync();
    fakeMeilisearch();
    const paused = { enabled: false };
    const kept = { ...paused, apiKey: undefined };
    await configure({ ...paused, searchApiKey: "search-key" });
    await configure({ ...kept, url: "https://search.example.com/v2" });

    const refusal = (field: string) => ({
      data: { code: "VALIDATION_FAILED", details: { field } },
    });
    const url = "https://other.example.com";
    await expect(configure({ ...kept, url })).rejects.toMatchObject(refusal("apiKey"));
    await expect(configure({ ...paused, apiKey: "admin-2", url })).rejects.toMatchObject(
      refusal("searchApiKey"),
    );
    // Algolia's host comes from the application id.
    const algolia = { provider: "algolia" as const, url: null };
    await expect(configure({ ...kept, ...algolia, appId: "APPONE1" })).rejects.toMatchObject(
      refusal("apiKey"),
    );

    await configure({ ...paused, url, apiKey: "admin-2", searchApiKey: "search-2" });
    // Removing a key leaves nothing to give again.
    await configure({ ...paused, ...algolia, appId: "APPONE1", searchApiKey: null });
    await configure({ ...kept, ...algolia, appId: "APPONE1" });
    await expect(configure({ ...kept, ...algolia, appId: "APPTWO2" })).rejects.toMatchObject(
      refusal("apiKey"),
    );
  });

  it("proxies searches with the search-only key, pinned to what the caller may read", async () => {
    const { t, publish, configure, run } = await setupSync();
    const engine = fakeMeilisearch();
    await publish("Hello world", "hello-world");
    await configure({ searchApiKey: "search-key" });
    await run();

    const response = await t.fetch("/rest/v1/search?project=demo&q=hello&limit=5");
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.data.total).toBe(1);
    expect(body.data.hits[0]).toMatchObject({ title: "Hello world", model: "Post" });
    expect(body.data.hits[0]).not.toHaveProperty("text");
    const search = engine.received.find((request) => request.url.pathname.endsWith("/search"));
    expect(search?.headers.get("Authorization")).toBe("Bearer search-key");
    expect(JSON.parse(search?.body ?? "").filter).toBe(
      'locale = "en" AND model IN ["Post"] AND stage = "PUBLISHED"',
    );

    const drafts = await t.fetch("/rest/v1/search?project=demo&q=hello&stage=DRAFT");
    expect(drafts.status).toBe(403);
    const badFilter = await t.fetch("/rest/v1/search?project=demo&q=x&filter.title=y");
    expect(badFilter.status).toBe(400);
    expect(await t.query(internal.externalSearch.proxyTarget, {})).toMatchObject({
      error: { status: 404 },
    });
  });
});
