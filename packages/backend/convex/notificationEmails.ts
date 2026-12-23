import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { siteUrl } from "./lib/assetUrls";
import { requireUserId } from "./lib/auth";
import {
  CONFIRM_TTL_MS,
  emailBrand,
  emailSettings,
  sendEmail,
  signLink,
  studioUrl,
  verifyLink,
} from "./lib/email";
import {
  channelsV,
  channelV,
  type EmailItem,
  emailBrandV,
  type NotificationKind,
  notificationKindV,
} from "./lib/emailSchema";
import { renderConfirmAddress, renderDigest, renderNotification } from "./lib/emailTemplates";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { errorMessage, logEvent } from "./lib/log";
import { channelOf, DEFAULT_CHANNELS, mayHear, preferencesOf } from "./lib/notify";
import { limitConfirmationEmail } from "./lib/rateLimits";
import { usernamesOf } from "./lib/users";

/**
 * Notification emails (COL-05, docs/NOTIFICATIONS.md). A notification whose kind the recipient
 * sends by email (lib/notify.ts) is emailed:
 * - at once, unless they were emailed about the same kind and entry in the last 10 minutes;
 *   then it waits and goes out with the others when the window ends, as one email;
 * - or, with the daily digest on, in one email a day (`sendDigests`, a cron).
 * Every email links to the notification settings and to signed unsubscribe links. Whether the
 * recipient may still read what an email says is checked when it goes out (`mayHear`).
 */

/** At most one email per kind and entry (or task, or project) per person in this window. */
export const BATCH_WINDOW_MS = 10 * 60 * 1000;
const EXCERPT_LENGTH = 300;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** How often a confirmation email may be sent again to the same address. */
const CONFIRM_RESEND_MS = 60 * 1000;

/** The kinds in the order the Account page lists them. */
const KINDS = Object.keys(DEFAULT_CHANNELS) as NotificationKind[];

/** Kinds nobody in particular sent (notifications.ts `UNSIGNED`). */
const UNSIGNED: Partial<Record<NotificationKind, true>> = {
  aiBudget: true,
  taskDue: true,
  taskOverdue: true,
  publishFailed: true,
  scheduleChanged: true,
};

/** Verified email addresses of a person's sign-ins (stored lowercased; schema.ts). */
async function signInEmails(ctx: QueryCtx, userId: string): Promise<string[]> {
  const identities = await ctx.db
    .query("authIdentities")
    .withIndex("by_user_method", (q) => q.eq("userId", userId))
    .take(50);
  return [...new Set(identities.flatMap((identity) => (identity.email ? [identity.email] : [])))];
}

async function addressRowOf(ctx: QueryCtx, userId: string) {
  return await ctx.db
    .query("notificationEmails")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .unique();
}

/** Where a person's notification emails go: their confirmed address, else a sign-in's. */
async function addressOf(ctx: QueryCtx, userId: string): Promise<string | null> {
  const row = await addressRowOf(ctx, userId);
  if (row?.verifiedAt !== undefined) return row.email;
  return (await signInEmails(ctx, userId))[0] ?? null;
}

const settingsV = v.object({
  /** Whether the deployment can send email at all. */
  emailConfigured: v.boolean(),
  /** Where emails go now, and why: a confirmed address, or a sign-in's. */
  address: v.union(
    v.object({ email: v.string(), source: v.union(v.literal("custom"), v.literal("signIn")) }),
    v.null(),
  ),
  /** An address waiting for its confirmation link to be opened. */
  pendingEmail: v.union(v.string(), v.null()),
  signInEmails: v.array(v.string()),
  channels: v.array(v.object({ kind: notificationKindV, channel: channelV })),
  digest: v.boolean(),
});

