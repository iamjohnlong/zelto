import { schemaOpV } from "@zelto/core";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import { requirePermission } from "./lib/access";
import { audit } from "./lib/audit";
import { assertUnrestricted } from "./lib/contentRules";
import { startClone } from "./lib/environmentClone";
import {
  assertNameFree,
  diffEnvironments,
  listAliases,
  localeV,
  promoteAlias,
  proposeFromEnvironment,
  rollbackAlias,
  setLocales,
} from "./lib/environments";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";

/**
 * Environments (ENV-01..03; docs/ENVIRONMENTS.md): create, clone, rename and delete them; point
 * aliases at them, promote and roll back; compare two environments' schemas and propose the
 * difference as a changeset.
 */

async function environmentOf(ctx: QueryCtx, environmentId: Id<"environments">) {
  const environment = await ctx.db.get(environmentId);
  if (!environment) fail("NOT_FOUND", "Environment not found");
  return environment;
}

/** Both environments, which must be of one project. */
async function pairOf(
  ctx: QueryCtx,
  fromId: Id<"environments">,
  toId: Id<"environments">,
): Promise<[Doc<"environments">, Doc<"environments">]> {
  const [from, to] = await Promise.all([environmentOf(ctx, fromId), environmentOf(ctx, toId)]);
  if (from.projectId !== to.projectId) fail("NOT_FOUND", "Environment not found");
  return [from, to];
}

export const listByProject = query({
  args: { projectId: v.id("projects") },
  handler: async (ctx, { projectId }) => {
    await requirePermission(ctx, projectId, "content:read");
    return await ctx.db
      .query("environments")
      .withIndex("by_project_apiId", (q) => q.eq("projectId", projectId))
      .take(100);
  },
});

const cloneV = v.object({
  _id: v.id("environmentClones"),
  sourceEnvironmentId: v.id("environments"),
  targetEnvironmentId: v.id("environments"),
  source: v.string(),
  includeContent: v.boolean(),
  includeVersions: v.boolean(),
  status: v.union(v.literal("running"), v.literal("done"), v.literal("failed")),
  phase: v.union(
    v.literal("assets"),
    v.literal("entries"),
    v.literal("documents"),
    v.literal("done"),
  ),
  copied: v.object({
    assets: v.number(),
    entries: v.number(),
    documents: v.number(),
    versions: v.number(),
  }),
  error: v.optional(v.string()),
  createdBy: v.string(),
  updatedAt: v.number(),
  finishedAt: v.optional(v.number()),
  /** Running but no batch for a while: offer to resume it. */
  stalled: v.boolean(),
});

/** A clone with no progress for this long is offered for resuming. */
const STALLED_AFTER_MS = 2 * 60_000;

/**
 * The Environments settings: every environment with its aliases and latest clone, and the
 * project's aliases with how many API tokens follow each.
 */
export const overview = query({
  args: { projectId: v.id("projects") },
  returns: v.object({
    environments: v.array(
      v.object({
        _id: v.id("environments"),
        _creationTime: v.number(),
        apiId: v.string(),
        displayName: v.string(),
        isPrimary: v.boolean(),
        schemaVersion: v.number(),
        locales: v.array(v.string()),
        aliases: v.array(v.string()),
        clone: v.union(cloneV, v.null()),
      }),
    ),
    aliases: v.array(
      v.object({
        id: v.id("environmentAliases"),
        name: v.string(),
        environment: v.string(),
        environmentId: v.id("environments"),
        previousEnvironment: v.union(v.string(), v.null()),
        previousEnvironmentId: v.union(v.id("environments"), v.null()),
        updatedAt: v.number(),
        tokens: v.number(),
      }),
    ),
  }),
  handler: async (ctx, { projectId }) => {
    await requirePermission(ctx, projectId, "content:read");
    const [environments, aliases] = await Promise.all([
      ctx.db
        .query("environments")
        .withIndex("by_project_apiId", (q) => q.eq("projectId", projectId))
        .take(100),
      listAliases(ctx, projectId),
    ]);
    const now = Date.now();
    return {
      environments: await Promise.all(
        environments
          .sort(
            (a, b) =>
              Number(b.isPrimary) - Number(a.isPrimary) || a._creationTime - b._creationTime,
          )
          .map(async (environment) => {
            const clone = await ctx.db
              .query("environmentClones")
              .withIndex("by_target", (q) => q.eq("targetEnvironmentId", environment._id))
              .order("desc")
              .first();
            const source = clone ? await ctx.db.get(clone.sourceEnvironmentId) : null;
            return {
              _id: environment._id,
              _creationTime: environment._creationTime,
              apiId: environment.apiId,
              displayName: environment.displayName,
              isPrimary: environment.isPrimary,
              schemaVersion: environment.schemaVersion,
              locales: environment.locales.map((locale) => locale.code),
              aliases: aliases
                .filter((alias) => alias.environmentId === environment._id)
                .map((alias) => alias.name),
              clone: clone
                ? {
                    _id: clone._id,
                    sourceEnvironmentId: clone.sourceEnvironmentId,
                    targetEnvironmentId: clone.targetEnvironmentId,
                    source: source?.apiId ?? "deleted environment",
                    includeContent: clone.includeContent,
                    includeVersions: clone.includeVersions,
                    status: clone.status,
                    phase: clone.phase,
                    copied: clone.copied,
                    ...(clone.error !== undefined ? { error: clone.error } : {}),
                    createdBy: clone.createdBy,
                    updatedAt: clone.updatedAt,
                    ...(clone.finishedAt !== undefined ? { finishedAt: clone.finishedAt } : {}),
                    stalled: clone.status === "running" && clone.updatedAt < now - STALLED_AFTER_MS,
                  }
                : null,
            };
          }),
      ),
      aliases: await Promise.all(
        aliases.map(async (alias) => ({
          ...alias,
          tokens: (
            await ctx.db
              .query("apiTokens")
              .withIndex("by_project_alias", (q) =>
                q.eq("projectId", projectId).eq("alias", alias.name),
              )
              .take(1000)
          ).length,
        })),
      ),
    };
  },
});

