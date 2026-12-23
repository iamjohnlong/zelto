import { v } from "convex/values";
import { internalMutation } from "./_generated/server";
import { requirePermission } from "./lib/access";
import { requireUserId } from "./lib/auth";
import { actorGuard, canReadEntry } from "./lib/contentRules";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { usernamesOf } from "./lib/users";

/** Editors send a heartbeat this often while an entry is open. */
export const HEARTBEAT_MS = 10_000;
/** A session that missed this many heartbeats counts as gone. */
const GONE_AFTER_MS = 3 * HEARTBEAT_MS;

/**
 * Marks an editor session as having the entry open, with the field it's focused on. Sessions
 * are per person: the same id sent by someone else is another session.
 */
export const heartbeat = mutation({
  args: { entryId: v.id("entries"), session: v.string(), field: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { entryId, session, field }) => {
    const entry = await ctx.db.get(entryId);
    if (!entry) fail("NOT_FOUND", "Entry not found");
    const { userId } = await requirePermission(ctx, entry.projectId, "content:read");
    const existing = await ctx.db
      .query("presence")
      .withIndex("by_session", (q) => q.eq("session", session).eq("userId", userId))
      .unique();
    const row = { entryId, userId, session, field, lastSeen: Date.now() };
    if (existing) await ctx.db.replace(existing._id, row);
    else await ctx.db.insert("presence", row);
    return null;
  },
});

/** Ends one of the caller's editor sessions: the entry was closed. */
export const leave = mutation({
  args: { session: v.string() },
  returns: v.null(),
  handler: async (ctx, { session }) => {
    const userId = await requireUserId(ctx);
    const existing = await ctx.db
      .query("presence")
      .withIndex("by_session", (q) => q.eq("session", session).eq("userId", userId))
      .unique();
    if (existing) await ctx.db.delete(existing._id);
    return null;
  },
});

/** Who else has the entry open, one row per person, with the field they're in. */
export const list = query({
  args: { entryId: v.id("entries") },
  returns: v.array(
    v.object({
      userId: v.string(),
      username: v.union(v.string(), v.null()),
      field: v.union(v.string(), v.null()),
    }),
  ),
  handler: async (ctx, { entryId }) => {
    const entry = await ctx.db.get(entryId);
    const environment = entry && (await ctx.db.get(entry.environmentId));
    if (!entry || !environment) return [];
    const { userId } = await requirePermission(ctx, entry.projectId, "content:read");
    const guard = await actorGuard(ctx, environment, userId);
    if (!(await canReadEntry(ctx, guard, { entry }))) return [];
    const rows = await ctx.db
      .query("presence")
      .withIndex("by_entry", (q) =>
        q.eq("entryId", entryId).gt("lastSeen", Date.now() - GONE_AFTER_MS),
      )
      .take(100);
    // The newest session of each other person; the caller, in any tab, is left out.
    const people = new Map<string, (typeof rows)[number]>();
    for (const row of rows) {
      if (row.userId === userId) continue;
      const seen = people.get(row.userId);
      if (!seen || seen.lastSeen < row.lastSeen) people.set(row.userId, row);
    }
    const names = await usernamesOf(ctx, people.keys());
    const limited = guard.fields(entry.modelId);
    return [...people.values()].map((row) => ({
      userId: row.userId,
      username: names.get(row.userId) ?? null,
      field: row.field && limited[row.field] !== "hidden" ? row.field : null,
    }));
  },
});

/** Deletes sessions that stopped sending heartbeats, e.g. a closed tab. */
export const purgeStale = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const stale = await ctx.db
      .query("presence")
      .withIndex("by_lastSeen", (q) => q.lt("lastSeen", Date.now() - GONE_AFTER_MS))
      .take(500);
    for (const row of stale) await ctx.db.delete(row._id);
    return null;
  },
});
