import { mockModel } from "@convex-dev/agent";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { addMember, newBackend, setupProject } from "../test/setup";
import { api, internal } from "./_generated/api";
import { anthropicModel, openAiModel } from "./lib/aiProviders";

/** The model refs the features asked for, in order; each answers with a scripted reply. */
const asked: string[] = [];
vi.mock("./lib/ai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lib/ai")>()),
  aiModel: (ref: string) => {
    asked.push(ref);
    return mockModel({ contentSteps: [[{ type: "text", text: "Done." }]] });
  },
}));

beforeEach(() => {
  asked.length = 0;
  vi.useFakeTimers();
  vi.stubEnv("ANTHROPIC_API_KEY", "test-anthropic");
  vi.stubEnv("OPENAI_API_KEY", "test-openai");
  vi.stubEnv("ZELTO_AI_COMPATIBLE_URL", "");
  vi.stubEnv("ZELTO_AI_MODEL", "");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function setup() {
  const t = newBackend();
  const project = await setupProject(t);
  const settle = () => t.finishAllScheduledFunctions(vi.runAllTimers);
  return { t, ...project, settle };
}

describe("model lists", () => {
  it("groups each provider's models by family and version", () => {
    expect(
      anthropicModel({
        id: "claude-sonnet-4-5-20250929",
        display_name: "Claude Sonnet 4.5",
        created_at: "2025-09-29T00:00:00Z",
      }),
    ).toMatchObject({ family: "Claude Sonnet", version: "4.5" });
    expect(openAiModel({ id: "gpt-5-mini" })).toMatchObject({ family: "GPT mini", version: "5" });
    expect(openAiModel({ id: "gpt-4.1-2025-04-14" })).toMatchObject({
      family: "GPT",
      version: "4.1 (2025-04-14)",
    });
    expect(openAiModel({ id: "o4-mini" })).toMatchObject({ family: "o mini", version: "4" });
    // Not chat models.
    expect(openAiModel({ id: "text-embedding-3-small" })).toBeNull();
    expect(openAiModel({ id: "gpt-4o-mini-tts" })).toBeNull();
  });

  it("fetches the configured providers' lists, and keeps the last one when a fetch fails", async () => {
    const { t, owner, projectId, settle } = await setup();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.includes("anthropic")
          ? Response.json({
              data: [{ id: "claude-opus-5-5", display_name: "Claude Opus 5.5" }],
            })
          : Response.json({ data: [{ id: "gpt-5", created: 1 }, { id: "whisper-1" }] }),
      ),
    );
    await owner.mutation(api.aiModels.refresh, { projectId });
    await settle();

    let options = await owner.query(api.aiModels.options, { projectId });
    expect(options.models.map((model) => model.ref)).toEqual(
      expect.arrayContaining(["anthropic:claude-opus-5-5", "openai:gpt-5"]),
    );
    expect(options.models.some((model) => model.id === "whisper-1")).toBe(false);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("nope", { status: 401 })),
    );
    await t.action(internal.aiModels.fetchCatalogs, {});
    options = await owner.query(api.aiModels.options, { projectId });
    expect(options.providers.find((provider) => provider.id === "anthropic")?.error).toMatch(/401/);
    expect(options.models.map((model) => model.ref)).toContain("anthropic:claude-opus-5-5");
  });

  it("says a provider didn't answer without its address, which only the log has", async () => {
    const { t, owner, projectId } = await setup();
    vi.stubEnv("ZELTO_AI_COMPATIBLE_URL", "http://models.intranet.example:11434/v1");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        throw new TypeError(`connect ECONNREFUSED ${url}`);
      }),
    );
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    onTestFinished(() => log.mockRestore());
    await t.action(internal.aiModels.fetchCatalogs, {});
    const options = await owner.query(api.aiModels.options, { projectId });
    const compatible = options.providers.find((provider) => provider.id === "compatible");
    expect(compatible).toMatchObject({ configured: true, error: "The provider didn't answer" });
    expect(JSON.stringify(options)).not.toContain("intranet");
    expect(JSON.stringify(log.mock.calls)).toContain("models.intranet.example");
  });
});