/** The caller's notification settings, for the Account page. */
export const settings = query({
  args: {},
  returns: settingsV,
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const [preferences, row, emails] = await Promise.all([
      preferencesOf(ctx, userId),
      addressRowOf(ctx, userId),
      signInEmails(ctx, userId),
    ]);
    const confirmed = row?.verifiedAt !== undefined ? row.email : null;
    const fallback = emails[0];
    return {
      emailConfigured: emailSettings() !== null,
      address: confirmed
        ? { email: confirmed, source: "custom" as const }
        : fallback
          ? { email: fallback, source: "signIn" as const }
          : null,
      pendingEmail: row && row.verifiedAt === undefined ? row.email : null,
      signInEmails: emails,
      channels: KINDS.map((kind) => ({ kind, channel: channelOf(preferences, kind) })),
      digest: preferences?.digest ?? false,
    };
  },
});

/** Whether the deployment can send email: the invite form offers to send it when it can. */
export const status = query({
  args: {},
  returns: v.object({ configured: v.boolean() }),
  handler: async (ctx) => {
    await requireUserId(ctx);
    return { configured: emailSettings() !== null };
  },
});

/** Changes some of the caller's channels and the digest. */
export const updatePreferences = mutation({
  args: { channels: v.optional(channelsV), digest: v.optional(v.boolean()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx);
    const current = await preferencesOf(ctx, userId);
    const channels = { ...current?.channels, ...args.channels };
    const digest = args.digest ?? current?.digest ?? false;
    const updatedAt = Date.now();
    if (current) await ctx.db.patch(current._id, { channels, digest, updatedAt });
    else await ctx.db.insert("notificationPreferences", { userId, channels, digest, updatedAt });
    return null;
  },
});

/**
 * Sets where the caller's notification emails go. A sign-in's verified address applies at once;
 * another gets a confirmation link first, a few an hour. `null` goes back to the sign-in's address.
 */
export const setAddress = mutation({
  args: { email: v.union(v.string(), v.null()) },
  returns: v.union(v.literal("set"), v.literal("confirmationSent"), v.literal("cleared")),
  handler: async (ctx, args) => {
    const userId = await requireUserId(ctx);
    const row = await addressRowOf(ctx, userId);
    if (args.email === null) {
      if (row) await ctx.db.delete(row._id);
      return "cleared";
    }
    const email = args.email.trim();
    if (!EMAIL_PATTERN.test(email)) {
      fail("VALIDATION_FAILED", "That doesn't look like an email address", { field: "email" });
    }
    const now = Date.now();
    if ((await signInEmails(ctx, userId)).includes(email.toLowerCase())) {
      const fields = { email, verifiedAt: now, confirmSentAt: undefined };
      if (row) await ctx.db.patch(row._id, fields);
      else await ctx.db.insert("notificationEmails", { userId, ...fields });
      return "set";
    }
    if (!emailSettings()) {
      fail(
        "VALIDATION_FAILED",
        "Email isn't set up on this workspace, so the confirmation link can't be sent",
        { field: "email" },
      );
    }
    if (row?.email === email && row.confirmSentAt && now - row.confirmSentAt < CONFIRM_RESEND_MS) {
      fail("CONFLICT", "A confirmation link was just sent; wait a minute before asking again");
    }
    const limited = await limitConfirmationEmail(ctx, userId);
    if (limited) {
      const minutes = Math.ceil(limited.retryAfterMs / 60_000);
      fail(
        "RATE_LIMITED",
        `Too many confirmation emails: try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}`,
      );
    }
    const fields = { email, verifiedAt: undefined, confirmSentAt: now };
    if (row) await ctx.db.patch(row._id, fields);
    else await ctx.db.insert("notificationEmails", { userId, ...fields });
    await ctx.scheduler.runAfter(0, internal.notificationEmails.sendConfirmation, {
      userId,
      email,
    });
    return "confirmationSent";
  },
});

