import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, internalQuery } from "./_generated/server";
import { requirePermission } from "./lib/access";
import { r2PublicUrl } from "./lib/assetStorage";
import { hasPurgeTargets } from "./lib/delivery";
import { fail } from "./lib/errors";
import { query } from "./lib/functions";
import {
  type HealthFacts,
  healthChecks,
  OVERDUE_MS,
  STUCK_AGENT_MS,
  STUCK_MS,
  worstStatus,
} from "./lib/health";
import { privateBucket } from "./lib/s3Multipart";

/**
 * Health (OPS-04, docs/OBSERVABILITY.md): `GET /health` for uptime checks (convex/http.ts), and
 * the Studio's Settings → Health page, which judges a project's background jobs from the tables
 * they keep (lib/health.ts).
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** Rows looked at per job and environment; the page is about recent trouble, not totals. */
const RECENT = 200;
/** Assets looked at per environment and visibility; their rows are large. */
const ASSET_SAMPLE = 20;
export const HEARTBEAT = "heartbeat";

/** The heartbeat cron (convex/crons.ts): proves scheduled jobs run. */
export const heartbeat = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const row = await ctx.db
      .query("cronHeartbeats")
      .withIndex("by_name", (q) => q.eq("name", HEARTBEAT))
      .unique();
    const lastRunAt = Date.now();
    if (row) await ctx.db.patch(row._id, { lastRunAt });
    else await ctx.db.insert("cronHeartbeats", { name: HEARTBEAT, lastRunAt });
    return null;
  },
});

/** Liveness for `GET /health`: the database answers, and whether crons run. */
export const ping = internalQuery({
  args: {},
  returns: v.object({ heartbeatAt: v.union(v.number(), v.null()) }),
  handler: async (ctx) => {
    const row = await ctx.db
      .query("cronHeartbeats")
      .withIndex("by_name", (q) => q.eq("name", HEARTBEAT))
      .unique();
    return { heartbeatAt: row?.lastRunAt ?? null };
  },
});

const issueV = v.object({
  environment: v.optional(v.string()),
  message: v.string(),
  at: v.optional(v.number()),
});
const statusV = v.union(v.literal("ok"), v.literal("warn"), v.literal("error"), v.literal("off"));

