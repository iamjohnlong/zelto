import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type QueryCtx,
} from "./_generated/server";
import { requirePermission } from "./lib/access";
import {
  configuredProviders,
  deploymentDefault,
  fetchModels,
  isConfigured,
  type ModelInfo,
  ModelListError,
  type ModelRole,
  modelRef,
  normalizeRef,
  PROVIDER_IDS,
  parseModelRef,
  providerName,
} from "./lib/aiProviders";
import { audit } from "./lib/audit";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { errorMessage, logEvent } from "./lib/log";

/**
 * The language models a project uses (docs/AI.md): the configured providers' models, fetched
 * daily and on Refresh, the project's defaults for the Copilot and for quick tasks, and the
 * models members may pick when they start a conversation.
 */

async function settingsOf(ctx: Pick<QueryCtx, "db">, projectId: Id<"projects">) {
  return await ctx.db
    .query("aiModelSettings")
    .withIndex("by_project", (q) => q.eq("projectId", projectId))
    .unique();
}

/** A saved ref, while its provider is still set up on the deployment. */
const usable = (ref: string | undefined) =>
  ref !== undefined && isConfigured(parseModelRef(ref).provider) ? ref : undefined;

function resolveRole(saved: Doc<"aiModelSettings"> | null, role: ModelRole): string {
  return usable(saved?.[role]) ?? deploymentDefault(role);
}

/** The model a project uses for a role: its choice, else the deployment's (lib/ai.ts `modelFor`). */
export const resolve = internalQuery({
  args: { projectId: v.id("projects"), role: v.union(v.literal("copilot"), v.literal("assist")) },
  returns: v.string(),
  handler: async (ctx, { projectId, role }) => resolveRole(await settingsOf(ctx, projectId), role),
});

/**
 * The model a member's conversation uses: the one they picked, if its provider is set up and the
 * project allows it, else the project's Copilot model.
 */
export async function pickCopilotModel(
  ctx: Pick<QueryCtx, "db">,
  projectId: Id<"projects">,
  requested: string | undefined,
): Promise<string> {
  const saved = await settingsOf(ctx, projectId);
  if (requested === undefined) return resolveRole(saved, "copilot");
  const ref = normalizeRef(requested);
  const { provider } = parseModelRef(ref);
  if (!isConfigured(provider)) {
    fail("VALIDATION_FAILED", `${providerName(provider)} isn't set up on this deployment`);
  }
  if (saved?.allowed && !allowedRefs(saved).includes(ref)) {
    fail("FORBIDDEN", "This project doesn't allow that model; pick another under the model menu");
  }
  return ref;
}

/**
 * The model a started conversation goes on with: its own (`stored`; none is the deployment's)
 * while its provider is set up and the project allows it, else the project's Copilot model.
 */
export async function conversationModel(
  ctx: Pick<QueryCtx, "db">,
  projectId: Id<"projects">,
  stored: string | undefined,
): Promise<{ model: string; allowed: boolean }> {
  const saved = await settingsOf(ctx, projectId);
  const own = normalizeRef(stored ?? deploymentDefault("copilot"));
  const fallback = resolveRole(saved, "copilot");
  const allowed =
    own === fallback ||
    (usable(own) !== undefined && (!saved?.allowed || allowedRefs(saved).includes(own)));
  return { model: allowed ? own : fallback, allowed };
}

/** The refs members may pick: the allowed list and the project's defaults. */
function allowedRefs(saved: Doc<"aiModelSettings">): string[] {
  return [
    ...new Set([
      ...(saved.allowed ?? []),
      ...[saved.copilot, saved.assist].filter((ref) => ref !== undefined),
    ]),
  ];
}

const modelOptionV = v.object({
  ref: v.string(),
  provider: v.string(),
  providerName: v.string(),
  id: v.string(),
  name: v.string(),
  family: v.string(),
  version: v.string(),
});

/**
 * The models to pick from: every configured provider's, with the project's defaults and what
 * members may pick (`allowed`, null for any). Saved refs a catalog doesn't list yet (before the
 * first fetch) are listed too, by id.
 */
