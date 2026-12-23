import { DRAFT_STAGE, STAGE_API_ID_PATTERN, STAGE_COLOR_PATTERN } from "@zelto/core";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx, type QueryCtx } from "./_generated/server";
import { requirePermission } from "./lib/access";
import { audit } from "./lib/audit";
import { actorGuard, assertUnrestricted } from "./lib/contentRules";
import { deleteDocument, NEUTRAL_LOCALE } from "./lib/entryStore";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { actorPermissions } from "./lib/publishing";
import { loadSnapshot } from "./lib/snapshot";
import { assertCanPublishToStage, publishableStages } from "./lib/stages";

/**
 * Content stages of an environment (PUB-02). DRAFT and PUBLISHED are system stages; custom
 * stages can be added, renamed, recolored, reordered and deleted. A stage's apiId never changes:
 * documents, tokens, webhooks and public API access refer to it.
 */

/** Entries counted per stage; more show as "100+". */
const COUNT_LIMIT = 100;
/** Documents deleted per run when a deleted stage is purged. */
const PURGE_BATCH = 200;

async function loadEnvironment(ctx: QueryCtx, environmentId: Id<"environments">) {
  const environment = await ctx.db.get(environmentId);
  if (!environment) fail("NOT_FOUND", "Environment not found");
  return environment;
}

/** How many entries (up to `limit`) exist in `stage`, across the environment's models. */
async function countEntries(
  ctx: QueryCtx,
  environmentId: Id<"environments">,
  modelIds: string[],
  stage: string,
  limit: number,
): Promise<number> {
  let count = 0;
  for (const modelId of modelIds) {
    if (count >= limit) break;
    const docs = await ctx.db
      .query("entryDocuments")
      .withIndex("by_list", (q) =>
        q
          .eq("environmentId", environmentId)
          .eq("modelId", modelId)
          .eq("stage", stage)
          .eq("locale", NEUTRAL_LOCALE),
      )
      .take(limit - count);
    count += docs.length;
  }
  return count;
}

/**
 * The environment's stages in order, each with how many entries it holds (counted up to 101);
 * null for a caller whose role can't read them all.
 */
