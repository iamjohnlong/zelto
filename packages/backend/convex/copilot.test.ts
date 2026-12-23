import { APICallError, type LanguageModelV4Content } from "@ai-sdk/provider";
import { mockModel } from "@convex-dev/agent";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  addMember,
  type Backend,
  changeSchema,
  field,
  newBackend,
  postModel,
  setupProject,
} from "../test/setup";
import { api } from "./_generated/api";

/** The scripted model the Copilot talks to; each test sets its answers, step by step. */
let model = mockModel({ contentSteps: [[{ type: "text", text: "unused" }]] });

vi.mock("./lib/ai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lib/ai")>()),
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

async function setup(t: Backend) {
  const project = await setupProject(t);
  await changeSchema(project.owner, project.environmentId, [
    { op: "createModel", model: postModel },
  ]);
  return project;
}

async function settle(t: Backend) {
  await t.finishAllScheduledFunctions(vi.runAllTimers);
}

const PAGE_TOOLS = [
  {
    name: "snapshot",
    description: "Lists the page's components.",
    inputSchema: { type: "object", properties: {} },
  },
];

describe("Copilot", () => {
  it("reads the schema and proposes a change for a person to apply", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setup(t);
    model = mockModel({
      contentSteps: [
        [call("c1", "getSchema", {})],
        [
          call("c2", "proposeChangeset", {
            title: "Add a subtitle",
            ops: [
              {
                op: "addField",
                modelId: postModel.id,
                field: field({ id: "fld_subtitle01", apiId: "subtitle", type: "string" }),
              },
            ],
          }),
        ],
        [{ type: "text", text: "I proposed a subtitle field." }],
      ],
    });

    await owner.mutation(api.copilot.send, {
      environmentId,
      prompt: "Posts need a subtitle",
      pageTools: [],
    });
    await settle(t);

    const state = await owner.query(api.copilot.state, { environmentId });
    expect(state).toMatchObject({ status: "idle", error: null });
    const parts = state?.messages.flatMap((message) => message.parts) ?? [];
    expect(parts).toEqual([
      { kind: "text", text: "Posts need a subtitle" },
      expect.objectContaining({ kind: "tool", name: "getSchema", state: "output-available" }),
      expect.objectContaining({
        kind: "tool",
        name: "proposeChangeset",
        output: expect.objectContaining({ changes: ["+ field Post.subtitle (string)"] }),
      }),
      { kind: "text", text: "I proposed a subtitle field." },
    ]);
    const [draft] = await owner.query(api.changesets.list, { environmentId, status: "draft" });
    expect(draft).toMatchObject({
      title: "Add a subtitle",
      source: "agent",
      createdBy: owner.userId,
    });
  });

  it("waits for the page to run its tools, then goes on", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setup(t);
    model = mockModel({
      contentSteps: [
        [call("p1", "snapshot", {})],
        [{ type: "text", text: "The page has a form." }],
      ],
    });
    await owner.mutation(api.copilot.send, {
      environmentId,
      prompt: "What's on my page?",
      pageTools: PAGE_TOOLS,
    });
    await settle(t);
    const waiting = await owner.query(api.copilot.state, { environmentId });
    expect(waiting?.status).toBe("waitingForPage");
    expect(waiting?.messages.at(-1)?.parts).toEqual([
      expect.objectContaining({
        kind: "tool",
        name: "snapshot",
        toolCallId: "p1",
        state: "input-available",
      }),
    ]);
    await expect(
      owner.mutation(api.copilot.send, { environmentId, prompt: "Hello?", pageTools: PAGE_TOOLS }),
    ).rejects.toThrow();

    await owner.mutation(api.copilot.pageResults, {
      environmentId,
      results: [
        { toolCallId: "p1", tool: "snapshot", output: [{ ref: "c1", component: "input" }] },
      ],
    });
    await settle(t);
    const done = await owner.query(api.copilot.state, { environmentId });
    expect(done?.status).toBe("idle");
    expect(done?.messages.flatMap((message) => message.parts).at(-1)).toEqual({
      kind: "text",
      text: "The page has a form.",
    });
  });

  it("can't propose schema changes for someone who can't make them", async () => {
    const t = newBackend();
    const { projectId, environmentId } = await setup(t);
    const editor = await addMember(t, projectId, "editor", "editor");
    model = mockModel({
      contentSteps: [
        [call("c1", "proposeChangeset", { title: "Nope", ops: [] })],
        [{ type: "text", text: "You can't change the schema." }],
      ],
    });
    await editor.mutation(api.copilot.send, {
      environmentId,
      prompt: "Add a field",
      pageTools: [],
    });
    await settle(t);
    const state = await editor.query(api.copilot.state, { environmentId });
    const proposal = state?.messages
      .flatMap((message) => message.parts)
      .find((part) => part.kind === "tool");
    expect(proposal).toMatchObject({ output: { error: expect.stringContaining("can't change") } });
    expect(await editor.query(api.changesets.list, { environmentId, status: "draft" })).toEqual([]);
  });

  it("says the provider refused, without its address or answer", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setup(t);
    model = mockModel({ contentSteps: [[{ type: "text", text: "unused" }]] });
    const refusal = new APICallError({
      message: "Bad key at models.intranet.example",
      url: "http://models.intranet.example/v1/chat",
      requestBodyValues: {},
      statusCode: 401,
      isRetryable: false,
    });
    const fails = () => Promise.reject(refusal);
    Object.assign(model, { doGenerate: fails, doStream: fails });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => log.mockRestore());
    await owner.mutation(api.copilot.send, { environmentId, prompt: "Hello", pageTools: [] });
    await settle(t);
    expect(await owner.query(api.copilot.state, { environmentId })).toMatchObject({
      status: "idle",
      error: "The AI provider refused the request (status 401)",
    });
    expect(JSON.stringify(log.mock.calls)).toContain("models.intranet.example");
  });
});
