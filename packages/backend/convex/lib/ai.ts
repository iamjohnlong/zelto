import { APICallError, type LanguageModelV4 } from "@ai-sdk/provider";
import type { UsageHandler } from "@convex-dev/agent";
import { RetryError } from "ai";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { languageModelFor, type ModelRole } from "./aiProviders";
import { fail } from "./errors";
import { errorMessage, logEvent } from "./log";

/**
 * The language model for a model ref (`anthropic:claude-sonnet-5-5`, lib/aiProviders.ts),
 * through the deployment's key for its provider. Tests replace it with a scripted model.
 */
export function aiModel(ref: string): LanguageModelV4 {
  return languageModelFor(ref);
}

/**
 * The model a project uses for a role: its choice under Settings → AI, else the deployment's
 * (convex/aiModels.ts).
 */
export async function modelFor(
  ctx: Pick<ActionCtx, "runQuery">,
  projectId: Id<"projects">,
  role: ModelRole,
): Promise<string> {
  return await ctx.runQuery(internal.aiModels.resolve, { projectId, role });
}

/**
 * Runs a model call and turns the provider's failures (no credit, bad key, overload, no answer)
 * into an error people can read, instead of a server error with a stack trace. Everyone who may
 * use AI sees it, so it says no more than the status: the provider's address and answer are the
 * operator's, in the logs.
 */
export async function withModel<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    const cause = RetryError.isInstance(error) ? error.lastError : error;
    if (!APICallError.isInstance(cause)) throw error;
    const { statusCode, url } = cause;
    logEvent("error", "ai.provider_failed", {
      url,
      status: statusCode,
      error: errorMessage(cause),
    });
    fail(
      "CONFLICT",
      statusCode === undefined
        ? "The AI provider didn't answer"
        : `The AI provider refused the request (status ${statusCode})`,
    );
  }
}

export interface AiUse {
  projectId: Id<"projects">;
  environmentId?: Id<"environments">;
  /** The person who triggered it; agents record who started the run. */
  userId?: string;
  /** "assist" | "translate" | "altText" | "copilot" | "agent:<agentKey>" | "embeddings" | … */
  feature: string;
  /** The model's id, for results that don't report it (embeddings). */
  model?: string;
}

/** What a model call reports: AI SDK text results (`usage`) and embedding results (`tokens`). */
interface Metered {
  usage?: { inputTokens?: number; outputTokens?: number; tokens?: number };
}

/**
 * Checks the call against the project's AI budgets and the person's rate limit (lib/aiBudgets.ts)
 * and returns `use` with the person filled in from the caller's identity when absent. Throws
 * BUDGET_EXCEEDED or RATE_LIMITED. `meteredModel` does this itself; agents that record usage
 * through the Agent component's `usageHandler` call it before their turn.
 */
export async function admitAiUse(ctx: ActionCtx, use: AiUse): Promise<AiUse> {
  const { userId } = await ctx.runMutation(internal.aiUsage.admit, {
    projectId: use.projectId,
    feature: use.feature,
    ...(use.userId ? { userId: use.userId } : {}),
  });
  return userId ? { ...use, userId } : use;
}

/** The `aiUsage.record` arguments that say who and what a call was for. */
function usedBy(use: AiUse) {
  return {
    projectId: use.projectId,
    feature: use.feature,
    ...(use.environmentId ? { environmentId: use.environmentId } : {}),
    ...(use.userId ? { userId: use.userId } : {}),
  };
}

/** Checks the budget, runs the call, records token usage. Throws BUDGET_EXCEEDED when over budget. */
export async function meteredModel<T>(
  ctx: ActionCtx,
  use: AiUse,
  call: () => Promise<T & Metered>,
): Promise<T> {
  const admitted = await admitAiUse(ctx, use);
  const started = Date.now();
  let result: T & Metered;
  try {
    result = await withModel(call);
  } catch (error) {
    await ctx.runMutation(internal.aiUsage.record, {
      ...usedBy(admitted),
      model: use.model ?? "unknown",
      inputTokens: 0,
      outputTokens: 0,
      durationMs: Date.now() - started,
      outcome: "error",
    });
    throw error;
  }
  // Text results name the model that answered in `response.modelId`.
  const response: unknown = "response" in result ? result.response : undefined;
  const answeredBy =
    typeof response === "object" &&
    response !== null &&
    "modelId" in response &&
    typeof response.modelId === "string"
      ? response.modelId
      : undefined;
  await ctx.runMutation(internal.aiUsage.record, {
    ...usedBy(admitted),
    model: answeredBy ?? use.model ?? "unknown",
    inputTokens: result.usage?.inputTokens ?? result.usage?.tokens ?? 0,
    outputTokens: result.usage?.outputTokens ?? 0,
    durationMs: Date.now() - started,
    outcome: "ok",
  });
  return result;
}

/**
 * The Agent component's `usageHandler` for an admitted use (`admitAiUse`): records each step's
 * tokens as it finishes, so a turn that fails half-way still counts what it used.
 */
export function aiUsageHandler(ctx: ActionCtx, use: AiUse): UsageHandler {
  let stepStarted = Date.now();
  return async (_agentCtx, { usage, model }) => {
    const now = Date.now();
    await ctx.runMutation(internal.aiUsage.record, {
      ...usedBy(use),
      model,
      inputTokens: usage.inputTokens ?? 0,
      outputTokens: usage.outputTokens ?? 0,
      durationMs: now - stepStarted,
      outcome: "ok",
    });
    stepStarted = now;
  };
}