/** The project's background jobs, judged: one check per job kind, worst first in `status`. */
export const details = query({
  args: { projectId: v.id("projects") },
  returns: v.object({
    status: statusV,
    checkedAt: v.number(),
    checks: v.array(
      v.object({
        id: v.string(),
        label: v.string(),
        status: statusV,
        summary: v.string(),
        issues: v.array(issueV),
      }),
    ),
  }),
  handler: async (ctx, { projectId }) => {
    await requirePermission(ctx, projectId, "settings:read");
    const now = Date.now();
    const environments = await ctx.db
      .query("environments")
      .withIndex("by_project_apiId", (q) => q.eq("projectId", projectId))
      .take(50);
    if (environments.length === 0) fail("NOT_FOUND", "Project not found");
    const facts: HealthFacts = {
      now,
      webhooks: [],
      purges: [],
      search: [],
      semantic: [],
      schedules: [],
      agents: [],
      exports: [],
      privateFiles: { hasPrivateBucket: privateBucket() !== null, environments: [] },
      telemetry: { configured: Boolean(process.env.ZELTO_OTEL_ENDPOINT), dropped: 0 },
    };
    const beat = await ctx.db
      .query("cronHeartbeats")
      .withIndex("by_name", (q) => q.eq("name", HEARTBEAT))
      .unique();
    facts.heartbeatAt = beat?.lastRunAt;
    const exporter = await ctx.db.query("telemetryExporter").first();
    if (exporter) {
      facts.telemetry.lastExportAt = exporter.lastExportAt;
      facts.telemetry.dropped = exporter.droppedSpans;
      if (exporter.lastError !== undefined && exporter.lastErrorAt !== undefined) {
        facts.telemetry.lastError = { at: exporter.lastErrorAt, message: exporter.lastError };
      }
    }

    for (const environment of environments) {
      const name = environment.displayName;
      const feed = await ctx.db
        .query("changeFeeds")
        .withIndex("by_env", (q) => q.eq("environmentId", environment._id))
        .unique();
      const lastSequence = feed?.lastSequence ?? 0;

      const inPublicBucket = r2PublicUrl()
        ? await Promise.all(
            (["private", "draft"] as const).map((visibility) =>
              ctx.db
                .query("assets")
                .withIndex("by_env_visibility_object", (q) =>
                  q
                    .eq("environmentId", environment._id)
                    .eq("visibility", visibility)
                    .gte("objectKey", "assets/")
                    .lt("objectKey", "assets0"),
                )
                .take(ASSET_SAMPLE),
            ),
          )
        : [];
      const notMoved = await Promise.all(
        (["private", "draft"] as const).map((visibility) =>
          ctx.db
            .query("assets")
            .withIndex("by_env_visibility_address", (q) =>
              q
                .eq("environmentId", environment._id)
                .eq("visibility", visibility)
                .eq("ownAddress", undefined),
            )
            .take(ASSET_SAMPLE),
        ),
      );
      const atOldAddress = await ctx.db
        .query("assets")
        .withIndex("by_env_retiring", (q) =>
          q
            .eq("environmentId", environment._id)
            .gt("retiring.since", 0)
            .lt("retiring.since", now - STUCK_MS),
        )
        .take(ASSET_SAMPLE);
      const failure = atOldAddress.find((asset) => asset.retiring?.error)?.retiring;
      facts.privateFiles.environments.push({
        environment: name,
        inPublicBucket: inPublicBucket.flat().length,
        notMoved: notMoved.flat().length,
        atOldAddress: atOldAddress.length,
        lastError: failure?.error ? { at: failure.since, message: failure.error } : undefined,
      });

      const webhooks = await ctx.db
        .query("webhooks")
        .withIndex("by_env", (q) => q.eq("environmentId", environment._id))
        .take(100);
      for (const webhook of webhooks) {
        const deliveries = await ctx.db
          .query("webhookDeliveries")
          .withIndex("by_webhook", (q) => q.eq("webhookId", webhook._id))
          .order("desc")
          .take(RECENT);
        const recent = deliveries.filter((row) => row._creationTime > now - DAY_MS);
        const failed = recent.filter((row) => row.status === "failed");
        const last = failed[0];
        facts.webhooks.push({
          environment: name,
          name: webhook.name,
          enabled: webhook.enabled,
          failed: failed.length,
          retrying: recent.filter((row) => row.status === "retrying").length,
          lastFailure: last
            ? {
                at: last.lastAttemptAt ?? last._creationTime,
                message:
                  last.responseStatus !== undefined
                    ? `HTTP ${last.responseStatus}`
                    : (last.responseText ?? "no answer"),
              }
            : undefined,
        });
      }

      const delivery = await ctx.db
        .query("deliverySettings")
        .withIndex("by_env", (q) => q.eq("environmentId", environment._id))
        .unique();
      // Purges are sent only while caching is on and a target is set (see enqueuePurge).
      if (delivery?.enabled && hasPurgeTargets(delivery)) {
        const [failed, queued, sending] = await Promise.all(
          (["failed", "queued", "sending"] as const).map((status) =>
            ctx.db
              .query("cdnPurges")
              .withIndex("by_env_status", (q) =>
                q.eq("environmentId", environment._id).eq("status", status),
              )
              .order("desc")
              .take(RECENT),
          ),
        );
        const recentFailed = (failed ?? []).filter((row) => row._creationTime > now - DAY_MS);
        const last = recentFailed[0];
        facts.purges.push({
          environment: name,
          failed: recentFailed.length,
          stuck: [...(queued ?? []), ...(sending ?? [])].filter(
            (row) => row._creationTime < now - STUCK_MS,
          ).length,
          lastError: last
            ? { at: last.completedAt ?? last._creationTime, message: last.lastError ?? "failed" }
            : undefined,
        });
      }

      const searchConfig = await ctx.db
        .query("searchSyncConfigs")
        .withIndex("by_env", (q) => q.eq("environmentId", environment._id))
        .first();
      if (searchConfig?.enabled) {
        const state = await ctx.db
          .query("searchSyncStates")
          .withIndex("by_config", (q) => q.eq("configId", searchConfig._id))
          .unique();
        const synced = Number(state?.cursor?.split(".")[1] ?? 0);
        facts.search.push({
          environment: name,
          provider: searchConfig.provider,
          lag: Math.max(0, lastSequence - (Number.isFinite(synced) ? synced : 0)),
          lastSyncedAt: state?.lastSyncedAt,
          lastError: state?.lastError,
          attempts: state?.attempts ?? 0,
          reindexing: state?.reindex !== undefined,
        });
      }

      const semantic = await ctx.db
        .query("semanticSettings")
        .withIndex("by_env", (q) => q.eq("environmentId", environment._id))
        .unique();
      if (semantic?.enabled) {
        facts.semantic.push({
          environment: name,
          lag: Math.max(0, lastSequence - semantic.cursor),
          lastSyncAt: semantic.lastSyncAt,
          lastError: semantic.lastError,
          failures: semantic.failures,
          backfill: semantic.backfill?.status,
        });
      }

      const [schedules, releases] = await Promise.all([
        ctx.db
          .query("scheduledActions")
          .withIndex("by_env_status_runAt", (q) =>
            q
              .eq("environmentId", environment._id)
              .eq("status", "pending")
              .lt("runAt", now - OVERDUE_MS),
          )
          .take(RECENT),
        ctx.db
          .query("releases")
          .withIndex("by_env_status_runAt", (q) =>
            q
              .eq("environmentId", environment._id)
              .eq("status", "scheduled")
              .lt("runAt", now - OVERDUE_MS),
          )
          .take(RECENT),
      ]);
      const late: (Doc<"scheduledActions"> | Doc<"releases">)[] = [...schedules, ...releases];
      if (late.length > 0) {
        facts.schedules.push({
          environment: name,
          overdue: late.length,
          oldestRunAt: Math.min(...late.map((row) => row.runAt ?? now)),
        });
      }

      const runs = await ctx.db
        .query("agentRuns")
        .withIndex("by_env", (q) => q.eq("environmentId", environment._id))
        .order("desc")
        .take(RECENT);
      const failedRuns = runs.filter(
        (run) => run.status === "failed" && (run.finishedAt ?? run._creationTime) > now - DAY_MS,
      );
      const stuckRuns = runs.filter(
        (run) =>
          (run.status === "running" || run.status === "queued") &&
          run._creationTime < now - STUCK_AGENT_MS,
      );
      if (failedRuns.length > 0 || stuckRuns.length > 0) {
        const last = failedRuns[0];
        facts.agents.push({
          environment: name,
          failed: failedRuns.length,
          stuck: stuckRuns.length,
          lastError: last
            ? { at: last.finishedAt ?? last._creationTime, message: last.error ?? "failed" }
            : undefined,
        });
      }
    }

    const names = new Map(environments.map((row) => [row._id, row.displayName]));
    const exports = await ctx.db
      .query("warehouseExports")
      .withIndex("by_project", (q) => q.eq("projectId", projectId))
      .take(10);
    for (const config of exports) {
      for (const environmentId of config.environmentIds) {
        const state = await ctx.db
          .query("warehouseExportStates")
          .withIndex("by_export_env", (q) =>
            q.eq("exportId", config._id).eq("environmentId", environmentId),
          )
          .unique();
        const lastRun = await ctx.db
          .query("warehouseExportRuns")
          .withIndex("by_export", (q) => q.eq("exportId", config._id))
          .order("desc")
          .filter((q) => q.eq(q.field("environmentId"), environmentId))
          .first();
        facts.exports.push({
          environment: names.get(environmentId) ?? "Deleted environment",
          enabled: config.enabled,
          intervalMinutes: config.intervalMinutes,
          lastSuccessAt: state?.lastSuccessAt,
          lastError:
            lastRun?.status === "failed"
              ? { at: lastRun.finishedAt ?? lastRun.updatedAt, message: lastRun.error ?? "failed" }
              : undefined,
        });
      }
    }

    const checks = healthChecks(facts);
    return { status: worstStatus(checks.map((check) => check.status)), checkedAt: now, checks };
  },
});