/** Emails the link that confirms a notification address (`setAddress`). */
export const sendConfirmation = internalMutation({
  args: { userId: v.string(), email: v.string() },
  returns: v.null(),
  handler: async (ctx, { userId, email }) => {
    const token = await signLink(ctx, {
      purpose: "confirm",
      userId,
      email,
      expiresAt: Date.now() + CONFIRM_TTL_MS,
    });
    const url = `${siteUrl()}/email/confirm?token=${encodeURIComponent(token)}`;
    const rendered = renderConfirmAddress(url, { brand: await emailBrand(ctx, undefined) });
    await sendEmail(ctx, { to: email, ...rendered });
    return null;
  },
});

// ---- Sending ----

const shorten = (text: string) =>
  text.length > EXCERPT_LENGTH ? `${text.slice(0, EXCERPT_LENGTH)}…` : text;

/** What a notification email says about `row`; null when what it's about is gone. */
async function itemOf(ctx: QueryCtx, row: Doc<"notifications">): Promise<EmailItem | null> {
  const project = await ctx.db.get(row.projectId);
  if (!project) return null;
  const base = `${studioUrl()}/projects/${encodeURIComponent(project.slug)}`;
  const actor = UNSIGNED[row.kind]
    ? undefined
    : ((await usernamesOf(ctx, [row.actorId])).get(row.actorId) ?? undefined);
  const comment = row.commentId ? await ctx.db.get(row.commentId) : null;
  const text = comment?.body ?? row.message;
  // Task notifications name the task; its title is the message.
  const isTask = row.taskId !== undefined;
  const excerpt = !isTask && text ? shorten(text) : undefined;
  let subject = isTask ? row.message : undefined;
  let url: string;
  if (row.entryId) {
    const entry = await ctx.db.get(row.entryId);
    if (!entry) return null;
    const [environment, model] = await Promise.all([
      ctx.db.get(entry.environmentId),
      ctx.db
        .query("models")
        .withIndex("by_env_modelId", (q) =>
          q.eq("environmentId", entry.environmentId).eq("modelId", entry.modelId),
        )
        .unique(),
    ]);
    if (!environment || !model) return null;
    subject ??= model.displayName;
    url = `${base}/content/${encodeURIComponent(model.apiId)}/${entry._id}?env=${encodeURIComponent(environment.apiId)}`;
  } else {
    const environment = await ctx.db
      .query("environments")
      .withIndex("by_project_apiId", (q) => q.eq("projectId", row.projectId))
      .collect()
      .then((rows) => rows.find((candidate) => candidate.isPrimary) ?? rows[0]);
    const env = environment ? `?env=${encodeURIComponent(environment.apiId)}` : "";
    url = isTask
      ? `${base}/tasks${env}`
      : row.kind === "publishFailed"
        ? `${base}/scheduled${env}`
        : row.kind === "scheduleChanged"
          ? `${base}/releases${env}`
          : `${base}/settings${env ? `${env}&` : "?"}section=ai`;
  }
  return {
    kind: row.kind,
    ...(actor ? { actor } : {}),
    projectName: project.name,
    ...(subject ? { subject } : {}),
    ...(excerpt ? { excerpt } : {}),
    url,
    at: row._creationTime,
  };
}

/** Signed unsubscribe links for an email of `scope`, and where the settings are. */
async function linksFor(ctx: MutationCtx, userId: string, scope: NotificationKind | "all") {
  const unsubscribe = async (target: NotificationKind | "all") =>
    `${siteUrl()}/email/unsubscribe?token=${encodeURIComponent(
      await signLink(ctx, { purpose: "unsubscribe", userId, scope: target }),
    )}`;
  const unsubscribeAllUrl = await unsubscribe("all");
  return {
    unsubscribeUrl: scope === "all" ? unsubscribeAllUrl : await unsubscribe(scope),
    unsubscribeAllUrl,
    preferencesUrl: `${studioUrl()}/account#notifications`,
  };
}

/** Sends `rendered` with one-click unsubscribe headers (RFC 8058). */
async function deliver(
  ctx: MutationCtx,
  to: string,
  rendered: { subject: string; html: string; text: string },
  unsubscribeUrl: string,
) {
  await sendEmail(ctx, {
    to,
    ...rendered,
    headers: [
      { name: "List-Unsubscribe", value: `<${unsubscribeUrl}>` },
      { name: "List-Unsubscribe-Post", value: "List-Unsubscribe=One-Click" },
    ],
  });
}

