import { checkPreviewTemplate, PREVIEW_PLACEHOLDERS, templatePlaceholders } from "@zelto/core";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx, type QueryCtx } from "./_generated/server";
import { actingFor, requirePermission } from "./lib/access";
import { generateSecret, hashToken, TOKEN_LOOKUP_LENGTH, TOKEN_PREFIX } from "./lib/apiTokens";
import { audit } from "./lib/audit";
import { assertReadsEverything, restrictingRoleId } from "./lib/contentRules";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { loadSnapshot } from "./lib/snapshot";
import { endOldestSessions } from "./lib/tokenAdmin";

/**
 * Previews: per-model URL templates that say where a frontend shows an entry, and preview tokens
 * that let that frontend read drafts. Preview tokens are API tokens (so the GraphQL API accepts
 * them as is) that read every stage, default to DRAFT and always expire:
 * - the Studio gets a short-lived one for its side-by-side preview and renews it;
 * - shared preview links carry one that lives up to a week and can be revoked.
 */

const HOUR_MS = 60 * 60 * 1000;
/** How long a Studio preview token lives; the Studio renews it well before then. */
const STUDIO_TOKEN_TTL_MS = 2 * HOUR_MS;
const MAX_LINK_HOURS = 7 * 24;
const PURGE_BATCH = 200;

async function environmentOf(ctx: QueryCtx, environmentId: Id<"environments">) {
  const environment = await ctx.db.get(environmentId);
  if (!environment) fail("NOT_FOUND", "Environment not found");
  return environment;
}

const previewUrlV = v.object({
  _id: v.id("previewUrls"),
  modelId: v.string(),
  name: v.string(),
  template: v.string(),
});

export const listUrls = query({
  args: { environmentId: v.id("environments") },
  returns: v.array(previewUrlV),
  handler: async (ctx, { environmentId }) => {
    const environment = await environmentOf(ctx, environmentId);
    await requirePermission(ctx, environment.projectId, "content:read");
    const rows = await ctx.db
      .query("previewUrls")
      .withIndex("by_env_model", (q) => q.eq("environmentId", environmentId))
      .take(500);
    return rows.map(({ _id, modelId, name, template }) => ({ _id, modelId, name, template }));
  },
});

/** Checks a URL against its model; fails with the problem on the field it belongs to. */
async function checkUrl(
  ctx: MutationCtx,
  environmentId: Id<"environments">,
  modelId: string,
  input: { name: string; template: string },
) {
  const name = input.name.trim();
  if (!name || name.length > 60) {
    fail("VALIDATION_FAILED", "Give the URL a name (up to 60 characters)", { field: "name" });
  }
  const snapshot = await loadSnapshot(ctx, environmentId);
  const model = snapshot.models.find((candidate) => candidate.id === modelId);
  if (!model || model.kind === "component") fail("NOT_FOUND", "Model not found");
  const template = input.template.trim();
  const problem = checkPreviewTemplate(template, model);
  if (problem) fail("VALIDATION_FAILED", problem, { field: "template" });
  return { name, template };
}

/**
 * Fails when `template` takes a preview token or a field's value and `actorId` may not read all
 * of the project's content: whoever opens the preview sends what they can read there.
 */
async function assertMaySend(
  ctx: MutationCtx,
  projectId: Id<"projects">,
  actorId: string,
  template: string,
): Promise<void> {
  const sends = templatePlaceholders(template).some(
    (name) => name === "token" || !Object.hasOwn(PREVIEW_PLACEHOLDERS, name),
  );
  if (!sends) return;
  await assertReadsEverything(
    ctx,
    projectId,
    actorId,
    "set preview URLs that take a preview token or field values",
  );
}

/** Adds a model's preview URL as `actorId`, who may change settings. */
export async function createPreviewUrl(
  ctx: MutationCtx,
  environment: Doc<"environments">,
  actorId: string,
  args: { modelId: string; name: string; template: string },
): Promise<Id<"previewUrls">> {
  const checked = await checkUrl(ctx, environment._id, args.modelId, args);
  await assertMaySend(ctx, environment.projectId, actorId, checked.template);
  const previewUrlId = await ctx.db.insert("previewUrls", {
    projectId: environment.projectId,
    environmentId: environment._id,
    modelId: args.modelId,
    ...checked,
  });
  await audit(ctx, {
    projectId: environment.projectId,
    environmentId: environment._id,
    actorId,
    action: "previewUrl.create",
    targetType: "previewUrl",
    targetId: previewUrlId,
    details: { modelId: args.modelId, ...checked },
  });
  return previewUrlId;
}

