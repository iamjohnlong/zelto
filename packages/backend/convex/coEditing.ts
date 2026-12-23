import type { ModelDef } from "@zelto/core";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation } from "./_generated/server";
import { requirePermission } from "./lib/access";
import { requireUserId } from "./lib/auth";
import {
  assertCanCoEdit,
  CURSOR_GONE_MS,
  hashValue,
  loadDocTarget,
  loadTarget,
  openDoc,
  ownDraftValue,
  removeDoc,
  rowOfField,
  writeBack,
} from "./lib/coEditing";
import { actorGuard, canReadEntry } from "./lib/contentRules";
import { NEUTRAL_LOCALE } from "./lib/entryStore";
import { mutation, query } from "./lib/functions";
import { usernamesOf } from "./lib/users";

/**
 * Real-time co-editing (docs/COLLABORATION.md): which ProseMirror Sync document a rich text
 * field is edited in, writing it into the draft, carets, and who last changed an entry.
 * The sync functions themselves are in convex/richTextSync.ts.
 */

const fieldArgs = { entryId: v.id("entries"), locale: v.string(), fieldApiId: v.string() };
const byApiId = (apiId: string) => (model: ModelDef) =>
  model.fields.find((field) => field.apiId === apiId);

/**
 * The sync document of a draft's rich text field as the editor sees it in `locale`: null before
 * anyone opened it; `inSync` false when the draft was changed outside the editor since, so the
 * next `open` replaces it.
 */
export const session = query({
  args: fieldArgs,
  returns: v.union(
    v.null(),
    v.object({
      docId: v.string(),
      inSync: v.boolean(),
      writtenVersion: v.number(),
      resetAt: v.union(v.number(), v.null()),
    }),
  ),
  handler: async (ctx, args) => {
    const target = await loadTarget(ctx, {
      entryId: args.entryId,
      field: byApiId(args.fieldApiId),
      scope: (field) => (field.localized ? args.locale : NEUTRAL_LOCALE),
      mode: "read",
    });
    const row = await rowOfField(ctx, target);
    if (!row) return null;
    return {
      docId: row.docId,
      inSync: hashValue(await ownDraftValue(ctx, row)) === row.draftHash,
      writtenVersion: row.writtenVersion,
      resetAt: row.resetAt ?? null,
    };
  },
});

/**
 * Opens a draft's rich text field for co-editing: its sync document, created from the draft, or
 * replaced when the draft was changed outside the editor. Returns the sync document id.
 */
export const open = mutation({
  args: fieldArgs,
  returns: v.string(),
  handler: async (ctx, args) => {
    const target = await loadTarget(ctx, {
      entryId: args.entryId,
      field: byApiId(args.fieldApiId),
      scope: (field) => (field.localized ? args.locale : NEUTRAL_LOCALE),
      mode: "edit",
    });
    await assertCanCoEdit(ctx, target);
    return await openDoc(ctx, target);
  },
});

/**
 * Writes the document as of `version` into the draft now, rather than after the editor's
 * snapshot delay: before saving or publishing, and when the editor closes.
 */
export const save = mutation({
  args: { docId: v.string(), version: v.number(), content: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const target = await loadDocTarget(ctx, args.docId, "edit");
    await assertCanCoEdit(ctx, target);
    await writeBack(ctx, target, args.content, args.version);
    return null;
  },
});

/** Who last changed the entry's draft, and when: for "Updated by …" on fields. */
export const lastEdit = query({
  args: { entryId: v.id("entries") },
  returns: v.union(
    v.null(),
    v.object({ userId: v.string(), username: v.union(v.string(), v.null()), at: v.number() }),
  ),
  handler: async (ctx, { entryId }) => {
    const entry = await ctx.db.get(entryId);
    const environment = entry && (await ctx.db.get(entry.environmentId));
    if (!entry || !environment) return null;
    const { userId } = await requirePermission(ctx, entry.projectId, "content:read");
    if (!(await canReadEntry(ctx, await actorGuard(ctx, environment, userId), { entry }))) {
      return null;
    }
    const names = await usernamesOf(ctx, [entry.updatedBy]);
    return {
      userId: entry.updatedBy,
      username: names.get(entry.updatedBy) ?? null,
      at: entry.updatedAt,
    };
  },
});

/** Where this session's caret (or selection) is in a co-edited document. Sessions are per person. */
export const cursor = mutation({
  args: { docId: v.string(), session: v.string(), from: v.number(), to: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const { userId } = await loadDocTarget(ctx, args.docId, "read");
    const existing = await ctx.db
      .query("coEditCursors")
      .withIndex("by_session", (q) => q.eq("session", args.session).eq("userId", userId))
      .unique();
    const row = { ...args, userId, lastSeen: Date.now() };
    if (existing) await ctx.db.replace(existing._id, row);
    else await ctx.db.insert("coEditCursors", row);
    return null;
  },
});

/** Ends a session's caret: its editor closed. */
export const leave = mutation({
  args: { session: v.string() },
  returns: v.null(),
  handler: async (ctx, { session }) => {
    const userId = await requireUserId(ctx);
    const existing = await ctx.db
      .query("coEditCursors")
      .withIndex("by_session", (q) => q.eq("session", session).eq("userId", userId))
      .unique();
    if (existing) await ctx.db.delete(existing._id);
    return null;
  },
});

/** Other people's carets in a co-edited document, with their names; each person's newest. */
export const cursors = query({
  args: { docId: v.string() },
  returns: v.array(
    v.object({
      session: v.string(),
      userId: v.string(),
      username: v.union(v.string(), v.null()),
      from: v.number(),
      to: v.number(),
      lastSeen: v.number(),
    }),
  ),
  handler: async (ctx, { docId }) => {
    const { userId } = await loadDocTarget(ctx, docId, "read");
    const rows = await ctx.db
      .query("coEditCursors")
      .withIndex("by_doc", (q) => q.eq("docId", docId).gt("lastSeen", Date.now() - CURSOR_GONE_MS))
      .take(50);
    const others = rows.filter((row) => row.userId !== userId);
    const names = await usernamesOf(
      ctx,
      others.map((row) => row.userId),
    );
    return others.map((row) => ({
      session: row.session,
      userId: row.userId,
      username: names.get(row.userId) ?? null,
      from: row.from,
      to: row.to,
      lastSeen: row.lastSeen,
    }));
  },
});

/**
 * Deletes carets whose session went quiet, and the documents of entries that are gone (purged
 * from the trash, or their environment deleted), a page at a time.
 */
export const purge = internalMutation({
  args: { cursor: v.optional(v.union(v.string(), v.null())) },
  returns: v.null(),
  handler: async (ctx, args) => {
    if (args.cursor === undefined) {
      const stale = await ctx.db
        .query("coEditCursors")
        .withIndex("by_lastSeen", (q) => q.lt("lastSeen", Date.now() - CURSOR_GONE_MS))
        .take(500);
      for (const row of stale) await ctx.db.delete(row._id);
    }
    const page = await ctx.db
      .query("coEditDocs")
      .paginate({ numItems: 100, cursor: args.cursor ?? null });
    for (const row of page.page) {
      if (await ctx.db.get(row.entryId)) continue;
      await removeDoc(ctx, row.docId);
      await ctx.db.delete(row._id);
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.coEditing.purge, { cursor: page.continueCursor });
    }
    return null;
  },
});
