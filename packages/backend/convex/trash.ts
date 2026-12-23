import { getConvexSize, v } from "convex/values";
import { components, internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalMutation } from "./_generated/server";
import { requirePermission } from "./lib/access";
import { actorGuard } from "./lib/contentRules";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { loadSnapshot } from "./lib/snapshot";
import {
  assertCanDeleteTrashed,
  purgeTrashed,
  readTrashed,
  restoreFromTrash,
  trashedDocs,
  trashRetentionMs,
} from "./lib/trash";
import { TOKEN_ACTOR } from "./lib/webhooks";

const LIST_LIMIT = 200;
/** How much of the trash one list reads to judge what a restricted role may see. */
const LIST_SCAN = { rows: 2000, documents: 16_000, bytes: 8 * 1024 * 1024 };
/** Entries the purge cron deletes per run; it reschedules itself until none are due. */
const PURGE_BATCH = 25;

/**
 * The environment's trash, most recently deleted first, with when each entry is purged: the
 * latest LIST_LIMIT entries the caller may read, without the titles hidden from them. `partial`
 * when the list ended before the trash did, so there may be older ones.
 */
export const list = query({
  args: { environmentId: v.id("environments") },
  returns: v.object({
    retentionDays: v.number(),
    partial: v.boolean(),
    items: v.array(
      v.object({
        entryId: v.id("entries"),
        modelApiId: v.union(v.string(), v.null()),
        modelName: v.string(),
        title: v.union(v.string(), v.null()),
        /** Stages besides DRAFT it was in, e.g. PUBLISHED. */
        stages: v.array(v.string()),
        deletedAt: v.number(),
        deletedBy: v.union(v.string(), v.null()),
        byToken: v.boolean(),
        purgeAt: v.number(),
      }),
    ),
  }),
  handler: async (ctx, { environmentId }) => {
    const environment = await ctx.db.get(environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    const snapshot = await loadSnapshot(ctx, environmentId);
    const guard = await actorGuard(ctx, environment, userId, snapshot);
    const rows: Doc<"trash">[] = [];
    let partial = false;
    const scanned = { rows: 0, documents: 0, bytes: 0 };
    // Unreadable entries don't use up the limit, so readable ones behind them still show.
    for await (const row of ctx.db
      .query("trash")
      .withIndex("by_env_deletedAt", (q) => q.eq("environmentId", environmentId))
      .order("desc")) {
      partial =
        rows.length === LIST_LIMIT ||
        scanned.rows >= LIST_SCAN.rows ||
        scanned.documents >= LIST_SCAN.documents ||
        scanned.bytes >= LIST_SCAN.bytes;
      if (partial) break;
      if (guard.restricted) {
        const docs = await trashedDocs(ctx, row.entryId);
        const seen = readTrashed({ row, docs, environment, snapshot, guard });
        if (seen) rows.push({ ...row, title: seen.title });
        scanned.rows += 1;
        scanned.documents += docs.length;
        for (const doc of docs) scanned.bytes += getConvexSize(doc.data);
      } else {
        rows.push(row);
      }
    }
    const retention = trashRetentionMs();
    const names = new Map<string, string | null>();
    for (const row of rows) {
      if (names.has(row.deletedBy) || row.deletedBy.startsWith(TOKEN_ACTOR)) continue;
      names.set(
        row.deletedBy,
        await ctx.runQuery(components.authUsername.public.getUsername, { userId: row.deletedBy }),
      );
    }
    return {
      retentionDays: Math.round(retention / (24 * 60 * 60 * 1000)),
      partial,
      items: rows.map((row) => {
        const model = snapshot.models.find((candidate) => candidate.id === row.modelId);
        return {
          entryId: row.entryId,
          modelApiId: model?.apiId ?? null,
          modelName: model?.displayName ?? "Deleted model",
          title: row.title,
          stages: row.stages,
          deletedAt: row.deletedAt,
          deletedBy: names.get(row.deletedBy) ?? null,
          byToken: row.deletedBy.startsWith(TOKEN_ACTOR),
          purgeAt: row.deletedAt + retention,
        };
      }),
    };
  },
});

/**
 * Restores a trashed entry under its old id. Its draft always comes back; with `published` the
 * stages it was published to come back too, as they were (failing with UNIQUE_VIOLATION when a
 * unique value was taken meanwhile). A draft-only restore reports such conflicts instead. The
 * caller must be allowed to delete the entry, and with `published` to publish it there.
 */
export const restore = mutation({
  args: { entryId: v.id("entries"), published: v.boolean() },
  returns: v.object({
    conflicts: v.array(v.object({ field: v.string(), value: v.union(v.string(), v.number()) })),
    droppedLocales: v.array(v.string()),
    stages: v.array(v.string()),
  }),
  handler: async (ctx, { entryId, published }) => {
    const entry = await ctx.db.get(entryId);
    if (!entry) fail("NOT_FOUND", "Entry not found");
    const environment = await ctx.db.get(entry.environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    const { userId } = await requirePermission(ctx, entry.projectId, "content:delete");
    await assertCanDeleteTrashed(ctx, { entry, environment, userId });
    return await restoreFromTrash(ctx, { entry, environment, userId, published });
  },
});

/** Deletes a trashed entry for good ("Delete forever"). */
export const purge = mutation({
  args: { entryId: v.id("entries") },
  returns: v.null(),
  handler: async (ctx, { entryId }) => {
    const entry = await ctx.db.get(entryId);
    if (!entry) fail("NOT_FOUND", "Entry not found");
    const environment = await ctx.db.get(entry.environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    const { userId } = await requirePermission(ctx, entry.projectId, "content:delete");
    await assertCanDeleteTrashed(ctx, { entry, environment, userId });
    await purgeTrashed(ctx, { entryId, userId, projectId: entry.projectId });
    return null;
  },
});

/** Purges entries that have been in the trash longer than the restore window (a cron). */
export const purgeExpired = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const cutoff = Date.now() - trashRetentionMs();
    const due = await ctx.db
      .query("trash")
      .withIndex("by_deletedAt", (q) => q.lt("deletedAt", cutoff))
      .take(PURGE_BATCH);
    for (const row of due) {
      await purgeTrashed(ctx, { entryId: row.entryId, userId: "system", projectId: row.projectId });
    }
    if (due.length === PURGE_BATCH) {
      await ctx.scheduler.runAfter(0, internal.trash.purgeExpired, {});
    }
    return null;
  },
});