/** Emails `items` (one kind and key) now and starts a new batching window. */
async function sendNow(
  ctx: MutationCtx,
  target: { userId: string; to: string; key: string; projectId: Id<"projects"> },
  items: EmailItem[],
) {
  const [first] = items;
  if (!first) return;
  const links = await linksFor(ctx, target.userId, first.kind);
  const brand = await emailBrand(ctx, target.projectId);
  await deliver(ctx, target.to, renderNotification(items, { brand, links }), links.unsubscribeUrl);
  const throttle = await ctx.db
    .query("emailThrottles")
    .withIndex("by_user_key", (q) => q.eq("userId", target.userId).eq("key", target.key))
    .unique();
  if (throttle) await ctx.db.patch(throttle._id, { sentAt: Date.now() });
  else {
    await ctx.db.insert("emailThrottles", {
      userId: target.userId,
      key: target.key,
      sentAt: Date.now(),
    });
  }
}

/** Emails a notification, batched in its window or kept for the digest (lib/notify.ts). */
export const dispatch = internalMutation({
  args: { notificationId: v.id("notifications") },
  returns: v.null(),
  handler: async (ctx, { notificationId }) => {
    const row = await ctx.db.get(notificationId);
    if (!row || !emailSettings() || !(await mayHear(ctx, row))) return null;
    const preferences = await preferencesOf(ctx, row.userId);
    if (channelOf(preferences, row.kind) !== "email") return null;
    const to = await addressOf(ctx, row.userId);
    if (!to) return null;
    const item = await itemOf(ctx, row);
    if (!item) return null;
    const key = `${row.kind}:${row.entryId ?? row.taskId ?? row.projectId}`;
    const queued = { userId: row.userId, projectId: row.projectId, key, item, notificationId };
    if (preferences?.digest) {
      await ctx.db.insert("emailQueue", { ...queued, digest: true });
      return null;
    }
    const throttle = await ctx.db
      .query("emailThrottles")
      .withIndex("by_user_key", (q) => q.eq("userId", row.userId).eq("key", key))
      .unique();
    if (throttle && Date.now() - throttle.sentAt < BATCH_WINDOW_MS) {
      const waiting = await ctx.db
        .query("emailQueue")
        .withIndex("by_user_key", (q) =>
          q.eq("userId", row.userId).eq("digest", false).eq("key", key),
        )
        .first();
      await ctx.db.insert("emailQueue", { ...queued, digest: false });
      // The first one held back schedules the batch for when the window ends.
      if (!waiting) {
        await ctx.scheduler.runAt(
          throttle.sentAt + BATCH_WINDOW_MS,
          internal.notificationEmails.flush,
          { userId: row.userId, key },
        );
      }
      return null;
    }
    await sendNow(ctx, { userId: row.userId, to, key, projectId: row.projectId }, [item]);
    return null;
  },
});

/**
 * The waiting emails to send, without those whose notification is gone (its comment or task was
 * deleted) or whose recipient may no longer read what it's about.
 */
async function sendable(ctx: QueryCtx, rows: Doc<"emailQueue">[]): Promise<Doc<"emailQueue">[]> {
  const kept: Doc<"emailQueue">[] = [];
  for (const row of rows) {
    const notification = row.notificationId ? await ctx.db.get(row.notificationId) : null;
    if (notification && (await mayHear(ctx, notification))) kept.push(row);
  }
  return kept;
}

/** What waiting emails say, oldest first. */
const itemsOf = (rows: Doc<"emailQueue">[]): EmailItem[] =>
  rows.map((row) => row.item).sort((a, b) => a.at - b.at);

