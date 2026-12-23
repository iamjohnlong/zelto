import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { fail } from "./errors";
import { errorMessage } from "./log";

/**
 * The language-model providers AI features can use, set up by the deployment's env vars, and
 * the models people pick from them (docs/AI.md):
 * - Anthropic: `ANTHROPIC_API_KEY`;
 * - OpenAI: `OPENAI_API_KEY`;
 * - any OpenAI-compatible server (OpenRouter, a local Ollama, …): `ZELTO_AI_COMPATIBLE_URL`,
 *   with `ZELTO_AI_COMPATIBLE_KEY` when it needs one and `ZELTO_AI_COMPATIBLE_NAME` to name it.
 *
 * A model is named by a ref, `<provider>:<model id>` (`anthropic:claude-sonnet-5-5`). A bare id
 * is Anthropic's, as `ZELTO_AI_MODEL` and `ZELTO_AI_FAST_MODEL` have always been.
 */

export const PROVIDER_IDS = ["anthropic", "openai", "compatible"] as const;
export type ProviderId = (typeof PROVIDER_IDS)[number];

/** What a model does: the Copilot's conversations, or quick tasks (Assist, translation, agents). */
export type ModelRole = "copilot" | "assist";

const DEFAULTS: Record<ModelRole, string> = {
  copilot: "anthropic:claude-sonnet-5-5",
  assist: "anthropic:claude-haiku-5-5",
};

export interface ModelInfo {
  /** The provider's id for the model. */
  id: string;
  /** How the provider names it, or the id. */
  name: string;
  /** The model without its version (Claude Sonnet, GPT mini), to group versions under. */
  family: string;
  /** The version within the family (5.5, 4.1 (2025-04-14)), or "" when there's none. */
  version: string;
  createdAt?: number;
}

export function providerName(provider: ProviderId): string {
  if (provider === "anthropic") return "Anthropic";
  if (provider === "openai") return "OpenAI";
  return process.env.ZELTO_AI_COMPATIBLE_NAME || "OpenAI-compatible";
}

/** Whether the deployment has what a provider needs: its key, or the compatible server's URL. */
export function isConfigured(provider: ProviderId): boolean {
  if (provider === "anthropic") return Boolean(process.env.ANTHROPIC_API_KEY);
  if (provider === "openai") return Boolean(process.env.OPENAI_API_KEY);
  return Boolean(process.env.ZELTO_AI_COMPATIBLE_URL);
}

export const configuredProviders = (): ProviderId[] => PROVIDER_IDS.filter(isConfigured);

export function parseModelRef(ref: string): { provider: ProviderId; model: string } {
  const colon = ref.indexOf(":");
  const prefix = colon === -1 ? "" : ref.slice(0, colon);
  const provider = PROVIDER_IDS.find((id) => id === prefix);
  if (!provider) return { provider: "anthropic", model: ref };
  return { provider, model: ref.slice(colon + 1) };
}

export const modelRef = (provider: ProviderId, model: string) => `${provider}:${model}`;

/** A ref in its full form, so `claude-sonnet-5-5` and `anthropic:claude-sonnet-5-5` compare equal. */
export function normalizeRef(ref: string): string {
  const { provider, model } = parseModelRef(ref);
  return modelRef(provider, model);
}

/** The deployment's model for a role: `ZELTO_AI_MODEL` / `ZELTO_AI_FAST_MODEL`, else Claude. */
export function deploymentDefault(role: ModelRole): string {
  const set = role === "copilot" ? process.env.ZELTO_AI_MODEL : process.env.ZELTO_AI_FAST_MODEL;
  return normalizeRef(set || DEFAULTS[role]);
}

/** The model for a ref, through its provider's key. Fails, in words, when the provider isn't set up. */
export function languageModelFor(ref: string): LanguageModelV4 {
  const { provider, model } = parseModelRef(ref);
  if (provider === "anthropic") {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      fail(
        "CONFLICT",
        "AI isn't set up: set ANTHROPIC_API_KEY on the Convex deployment (npx convex env set ANTHROPIC_API_KEY …)",
      );
    }
    return createAnthropic({ apiKey })(model);
  }
  if (provider === "openai") {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) {
      fail("CONFLICT", "OpenAI isn't set up: set OPENAI_API_KEY on the Convex deployment");
    }
    return createOpenAI({ apiKey })(model);
  }
  const baseURL = process.env.ZELTO_AI_COMPATIBLE_URL;
  if (!baseURL) {
    fail(
      "CONFLICT",
      "The OpenAI-compatible provider isn't set up: set ZELTO_AI_COMPATIBLE_URL on the Convex deployment",
    );
  }
  // Chat Completions: what OpenAI-compatible servers implement.
  return createOpenAI({
    baseURL,
    apiKey: process.env.ZELTO_AI_COMPATIBLE_KEY || "unused",
    name: "compatible",
  }).chat(model);
}

// --- Catalogs -------------------------------------------------------------------------------

const VERSION_AT_END = /^(.*?)\s+v?(\d+(?:\.\d+)*)$/;

