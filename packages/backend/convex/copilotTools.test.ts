import type { LanguageModelV4Content } from "@ai-sdk/provider";
import { mockModel } from "@convex-dev/agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addMember,
  type Backend,
  changeSchema,
  field,
  newBackend,
  postModel,
  type SessionClient,
  setupProject,
  signUp,
} from "../test/setup";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import type * as AiModule from "./lib/ai";

/**
 * AI-01: the Copilot's explainChangeset, generateSampleEntries, inferSchemaFromSample,
 * readEntries, updateEntry, createEntry and publishEntry.
 */

let model = mockModel({ contentSteps: [[{ type: "text", text: "unused" }]] });

vi.mock("./lib/ai", async (importOriginal) => ({
  ...(await importOriginal<typeof AiModule>()),
  aiModel: () => model,
}));

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const call = (toolCallId: string, toolName: string, input: unknown): LanguageModelV4Content => ({
  type: "tool-call",
  toolCallId,
  toolName,
  input: JSON.stringify(input),
});

/** A model with rich text, for the Copilot's writes. */
const articleModel = {
  id: "mdl_article",
  apiId: "Article",
  pluralApiId: "Articles",
  displayName: "Article",
  kind: "model" as const,
  titleFieldId: "fld_atitle",
  fields: [
    field({ id: "fld_atitle", apiId: "title", type: "string", required: true }),
    field({ id: "fld_abody", apiId: "body", type: "richText" }),
    field({ id: "fld_arating", apiId: "rating", type: "int" }),
  ],
};

async function setup(t: Backend) {
  const project = await setupProject(t);
  await changeSchema(project.owner, project.environmentId, [
    { op: "createModel", model: postModel },
  ]);
  return project;
}

/** Runs one Copilot turn scripted with `steps` and returns its tool outputs by tool name. */
async function turn(
  t: Backend,
  client: SessionClient,
  environmentId: Id<"environments">,
  prompt: string,
  steps: LanguageModelV4Content[][],
) {
  model = mockModel({ contentSteps: [...steps, [{ type: "text", text: "Done." }]] });
  await client.mutation(api.copilot.send, { environmentId, prompt, pageTools: [] });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  const state = await client.query(api.copilot.state, { environmentId });
  expect(state?.error).toBeNull();
  const outputs: Record<string, Record<string, unknown>> = {};
  for (const part of state?.messages.flatMap((message) => message.parts) ?? []) {
    if (part.kind === "tool") outputs[part.name] = part.output as Record<string, unknown>;
  }
  return outputs;
}