export const list = query({
  args: { environmentId: v.id("environments") },
  returns: v.array(
    v.object({
      apiId: v.string(),
      displayName: v.string(),
      color: v.string(),
      system: v.boolean(),
      entries: v.union(v.number(), v.null()),
    }),
  ),
  handler: async (ctx, { environmentId }) => {
    const environment = await loadEnvironment(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    const snapshot = await loadSnapshot(ctx, environmentId);
    const { limitsRead } = await actorGuard(ctx, environment, userId, snapshot);
    const modelIds = snapshot.models.map((model) => model.id);
    return await Promise.all(
      environment.stages.map(async (stage) => ({
        ...stage,
        entries: limitsRead
          ? null
          : await countEntries(ctx, environmentId, modelIds, stage.apiId, COUNT_LIMIT + 1),
      })),
    );
  },
});

/** The stages (other than DRAFT) the caller may publish into, in order. */
export const publishable = query({
  args: { environmentId: v.id("environments") },
  returns: v.array(v.string()),
  handler: async (ctx, { environmentId }) => {
    const environment = await loadEnvironment(ctx, environmentId);
    const { permissions, userId } = await requirePermission(
      ctx,
      environment.projectId,
      "content:read",
    );
    if (!permissions.includes("content:publish")) return [];
    return await publishableStages(ctx, environment, userId);
  },
});

/** The environment, for a caller who may change its settings. */
async function editable(ctx: MutationCtx, environmentId: Id<"environments">) {
  const environment = await loadEnvironment(ctx, environmentId);
  const { userId } = await requirePermission(ctx, environment.projectId, "settings:write");
  return { environment, userId };
}

type Stage = Doc<"environments">["stages"][number];

/** A stage's name and color, checked. */
function checkLook(input: { displayName: string; color: string }) {
  const displayName = input.displayName.trim();
  if (!displayName) fail("VALIDATION_FAILED", "A stage needs a name", { field: "displayName" });
  if (displayName.length > 64) {
    fail("VALIDATION_FAILED", "A stage's name is at most 64 characters", { field: "displayName" });
  }
  if (!STAGE_COLOR_PATTERN.test(input.color)) {
    fail("VALIDATION_FAILED", "The color must look like #2563eb", { field: "color" });
  }
  return { displayName, color: input.color.toLowerCase() };
}

function findStage(environment: Doc<"environments">, apiId: string): Stage {
  const stage = environment.stages.find((candidate) => candidate.apiId === apiId);
  if (!stage) fail("NOT_FOUND", `Stage "${apiId}" not found`);
  return stage;
}

/**
 * The stage changes, for a caller already allowed to change settings: the Studio's mutations
 * below, and the management API (config as code) acting as a token. `actorId` is audited.
 */

/** Adds a custom stage after the others. */
export async function createStage(
  ctx: MutationCtx,
  environment: Doc<"environments">,
  actorId: string,
  { apiId, ...look }: { apiId: string; displayName: string; color: string },
): Promise<void> {
  if (!STAGE_API_ID_PATTERN.test(apiId)) {
    fail(
      "VALIDATION_FAILED",
      "The API ID must be upper case: a letter, then letters, digits or underscores (at most 32)",
      { field: "apiId" },
    );
  }
  if (environment.stages.some((stage) => stage.apiId === apiId)) {
    fail("CONFLICT", `A stage "${apiId}" already exists`, { field: "apiId" });
  }
  const stage: Stage = { apiId, ...checkLook(look), system: false };
  await ctx.db.patch(environment._id, { stages: [...environment.stages, stage] });
  await audit(ctx, {
    projectId: environment.projectId,
    environmentId: environment._id,
    actorId,
    action: "stage.create",
    targetType: "environment",
    targetId: environment._id,
    details: { stage: apiId, displayName: stage.displayName, color: stage.color },
  });
}

/** Renames or recolors a stage; system stages too. */
export async function updateStage(
  ctx: MutationCtx,
  environment: Doc<"environments">,
  actorId: string,
  { apiId, ...look }: { apiId: string; displayName: string; color: string },
): Promise<void> {
  const before = findStage(environment, apiId);
  const next = checkLook(look);
  await ctx.db.patch(environment._id, {
    stages: environment.stages.map((stage) =>
      stage.apiId === apiId ? { ...stage, ...next } : stage,
    ),
  });
  await audit(ctx, {
    projectId: environment.projectId,
    environmentId: environment._id,
    actorId,
    action: "stage.update",
    targetType: "environment",
    targetId: environment._id,
    details: {
      stage: apiId,
      before: { displayName: before.displayName, color: before.color },
      after: next,
    },
  });
}

/** Puts the stages in the order of `apiIds`, which lists every stage; DRAFT stays first. */
export async function reorderStages(
  ctx: MutationCtx,
  environment: Doc<"environments">,
  actorId: string,
  apiIds: string[],
): Promise<void> {
  const stages = apiIds.map((apiId) => findStage(environment, apiId));
  if (new Set(apiIds).size !== apiIds.length || stages.length !== environment.stages.length) {
    fail("VALIDATION_FAILED", "List every stage exactly once");
  }
  if (apiIds[0] !== DRAFT_STAGE) fail("VALIDATION_FAILED", "DRAFT stays the first stage");
  await ctx.db.patch(environment._id, { stages });
  await audit(ctx, {
    projectId: environment.projectId,
    environmentId: environment._id,
    actorId,
    action: "stage.reorder",
    targetType: "environment",
    targetId: environment._id,
    details: { order: apiIds },
  });
}

/**
 * Deletes a custom stage. Entries still in it are taken out of it in the background, a batch at
 * a time, so then the caller must be allowed to unpublish any entry from the stage, and `confirm`
 * must be true. Versions published to it stay in the entries' history.
 */
export async function removeStage(
  ctx: MutationCtx,
  environment: Doc<"environments">,
  actorId: string,
  { apiId, confirm }: { apiId: string; confirm: boolean },
): Promise<void> {
  const environmentId = environment._id;
  const stage = findStage(environment, apiId);
  if (stage.system) fail("VALIDATION_FAILED", `${stage.displayName} is a system stage`);
  const modelIds = (await loadSnapshot(ctx, environmentId)).models.map((model) => model.id);
  const entries = await countEntries(ctx, environmentId, modelIds, apiId, COUNT_LIMIT + 1);
  if (entries > 0) {
    const { projectId } = environment;
    const permissions = await actorPermissions(ctx, environment, actorId);
    if (!permissions?.includes("content:publish")) {
      fail("FORBIDDEN", "Deleting a stage that holds entries needs content:publish");
    }
    await assertCanPublishToStage(ctx, { projectId, userId: actorId, stage: apiId });
    await assertUnrestricted(ctx, projectId, actorId, "delete a stage that holds entries");
  }
  if (entries > 0 && !confirm) {
    fail(
      "CONFIRMATION_REQUIRED",
      `${entries > COUNT_LIMIT ? `More than ${COUNT_LIMIT}` : entries} entr${entries === 1 ? "y is" : "ies are"} still in ${stage.displayName}; confirm to take them out of it`,
      { entries },
    );
  }
  await ctx.db.patch(environmentId, {
    stages: environment.stages.filter((candidate) => candidate.apiId !== apiId),
  });
  // Counting stops early and documents of any locale can be left, so every model is purged.
  if (modelIds.length > 0) {
    await ctx.scheduler.runAfter(0, internal.stages.purge, {
      environmentId,
      stage: apiId,
      modelIds,
    });
  }
  await audit(ctx, {
    projectId: environment.projectId,
    environmentId,
    actorId,
    action: "stage.delete",
    targetType: "environment",
    targetId: environmentId,
    details: { stage: apiId, displayName: stage.displayName, entries },
  });
}

const stageArgs = {
  environmentId: v.id("environments"),
  apiId: v.string(),
  displayName: v.string(),
  color: v.string(),
};

export const create = mutation({
  args: stageArgs,
  returns: v.null(),
  handler: async (ctx, { environmentId, ...input }) => {
    const { environment, userId } = await editable(ctx, environmentId);
    await createStage(ctx, environment, userId, input);
    return null;
  },
});

export const update = mutation({
  args: stageArgs,
  returns: v.null(),
  handler: async (ctx, { environmentId, ...input }) => {
    const { environment, userId } = await editable(ctx, environmentId);
    await updateStage(ctx, environment, userId, input);
    return null;
  },
});

export const reorder = mutation({
  args: { environmentId: v.id("environments"), apiIds: v.array(v.string()) },
  returns: v.null(),
  handler: async (ctx, { environmentId, apiIds }) => {
    const { environment, userId } = await editable(ctx, environmentId);
    await reorderStages(ctx, environment, userId, apiIds);
    return null;
  },
});

export const remove = mutation({
  args: { environmentId: v.id("environments"), apiId: v.string(), confirm: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { environmentId, ...input }) => {
    const { environment, userId } = await editable(ctx, environmentId);
    await removeStage(ctx, environment, userId, input);
    return null;
  },
});

/**
 * Deletes the documents of a deleted stage, model by model, a batch per run, with their index
 * and reference rows. Stops when the stage exists again (it was re-created meanwhile).
 */
export const purge = internalMutation({
  args: {
    environmentId: v.id("environments"),
    stage: v.string(),
    modelIds: v.array(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, { environmentId, stage, modelIds }) => {
    const environment = await ctx.db.get(environmentId);
    const [modelId, ...rest] = modelIds;
    if (!environment || modelId === undefined) return null;
    if (environment.stages.some((candidate) => candidate.apiId === stage)) return null;
    const docs = await ctx.db
      .query("entryDocuments")
      .withIndex("by_list", (q) =>
        q.eq("environmentId", environmentId).eq("modelId", modelId).eq("stage", stage),
      )
      .take(PURGE_BATCH);
    for (const doc of docs) await deleteDocument(ctx, doc);
    const next = docs.length === PURGE_BATCH ? modelIds : rest;
    if (next.length > 0) {
      await ctx.scheduler.runAfter(0, internal.stages.purge, {
        environmentId,
        stage,
        modelIds: next,
      });
    }
    return null;
  },
});
