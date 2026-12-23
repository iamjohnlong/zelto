import { defineTable } from "convex/server";
import { type Infer, v } from "convex/values";

/**
 * Notification emails (COL-05) and invitation emails (SEC-11): see convex/notificationEmails.ts,
 * lib/email.ts and docs/NOTIFICATIONS.md.
 */

/** Where one kind of notification goes: the bell only, the bell and email, or nowhere. */
export const channelV = v.union(v.literal("inApp"), v.literal("email"), v.literal("off"));
export type Channel = Infer<typeof channelV>;

/** The notification kinds people choose channels for (the `notifications.kind` values). */
export const notificationKindV = v.union(
  v.literal("mention"),
  v.literal("reply"),
  v.literal("workflow"),
  v.literal("taskAssigned"),
  v.literal("taskDue"),
  v.literal("taskOverdue"),
  v.literal("taskCompleted"),
  v.literal("publishFailed"),
  v.literal("scheduleChanged"),
  v.literal("aiBudget"),
);
export type NotificationKind = Infer<typeof notificationKindV>;

/** One kind's channel; unset kinds use the default (lib/notify.ts `DEFAULT_CHANNELS`). */
export const channelsV = v.object({
  mention: v.optional(channelV),
  reply: v.optional(channelV),
  workflow: v.optional(channelV),
  taskAssigned: v.optional(channelV),
  taskDue: v.optional(channelV),
  taskOverdue: v.optional(channelV),
  taskCompleted: v.optional(channelV),
  publishFailed: v.optional(channelV),
  scheduleChanged: v.optional(channelV),
  aiBudget: v.optional(channelV),
});

/** What one notification email says, captured when it's queued (batches and digests). */
export const emailItemV = v.object({
  kind: notificationKindV,
  /** Who acted, when someone did. */
  actor: v.optional(v.string()),
  projectName: v.string(),
  /** What it's about, e.g. "a Post" or the task's title. */
  subject: v.optional(v.string()),
  /** The comment, the workflow note or the failure, shortened. */
  excerpt: v.optional(v.string()),
  /** Where it opens in the Studio. */
  url: v.string(),
  at: v.number(),
});
export type EmailItem = Infer<typeof emailItemV>;
/** The theme emails and email-link pages wear (lib/email.ts `emailBrand`). */
export const emailBrandV = v.object({
  productName: v.string(),
  /** The accent for light and dark backgrounds (core `accentTheme`). */
  accent: v.object({ light: v.string(), dark: v.string() }),
  logoUrl: v.union(v.string(), v.null()),
});
export type EmailBrand = Infer<typeof emailBrandV>;

export const emailTables = {
  /** A person's notification channels per kind, and whether email comes as a daily digest. */
  notificationPreferences: defineTable({
    userId: v.string(),
    channels: channelsV,
    digest: v.boolean(),
    updatedAt: v.number(),
  }).index("by_user", ["userId"]),

  /**
   * The address a person's notification emails go to. One from a verified sign-in is verified
   * at once; another is verified by the confirmation link (`verifiedAt`). Without a row, the
   * first verified sign-in email is used.
   */
  notificationEmails: defineTable({
    userId: v.string(),
    email: v.string(),
    verifiedAt: v.optional(v.number()),
    confirmSentAt: v.optional(v.number()),
  }).index("by_user", ["userId"]),

  /**
   * Notification emails waiting to go out: held back by the 10-minute window of their kind and
   * entry (`key`), or for the recipient's daily digest.
   */
  emailQueue: defineTable({
    userId: v.string(),
    /** The project it's about; a batch wears its branding. */
    projectId: v.id("projects"),
    key: v.string(),
    digest: v.boolean(),
    item: emailItemV,
    /**
     * What it says, checked again when it goes out. Absent only on rows queued before this was
     * stored, which aren't sent.
     */
    notificationId: v.optional(v.id("notifications")),
  })
    .index("by_user_key", ["userId", "digest", "key"])
    .index("by_digest_user", ["digest", "userId"]),

  /** When a person was last emailed about a kind and entry (`key`): the batching window. */
  emailThrottles: defineTable({
    userId: v.string(),
    key: v.string(),
    sentAt: v.number(),
  })
    .index("by_user_key", ["userId", "key"])
    .index("by_sentAt", ["sentAt"]),

  /** The install's secret for unsubscribe and confirmation links, made on first use. */
  emailSigningKeys: defineTable({ secret: v.string() }),
};