/** Sends what waited out a batching window as one email. */
export const flush = internalMutation({
  args: { userId: v.string(), key: v.string() },
  returns: v.null(),
  handler: async (ctx, { userId, key }) => {
    const rows = await ctx.db
      .query("emailQueue")
      .withIndex("by_user_key", (q) => q.eq("userId", userId).eq("digest", false).eq("key", key))
      .take(100);
    const [first] = rows;
    if (!first) return null;
    const preferences = await preferencesOf(ctx, userId);
    // Switched to the digest meanwhile: they wait for it instead.
    if (preferences?.digest) {
      for (const row of rows) await ctx.db.patch(row._id, { digest: true });
      return null;
    }
    for (const row of rows) await ctx.db.delete(row._id);
    const to = await addressOf(ctx, userId);
    if (!to || !emailSettings() || channelOf(preferences, first.item.kind) !== "email") return null;
    const items = itemsOf(await sendable(ctx, rows));
    await sendNow(ctx, { userId, to, key, projectId: first.projectId }, items);
    return null;
  },
});

/** People whose digests one run starts; the most items one digest email holds. */
const DIGEST_PEOPLE = 100;
const DIGEST_ITEMS = 200;
/** Items judged per transaction: each may read an entry's whole draft. */
const DIGEST_CHECKS = 10;

/**
 * The daily digest (a cron): starts one email per person with everything kept for it, each on its
 * own so nobody's holds up the others'; then it drops batching windows that have ended.
 */
export const sendDigests = internalMutation({
  args: { after: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { after = "" }) => {
    let last = after;
    for (let started = 0; started < DIGEST_PEOPLE; started += 1) {
      const next = await ctx.db
        .query("emailQueue")
        .withIndex("by_digest_user", (q) => q.eq("digest", true).gt("userId", last))
        .first();
      if (!next) {
        const ended = await ctx.db
          .query("emailThrottles")
          .withIndex("by_sentAt", (q) => q.lt("sentAt", Date.now() - BATCH_WINDOW_MS))
          .take(500);
        for (const row of ended) await ctx.db.delete(row._id);
        return null;
      }
      last = next.userId;
      await ctx.scheduler.runAfter(0, internal.notificationEmails.sendDigest, { userId: last });
    }
    await ctx.scheduler.runAfter(0, internal.notificationEmails.sendDigests, { after: last });
    return null;
  },
});

/** The items kept for a person's digest, oldest first. */
export const digestItems = internalQuery({
  args: { userId: v.string() },
  returns: v.array(v.id("emailQueue")),
  handler: async (ctx, { userId }) => {
    const rows = await ctx.db
      .query("emailQueue")
      .withIndex("by_digest_user", (q) => q.eq("digest", true).eq("userId", userId))
      .take(DIGEST_ITEMS);
    return rows.map((row) => row._id);
  },
});

/** Which of these items their recipient may still read. */
export const sendableDigestItems = internalQuery({
  args: { ids: v.array(v.id("emailQueue")) },
  returns: v.array(v.id("emailQueue")),
  handler: async (ctx, { ids }) => {
    const rows = await Promise.all(ids.map((id) => ctx.db.get(id)));
    const kept = await sendable(
      ctx,
      rows.filter((row) => row !== null),
    );
    return kept.map((row) => row._id);
  },
});

/** One person's digest: judges its items a few per transaction, then sends them as one email. */
export const sendDigest = internalAction({
  args: { userId: v.string() },
  returns: v.null(),
  handler: async (ctx, { userId }): Promise<null> => {
    const ids: Id<"emailQueue">[] = await ctx.runQuery(internal.notificationEmails.digestItems, {
      userId,
    });
    const judge = (some: Id<"emailQueue">[]): Promise<Id<"emailQueue">[]> =>
      ctx.runQuery(internal.notificationEmails.sendableDigestItems, { ids: some });
    const send: Id<"emailQueue">[] = [];
    for (let at = 0; at < ids.length; at += DIGEST_CHECKS) {
      const some = ids.slice(at, at + DIGEST_CHECKS);
      try {
        send.push(...(await judge(some)));
      } catch {
        // Too much to read at once: one by one, leaving out what can't be judged at all.
        for (const id of some) {
          try {
            send.push(...(await judge([id])));
          } catch (error) {
            logEvent("error", "email.digest", { item: id, error: errorMessage(error) });
          }
        }
      }
    }
    await ctx.runMutation(internal.notificationEmails.deliverDigest, { userId, ids, send });
    return null;
  },
});