export const createUrl = mutation({
  args: {
    environmentId: v.id("environments"),
    modelId: v.string(),
    name: v.string(),
    template: v.string(),
  },
  returns: v.id("previewUrls"),
  handler: async (ctx, { environmentId, ...args }) => {
    const environment = await environmentOf(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "settings:write");
    return await createPreviewUrl(ctx, environment, userId, args);
  },
});

/** Renames a preview URL or changes its template, as `actorId`. */
export async function updatePreviewUrl(
  ctx: MutationCtx,
  row: Doc<"previewUrls">,
  actorId: string,
  args: { name: string; template: string },
): Promise<void> {
  const checked = await checkUrl(ctx, row.environmentId, row.modelId, args);
  if (checked.template !== row.template) {
    await assertMaySend(ctx, row.projectId, actorId, checked.template);
  }
  await ctx.db.patch(row._id, checked);
  await audit(ctx, {
    projectId: row.projectId,
    environmentId: row.environmentId,
    actorId,
    action: "previewUrl.update",
    targetType: "previewUrl",
    targetId: row._id,
    details: checked,
  });
}

export const updateUrl = mutation({
  args: { previewUrlId: v.id("previewUrls"), name: v.string(), template: v.string() },
  returns: v.null(),
  handler: async (ctx, { previewUrlId, ...args }) => {
    const row = await ctx.db.get(previewUrlId);
    if (!row) fail("NOT_FOUND", "Preview URL not found");
    const { userId } = await requirePermission(ctx, row.projectId, "settings:write");
    await updatePreviewUrl(ctx, row, userId, args);
    return null;
  },
});

export async function removePreviewUrl(
  ctx: MutationCtx,
  row: Doc<"previewUrls">,
  actorId: string,
): Promise<void> {
  await ctx.db.delete(row._id);
  await audit(ctx, {
    projectId: row.projectId,
    environmentId: row.environmentId,
    actorId,
    action: "previewUrl.remove",
    targetType: "previewUrl",
    targetId: row._id,
    details: { name: row.name },
  });
}

export const removeUrl = mutation({
  args: { previewUrlId: v.id("previewUrls") },
  returns: v.null(),
  handler: async (ctx, { previewUrlId }) => {
    const row = await ctx.db.get(previewUrlId);
    if (!row) fail("NOT_FOUND", "Preview URL not found");
    const { userId } = await requirePermission(ctx, row.projectId, "settings:write");
    await removePreviewUrl(ctx, row, userId);
    return null;
  },
});

/** Inserts a preview token: it reads every stage of the environment, DRAFT by default. */
async function insertPreviewToken(
  ctx: MutationCtx,
  environment: Doc<"environments">,
  fields: {
    kind: "studioPreview" | "previewLink";
    name: string;
    expiresAt: number;
    userId: string;
  },
) {
  const { projectId } = environment;
  await endOldestSessions(ctx, { projectId, userId: fields.userId, kind: fields.kind });
  const token = generateSecret(TOKEN_PREFIX);
  // Content permissions: a restricted member's previews read what they can (lib/contentRules.ts).
  const roleId = await restrictingRoleId(ctx, environment.projectId, fields.userId);
  const tokenId = await ctx.db.insert("apiTokens", {
    projectId: environment.projectId,
    environmentId: environment._id,
    name: fields.name,
    prefix: token.slice(0, TOKEN_LOOKUP_LENGTH),
    hash: await hashToken(token),
    permissions: ["content:read"],
    stages: environment.stages.map((stage) => stage.apiId),
    defaultStage: "DRAFT",
    expiresAt: fields.expiresAt,
    createdBy: fields.userId,
    kind: fields.kind,
    actsFor: await actingFor(ctx, projectId, fields.userId),
    ...(roleId ? { roleId } : {}),
  });
  return { tokenId, token };
}