/** Anthropic names its models "Claude Sonnet 4.5": the family, then the version. */
export function anthropicModel(raw: { id: string; display_name?: string; created_at?: string }) {
  const name = raw.display_name || raw.id;
  const match = VERSION_AT_END.exec(name);
  const created = raw.created_at ? Date.parse(raw.created_at) : Number.NaN;
  return {
    id: raw.id,
    name,
    family: match?.[1] ?? name,
    version: match?.[2] ?? "",
    ...(Number.isFinite(created) ? { createdAt: created } : {}),
  } satisfies ModelInfo;
}

/** OpenAI's chat models; its list also holds embeddings, speech, images and moderation. */
const OPENAI_CHAT = /^(gpt-|o\d|chatgpt-)/;
const OPENAI_NOT_CHAT =
  /(audio|realtime|transcribe|tts|image|embedding|search|moderation|instruct|codex|computer-use|dall-e|whisper)/;
const DATED = /^(.*?)-(\d{4}-\d{2}-\d{2})$/;
const OPENAI_FAMILY = /^(gpt|o|chatgpt)-?(\d+(?:\.\d+)?[a-z]?)(.*)$/;

/** OpenAI's ids carry the family and version together: gpt-5-mini, gpt-4.1-2025-04-14, o3. */
export function openAiModel(raw: { id: string; created?: number }): ModelInfo | null {
  if (!OPENAI_CHAT.test(raw.id) || OPENAI_NOT_CHAT.test(raw.id)) return null;
  const dated = DATED.exec(raw.id);
  const base = dated?.[1] ?? raw.id;
  const match = OPENAI_FAMILY.exec(base);
  const prefix = match?.[1] === "gpt" ? "GPT" : match?.[1] === "chatgpt" ? "ChatGPT" : "o";
  const rest = (match?.[3] ?? "").replace(/-/g, " ").trim();
  return {
    id: raw.id,
    name: raw.id,
    family: match ? [prefix, rest].filter(Boolean).join(" ") : raw.id,
    version: match ? `${match[2]}${dated ? ` (${dated[2]})` : ""}` : "",
    ...(raw.created ? { createdAt: raw.created * 1000 } : {}),
  };
}

/** A compatible server's models have no common naming: each is its own family. */
export const compatibleModel = (raw: { id: string }): ModelInfo => ({
  id: raw.id,
  name: raw.id,
  family: raw.id,
  version: "",
});

/**
 * A provider didn't give its model list. Every member's model picker can show the message: the
 * provider's address and answer are the operator's, in `detail` for the logs.
 */
export class ModelListError extends Error {
  constructor(
    message: string,
    readonly detail: string,
  ) {
    super(message);
  }
}

async function listing(url: string, headers: Record<string, string>): Promise<unknown[]> {
  let response: Response;
  try {
    response = await fetch(url, { headers });
  } catch (error) {
    throw new ModelListError("The provider didn't answer", `${url}: ${errorMessage(error)}`);
  }
  if (!response.ok) {
    throw new ModelListError(
      `The provider answered ${response.status}`,
      `${url} answered ${response.status} ${response.statusText}`.trim(),
    );
  }
  const body: unknown = await response.json();
  const data =
    typeof body === "object" && body !== null && "data" in body
      ? (body as { data: unknown }).data
      : [];
  return Array.isArray(data) ? data : [];
}

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

/** The models a provider offers this deployment's key, newest first. */
export async function fetchModels(provider: ProviderId): Promise<ModelInfo[]> {
  let models: ModelInfo[];
  if (provider === "anthropic") {
    const rows = await listing("https://api.anthropic.com/v1/models?limit=1000", {
      "x-api-key": process.env.ANTHROPIC_API_KEY ?? "",
      "anthropic-version": "2023-06-01",
    });
    models = rows.map((row) => {
      const raw = asRecord(row);
      return anthropicModel({
        id: String(raw.id ?? ""),
        display_name: typeof raw.display_name === "string" ? raw.display_name : undefined,
        created_at: typeof raw.created_at === "string" ? raw.created_at : undefined,
      });
    });
  } else if (provider === "openai") {
    const rows = await listing("https://api.openai.com/v1/models", {
      authorization: `Bearer ${process.env.OPENAI_API_KEY ?? ""}`,
    });
    models = rows.flatMap((row) => {
      const raw = asRecord(row);
      const model = openAiModel({
        id: String(raw.id ?? ""),
        created: typeof raw.created === "number" ? raw.created : undefined,
      });
      return model ? [model] : [];
    });
  } else {
    const base = (process.env.ZELTO_AI_COMPATIBLE_URL ?? "").replace(/\/+$/, "");
    const key = process.env.ZELTO_AI_COMPATIBLE_KEY;
    const rows = await listing(`${base}/models`, key ? { authorization: `Bearer ${key}` } : {});
    models = rows.map((row) => compatibleModel({ id: String(asRecord(row).id ?? "") }));
  }
  return models
    .filter((model) => model.id)
    .sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0) || a.id.localeCompare(b.id));
}
