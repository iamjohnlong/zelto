import { mockModel } from "@convex-dev/agent";
import type { ModelDef } from "@zelto/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addRoleMember,
  type Backend,
  changeSchema,
  errorCode,
  field,
  newBackend,
  setupProject,
} from "../test/setup";
import { api } from "./_generated/api";

let model = mockModel({ content: [{ type: "text", text: "unused" }] });
vi.mock("./lib/ai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lib/ai")>()),
  aiModel: () => model,
}));

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const articleModel: ModelDef = {
  id: "mdl_article",
  apiId: "Article",
  pluralApiId: "Articles",
  displayName: "Article",
  kind: "model",
  titleFieldId: "fld_title",
  fields: [
    field({ id: "fld_title", apiId: "title", type: "string", searchable: true }),
    field({
      id: "fld_topic",
      apiId: "topic",
      type: "taxonomy",
      filterable: true,
      config: { taxonomyId: "tax_topics" },
    }),
    field({
      id: "fld_tags",
      apiId: "tags",
      type: "taxonomy",
      list: true,
      filterable: true,
      config: { taxonomyId: "tax_topics" },
    }),
  ],
};

/** Topics: tech → web → frontend, tech → hardware, and lifestyle. */
async function setup(t: Backend) {
  const project = await setupProject(t);
  const { owner, environmentId } = project;
  await changeSchema(owner, environmentId, [
    {
      op: "createTaxonomy",
      taxonomy: { id: "tax_topics", apiId: "Topics", displayName: "Topics" },
    },
    { op: "createModel", model: articleModel },
  ]);
  const term = (apiId: string, parentId: string | null) =>
    owner.mutation(api.taxonomies.createTerm, {
      environmentId,
      taxonomyId: "tax_topics",
      parentId,
      name: apiId.charAt(0).toUpperCase() + apiId.slice(1),
      apiId,
    });
  const tech = await term("tech", null);
  const web = await term("web", tech);
  const frontend = await term("frontend", web);
  const hardware = await term("hardware", tech);
  const lifestyle = await term("lifestyle", null);
  const article = async (title: string, data: Record<string, unknown>) => {
    const entryId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Article",
      data: { title, ...data },
    });
    await owner.mutation(api.entries.publish, { entryId });
    return entryId;
  };
  const { token } = await owner.mutation(api.apiTokens.create, {
    environmentId,
    name: "Website",
    permissions: ["content:read"],
    stages: ["PUBLISHED"],
  });
  const request = async (query: string) => {
    const response = await t.fetch("/graphql", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query }),
    });
    return await response.json();
  };
  const titles = async (where: string) =>
    (
      await request(`{ articles(where: ${where}, orderBy: createdAt_ASC) { title } }`)
    ).data.articles.map((item: { title: string }) => item.title);
  return {
    ...project,
    terms: { tech, web, frontend, hardware, lifestyle },
    article,
    request,
    titles,
  };
}