/** Takes a digest's items off the queue and emails those in `send`; goes on when more wait. */
export const deliverDigest = internalMutation({
  args: {
    userId: v.string(),
    ids: v.array(v.id("emailQueue")),
    send: v.array(v.id("emailQueue")),
  },
  returns: v.null(),
  handler: async (ctx, { userId, ids, send }) => {
    const rows = (await Promise.all(ids.map((id) => ctx.db.get(id)))).filter((row) => row !== null);
    for (const row of rows) await ctx.db.delete(row._id);
    const to = await addressOf(ctx, userId);
    const items = itemsOf(rows.filter((row) => send.includes(row._id)));
    if (to && emailSettings() && items.length > 0) {
      const links = await linksFor(ctx, userId, "all");
      const brand = await emailBrand(ctx, undefined);
      await deliver(ctx, to, renderDigest(items, { brand, links }), links.unsubscribeUrl);
    }
    if (ids.length === DIGEST_ITEMS) {
      await ctx.scheduler.runAfter(0, internal.notificationEmails.sendDigest, { userId });
    }
    return null;
  },
});

// ---- Signed links (lib/emailHttp.ts) ----

const linkResultV = v.union(
  v.object({ status: v.literal("invalid") }),
  v.object({
    status: v.literal("unsubscribe"),
    scope: v.union(notificationKindV, v.literal("all")),
    done: v.boolean(),
  }),
  v.object({ status: v.literal("confirm"), email: v.string(), done: v.boolean() }),
);

/** Unsubscribes `userId` from emails of `scope`: those kinds go to the bell only. */
async function unsubscribe(ctx: MutationCtx, userId: string, scope: NotificationKind | "all") {
  const current = await preferencesOf(ctx, userId);
  const channels: Doc<"notificationPreferences">["channels"] = { ...current?.channels };
  for (const kind of scope === "all" ? KINDS : [scope]) {
    if (channelOf(current, kind) === "email") channels[kind] = "inApp";
  }
  const fields = { channels, digest: scope === "all" ? false : (current?.digest ?? false) };
  if (current) await ctx.db.patch(current._id, { ...fields, updatedAt: Date.now() });
  else await ctx.db.insert("notificationPreferences", { userId, ...fields, updatedAt: Date.now() });
}

/**
 * Opens a signed email link. Looking (`apply` false) only says what it does, so mail scanners
 * that prefetch links change nothing; applying unsubscribes (`scope` "all" widens it to every
 * kind) or confirms the address.
 */
export const openLink = internalMutation({
  args: { token: v.string(), apply: v.boolean(), scope: v.optional(v.literal("all")) },
  returns: v.object({ result: linkResultV, brand: emailBrandV }),
  handler: async (ctx, { token, apply, scope }) => {
    const brand = await emailBrand(ctx, undefined);
    const claims = await verifyLink(ctx, token);
    if (!claims) return { result: { status: "invalid" as const }, brand };
    if (claims.purpose === "unsubscribe") {
      const target = scope ?? claims.scope;
      if (apply) await unsubscribe(ctx, claims.userId, target);
      return { result: { status: "unsubscribe" as const, scope: target, done: apply }, brand };
    }
    const row = await addressRowOf(ctx, claims.userId);
    if (row?.email !== claims.email) return { result: { status: "invalid" as const }, brand };
    if (apply && row.verifiedAt === undefined) {
      await ctx.db.patch(row._id, { verifiedAt: Date.now(), confirmSentAt: undefined });
    }
    const done = apply || row.verifiedAt !== undefined;
    return { result: { status: "confirm" as const, email: row.email, done }, brand };
  },
});