export const updateLocales = mutation({
  args: {
    environmentId: v.id("environments"),
    defaultLocale: v.string(),
    locales: v.array(localeV),
  },
  returns: v.null(),
  handler: async (ctx, { environmentId, defaultLocale, locales }) => {
    const environment = await environmentOf(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "settings:write");
    await setLocales(ctx, environment, userId, { defaultLocale, locales });
    return null;
  },
});

/** An empty environment: no models or content, the primary environment's locales and stages. */
export const create = mutation({
  args: { projectId: v.id("projects"), apiId: v.string(), displayName: v.string() },
  returns: v.id("environments"),
  handler: async (ctx, { projectId, apiId, displayName }) => {
    const { userId } = await requirePermission(ctx, projectId, "settings:write");
    await assertNameFree(ctx, projectId, apiId);
    const name = displayName.trim() || apiId;
    if (name.length > 64) fail("VALIDATION_FAILED", "Names can be up to 64 characters");
    const primary = (
      await ctx.db
        .query("environments")
        .withIndex("by_project_apiId", (q) => q.eq("projectId", projectId))
        .take(100)
    ).find((environment) => environment.isPrimary);
    if (!primary) fail("NOT_FOUND", "The project has no primary environment");
    const environmentId = await ctx.db.insert("environments", {
      projectId,
      apiId,
      displayName: name,
      isPrimary: false,
      schemaVersion: 0,
      defaultLocale: primary.defaultLocale,
      locales: primary.locales,
      stages: primary.stages,
    });
    await audit(ctx, {
      projectId,
      environmentId,
      actorId: userId,
      action: "environment.create",
      targetType: "environment",
      targetId: environmentId,
      details: { apiId },
    });
    return environmentId;
  },
});

/**
 * Copies an environment into a new one: its schema and settings at once, and with
 * `includeContent` its assets, entries (every stage) and optionally their versions, in batches.
 */
export const clone = mutation({
  args: {
    sourceEnvironmentId: v.id("environments"),
    apiId: v.string(),
    displayName: v.string(),
    includeContent: v.boolean(),
    includeVersions: v.boolean(),
    includeFreezes: v.boolean(),
  },
  returns: v.object({
    environmentId: v.id("environments"),
    cloneId: v.id("environmentClones"),
  }),
  handler: async (ctx, args) => {
    const source = await environmentOf(ctx, args.sourceEnvironmentId);
    const { userId } = await requirePermission(ctx, source.projectId, "settings:write");
    return await startClone(ctx, {
      source,
      apiId: args.apiId,
      displayName: args.displayName,
      includeContent: args.includeContent,
      includeVersions: args.includeVersions,
      includeFreezes: args.includeFreezes,
      userId,
    });
  },
});

