import { ConvexError, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx } from "./_generated/server";
import { getInstanceRole, permissionsOf, requirePermission } from "./lib/access";
import { requireUserId } from "./lib/auth";
import { copyEntryTo, duplicateEntry } from "./lib/entryCopy";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";

async function loadEntry(ctx: MutationCtx, entryId: Id<"entries">) {
  const entry = await ctx.db.get(entryId);
  if (!entry) fail("NOT_FOUND", "Entry not found");
  const environment = await ctx.db.get(entry.environmentId);
  if (!environment) fail("NOT_FOUND", "Environment not found");
  return { entry, environment };
}

/**
 * Duplicates an entry as a new draft: the values of every locale the caller may read, with the
 * title marked "(copy)", slugs made again from it and other unique values made unique or
 * cleared.
 */
export const duplicate = mutation({
  args: { entryId: v.id("entries") },
  returns: v.id("entries"),
  handler: async (ctx, { entryId }) => {
    const { entry, environment } = await loadEntry(ctx, entryId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:create");
    return await duplicateEntry(ctx, { entry, environment, userId });
  },
});

const MAX_BULK = 50;

/** Duplicates up to 50 entries; each succeeds or fails on its own, like the other bulk actions. */
export const duplicateMany = mutation({
  args: { entryIds: v.array(v.id("entries")) },
  returns: v.object({
    succeeded: v.array(v.id("entries")),
    failed: v.array(v.object({ entryId: v.id("entries"), message: v.string() })),
  }),
  handler: async (ctx, { entryIds }) => {
    if (entryIds.length > MAX_BULK) {
      fail("VALIDATION_FAILED", `Duplicate at most ${MAX_BULK} entries at once`);
    }
    const succeeded: Id<"entries">[] = [];
    const failed: { entryId: Id<"entries">; message: string }[] = [];
    const access = new Map<Id<"projects">, string>();
    for (const entryId of new Set(entryIds)) {
      const { entry, environment } = await loadEntry(ctx, entryId);
      let userId = access.get(entry.projectId);
      if (userId === undefined) {
        userId = (await requirePermission(ctx, entry.projectId, "content:create")).userId;
        access.set(entry.projectId, userId);
      }
      try {
        succeeded.push(await duplicateEntry(ctx, { entry, environment, userId }));
      } catch (error) {
        // A ConvexError is one of the checks failing: report it and go on with the others.
        if (!(error instanceof ConvexError)) throw error;
        const data: unknown = error.data;
        failed.push({
          entryId,
          message:
            typeof data === "object" && data !== null && "message" in data
              ? String(data.message)
              : "Failed",
        });
      }
    }
    return { succeeded, failed };
  },
});

/**
 * Where an entry of `modelApiId` can be copied to: every other environment, in the projects
 * where the caller may create content, and whether it has a model with that apiId.
 */
export const targets = query({
  args: { environmentId: v.id("environments"), modelApiId: v.string() },
  returns: v.array(
    v.object({
      environmentId: v.id("environments"),
      environmentName: v.string(),
      environmentApiId: v.string(),
      projectName: v.string(),
      projectSlug: v.string(),
      sameProject: v.boolean(),
      hasModel: v.boolean(),
    }),
  ),
  handler: async (ctx, args) => {
    const source = await ctx.db.get(args.environmentId);
    if (!source) fail("NOT_FOUND", "Environment not found");
    await requirePermission(ctx, source.projectId, "content:read");
    const userId = await requireUserId(ctx);
    const role = await getInstanceRole(ctx, userId);
    const projects: Doc<"projects">[] =
      role === "owner" || role === "admin"
        ? await ctx.db.query("projects").take(200)
        : (
            await Promise.all(
              (
                await ctx.db
                  .query("projectMembers")
                  .withIndex("by_user", (q) => q.eq("userId", userId))
                  .take(200)
              ).map((member) => ctx.db.get(member.projectId)),
            )
          ).filter((project) => project !== null);
    const targets = [];
    for (const project of projects) {
      const permissions = await permissionsOf(ctx, project._id, userId);
      if (!permissions?.includes("content:create")) continue;
      const environments = await ctx.db
        .query("environments")
        .withIndex("by_project_apiId", (q) => q.eq("projectId", project._id))
        .take(50);
      for (const environment of environments) {
        if (environment._id === source._id) continue;
        const model = await ctx.db
          .query("models")
          .withIndex("by_env_apiId", (q) =>
            q.eq("environmentId", environment._id).eq("apiId", args.modelApiId),
          )
          .first();
        targets.push({
          environmentId: environment._id,
          environmentName: environment.displayName,
          environmentApiId: environment.apiId,
          projectName: project.name,
          projectSlug: project.slug,
          sameProject: project._id === source.projectId,
          hasModel: model !== null && model.kind !== "component",
        });
      }
    }
    return targets;
  },
});

/**
 * Copies an entry's draft into another environment or project as a new draft entry; returns it
 * with notes on what couldn't be copied (fields, locales, references and assets the target
 * doesn't have, and what the caller's role can't read).
 */
export const copyTo = mutation({
  args: { entryId: v.id("entries"), targetEnvironmentId: v.id("environments") },
  returns: v.object({ entryId: v.id("entries"), notes: v.array(v.string()) }),
  handler: async (ctx, args) => {
    const { entry, environment } = await loadEntry(ctx, args.entryId);
    await requirePermission(ctx, environment.projectId, "content:read");
    const target = await ctx.db.get(args.targetEnvironmentId);
    if (!target) fail("NOT_FOUND", "Environment not found");
    const { userId } = await requirePermission(ctx, target.projectId, "content:create");
    return await copyEntryTo(ctx, { entry, environment, userId, target });
  },
});