describe("Copilot tools", () => {
  it("infers a schema from a pasted CSV sample", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setup(t);
    const outputs = await turn(
      t,
      owner,
      environmentId,
      "Model these:\nName,Price,In stock\nLamp,19.5,true\nDesk,120,false",
      [[call("s1", "inferSchemaFromSample", { name: "Product" })]],
    );
    expect(outputs.inferSchemaFromSample).toMatchObject({
      conflicts: [],
      changes: expect.arrayContaining([expect.stringContaining("Product")]),
    });
    expect(JSON.stringify(outputs.inferSchemaFromSample?.ops)).toContain('"apiId":"inStock"');
  });

  it("explains a draft changeset with its effect on content", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setup(t);
    await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      data: { title: "One", rating: 2 },
    });
    await owner.mutation(api.changesets.propose, {
      environmentId,
      title: "Drop ratings",
      source: "ui",
      ops: [{ op: "deleteField", modelId: postModel.id, fieldId: "fld_rating" }],
    });
    const outputs = await turn(t, owner, environmentId, "What does it do?", [
      [call("e1", "explainChangeset", {})],
    ]);
    expect(outputs.explainChangeset).toMatchObject({
      title: "Drop ratings",
      destructive: true,
      canApply: true,
      stale: false,
      changes: [
        expect.objectContaining({
          destructive: true,
          content: "removes rating's values from every entry (1 entry)",
        }),
      ],
    });
  });

  it("creates draft sample entries through the write path, refusing invalid ones", async () => {
    const t = newBackend();
    const { owner, environmentId, projectId } = await setup(t);
    const outputs = await turn(t, owner, environmentId, "Add two sample posts", [
      [
        call("g1", "generateSampleEntries", {
          model: "Post",
          entries: [
            { title: "Hello world", rating: 4 },
            { title: "Bad", rating: "five" },
          ],
        }),
      ],
    ]);
    const result = outputs.generateSampleEntries;
    expect(result?.created).toEqual([{ id: expect.any(String), title: "Hello world" }]);
    expect(result?.failed).toEqual([
      expect.objectContaining({ index: 1, message: expect.any(String) }),
    ]);
    const posts = await owner.query(api.entries.list, {
      environmentId,
      modelApiId: "Post",
      stage: "DRAFT",
      locale: "en",
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(posts.page).toHaveLength(1);
    const published = await owner.query(api.entries.list, {
      environmentId,
      modelApiId: "Post",
      stage: "PUBLISHED",
      locale: "en",
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(published.page).toHaveLength(0);
    const audited = await t.run(async (ctx) =>
      (await ctx.db.query("auditLog").collect()).filter(
        (row) => row.projectId === projectId && row.action === "entry.create",
      ),
    );
    expect(audited.map((row) => row.actorId)).toEqual([owner.userId]);

    // Someone who can't create entries gets a refusal, not entries.
    const viewer = await addMember(t, projectId, "viewer", "viewer");
    const refused = await turn(t, viewer, environmentId, "Add a post", [
      [call("g2", "generateSampleEntries", { model: "Post", entries: [{ title: "No" }] })],
    ]);
    expect(refused.generateSampleEntries).toEqual({
      error: "The person you work for can't create entries.",
    });
  });

  it("reads a singleton without semantic search, rich text as Markdown", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setupProject(t);
    await changeSchema(owner, environmentId, [
      {
        op: "createModel",
        model: {
          id: "mdl_role",
          apiId: "Role",
          pluralApiId: "Roles",
          displayName: "Role",
          kind: "component",
          fields: [
            field({ id: "fld_company", apiId: "company", type: "string" }),
            field({ id: "fld_summary", apiId: "summary", type: "richText" }),
          ],
        },
      },
      {
        op: "createModel",
        model: {
          id: "mdl_resume",
          apiId: "Resume",
          pluralApiId: "Resumes",
          displayName: "Résumé",
          kind: "singleton",
          titleFieldId: "fld_name",
          fields: [
            field({ id: "fld_name", apiId: "name", type: "string" }),
            field({ id: "fld_about", apiId: "about", type: "richText" }),
            field({
              id: "fld_roles",
              apiId: "roles",
              type: "component",
              list: true,
              config: { allowedComponentIds: ["mdl_role"] },
            }),
          ],
        },
      },
    ]);
    const paragraph = (text: string, marks?: { type: string }[]) => ({
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text, ...(marks ? { marks } : {}) }] },
      ],
    });
    await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Resume",
      data: {
        name: "Ada",
        about: paragraph("Engineer", [{ type: "bold" }]),
        roles: [{ component: "Role", data: { company: "Acme", summary: paragraph("Built it") } }],
      },
    });

    const outputs = await turn(t, owner, environmentId, "Write a post from my résumé", [
      [call("r1", "readEntries", { model: "Resume" })],
    ]);
    expect(outputs.readEntries).toEqual({
      more: false,
      entries: [
        expect.objectContaining({
          model: "Resume",
          title: "Ada",
          stage: "DRAFT",
          published: false,
          fields: {
            name: "Ada",
            about: "**Engineer**",
            roles: [
              {
                id: expect.any(String),
                component: "Role",
                data: { company: "Acme", summary: "Built it" },
              },
            ],
          },
        }),
      ],
    });
  });

  it("edits a draft as the person, rich text from Markdown, and the edit can be undone", async () => {
    const t = newBackend();
    const { owner, environmentId, projectId } = await setupProject(t);
    await changeSchema(owner, environmentId, [{ op: "createModel", model: articleModel }]);
    const entryId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Article",
      data: { title: "Draft title", rating: 2 },
    });
    await owner.mutation(api.entries.publish, { entryId });

    const outputs = await turn(t, owner, environmentId, "Retitle it and write a body", [
      [
        call("u1", "updateEntry", {
          id: entryId,
          fields: { title: "Better title", body: "## Intro\n\nIt's **bold**.", rating: 2 },
        }),
      ],
    ]);
    expect(outputs.updateEntry).toMatchObject({
      id: entryId,
      model: "Article",
      title: "Better title",
      locale: "en",
      changes: [
        { field: "title", before: "Draft title", after: "Better title" },
        { field: "body", before: null, after: "## Intro\n\nIt's **bold**." },
      ],
      unchanged: ["rating"],
      changeId: expect.any(String),
      published: true,
    });
    const draft = await owner.query(api.entries.get, { entryId, stage: "DRAFT", locale: "en" });
    expect(draft?.data.body).toEqual({
      type: "doc",
      content: [
        { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Intro" }] },
        {
          type: "paragraph",
          content: [
            { type: "text", text: "It's " },
            { type: "text", text: "bold", marks: [{ type: "bold" }] },
            { type: "text", text: "." },
          ],
        },
      ],
    });
    // What's published stays as it was.
    const live = await owner.query(api.entries.get, { entryId, stage: "PUBLISHED", locale: "en" });
    expect(live?.data.title).toBe("Draft title");

    // The person undoes the Copilot's edit from the panel.
    const changeId = outputs.updateEntry?.changeId as Id<"draftHistory">;
    await owner.mutation(api.agentChanges.undo, { changeId });
    const undone = await owner.query(api.entries.get, { entryId, stage: "DRAFT", locale: "en" });
    expect(undone?.data).toMatchObject({ title: "Draft title", body: null });

    // Invalid values come back as errors to fix, and nothing is written.
    const invalid = await turn(t, owner, environmentId, "Rate it five", [
      [call("u2", "updateEntry", { id: entryId, fields: { title: "Nope", rating: "five" } })],
    ]);
    expect(invalid.updateEntry).toMatchObject({
      error: expect.any(String),
      errors: expect.anything(),
    });
    const kept = await owner.query(api.entries.get, { entryId, stage: "DRAFT", locale: "en" });
    expect(kept?.data.title).toBe("Draft title");

    const missing = await turn(t, owner, environmentId, "Edit that", [
      [call("u3", "updateEntry", { id: "nope", fields: { title: "X" } })],
    ]);
    expect(missing.updateEntry).toEqual({
      error: `There's no entry "nope"; readEntries gives entries' ids.`,
    });

    // Someone who can only read gets a refusal.
    const viewer = await addMember(t, projectId, "viewer", "viewer");
    const refused = await turn(t, viewer, environmentId, "Retitle it", [
      [call("u4", "updateEntry", { id: entryId, fields: { title: "No" } })],
    ]);
    expect(refused.updateEntry).toEqual({ error: "The person you work for can't edit entries." });
  });

  it("creates a draft entry, never published", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setupProject(t);
    await changeSchema(owner, environmentId, [{ op: "createModel", model: articleModel }]);
    const outputs = await turn(t, owner, environmentId, "Write a post about tiles", [
      [
        call("c1", "createEntry", {
          model: "Article",
          fields: { title: "Tiles", body: "- one\n- two" },
        }),
      ],
    ]);
    expect(outputs.createEntry).toMatchObject({
      id: expect.any(String),
      model: "Article",
      title: "Tiles",
      created: true,
      published: false,
      changes: [
        { field: "title", before: null, after: "Tiles" },
        { field: "body", before: null, after: "- one\n- two" },
      ],
    });
    const entryId = outputs.createEntry?.id as Id<"entries">;
    expect(
      await owner.query(api.entries.get, { entryId, stage: "PUBLISHED", locale: "en" }),
    ).toBeNull();
  });

  it("publishes only once the person answers in the Studio", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setupProject(t);
    await changeSchema(owner, environmentId, [{ op: "createModel", model: articleModel }]);
    const entryId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Article",
      data: { title: "Ready" },
    });
    model = mockModel({
      contentSteps: [
        [call("pub1", "publishEntry", { id: entryId })],
        [{ type: "text", text: "Published." }],
      ],
    });
    await owner.mutation(api.copilot.send, {
      environmentId,
      prompt: "Publish it",
      pageTools: [],
      page: { path: `/projects/demo/content/Article/${entryId}`, entryId, model: "Article" },
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const waiting = await owner.query(api.copilot.state, { environmentId });
    expect(waiting?.status).toBe("waitingForPage");
    expect(waiting?.messages.at(-1)?.parts).toEqual([
      expect.objectContaining({ name: "publishEntry", state: "input-available" }),
    ]);
    // Nothing is published until the person confirms; the Studio then publishes as them.
    expect(
      await owner.query(api.entries.get, { entryId, stage: "PUBLISHED", locale: "en" }),
    ).toBeNull();
    const { revision } = await owner.mutation(api.entries.publish, { entryId });
    await owner.mutation(api.copilot.pageResults, {
      environmentId,
      results: [
        { toolCallId: "pub1", tool: "publishEntry", output: { published: true, revision } },
      ],
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const done = await owner.query(api.copilot.state, { environmentId });
    expect(done?.status).toBe("idle");
    expect(done?.messages.flatMap((message) => message.parts).at(-1)).toEqual({
      kind: "text",
      text: "Published.",
    });
  });

  it("reads entries as the person may: pages, filters, hidden fields and refusals", async () => {
    const t = newBackend();
    const { owner, environmentId, projectId } = await setup(t);
    for (const [title, rating] of [
      ["One", 1],
      ["Two", 2],
      ["Three", 3],
    ] as const) {
      await owner.mutation(api.entries.create, {
        environmentId,
        modelApiId: "Post",
        data: { title, body: `About ${title}`, rating },
      });
      await vi.advanceTimersByTimeAsync(1000);
    }

    const pages = await turn(t, owner, environmentId, "Latest posts?", [
      [call("p1", "readEntries", { model: "Post", first: 2 })],
    ]);
    expect(pages.readEntries).toMatchObject({
      entries: [{ title: "Three" }, { title: "Two" }],
      more: true,
    });

    const filtered = await turn(t, owner, environmentId, "Find One", [
      [call("p2", "readEntries", { model: "Post", where: { title_contains_i: "one" } })],
    ]);
    expect(filtered.readEntries).toMatchObject({ entries: [{ title: "One" }], more: false });

    const wrong = await turn(t, owner, environmentId, "Read pages", [
      [call("p3", "readEntries", { model: "Page" })],
    ]);
    expect(wrong.readEntries).toEqual({
      error: `There's no model "Page"; getSchema lists the models' apiIds.`,
    });

    // A role that hides the body: the Copilot reads what the person reads, without it.
    const roleId = await owner.mutation(api.roles.create, {
      projectId,
      name: "No bodies",
      permissions: ["content:read"],
      fieldAccess: [{ modelId: postModel.id, fieldId: "fld_body", access: "hidden" }],
    });
    const reader = await signUp(t, "reader");
    await reader.mutation(api.instance.ensureMember, {});
    await t.run(async (ctx) => {
      await ctx.db.insert("projectMembers", { projectId, userId: reader.userId, roleId });
    });
    const limited = await turn(t, reader, environmentId, "Latest post?", [
      [call("p4", "readEntries", { model: "Post", first: 1 })],
    ]);
    expect(limited.readEntries).toMatchObject({
      entries: [{ fields: { title: "Three", rating: 3 } }],
    });
    expect(limited.readEntries).not.toMatchObject({
      entries: [{ fields: { body: expect.anything() } }],
    });
  });
});