describe("taxonomy fields", () => {
  it("filters by term, list and subtree, and outputs the term with its path", async () => {
    const t = newBackend();
    const { article, request, titles } = await setup(t);
    // Terms are named by apiId when writing; they're stored by id.
    await article("Signals", { topic: "frontend", tags: ["frontend", "lifestyle"] });
    await article("Chips", { topic: "hardware" });
    await article("Gardens", { topic: "lifestyle" });

    expect(await titles(`{ topic_descendants_of: "tech" }`)).toEqual(["Signals", "Chips"]);
    expect(await titles(`{ topic_descendants_of: "web" }`)).toEqual(["Signals"]);
    expect(await titles(`{ topic_descendants_of: "frontend" }`)).toEqual(["Signals"]);
    expect(await titles(`{ topic: "hardware" }`)).toEqual(["Chips"]);
    expect(await titles(`{ topic_in: ["hardware", "lifestyle"] }`)).toEqual(["Chips", "Gardens"]);
    expect(await titles(`{ tags_descendants_of: "lifestyle" }`)).toEqual(["Signals"]);
    expect(await titles(`{ tags_contains_some: ["frontend"] }`)).toEqual(["Signals"]);
    expect(await titles(`{ topic_descendants_of: "nothing" }`)).toEqual([]);

    const output = await request(
      `{ articles(where: { title_contains: "Signals" }) { topic { apiId name taxonomy path ancestors { apiId } } tags { apiId } } }`,
    );
    expect(output).toEqual({
      data: {
        articles: [
          {
            topic: {
              apiId: "frontend",
              name: "Frontend",
              taxonomy: "Topics",
              path: "tech/web/frontend",
              ancestors: [{ apiId: "tech" }, { apiId: "web" }],
            },
            tags: [{ apiId: "frontend" }, { apiId: "lifestyle" }],
          },
        ],
      },
    });
  });

  it("follows a moved term: the subtree filter sees entries tagged below it", async () => {
    const t = newBackend();
    const { owner, environmentId, article, titles, terms } = await setup(t);
    await article("Chips", { topic: "hardware" });
    expect(await titles(`{ topic_descendants_of: "web" }`)).toEqual([]);
    await owner.mutation(api.taxonomies.moveTerm, {
      environmentId,
      termId: terms.hardware,
      parentId: terms.web,
      index: 0,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await titles(`{ topic_descendants_of: "web" }`)).toEqual(["Chips"]);
    // A term can't move under its own descendant.
    expect(
      await errorCode(
        owner.mutation(api.taxonomies.moveTerm, {
          environmentId,
          termId: terms.tech,
          parentId: terms.hardware,
          index: 0,
        }),
      ),
    ).toBe("VALIDATION_FAILED");
  });

  it("refuses terms outside the field's taxonomy, leaf set or subtree", async () => {
    const t = newBackend();
    const { owner, environmentId, terms } = await setup(t);
    await changeSchema(owner, environmentId, [
      {
        op: "updateField",
        modelId: articleModel.id,
        fieldId: "fld_topic",
        patch: { config: { taxonomyId: "tax_topics", leafOnly: true, rootTermId: terms.tech } },
      },
    ]);
    const create = (topic: string) =>
      owner.mutation(api.entries.create, {
        environmentId,
        modelApiId: "Article",
        data: { title: "x", topic },
      });
    expect(await errorCode(create("web"))).toBe("VALIDATION_FAILED");
    expect(await errorCode(create("lifestyle"))).toBe("VALIDATION_FAILED");
    expect(await errorCode(create("unknown"))).toBe("VALIDATION_FAILED");
    await expect(create("frontend")).resolves.toBeTruthy();
  });

  it("refuses deleting a term in use, and deletes an unused one with its subtree", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId, article, terms } = await setup(t);
    await article("Signals", { topic: "frontend" });
    const deleteTerm = (termId: string) =>
      owner.mutation(api.taxonomies.deleteTerm, { environmentId, termId });
    // In use below it, too.
    expect(await errorCode(deleteTerm(terms.web))).toBe("CONFLICT");
    const usage = { environmentId, termId: terms.tech };
    expect(await owner.query(api.taxonomies.usage, usage)).toEqual({
      entries: 1,
      fields: [],
      terms: 4,
    });
    // Counting them all would tell a limited role about entries it can't read.
    const limited = await addRoleMember(t, owner, projectId, "limited", {
      permissions: ["content:read"],
      contentRules: [{ actions: ["read"], locales: ["en"] }],
    });
    expect((await limited.query(api.taxonomies.usage, usage)).entries).toBeNull();
    await deleteTerm(terms.lifestyle);
    await deleteTerm(terms.hardware);
    const left = await owner.query(api.taxonomies.terms, {
      environmentId,
      taxonomyId: "tax_topics",
    });
    expect(left.map((term) => term.apiId).sort()).toEqual(["frontend", "tech", "web"]);
  });

  it("suggests tags from the entry's text, only terms the field takes", async () => {
    const t = newBackend();
    const { owner, environmentId, terms } = await setup(t);
    model = mockModel({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            terms: [
              { apiId: "frontend", reason: "It's about CSS." },
              { apiId: "invented", reason: "Not a term." },
              { apiId: "lifestyle", reason: "Already tagged." },
            ],
          }),
        },
      ],
    });
    const suggestions = await owner.action(api.taxonomies.suggestTags, {
      environmentId,
      modelApiId: "Article",
      fieldApiId: "tags",
      context: { Title: "Modern CSS layout" },
      current: [terms.lifestyle],
    });
    expect(suggestions).toEqual([
      {
        id: terms.frontend,
        apiId: "frontend",
        name: "Frontend",
        path: "Tech › Web › Frontend",
        reason: "It's about CSS.",
      },
    ]);
    // The model saw the entry and the terms it may pick, not the ones already set.
    const prompt = JSON.stringify("doGenerateCalls" in model ? model.doGenerateCalls : null);
    expect(prompt).toContain("Modern CSS layout");
    expect(prompt).toContain("frontend: Tech › Web › Frontend");
    expect(prompt).not.toContain("lifestyle: Lifestyle");
  });
});
