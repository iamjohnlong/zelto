import { DRAFT_STAGE, isDeepEqual, toApi } from "@zelto/core";
import { v } from "convex/values";
import { requirePermission } from "./lib/access";
import { audit } from "./lib/audit";
import { actorGuard } from "./lib/contentRules";
import { describeEntry } from "./lib/entryView";
import { updateDraft } from "./lib/entryWrites";
import { fail } from "./lib/errors";
import { mutation } from "./lib/functions";
import { loadSnapshot } from "./lib/snapshot";

/**
 * Undoing an agent's change (AI-10, lib/agentChanges.ts, docs/AI.md): one agent row of the
 * draft history puts its fields back as they were before the agent changed them, through the
 * normal write path (validation, content rules, freezes, audit, webhooks). A field someone has
 * changed since keeps its newer value and is reported as skipped.
 */
export const undo = mutation({
  args: { changeId: v.id("draftHistory") },
  returns: v.object({
    entryId: v.id("entries"),
    locale: v.string(),
    /** The values put back, by field apiId, for the open editor. */
    restored: v.record(v.string(), v.any()),
    /** Fields changed since the agent's change: left as they are. */
    skipped: v.array(v.string()),
  }),
  handler: async (ctx, { changeId }) => {
    const change = await ctx.db.get(changeId);
    if (change?.source !== "agent") fail("NOT_FOUND", "Agent change not found");
    if (change.undoneAt !== undefined) fail("CONFLICT", "This change was already undone");
    const entry = await ctx.db.get(change.entryId);
    if (!entry) fail("NOT_FOUND", "Entry not found");
    const environment = await ctx.db.get(entry.environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    const { userId } = await requirePermission(ctx, entry.projectId, "content:update");
    const snapshot = await loadSnapshot(ctx, environment._id);
    const model = snapshot.models.find((candidate) => candidate.id === entry.modelId);
    if (!model) fail("NOT_FOUND", "The entry's model is gone");
    // The locale's own draft now, as the caller may read it, and as the agent left it.
    const guard = await actorGuard(ctx, environment, userId, snapshot);
    const now = await describeEntry(ctx, {
      entry,
      snapshot,
      stage: DRAFT_STAGE,
      chain: [change.locale],
      guard,
    });
    if (!now) fail("NOT_FOUND", "Entry not found");
    // `data` is the stored draft right after the agent's last save of the row.
    const agentView = toApi(model, snapshot, change.data);
    const restored: Record<string, unknown> = {};
    const skipped: string[] = [];
    for (const [fieldId, before] of Object.entries(change.previous ?? {})) {
      const field = model.fields.find((candidate) => candidate.id === fieldId);
      if (!field) continue;
      const unchanged = isDeepEqual(now.data[field.apiId] ?? null, agentView[field.apiId] ?? null);
      // Content permissions: a field hidden from the caller stays as it is (lib/contentRules.ts).
      if (unchanged && guard.fields(model.id)[field.apiId] !== "hidden") {
        restored[field.apiId] = before;
      } else {
        skipped.push(field.apiId);
      }
    }
    if (Object.keys(restored).length > 0) {
      await updateDraft(ctx, { entry, environment, userId, locale: change.locale, data: restored });
    }
    await ctx.db.patch(change._id, { undoneAt: Date.now(), undoneBy: userId });
    await audit(ctx, {
      projectId: entry.projectId,
      environmentId: entry.environmentId,
      actorId: userId,
      action: "entry.agentUndo",
      targetType: "entry",
      targetId: entry._id,
      details: { locales: [change.locale], fields: Object.keys(restored), skipped },
    });
    return { entryId: entry._id, locale: change.locale, restored, skipped };
  },
});