describe("project models", () => {
  it("runs quick tasks on the project's model, and falls back when its provider goes", async () => {
    const { owner, projectId } = await setup();
    await owner.mutation(api.aiModels.save, {
      projectId,
      copilot: null,
      assist: "openai:gpt-5-mini",
      allowed: null,
    });
    let options = await owner.query(api.aiModels.options, { projectId });
    expect(options.defaults).toEqual({
      copilot: "anthropic:claude-sonnet-5-5",
      assist: "openai:gpt-5-mini",
    });

    vi.stubEnv("OPENAI_API_KEY", "");
    options = await owner.query(api.aiModels.options, { projectId });
    expect(options.defaults.assist).toBe("anthropic:claude-haiku-5-5");
  });

  it("refuses a provider the deployment hasn't set up, and members can't change models", async () => {
    const { t, owner, projectId } = await setup();
    await expect(
      owner.mutation(api.aiModels.save, {
        projectId,
        copilot: "compatible:llama3",
        assist: null,
        allowed: null,
      }),
    ).rejects.toThrow(/isn't set up/);
    const editor = await addMember(t, projectId, "editor", "editor");
    await expect(
      editor.mutation(api.aiModels.save, {
        projectId,
        copilot: null,
        assist: null,
        allowed: null,
      }),
    ).rejects.toThrow();
  });
});

describe("the Copilot's model", () => {
  it("is picked when a conversation starts, and moves only within its provider", async () => {
    const { owner, environmentId, settle } = await setup();
    const send = (model?: string) =>
      owner.mutation(api.copilot.send, {
        environmentId,
        prompt: "Hello",
        pageTools: [],
        ...(model ? { model } : {}),
      });

    await send("anthropic:claude-opus-5-5");
    await settle();
    expect((await owner.query(api.copilot.state, { environmentId }))?.model).toBe(
      "anthropic:claude-opus-5-5",
    );
    // Another Claude: fine.
    await send("anthropic:claude-sonnet-5-5");
    await settle();
    // No pick: it keeps the conversation's model.
    await send();
    await settle();
    expect(asked).toEqual([
      "anthropic:claude-opus-5-5",
      "anthropic:claude-sonnet-5-5",
      "anthropic:claude-sonnet-5-5",
    ]);
    // Another provider: only in a new conversation.
    await expect(send("openai:gpt-5")).rejects.toThrow(/Start a new chat/);
    await owner.mutation(api.copilot.reset, { environmentId });
    await send("openai:gpt-5");
    await settle();
    expect(asked.at(-1)).toBe("openai:gpt-5");
  });

  it("only offers members the models the project allows", async () => {
    const { owner, projectId, environmentId } = await setup();
    await owner.mutation(api.aiModels.save, {
      projectId,
      copilot: "anthropic:claude-sonnet-5-5",
      assist: null,
      allowed: ["anthropic:claude-opus-5-5"],
    });
    const options = await owner.query(api.aiModels.options, { projectId });
    expect(options.pickable?.sort()).toEqual([
      "anthropic:claude-opus-5-5",
      "anthropic:claude-sonnet-5-5",
    ]);
    await expect(
      owner.mutation(api.copilot.send, {
        environmentId,
        prompt: "Hi",
        pageTools: [],
        model: "openai:gpt-5",
      }),
    ).rejects.toThrow(/doesn't allow/);
  });

  it("gives way to the project's default once the project stops allowing it", async () => {
    const { owner, projectId, environmentId, settle } = await setup();
    const send = (model?: string) =>
      owner.mutation(api.copilot.send, {
        environmentId,
        prompt: "Hello",
        pageTools: [],
        ...(model ? { model } : {}),
      });
    const allow = (copilot: string, allowed: string[]) =>
      owner.mutation(api.aiModels.save, { projectId, copilot, assist: null, allowed });
    const state = () => owner.query(api.copilot.state, { environmentId });

    await send("anthropic:claude-opus-5-5");
    await settle();
    // Still allowed: it keeps its model.
    await allow("anthropic:claude-sonnet-5-5", ["anthropic:claude-opus-5-5"]);
    expect((await state())?.modelAllowed).toBe(true);
    await send();
    await settle();
    expect(asked.at(-1)).toBe("anthropic:claude-opus-5-5");

    // Not any more, also for a turn that's already waiting to run.
    await send();
    await allow("anthropic:claude-sonnet-5-5", ["anthropic:claude-haiku-5-5"]);
    await settle();
    expect(asked.at(-1)).toBe("anthropic:claude-sonnet-5-5");
    expect(await state()).toMatchObject({
      model: "anthropic:claude-opus-5-5",
      modelAllowed: false,
    });
    await send();
    await settle();
    expect(asked.at(-1)).toBe("anthropic:claude-sonnet-5-5");
    expect(await state()).toMatchObject({
      model: "anthropic:claude-sonnet-5-5",
      modelAllowed: true,
    });
  });

  it("asks for a new chat when the default is another provider's", async () => {
    const { owner, projectId, environmentId, settle } = await setup();
    const send = (model?: string) =>
      owner.mutation(api.copilot.send, {
        environmentId,
        prompt: "Hello",
        pageTools: [],
        ...(model ? { model } : {}),
      });
    await send("anthropic:claude-opus-5-5");
    await settle();
    await send();
    await owner.mutation(api.aiModels.save, {
      projectId,
      copilot: "openai:gpt-5",
      assist: null,
      allowed: ["openai:gpt-5", "anthropic:claude-haiku-5-5"],
    });
    // The waiting turn ends with the reason instead of running on either model.
    await settle();
    expect(asked).toEqual(["anthropic:claude-opus-5-5"]);
    expect(await owner.query(api.copilot.state, { environmentId })).toMatchObject({
      status: "idle",
      error: expect.stringMatching(/Start a new chat/),
    });
    await expect(send()).rejects.toThrow(/Start a new chat/);
    // An allowed model of the conversation's own provider carries it on.
    await send("anthropic:claude-haiku-5-5");
    await settle();
    expect(asked.at(-1)).toBe("anthropic:claude-haiku-5-5");
  });
});
