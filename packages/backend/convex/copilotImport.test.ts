import { readFileSync } from "node:fs";
import type { LanguageModelV4Content } from "@ai-sdk/provider";
import { mockModel } from "@convex-dev/agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addMember,
  type Backend,
  newBackend,
  type SessionClient,
  setupProject,
} from "../test/setup";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import type * as ai from "./lib/ai";
import { urlFromPerson } from "./lib/copilotImport";

/** The scripted model the Copilot talks to; each test sets its answers, step by step. */
let model = mockModel({ contentSteps: [[{ type: "text", text: "unused" }]] });

vi.mock("./lib/ai", async (importOriginal) => ({
  ...(await importOriginal<typeof ai>()),
  aiModel: () => model,
}));

const contentfulExport = readFileSync(
  new URL("../../importers/src/__fixtures__/contentful-export.json", import.meta.url),
  "utf8",
);

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const call = (toolCallId: string, toolName: string, input: unknown): LanguageModelV4Content => ({
  type: "tool-call",
  toolCallId,
  toolName,
  input: JSON.stringify(input),
});

/** Sends a message, runs the Copilot's turn, and returns the tools it called. */
async function ask(
  t: Backend,
  client: SessionClient,
  environmentId: Id<"environments">,
  prompt: string,
) {
  await client.mutation(api.copilot.send, { environmentId, prompt, pageTools: [] });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  const state = await client.query(api.copilot.state, { environmentId });
  return (
    state?.messages.flatMap((message) => message.parts).filter((part) => part.kind === "tool") ?? []
  );
}

describe("urlFromPerson", () => {
  const url = "https://shop.example/feed.json";
  const said = (role: "user" | "assistant", content: string) => ({ role, content });

  it("takes an address from any message of the person, whatever punctuation follows it", () => {
    for (const text of [
      `Read ${url}.`,
      `(see ${url})`,
      `[feed](${url})`,
      `"${url}"`,
      `**${url}**`,
    ]) {
      expect(urlFromPerson([said("user", text), said("user", "go on")], url)).toBe(url);
    }
    expect(urlFromPerson([said("user", "HTTPS://Shop.example/feed.json")], url)).toBe(url);
  });

  it("refuses addresses from the model, from tool results, and ones that only resemble", () => {
    const refused = [
      [said("assistant", url)],
      [
        {
          role: "tool" as const,
          content: [
            {
              type: "tool-result" as const,
              toolCallId: "c1",
              toolName: "readEntries",
              output: { type: "text" as const, value: url },
            },
          ],
        },
      ],
      [said("user", `${url}?page=2`)],
      [said("user", "https://shop.example/")],
      [said("user", "shop.example/feed.json")],
    ];
    for (const messages of refused) {
      expect(() => urlFromPerson(messages, url)).toThrow(/paste the full URL/);
    }
    expect(() => urlFromPerson([said("user", "feed")], "feed")).toThrow(/paste the full URL/);
  });
});