/** A fresh token for the Studio's side-by-side preview. */
export const startSession = mutation({
  args: { environmentId: v.id("environments") },
  returns: v.object({ token: v.string(), expiresAt: v.number() }),
  handler: async (ctx, { environmentId }) => {
    const environment = await environmentOf(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    const expiresAt = Date.now() + STUDIO_TOKEN_TTL_MS;
    const { token } = await insertPreviewToken(ctx, environment, {
      kind: "studioPreview",
      name: "Studio preview",
      expiresAt,
      userId,
    });
    return { token, expiresAt };
  },
});

/** A token for a preview link that people without a Studio account can open. */
export const shareLink = mutation({
  args: { environmentId: v.id("environments"), name: v.string(), expiresInHours: v.number() },
  returns: v.object({ tokenId: v.id("apiTokens"), token: v.string(), expiresAt: v.number() }),
  handler: async (ctx, args) => {
    const environment = await environmentOf(ctx, args.environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:update");
    const name = args.name.trim();
    if (!name || name.length > 100) {
      fail("VALIDATION_FAILED", "Give the link a name (up to 100 characters)");
    }
    if (!Number.isInteger(args.expiresInHours) || args.expiresInHours < 1) {
      fail("VALIDATION_FAILED", "A link lasts at least an hour");
    }
    if (args.expiresInHours > MAX_LINK_HOURS) {
      fail("VALIDATION_FAILED", "A link lasts at most a week");
    }
    const expiresAt = Date.now() + args.expiresInHours * HOUR_MS;
    const { tokenId, token } = await insertPreviewToken(ctx, environment, {
      kind: "previewLink",
      name,
      expiresAt,
      userId,
    });
    await audit(ctx, {
      projectId: environment.projectId,
      environmentId: environment._id,
      actorId: userId,
      action: "previewLink.create",
      targetType: "apiToken",
      targetId: tokenId,
      details: { name, expiresAt },
    });
    return { tokenId, token, expiresAt };
  },
});

/** The environment's preview links that haven't expired, newest first. */
export const listLinks = query({
  args: { environmentId: v.id("environments") },
  returns: v.array(
    v.object({
      _id: v.id("apiTokens"),
      _creationTime: v.number(),
      name: v.string(),
      prefix: v.string(),
      expiresAt: v.number(),
      lastUsedAt: v.optional(v.number()),
      createdByMe: v.boolean(),
    }),
  ),
  handler: async (ctx, { environmentId }) => {
    const environment = await environmentOf(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    // Links expire within a week, so the range holds only recent ones.
    const now = Date.now();
    const links = await ctx.db
      .query("apiTokens")
      .withIndex("by_kind_expiry", (q) => q.eq("kind", "previewLink").gt("expiresAt", now))
      .order("desc")
      .take(500);
    return links
      .filter((link) => link.environmentId === environmentId)
      .sort((a, b) => b._creationTime - a._creationTime)
      .map((link) => ({
        _id: link._id,
        _creationTime: link._creationTime,
        name: link.name,
        prefix: link.prefix,
        expiresAt: link.expiresAt ?? now,
        ...(link.lastUsedAt !== undefined ? { lastUsedAt: link.lastUsedAt } : {}),
        createdByMe: link.createdBy === userId,
      }));
  },
});

/** Revokes a preview link; its creator and members who manage settings may. */
export const revokeLink = mutation({
  args: { tokenId: v.id("apiTokens") },
  returns: v.null(),
  handler: async (ctx, { tokenId }) => {
    const link = await ctx.db.get(tokenId);
    if (link?.kind !== "previewLink") fail("NOT_FOUND", "Preview link not found");
    const access = await requirePermission(ctx, link.projectId, "content:read");
    if (link.createdBy !== access.userId && !access.permissions.includes("settings:write")) {
      fail("FORBIDDEN", "Only the link's creator or a project admin can revoke it");
    }
    await ctx.db.delete(link._id);
    await audit(ctx, {
      projectId: link.projectId,
      environmentId: link.environmentId,
      actorId: access.userId,
      action: "previewLink.revoke",
      targetType: "apiToken",
      targetId: link._id,
      details: { name: link.name },
    });
    return null;
  },
});

/** Deletes expired preview tokens; runs from a cron and continues while there are more. */
export const purgeExpired = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const now = Date.now();
    let more = false;
    for (const kind of ["studioPreview", "previewLink"] as const) {
      const expired = await ctx.db
        .query("apiTokens")
        .withIndex("by_kind_expiry", (q) => q.eq("kind", kind).lte("expiresAt", now))
        .take(PURGE_BATCH);
      for (const token of expired) await ctx.db.delete(token._id);
      more ||= expired.length === PURGE_BATCH;
    }
    if (more) await ctx.scheduler.runAfter(0, internal.previews.purgeExpired, {});
    return null;
  },
});
