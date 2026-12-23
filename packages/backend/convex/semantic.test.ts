import { APICallError } from "@ai-sdk/provider";
import type { ContentRule } from "@zelto/core";
import { MockEmbeddingModelV4 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  addRoleMember,
  type Backend,
  changeSchema,
  errorCode,
  newBackend,
  postModel,
  type SessionClient,
  setupProject,
} from "../test/setup";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";

const DIMENSION = 128;

/** A word's slot in the fake vectors. */
function slotOf(word: string): number {
  let hash = 7;
  for (const char of word) hash = (hash * 31 + char.charCodeAt(0)) % 1_000_003;
  return hash % DIMENSION;
}

/** Deterministic fake embeddings: bags of words, so texts sharing words are close. */
const vectorOf = (text: string) => {
  const vector = new Array<number>(DIMENSION).fill(0);
  for (const word of text.toLowerCase().match(/[a-z]+/g) ?? []) {
    vector[slotOf(word)] = (vector[slotOf(word)] ?? 0) + 1;
  }
  // An empty text still needs a direction.
  if (!vector.some((value) => value !== 0)) vector[0] = 1;
  return vector;
};

const model = new MockEmbeddingModelV4({
  provider: "test",
  modelId: "fake-embeddings",
  doEmbed: async ({ values }) => ({
    embeddings: values.map(vectorOf),
    usage: { tokens: values.length },
    warnings: [],
  }),
});
let configured = true;
// Configured: the fake model; not: the real config, which finds no provider in the test env.
vi.mock("./lib/embeddings", async (importOriginal) => {
  const original = await importOriginal<typeof import("./lib/embeddings")>();
  return {
    ...original,
    embeddingConfig: () =>
      configured
        ? {
            provider: "test",
            providerLabel: "Test",
            modelId: "fake-embeddings",
            dimension: DIMENSION,
            model,
            options: () => ({}),
          }
        : original.embeddingConfig(),
  };
});

beforeEach(() => {
  vi.useFakeTimers();
  configured = true;
  model.doEmbedCalls.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

const POSTS = {
  pets: { title: "Cats and dogs", body: "Living with a cat and a dog: pets at home." },
  kittens: { title: "Kittens", body: "Raising a kitten: cat food, cat toys and pets." },
  engines: { title: "Engines", body: "How a car engine works on the road." },
  recipes: { title: "Recipes", body: "Cook food at home: an easy recipe." },
};

async function setup(t: Backend, options: { enable?: boolean } = {}) {
  const project = await setupProject(t);
  const { owner, environmentId } = project;
  await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
  if (options.enable ?? true) {
    await owner.mutation(api.semantic.updateSettings, {
      environmentId,
      enabled: true,
      modelIds: null,
    });
  }
  const settle = () => t.finishAllScheduledFunctions(vi.runAllTimers);
  const post = async (data: Record<string, unknown>, publish = true) => {
    const entryId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      locale: "en",
      data,
    });
    if (publish) await owner.mutation(api.entries.publish, { entryId });
    return entryId;
  };
  const token = async (roleId?: Id<"roles">) =>
    (
      await owner.mutation(api.apiTokens.create, {
        environmentId,
        name: "Site",
        permissions: ["content:read"],
        stages: ["PUBLISHED"],
        ...(roleId ? { roleId } : {}),
      })
    ).token;
  const indexed = () =>
    t.run((ctx) =>
      ctx.db
        .query("semanticDocs")
        .withIndex("by_env_model", (q) => q.eq("environmentId", environmentId))
        .collect(),
    );
  return { ...project, settle, post, token, indexed };
}

