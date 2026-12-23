import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();

crons.interval("purge expired preview tokens", { hours: 1 }, internal.previews.purgeExpired, {});
crons.interval("purge stale presence", { minutes: 5 }, internal.presence.purgeStale, {});
// AI models (convex/aiModels.ts): each configured provider's model list, for the pickers.
crons.interval("fetch AI model lists", { hours: 24 }, internal.aiModels.fetchCatalogs, {});
// Co-editing (convex/coEditing.ts): quiet carets, and documents of entries that are gone.
crons.interval("purge co-editing leftovers", { hours: 1 }, internal.coEditing.purge, {});
crons.interval("purge expired invitations", { hours: 24 }, internal.invitations.purgeExpired, {});
crons.interval(
  "purge old webhook deliveries",
  { hours: 24 },
  internal.webhooks.purgeOldDeliveries,
  {},
);
crons.interval(
  "purge entries past the trash's restore window",
  { hours: 1 },
  internal.trash.purgeExpired,
  {},
);
crons.interval(
  "purge change feed entries past retention",
  { hours: 1 },
  internal.changes.purgeExpired,
  {},
);
// Version retention (convex/versionRetention.ts): versions past an environment's retention.
crons.interval("prune versions past retention", { hours: 1 }, internal.versionRetention.prune, {});

crons.interval(
  "prune remote responses past their stale window",
  { hours: 1 },
  internal.remoteSources.pruneCache,
  {},
);
crons.interval(
  "clear stale rate-limit buckets",
  { hours: 24 },
  internal.usage.clearStaleRateLimits,
  {},
);
crons.interval("prune the CDN purge log", { hours: 24 }, internal.delivery.pruneLog, {});
// External search engines (convex/externalSearch.ts): restarts syncs whose run was lost.
crons.interval("restart stalled search syncs", { minutes: 1 }, internal.externalSearch.sweep, {});

// Usage metering (convex/usage.ts, convex/aiUsage.ts, docs/USAGE.md).
crons.interval(
  "purge AI usage events past retention",
  { hours: 1 },
  internal.aiUsage.purgeEvents,
  {},
);
crons.daily(
  "fold past days' usage counter shards",
  { hourUTC: 0, minuteUTC: 15 },
  internal.usage.compactCounters,
  {},
);
crons.daily(
  "snapshot storage usage",
  { hourUTC: 0, minuteUTC: 30 },
  internal.usage.snapshotStorage,
  { phase: "assets", cursor: null, totals: {} },
);

// Semantic search (convex/semantic.ts): restarts lost index syncs and backfills.
crons.interval(
  "restart stalled semantic index syncs",
  { minutes: 10 },
  internal.semantic.sweep,
  {},
);

// Upgrades (convex/maintenance.ts, docs/SELF-HOSTING.md): data earlier versions wrote.
crons.interval(
  "bring older data in line after an upgrade",
  { hours: 24 },
  internal.maintenance.upgrade,
  {},
);
// Health (convex/health.ts, docs/OBSERVABILITY.md): proves scheduled jobs run.
crons.interval("health heartbeat", { minutes: 1 }, internal.health.heartbeat, {});
// Warehouse export (convex/warehouseExports.ts, docs/DATA-EXPORT.md): starts due runs.
crons.interval("start due warehouse exports", { minutes: 5 }, internal.warehouseExports.sweep, {});
// Apps (convex/apps.ts, docs/APPS.md): session tokens of people using apps expire.
crons.interval("purge expired app sessions", { hours: 1 }, internal.apps.purgeExpiredSessions, {});
// Tasks (convex/tasks.ts, docs/COLLABORATION.md): due-within-a-day and overdue reminders.
crons.daily(
  "remind of due and overdue tasks",
  { hourUTC: 7, minuteUTC: 0 },
  internal.tasks.notifyDue,
  {},
);
// Notification emails (convex/notificationEmails.ts, docs/NOTIFICATIONS.md): the daily digest.
crons.daily(
  "send notification email digests",
  { hourUTC: 8, minuteUTC: 0 },
  internal.notificationEmails.sendDigests,
  {},
);
// The API playground (convex/playground.ts): temporary tokens created there expire.
crons.interval(
  "purge expired playground tokens",
  { hours: 1 },
  internal.playground.purgeExpired,
  {},
);

export default crons;
