import { toApi } from "@zelto/core";
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { requirePermission } from "./lib/access";
import { audit } from "./lib/audit";
import { actorGuard, readsEntryIn } from "./lib/contentRules";
import { assertLocale, DRAFT, modelById, updateDraft } from "./lib/entryWrites";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { loadSnapshot } from "./lib/snapshot";
import { loadVersionData, versionRefV } from "./lib/versions";

async function load(ctx: QueryCtx | MutationCtx, entryId: Id<"entries">) {
  const entry = await ctx.db.get(entryId);
  if (!entry) fail("NOT_FOUND", "Entry not found");
  const environment = await ctx.db.get(entry.environmentId);
  if (!environment) fail("NOT_FOUND", "Environment not found");
  return { entry, environment };
}

/**
 * What one version of an entry held in `locale` (its neutral fields and that locale's own),
 * by field apiId; null when there's no such version. The Studio diffs two of these.
 */
export const data = query({
  args: { entryId: v.id("entries"), locale: v.string(), ref: versionRefV },
  returns: v.union(v.record(v.string(), v.any()), v.null()),
  handler: async (ctx, args) => {
    const { entry, environment } = await load(ctx, args.entryId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    const snapshot = await loadSnapshot(ctx, environment._id);
    const model = modelById(snapshot, entry.modelId);
    // Content permissions: the role must read the entry, and versions in this locale and stage
    // (the current draft is no version); hidden fields are left out (lib/contentRules.ts).
    const guard = await actorGuard(ctx, environment, userId, snapshot);
    const stage = args.ref.kind === "revision" ? args.ref.stage : DRAFT;
    if (!(await readsEntryIn(ctx, guard, entry, [DRAFT, stage]))) return null;
    const stored = await loadVersionData(ctx, {
      entry,
      model,
      snapshot,
      locale: args.locale,
      ref: args.ref,
    });
    if (!stored) return null;
    const data = toApi(model, snapshot, stored);
    const target = { modelId: model.id, locale: args.locale, stage, data };
    const action = args.ref.kind === "draft" ? "read" : "readVersions";
    return guard.allows(action, target) ? guard.strip(model.id, data) : null;
  },
});

/**
 * Restores a version into the DRAFT in `locale`: every field (fields the version didn't have
 * are cleared), or only `fields` (apiIds). It's saved like an edit, so validation and the draft
 * history apply; publishing stays a separate step. Returns the restored values by apiId.
 */
export const restore = mutation({
  args: {
    entryId: v.id("entries"),
    locale: v.string(),
    ref: versionRefV,
    fields: v.optional(v.array(v.string())),
  },
  returns: v.record(v.string(), v.any()),
  handler: async (ctx, args) => {
    const { entry, environment } = await load(ctx, args.entryId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:update");
    if (args.ref.kind === "draft") fail("VALIDATION_FAILED", "The draft is already current");
    assertLocale(environment, args.locale);
    const snapshot = await loadSnapshot(ctx, environment._id);
    const model = modelById(snapshot, entry.modelId);
    // Content permissions: restoring reads the version, and a whole-entry restore leaves the
    // fields the role can't change as they are (lib/contentRules.ts).
    const guard = await actorGuard(ctx, environment, userId, snapshot);
    const stage = args.ref.kind === "revision" ? args.ref.stage : DRAFT;
    if (!(await readsEntryIn(ctx, guard, entry, [DRAFT, stage]))) {
      fail("NOT_FOUND", "Entry not found");
    }
    const stored = await loadVersionData(ctx, {
      entry,
      model,
      snapshot,
      locale: args.locale,
      ref: args.ref,
    });
    if (!stored) fail("NOT_FOUND", "That version doesn't exist");
    const version = toApi(model, snapshot, stored);
    const target = { modelId: model.id, locale: args.locale, stage, data: version };
    if (!guard.allows("readVersions", target)) fail("NOT_FOUND", "That version doesn't exist");
    const limited = guard.fields(model.id);
    const { fields } = args;
    for (const apiId of fields ?? []) {
      const known = model.fields.some((field) => field.apiId === apiId);
      if (!known || limited[apiId] === "hidden") {
        fail("VALIDATION_FAILED", `"${apiId}" isn't a field of ${model.displayName}`);
      }
    }
    const restored = Object.fromEntries(
      model.fields
        .filter((field) => (fields ? fields.includes(field.apiId) : !limited[field.apiId]))
        .map((field) => [field.apiId, version[field.apiId] ?? null]),
    );
    await updateDraft(ctx, { entry, environment, userId, locale: args.locale, data: restored });
    await audit(ctx, {
      projectId: entry.projectId,
      environmentId: entry.environmentId,
      actorId: userId,
      action: "entry.restoreVersion",
      targetType: "entry",
      targetId: entry._id,
      // Structured, so the activity feed and the audit log word it in the reader's language.
      details: {
        locale: args.locale,
        ...(args.ref.kind === "revision"
          ? { version: "revision", stage: args.ref.stage, revision: args.ref.revision }
          : { version: "snapshot" }),
        ...(fields ? { fields } : {}),
      },
    });
    return restored;
  },
});