/** Picks a failed (or stalled) clone up where it stopped. */
export const resumeClone = mutation({
  args: { cloneId: v.id("environmentClones") },
  returns: v.null(),
  handler: async (ctx, { cloneId }) => {
    const clone = await ctx.db.get(cloneId);
    if (!clone) fail("NOT_FOUND", "Clone not found");
    await requirePermission(ctx, clone.projectId, "settings:write");
    const stalled = clone.status === "running" && clone.updatedAt < Date.now() - STALLED_AFTER_MS;
    if (clone.status !== "failed" && !stalled) {
      fail("CONFLICT", "Only a failed or stalled clone can be resumed");
    }
    await ctx.db.patch(cloneId, { status: "running", error: undefined, updatedAt: Date.now() });
    await ctx.scheduler.runAfter(0, internal.environmentClones.step, { cloneId });
    return null;
  },
});

/** Renames an environment; the primary environment keeps its apiId, which the Studio opens. */
export const update = mutation({
  args: {
    environmentId: v.id("environments"),
    displayName: v.string(),
    apiId: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const environment = await environmentOf(ctx, args.environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "settings:write");
    const displayName = args.displayName.trim();
    if (!displayName || displayName.length > 64) {
      fail("VALIDATION_FAILED", "Give the environment a name (up to 64 characters)");
    }
    const apiId = args.apiId ?? environment.apiId;
    if (apiId !== environment.apiId) {
      // Content rules name environments by API ID.
      await assertUnrestricted(
        ctx,
        environment.projectId,
        userId,
        "change an environment's API ID",
      );
      if (environment.isPrimary) {
        fail("VALIDATION_FAILED", "The primary environment's API ID can't change");
      }
      await assertNameFree(ctx, environment.projectId, apiId);
    }
    await ctx.db.patch(environment._id, { displayName, apiId });
    await audit(ctx, {
      projectId: environment.projectId,
      environmentId: environment._id,
      actorId: userId,
      action: "environment.update",
      targetType: "environment",
      targetId: environment._id,
      details: {
        apiId,
        displayName,
        ...(apiId !== environment.apiId ? { was: environment.apiId } : {}),
      },
    });
    return null;
  },
});

/**
 * Deletes an environment with everything in it, and the API tokens made for it. Refused for the
 * primary environment, one an alias points at, and one a running clone reads or writes.
 */
export const remove = mutation({
  args: { environmentId: v.id("environments") },
  returns: v.null(),
  handler: async (ctx, { environmentId }) => {
    const environment = await environmentOf(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "settings:write");
    // Every entry in it goes, whatever a role may delete.
    await assertUnrestricted(ctx, environment.projectId, userId, "delete an environment");
    if (environment.isPrimary) fail("CONFLICT", "The primary environment can't be deleted");
    const alias = await ctx.db
      .query("environmentAliases")
      .withIndex("by_environment", (q) => q.eq("environmentId", environmentId))
      .first();
    if (alias) {
      fail("CONFLICT", `The alias "${alias.name}" points at this environment; re-point it first`, {
        alias: alias.name,
      });
    }
    const cloning = await ctx.db
      .query("environmentClones")
      .withIndex("by_source", (q) => q.eq("sourceEnvironmentId", environmentId))
      .take(100);
    if (cloning.some((row) => row.status === "running")) {
      fail("CONFLICT", "Another environment is being cloned from this one; wait for it to finish");
    }
    // Tokens and preview links made for it read nothing once it's gone.
    const tokens = (
      await ctx.db
        .query("apiTokens")
        .withIndex("by_project", (q) => q.eq("projectId", environment.projectId))
        .take(1000)
    ).filter((token) => token.environmentId === environmentId);
    for (const token of tokens) await ctx.db.delete(token._id);
    // A clone into it stops at its next batch; the purge removes its rows.
    await ctx.db.delete(environmentId);
    await ctx.scheduler.runAfter(0, internal.maintenance.purgeEnvironment, { environmentId });
    await audit(ctx, {
      projectId: environment.projectId,
      actorId: userId,
      action: "environment.delete",
      targetType: "environment",
      targetId: environmentId,
      details: { apiId: environment.apiId, tokens: tokens.length },
    });
    return null;
  },
});

/** Creates an alias, or points an existing one at another environment (promote). */
export const promote = mutation({
  args: { name: v.string(), environmentId: v.id("environments") },
  returns: v.id("environmentAliases"),
  handler: async (ctx, { name, environmentId }) => {
    const environment = await environmentOf(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "settings:write");
    return (await promoteAlias(ctx, { name, environment, actorId: userId })).id;
  },
});

