import type { WithoutSystemFields } from "convex/server";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { permissionsOf } from "./access";
import { canReadEntry, contentGuard, localeData } from "./contentRules";
import { emailSettings } from "./email";
import type { Channel, NotificationKind } from "./emailSchema";
import { loadSnapshot } from "./snapshot";
import { usernamesOf } from "./users";
import { TOKEN_ACTOR } from "./webhooks";

/**
 * Notifying someone (COL-05, docs/NOTIFICATIONS.md): every notification goes through `notify`,
 * which follows the recipient's channel for its kind. "off" drops it, "inApp" puts it in the
 * bell, "email" also emails it (convex/notificationEmails.ts batches and digests the emails).
 * Only people who may read what it's about get it (`mayHear`).
 */

/** The channel of a kind nobody chose one for. */
export const DEFAULT_CHANNELS: Record<NotificationKind, Channel> = {
  mention: "email",
  reply: "email",
  workflow: "email",
  taskAssigned: "email",
  taskDue: "email",
  taskOverdue: "email",
  taskCompleted: "inApp",
  publishFailed: "email",
  scheduleChanged: "email",
  aiBudget: "email",
};

export async function preferencesOf(
  ctx: QueryCtx,
  userId: string,
): Promise<Doc<"notificationPreferences"> | null> {
  return await ctx.db
    .query("notificationPreferences")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .unique();
}

export const channelOf = (
  preferences: Doc<"notificationPreferences"> | null,
  kind: NotificationKind,
): Channel => preferences?.channels[kind] ?? DEFAULT_CHANNELS[kind];

/** What the recipient checks of one function call read, by what it is. */
const reads = new WeakMap<object, Map<string, Promise<unknown>>>();

/**
 * `load`'s answer, read once per function call: notifying many people, or one person of many
 * things, asks about the same people and entries over and over. `key` says what is loaded, so a
 * key always has the same type.
 */
function once<T>(ctx: QueryCtx | MutationCtx, key: string, load: () => Promise<T>): Promise<T> {
  let known = reads.get(ctx);
  if (!known) {
    known = new Map();
    reads.set(ctx, known);
  }
  const found = (known.get(key) as Promise<T> | undefined) ?? load();
  known.set(key, found);
  return found;
}

/**
 * Whether the recipient may, now, read what a notification is about: they're an active member of
 * the project, with content:read (an AI budget warning isn't about content), and their role lets
 * them read its entry and see the field its comment or task is on. Emails ask again when they go
 * out, since they can wait a day.
 */
export async function mayHear(
  ctx: QueryCtx | MutationCtx,
  row: Pick<
    Doc<"notifications">,
    "userId" | "projectId" | "kind" | "entryId" | "commentId" | "taskId"
  >,
): Promise<boolean> {
  const { projectId, userId, entryId, commentId, taskId } = row;
  const permissions = await once(ctx, `permissions|${projectId}|${userId}`, () =>
    permissionsOf(ctx, projectId, userId),
  );
  if (!permissions) return false;
  if (row.kind === "aiBudget") return true;
  if (!permissions.includes("content:read")) return false;
  if (!entryId) return true;
  const [entry, comment, task] = await Promise.all([
    once(ctx, entryId, () => ctx.db.get(entryId)),
    commentId ? once(ctx, commentId, () => ctx.db.get(commentId)) : null,
    taskId ? once(ctx, taskId, () => ctx.db.get(taskId)) : null,
  ]);
  if (!entry) return false;
  const { environmentId } = entry;
  const environment = await once(ctx, environmentId, () => ctx.db.get(environmentId));
  if (!environment) return false;
  const guard = await contentGuard(ctx, {
    environment,
    principal: { kind: "user", userId },
    snapshot: () => once(ctx, `schema|${environmentId}`, () => loadSnapshot(ctx, environmentId)),
  });
  return await canReadEntry(ctx, guard, {
    entry,
    field: comment?.field ?? task?.field,
    draft: (model, snapshot) =>
      once(ctx, `draft|${entryId}`, () =>
        localeData(ctx, { entry, model, snapshot, stage: "DRAFT" }),
      ),
  });
}

/** Notifies `row.userId` of something they may read, on the channels they chose for its kind. */
export async function notify(
  ctx: MutationCtx,
  row: WithoutSystemFields<Doc<"notifications">>,
): Promise<void> {
  const preferences = await once(ctx, `preferences|${row.userId}`, () =>
    preferencesOf(ctx, row.userId),
  );
  const channel = channelOf(preferences, row.kind);
  if (channel === "off" || !(await mayHear(ctx, row))) return;
  const notificationId = await ctx.db.insert("notifications", row);
  if (channel === "email" && emailSettings()) {
    await ctx.scheduler.runAfter(0, internal.notificationEmails.dispatch, { notificationId });
  }
}

/** The API token behind an actor id, or null for a person (or a token that's gone). */
async function tokenOf(ctx: QueryCtx, actorId: string): Promise<Doc<"apiTokens"> | null> {
  if (!actorId.startsWith(TOKEN_ACTOR)) return null;
  const tokenId = ctx.db.normalizeId("apiTokens", actorId.slice(TOKEN_ACTOR.length));
  return tokenId ? await ctx.db.get(tokenId) : null;
}

/**
 * Who to tell that `actorId` changed what `schedulerId` had scheduled (for a token, the person
 * it belongs to), and the name of who changed it; null when that's the same person.
 */
export async function schedulerToTell(
  ctx: MutationCtx,
  schedulerId: string,
  actorId: string,
): Promise<{ userId: string; who: string } | null> {
  const [own, acting] = await Promise.all([tokenOf(ctx, schedulerId), tokenOf(ctx, actorId)]);
  const userId = own ? (own.oauth?.userId ?? own.createdBy) : schedulerId;
  if (userId === actorId || userId.startsWith(TOKEN_ACTOR)) return null;
  const who = acting
    ? `the token “${acting.name}”`
    : ((await usernamesOf(ctx, [actorId])).get(actorId) ?? "someone");
  return { userId, who };
}

/**
 * Tells whoever planned a scheduled publish or ran a release that it failed: about the entry
 * when there is one, else about the project (the notification leads to the Scheduled page).
 */
export async function notifyPublishFailed(
  ctx: MutationCtx,
  failure: {
    projectId: Id<"projects">;
    userId: string;
    entryId?: Id<"entries">;
    message: string;
  },
): Promise<void> {
  const entry = failure.entryId ? await ctx.db.get(failure.entryId) : null;
  await notify(ctx, {
    userId: failure.userId,
    projectId: failure.projectId,
    kind: "publishFailed",
    ...(entry ? { entryId: entry._id } : {}),
    message: failure.message,
    actorId: failure.userId,
  });
}