function client(t: Backend, token: string) {
  return {
    graphql: async (query: string, variables?: Record<string, unknown>) => {
      const response = await t.fetch("/graphql", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ query, variables }),
      });
      return await response.json();
    },
    rest: async (path: string, where?: unknown) => {
      const query =
        where === undefined ? "" : `?where=${encodeURIComponent(JSON.stringify(where))}`;
      const response = await t.fetch(`/rest/v1/${path}${query}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      return { status: response.status, body: await response.json() };
    },
  };
}

const titles = (items: { title?: string; fields?: { title: string } }[]) =>
  items.map((item) => item.title ?? item.fields?.title);

describe("semantic search", () => {
  it("indexes drafts and publishes from the change feed, and drops what's unpublished", async () => {
    const t = newBackend();
    const { owner, settle, post, indexed } = await setup(t);
    const pets = await post(POSTS.pets, false);
    await settle();
    expect((await indexed()).map((doc) => [doc.entryId, doc.stage, doc.locale])).toEqual([
      [pets, "DRAFT", "en"],
    ]);

    await owner.mutation(api.entries.publish, { entryId: pets });
    await settle();
    expect((await indexed()).map((doc) => doc.stage).sort()).toEqual(["DRAFT", "PUBLISHED"]);

    // Unchanged text isn't embedded again; changed text is.
    const before = model.doEmbedCalls.length;
    await owner.mutation(api.entries.update, {
      entryId: pets,
      locale: "en",
      data: { rating: 4 },
    });
    await settle();
    expect(model.doEmbedCalls.length).toBe(before);
    await owner.mutation(api.entries.update, {
      entryId: pets,
      locale: "en",
      data: { body: "Only dogs now." },
    });
    await settle();
    expect(model.doEmbedCalls.length).toBe(before + 1);
    expect(JSON.stringify(model.doEmbedCalls.at(-1)?.values)).toContain("Only dogs now.");

    await owner.mutation(api.entries.unpublish, { entryId: pets });
    await settle();
    expect((await indexed()).map((doc) => doc.stage)).toEqual(["DRAFT"]);
  });

  it("ranks by meaning over GraphQL and REST, alone and with other filters", async () => {
    const t = newBackend();
    const { settle, post, token } = await setup(t);
    const pets = await post(POSTS.pets);
    await post(POSTS.kittens);
    await post(POSTS.engines);
    await post(POSTS.recipes);
    await settle();
    const api_ = client(t, await token());

    const graphql = await api_.graphql(
      `query ($text: String) { posts(where: { _similar: { text: $text } }) { title } }`,
      { text: "a car on the road" },
    );
    expect(graphql.errors).toBeUndefined();
    expect(titles(graphql.data.posts)[0]).toBe("Engines");

    const rest = await api_.rest("posts", { _similar: "my cat and my dog" });
    expect(rest.status).toBe(200);
    expect(titles(rest.body.data).slice(0, 2)).toEqual(["Cats and dogs", "Kittens"]);

    // More like this: the entry itself is left out.
    const like = await api_.rest("posts", { _similar: { id: pets, limit: 1 } });
    expect(titles(like.body.data)).toEqual(["Kittens"]);

    // Other filters apply to the closest entries; orderBy replaces the similarity order.
    const filtered = await api_.graphql(
      `{ posts(where: { _similar: { text: "cat pets" }, title_starts_with: "K" }) { title } }`,
    );
    expect(titles(filtered.data.posts)).toEqual(["Kittens"]);
    const ordered = await api_.graphql(
      `{ posts(where: { _similar: { text: "cat dog pets", limit: 2 } }, orderBy: title_DESC) { title } }`,
    );
    expect(titles(ordered.data.posts)).toEqual(["Kittens", "Cats and dogs"]);

    // `related` on an entry: the closest others.
    const related = await api_.graphql(
      `query ($id: ID) { post(where: { id: $id }) { related(first: 1) { ... on Post { title } } } }`,
      { id: pets },
    );
    expect(related.errors).toBeUndefined();
    expect(titles(related.data.post.related)).toEqual(["Kittens"]);

    const nested = await api_.rest("posts", { OR: [{ _similar: "cat" }] });
    expect(nested.status).toBe(400);
  });

  it("leaves out what content rules hide", async () => {
    const t = newBackend();
    const { owner, projectId, settle, post, token } = await setup(t);
    await post(POSTS.pets);
    await post(POSTS.engines);
    await settle();
    const rules: ContentRule[] = [
      {
        actions: ["read"],
        modelIds: [postModel.id],
        where: [{ fieldId: "fld_title", op: "in", value: ["Engines"] }],
      },
    ];
    const roleId = await owner.mutation(api.roles.create, {
      projectId,
      name: "Cars only",
      permissions: ["content:read"],
      contentRules: rules,
    });
    // Nor do they take a place among the closest, which would say something about them.
    const result = await client(t, await token(roleId)).graphql(
      `{ posts(where: { _similar: { text: "cat dog pets", limit: 1 } }) { title } }`,
    );
    expect(titles(result.data.posts)).toEqual(["Engines"]);
  });

  it("isn't for readers whose role hides some of the text it compares", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId, settle, post, token } = await setup(t);
    const pets = await post(POSTS.pets);
    await post(POSTS.kittens);
    await settle();
    const limits = (fieldId: string) => ({
      permissions: ["content:read"],
      fieldAccess: [{ modelId: postModel.id, fieldId, access: "hidden" as const }],
    });
    const ask = async (fieldId: string) => {
      const roleId = await owner.mutation(api.roles.create, {
        projectId,
        name: fieldId,
        ...limits(fieldId),
      });
      const site = client(t, await token(roleId));
      const query = `{ posts(where: { id: "${pets}" }) { related(first: 1) { ... on Post { title } } } }`;
      return {
        similar: await site.rest("posts", { _similar: "cat pets" }),
        related: await site.graphql(query),
      };
    };
    const without = await ask("fld_body");
    expect(without.similar.status).toBe(400);
    expect(without.related.errors[0].extensions.code).toBe("SEMANTIC_SEARCH_DISABLED");
    // A hidden field that isn't searched makes no difference.
    const others = await ask("fld_rating");
    expect(titles(others.similar.body.data)).toHaveLength(2);
    expect(titles(others.related.data.posts[0].related)).toEqual(["Kittens"]);

    const member = await addRoleMember(t, owner, projectId, "reader", limits("fld_body"));
    expect(await member.query(api.semantic.status, { environmentId })).toMatchObject({
      enabled: false,
      modelIds: [],
    });
    const search = { environmentId, text: "cat", locale: "en" };
    expect(await member.action(api.semantic.search, search)).toEqual([]);
    expect(await owner.action(api.semantic.search, search)).not.toEqual([]);
  });

  it("suggests nothing for an entry the member can't read", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId, settle, post } = await setup(t);
    const pets = await post(POSTS.pets);
    const kittens = await post(POSTS.kittens);
    await settle();
    const member = await addRoleMember(t, owner, projectId, "reader", {
      permissions: ["content:read"],
      contentRules: [
        {
          actions: ["read"],
          modelIds: [postModel.id],
          where: [{ fieldId: "fld_title", op: "in", value: [POSTS.kittens.title] }],
        },
      ],
    });
    const suggested = (who: SessionClient, entryId: string) =>
      who.action(api.semantic.suggestRelated, {
        environmentId,
        entryId,
        modelIds: [postModel.id],
        locale: "en",
      });
    expect((await suggested(owner, pets)).map((hit) => hit.id)).toEqual([kittens]);
    expect(await suggested(member, pets)).toEqual([]);
  });

  it("limits the lookups of a request, and those of an address without a token", async () => {
    vi.stubEnv("ZELTO_RATE_LIMIT_PUBLIC_SEMANTIC", "2");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const t = newBackend();
    const { owner, environmentId, settle, post, token } = await setup(t);
    await post(POSTS.pets);
    await settle();
    const lookups = Array.from(
      { length: 26 },
      (_, index) => `q${index}: posts(where: { _similar: { text: "cat ${index}" } }) { title }`,
    );
    const many = await client(t, await token()).graphql(`{ ${lookups.join(" ")} }`);
    expect(many.errors).toHaveLength(1);
    expect(many.errors[0].extensions.code).toBe("SEMANTIC_SEARCH_LIMITED");

    await owner.mutation(api.publicAccess.update, {
      environmentId,
      models: [{ modelId: postModel.id, stages: ["PUBLISHED"] }],
    });
    const publicly = async (text: string) => {
      const where = encodeURIComponent(JSON.stringify({ _similar: text }));
      const response = await t.fetch(`/rest/v1/posts?project=demo&where=${where}`);
      return { status: response.status, body: await response.json() };
    };
    expect((await publicly("cat")).status).toBe(200);
    expect((await publicly("dog")).status).toBe(200);
    const third = await publicly("pets");
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe("SEMANTIC_SEARCH_LIMITED");
    // Other reads without a token go on, and tokens have no part in it.
    expect((await t.fetch("/rest/v1/posts?project=demo")).status).toBe(200);
    const own = await client(t, await token()).rest("posts", { _similar: "pets" });
    expect(own.status).toBe(200);
  });

  it("is off with a clear error without a provider or when turned off, and in live queries", async () => {
    const t = newBackend();
    const { owner, environmentId, settle, post, token } = await setup(t, { enable: false });
    await post(POSTS.pets);
    await settle();
    const secret = await token();
    const api_ = client(t, secret);

    const off = await api_.graphql(`{ posts(where: { _similar: { text: "cat" } }) { title } }`);
    expect(off.errors[0].extensions.code).toBe("SEMANTIC_SEARCH_DISABLED");
    expect(off.errors[0].message).toContain("Settings → Search");

    configured = false;
    const rest = await api_.rest("posts", { _similar: "cat" });
    expect(rest.status).toBe(409);
    expect(rest.body.error.code).toBe("SEMANTIC_SEARCH_DISABLED");
    expect(rest.body.error.message).toContain("ZELTO_EMBEDDINGS_PROVIDER");
    const status = await owner.query(api.semantic.status, { environmentId });
    expect(status).toMatchObject({ configured: false, enabled: false });
    expect(
      await errorCode(
        owner.mutation(api.semantic.updateSettings, {
          environmentId,
          enabled: true,
          modelIds: null,
        }),
      ),
    ).toBe("CONFLICT");
    // Nothing was embedded or queued while it was off.
    expect(model.doEmbedCalls).toHaveLength(0);

    configured = true;
    await owner.mutation(api.semantic.updateSettings, {
      environmentId,
      enabled: true,
      modelIds: null,
    });
    await settle();
    const live = JSON.parse(
      await t.query(api.graphql.live, {
        token: secret,
        query: `{ posts(where: { _similar: { text: "cat" } }) { title } }`,
      }),
    );
    expect(live.errors[0].extensions.code).toBe("SEMANTIC_SEARCH_UNAVAILABLE");
  });

  it("suggests related entries of the allowed models, without the entry itself", async () => {
    const t = newBackend();
    const { owner, environmentId, settle, post } = await setup(t);
    const pets = await post(POSTS.pets, false);
    const kittens = await post(POSTS.kittens, false);
    await post(POSTS.recipes, false);
    await settle();
    const suggested = await owner.action(api.semantic.suggestRelated, {
      environmentId,
      entryId: pets,
      modelIds: [postModel.id],
      locale: "en",
    });
    expect(suggested.map((hit) => hit.id)).not.toContain(pets);
    expect(suggested[0]?.id).toBe(kittens);
    expect(suggested[0]?.title).toBe("Kittens");
    const without = await owner.action(api.semantic.suggestRelated, {
      environmentId,
      entryId: pets,
      modelIds: [postModel.id],
      locale: "en",
      excludeIds: [kittens],
    });
    expect(without.map((hit) => hit.id)).not.toContain(kittens);

    const found = await owner.action(api.semantic.search, {
      environmentId,
      text: "cooking food",
      locale: "en",
    });
    expect(found[0]?.title).toBe("Recipes");
  });

  it("backfills existing entries when turned on, and reindexes on request", async () => {
    const t = newBackend();
    const { owner, environmentId, settle, post, indexed } = await setup(t, { enable: false });
    for (const data of Object.values(POSTS)) await post(data);
    await settle();
    expect(await indexed()).toHaveLength(0);

    await owner.mutation(api.semantic.updateSettings, {
      environmentId,
      enabled: true,
      modelIds: null,
    });
    await settle();
    expect(await indexed()).toHaveLength(8);
    const overview = await owner.query(api.semantic.overview, { environmentId });
    expect(overview.backfill).toMatchObject({ status: "done", processed: 4, total: 4 });
    expect(overview.models[0]).toMatchObject({ apiId: "Post", indexedEntries: 4, documents: 8 });

    const embedded = model.doEmbedCalls.length;
    await owner.mutation(api.semantic.reindex, { environmentId });
    await settle();
    expect(model.doEmbedCalls.length).toBeGreaterThan(embedded);
    expect(await indexed()).toHaveLength(8);

    // Choosing no models drops every vector.
    await owner.mutation(api.semantic.updateSettings, {
      environmentId,
      enabled: true,
      modelIds: [],
    });
    await settle();
    expect(await indexed()).toHaveLength(0);
  });

  it("shows that the provider failed, and logs where and why", async () => {
    const t = newBackend();
    const { owner, environmentId, settle, post } = await setup(t);
    await settle();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const embed = vi.spyOn(model, "doEmbed").mockRejectedValue(
      new APICallError({
        message: "connect ECONNREFUSED embeddings.intranet.example",
        url: "http://embeddings.intranet.example/v1/embeddings",
        requestBodyValues: {},
        isRetryable: false,
      }),
    );
    onTestFinished(() => {
      log.mockRestore();
      embed.mockRestore();
    });
    await post(POSTS.pets);
    await t.action(internal.semantic.sync, { environmentId });
    const failed = await owner.query(api.semantic.overview, { environmentId });
    expect(failed.lastError).toBe("The AI provider didn't answer");
    expect(JSON.stringify(log.mock.calls)).toContain("embeddings.intranet.example");

    embed.mockRestore();
    await settle();
    expect((await owner.query(api.semantic.overview, { environmentId })).lastError).toBeNull();
  });
});