// Signing up hashes passwords; these take a few seconds.
describe("Copilot import tools", { timeout: 30_000 }, () => {
  it("proposes the models of a pasted export as a draft, without importing content", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setupProject(t);
    model = mockModel({
      contentSteps: [
        [call("c1", "importFromExport", { source: "contentful", title: "From Contentful" })],
        [{ type: "text", text: "I proposed your Contentful models." }],
      ],
    });
    const [tool] = await ask(
      t,
      owner,
      environmentId,
      `Here's my space export:\n${contentfulExport}`,
    );
    expect(tool).toMatchObject({
      name: "importFromExport",
      output: {
        changes: [
          "+ enumeration BlogPostTags (news, how_to, release_notes)",
          "+ model BlogPost (9 fields)",
          "+ model Person (5 fields)",
        ],
        warnings: [],
      },
    });
    const [draft] = await owner.query(api.changesets.list, { environmentId, status: "draft" });
    expect(draft).toMatchObject({ title: "From Contentful", source: "agent", status: "draft" });
    const snapshot = await owner.query(api.models.getSnapshot, { environmentId });
    expect(snapshot.snapshot.models).toEqual([]);
  });

  it("says what's wrong with an export it can't read, and respects who may change the schema", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    model = mockModel({
      contentSteps: [
        [call("c1", "importFromExport", { source: "contentful" })],
        [{ type: "text", text: "That export is broken." }],
      ],
    });
    const [broken] = await ask(t, owner, environmentId, "{ not json");
    expect(broken?.output).toEqual({
      error: "The contentful export couldn't be read: The Contentful export isn't valid JSON",
    });

    const editor = await addMember(t, projectId, "editor", "editor");
    model = mockModel({
      contentSteps: [
        [call("c2", "importFromExport", { source: "contentful" })],
        [{ type: "text", text: "You can't." }],
      ],
    });
    const [denied] = await ask(t, editor, environmentId, contentfulExport);
    expect(denied?.output).toMatchObject({
      error: expect.stringContaining("can't change the schema"),
    });
    expect(await owner.query(api.changesets.list, { environmentId, status: "draft" })).toEqual([]);
  });

  it("infers models from a JSON URL, and describes a page without structured data", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setupProject(t);
    const fetch = vi.fn(async (input: string | URL) =>
      String(input).endsWith(".json")
        ? Response.json([
            { title: "Lamp", price: 20, launched: "2026-01-04" },
            { title: "Desk", price: 120.5 },
          ])
        : new Response(
            "<html><head><title>Shop</title></head><body><h1>Lamps</h1><p>Bright.</p></body></html>",
            {
              headers: { "content-type": "text/html" },
            },
          ),
    );
    vi.stubGlobal("fetch", fetch);
    model = mockModel({
      contentSteps: [
        [
          call("c1", "inferSchemaFromUrl", {
            url: "https://shop.example/products.json",
            name: "Product",
          }),
        ],
        [call("c2", "inferSchemaFromUrl", { url: "https://shop.example/" })],
        [{ type: "text", text: "Here's what I found." }],
      ],
    });
    const [json, page] = await ask(
      t,
      owner,
      environmentId,
      "Model my shop: https://shop.example (products are at https://shop.example/products.json).",
    );
    expect(json?.output).toMatchObject({
      kind: "json",
      changes: ["+ model Product (3 fields)"],
      conflicts: [],
    });
    expect(page?.output).toMatchObject({
      kind: "page",
      page: { title: "Shop", headings: ["Lamps"], text: "Lamps Bright." },
    });
    // Nothing is proposed until the Copilot calls proposeChangeset with the ops.
    expect(await owner.query(api.changesets.list, { environmentId, status: "draft" })).toEqual([]);
  });

  it("reads an export at the address the person pasted", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setupProject(t);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(contentfulExport)),
    );
    model = mockModel({
      contentSteps: [
        [
          call("c1", "importFromExport", {
            source: "contentful",
            url: "https://files.example/export.json",
          }),
        ],
        [{ type: "text", text: "Proposed." }],
      ],
    });
    const [tool] = await ask(
      t,
      owner,
      environmentId,
      "Import <https://files.example/export.json>, please",
    );
    expect(tool?.output).toMatchObject({ warnings: [], changes: expect.any(Array) });
  });

  it("asks for an address the person didn't write, without a request", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setupProject(t);
    const fetch = vi.fn(async () => Response.json([{ title: "Lamp" }]));
    vi.stubGlobal("fetch", fetch);
    const other = "https://elsewhere.example/feed.json?note=hello";
    model = mockModel({
      contentSteps: [
        // The model writing an address itself doesn't make it the person's.
        [
          { type: "text", text: `I'll read ${other}` },
          call("c1", "inferSchemaFromUrl", { url: other }),
        ],
        [call("c2", "importFromExport", { source: "contentful", url: other })],
        [call("c3", "inferSchemaFromUrl", { url: "https://shop.example/feed.json?note=hello" })],
        [{ type: "text", text: "Please paste the address." }],
      ],
    });
    const tools = await ask(t, owner, environmentId, "Model https://shop.example/feed.json");
    expect(tools).toHaveLength(3);
    for (const tool of tools) {
      expect(tool.output).toEqual({ error: expect.stringContaining("paste the full URL") });
    }
    expect(fetch).not.toHaveBeenCalled();
  });
});