export const options = query({
  args: { projectId: v.id("projects") },
  returns: v.object({
    providers: v.array(
      v.object({
        id: v.string(),
        name: v.string(),
        configured: v.boolean(),
        fetchedAt: v.union(v.number(), v.null()),
        error: v.union(v.string(), v.null()),
      }),
    ),
    models: v.array(modelOptionV),
    defaults: v.object({ copilot: v.string(), assist: v.string() }),
    saved: v.object({
      copilot: v.union(v.string(), v.null()),
      assist: v.union(v.string(), v.null()),
      allowed: v.union(v.array(v.string()), v.null()),
    }),
    /** What members may pick for a conversation: refs, or null for every listed model. */
    pickable: v.union(v.array(v.string()), v.null()),
  }),
  handler: async (ctx, { projectId }) => {
    await requirePermission(ctx, projectId, "content:read");
    const saved = await settingsOf(ctx, projectId);
    const configured = configuredProviders();
    const catalogs = await ctx.db.query("aiModelCatalog").collect();
    const providers = PROVIDER_IDS.map((id) => {
      const catalog = catalogs.find((row) => row.provider === id);
      return {
        id,
        name: providerName(id),
        configured: configured.includes(id),
        fetchedAt: catalog?.fetchedAt ?? null,
        error: catalog?.error ?? null,
      };
    });
    const models: (typeof modelOptionV.type)[] = [];
    for (const provider of configured) {
      const catalog = catalogs.find((row) => row.provider === provider);
      for (const model of catalog?.models ?? []) {
        models.push({
          ref: modelRef(provider, model.id),
          provider,
          providerName: providerName(provider),
          id: model.id,
          name: model.name,
          family: model.family,
          version: model.version,
        });
      }
    }
    const defaults = {
      copilot: resolveRole(saved, "copilot"),
      assist: resolveRole(saved, "assist"),
    };
    const known = [defaults.copilot, defaults.assist, ...(saved?.allowed ?? [])].filter(
      (ref) => usable(ref) !== undefined,
    );
    for (const ref of known) {
      if (models.some((model) => model.ref === ref)) continue;
      const { provider, model } = parseModelRef(ref);
      models.push({
        ref,
        provider,
        providerName: providerName(provider),
        id: model,
        name: model,
        family: model,
        version: "",
      });
    }
    return {
      providers,
      models,
      defaults,
      saved: {
        copilot: saved?.copilot ?? null,
        assist: saved?.assist ?? null,
        allowed: saved?.allowed ?? null,
      },
      pickable: saved?.allowed ? allowedRefs(saved).filter((ref) => usable(ref)) : null,
    };
  },
});

/** Saves the project's models; null leaves a role to the deployment, or lets members pick any. */
export const save = mutation({
  args: {
    projectId: v.id("projects"),
    copilot: v.union(v.string(), v.null()),
    assist: v.union(v.string(), v.null()),
    allowed: v.union(v.array(v.string()), v.null()),
  },
  returns: v.null(),
  handler: async (ctx, { projectId, copilot, assist, allowed }) => {
    const { userId } = await requirePermission(ctx, projectId, "settings:write");
    const check = (ref: string, path: string) => {
      const normal = normalizeRef(ref);
      const { provider, model } = parseModelRef(normal);
      if (!model.trim()) {
        fail("VALIDATION_FAILED", "Choose a model", {
          errors: [{ path, code: "required", message: "Choose a model" }],
        });
      }
      if (!isConfigured(provider)) {
        fail("VALIDATION_FAILED", `${providerName(provider)} isn't set up on this deployment`, {
          errors: [{ path, code: "provider", message: "That provider isn't set up" }],
        });
      }
      return normal;
    };
    const value = {
      copilot: copilot === null ? undefined : check(copilot, "copilot"),
      assist: assist === null ? undefined : check(assist, "assist"),
      allowed:
        allowed === null ? undefined : [...new Set(allowed.map((ref) => check(ref, "allowed")))],
      updatedBy: userId,
    };
    if (value.allowed?.length === 0) {
      fail("VALIDATION_FAILED", "Allow at least one model, or let members pick any", {
        errors: [{ path: "allowed", code: "min", message: "Allow at least one model" }],
      });
    }
    const existing = await settingsOf(ctx, projectId);
    if (existing) await ctx.db.replace(existing._id, { projectId, ...value });
    else await ctx.db.insert("aiModelSettings", { projectId, ...value });
    await audit(ctx, {
      projectId,
      actorId: userId,
      action: "aiModels.update",
      targetType: "project",
      targetId: projectId,
      details: { copilot, assist, allowed },
    });
    return null;
  },
});

/** Fetches the providers' model lists again now (Settings → AI's Refresh). */
export const refresh = mutation({
  args: { projectId: v.id("projects") },
  returns: v.null(),
  handler: async (ctx, { projectId }) => {
    await requirePermission(ctx, projectId, "settings:write");
    await ctx.scheduler.runAfter(0, internal.aiModels.fetchCatalogs, {});
    return null;
  },
});

/** Fetches each configured provider's models (daily, crons.ts, and on Refresh). */
export const fetchCatalogs = internalAction({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    for (const provider of configuredProviders()) {
      try {
        const models = await fetchModels(provider);
        await ctx.runMutation(internal.aiModels.storeCatalog, { provider, models });
      } catch (error) {
        const known = error instanceof ModelListError ? error : null;
        logEvent("warn", "ai.models_failed", {
          provider,
          error: known?.detail ?? errorMessage(error),
        });
        await ctx.runMutation(internal.aiModels.storeCatalog, {
          provider,
          error: known?.message ?? "The provider's model list couldn't be read",
        });
      }
    }
    return null;
  },
});

export const storeCatalog = internalMutation({
  args: {
    provider: v.string(),
    models: v.optional(
      v.array(
        v.object({
          id: v.string(),
          name: v.string(),
          family: v.string(),
          version: v.string(),
          createdAt: v.optional(v.number()),
        }),
      ),
    ),
    error: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { provider, models, error }) => {
    const existing = await ctx.db
      .query("aiModelCatalog")
      .withIndex("by_provider", (q) => q.eq("provider", provider))
      .unique();
    // A failed fetch keeps the last list, with why it couldn't be refreshed.
    const value = {
      provider,
      models: models ?? existing?.models ?? ([] as ModelInfo[]),
      fetchedAt: models ? Date.now() : (existing?.fetchedAt ?? Date.now()),
      ...(error ? { error } : {}),
    };
    if (existing) await ctx.db.replace(existing._id, value);
    else await ctx.db.insert("aiModelCatalog", value);
    return null;
  },
});