/** Points an alias back at the environment it pointed at before its last promotion. */
export const rollback = mutation({
  args: { aliasId: v.id("environmentAliases") },
  returns: v.null(),
  handler: async (ctx, { aliasId }) => {
    const alias = await ctx.db.get(aliasId);
    if (!alias) fail("NOT_FOUND", "Alias not found");
    const { userId } = await requirePermission(ctx, alias.projectId, "settings:write");
    await rollbackAlias(ctx, alias, userId);
    return null;
  },
});

/** Deletes an alias and its history; refused while API tokens follow it. */
export const removeAlias = mutation({
  args: { aliasId: v.id("environmentAliases") },
  returns: v.null(),
  handler: async (ctx, { aliasId }) => {
    const alias = await ctx.db.get(aliasId);
    if (!alias) fail("NOT_FOUND", "Alias not found");
    const { userId } = await requirePermission(ctx, alias.projectId, "settings:write");
    const token = await ctx.db
      .query("apiTokens")
      .withIndex("by_project_alias", (q) =>
        q.eq("projectId", alias.projectId).eq("alias", alias.name),
      )
      .first();
    if (token) {
      fail("CONFLICT", `API tokens follow "${alias.name}"; revoke them first`, {
        token: token.name,
      });
    }
    const events = await ctx.db
      .query("environmentAliasEvents")
      .withIndex("by_project_alias", (q) =>
        q.eq("projectId", alias.projectId).eq("alias", alias.name),
      )
      .take(1000);
    for (const event of events) await ctx.db.delete(event._id);
    await ctx.db.delete(aliasId);
    await audit(ctx, {
      projectId: alias.projectId,
      environmentId: alias.environmentId,
      actorId: userId,
      action: "alias.delete",
      targetType: "environment",
      targetId: alias.environmentId,
      details: { alias: alias.name },
    });
    return null;
  },
});

/** An alias's history, newest first: created, promoted, rolled back. */
export const aliasHistory = query({
  args: { aliasId: v.id("environmentAliases") },
  returns: v.array(
    v.object({
      _id: v.id("environmentAliasEvents"),
      _creationTime: v.number(),
      action: v.union(v.literal("create"), v.literal("promote"), v.literal("rollback")),
      from: v.union(v.string(), v.null()),
      to: v.string(),
      actorId: v.string(),
    }),
  ),
  handler: async (ctx, { aliasId }) => {
    const alias = await ctx.db.get(aliasId);
    if (!alias) return [];
    await requirePermission(ctx, alias.projectId, "content:read");
    const events = await ctx.db
      .query("environmentAliasEvents")
      .withIndex("by_project_alias", (q) =>
        q.eq("projectId", alias.projectId).eq("alias", alias.name),
      )
      .order("desc")
      .take(50);
    return events.map((event) => ({
      _id: event._id,
      _creationTime: event._creationTime,
      action: event.action,
      from: event.from?.apiId ?? null,
      to: event.to.apiId,
      actorId: event.actorId,
    }));
  },
});

const diffV = v.object({
  from: v.string(),
  to: v.string(),
  toSchemaVersion: v.number(),
  ops: v.array(schemaOpV),
  changes: v.array(v.string()),
  destructive: v.boolean(),
});

/** What would make `to`'s schema match `from`'s (ENV-03), op by op. */
export const diff = query({
  args: { fromEnvironmentId: v.id("environments"), toEnvironmentId: v.id("environments") },
  returns: diffV,
  handler: async (ctx, args) => {
    const [from, to] = await pairOf(ctx, args.fromEnvironmentId, args.toEnvironmentId);
    await requirePermission(ctx, from.projectId, "content:read");
    return await diffEnvironments(ctx, from, to);
  },
});

/** Proposes `from`'s schema to `to` as a draft changeset, reviewed in `to`'s Schema page. */
export const proposeDiff = mutation({
  args: {
    fromEnvironmentId: v.id("environments"),
    toEnvironmentId: v.id("environments"),
    title: v.optional(v.string()),
  },
  returns: v.union(v.id("schemaChangesets"), v.null()),
  handler: async (ctx, args) => {
    const [from, to] = await pairOf(ctx, args.fromEnvironmentId, args.toEnvironmentId);
    const { userId } = await requirePermission(ctx, from.projectId, "schema:write");
    const { changesetId } = await proposeFromEnvironment(ctx, {
      from,
      to,
      userId,
      ...(args.title !== undefined ? { title: args.title } : {}),
    });
    return changesetId;
  },
});
