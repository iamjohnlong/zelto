import { v } from "convex/values";
import { requirePermission } from "./lib/access";
import { audit } from "./lib/audit";
import { assertReadsEverything } from "./lib/contentRules";
import { cacheTag, enqueuePurge } from "./lib/delivery";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { loadSnapshot } from "./lib/snapshot";

/**
 * Public Content API access (SEC-06): which models of an environment anyone may read over
 * GraphQL and REST without a token, and in which stages. Such requests name the project (and
 * optionally the environment) and are read-only; see `lib/publicAccess.ts`.
 */

const accessModelV = v.object({ modelId: v.string(), stages: v.array(v.string()) });

/** The environment's public models; an empty list when nothing is public. */
export const get = query({
  args: { environmentId: v.id("environments") },
  returns: v.object({
    models: v.array(accessModelV),
    updatedAt: v.union(v.number(), v.null()),
  }),
  handler: async (ctx, { environmentId }) => {
    const environment = await ctx.db.get(environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    await requirePermission(ctx, environment.projectId, "settings:read");
    const row = await ctx.db
      .query("publicAccess")
      .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
      .unique();
    return { models: row?.models ?? [], updatedAt: row?._creationTime ?? null };
  },
});

/** Replaces the environment's public models. Models with no stages are left out. */
export const update = mutation({
  args: { environmentId: v.id("environments"), models: v.array(accessModelV) },
  returns: v.null(),
  handler: async (ctx, { environmentId, models }) => {
    const environment = await ctx.db.get(environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    const { userId } = await requirePermission(ctx, environment.projectId, "settings:write");
    await assertReadsEverything(ctx, environment.projectId, userId, "change public access");
    const snapshot = await loadSnapshot(ctx, environmentId);
    const next: { modelId: string; stages: string[] }[] = [];
    for (const entry of models) {
      const model = snapshot.models.find((candidate) => candidate.id === entry.modelId);
      if (!model || model.kind === "component") {
        fail("VALIDATION_FAILED", `Model "${entry.modelId}" doesn't exist`);
      }
      if (next.some((existing) => existing.modelId === entry.modelId)) {
        fail("VALIDATION_FAILED", `${model.displayName} is listed twice`);
      }
      for (const stage of entry.stages) {
        if (!environment.stages.some((candidate) => candidate.apiId === stage)) {
          fail("VALIDATION_FAILED", `Stage "${stage}" doesn't exist`);
        }
      }
      const stages = environment.stages
        .map((stage) => stage.apiId)
        .filter((stage) => entry.stages.includes(stage));
      if (stages.length > 0) next.push({ modelId: entry.modelId, stages });
    }

    const row = await ctx.db
      .query("publicAccess")
      .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
      .unique();
    // Rows are replaced rather than patched, so `_creationTime` is when access last changed.
    if (row) await ctx.db.delete(row._id);
    if (next.length > 0) {
      await ctx.db.insert("publicAccess", {
        projectId: environment.projectId,
        environmentId,
        models: next,
        updatedBy: userId,
      });
    }
    const apiIdOf = (modelId: string) =>
      snapshot.models.find((model) => model.id === modelId)?.apiId ?? modelId;
    await audit(ctx, {
      projectId: environment.projectId,
      environmentId,
      actorId: userId,
      action: "publicAccess.update",
      targetType: "environment",
      targetId: environmentId,
      details: {
        before: (row?.models ?? []).map((m) => ({ model: apiIdOf(m.modelId), stages: m.stages })),
        after: next.map((m) => ({ model: apiIdOf(m.modelId), stages: m.stages })),
      },
    });
    // CDN purges (lib/delivery.ts): public reads cached before may no longer be public.
    const tags = [cacheTag.environment(environmentId)];
    await enqueuePurge(ctx, environmentId, tags, "publicAccess.update");
    return null;
  },
});
