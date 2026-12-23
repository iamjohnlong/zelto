import { defineTable } from "convex/server";
import { type Infer, v } from "convex/values";

/**
 * Tables of operations (OPS-04, OPS-05): the cron heartbeat and OpenTelemetry buffer behind the
 * Health page (convex/health.ts, convex/telemetry.ts, docs/OBSERVABILITY.md), the upgrade jobs
 * that have run (convex/maintenance.ts, docs/SELF-HOSTING.md), and data warehouse exports
 * (convex/warehouseExports.ts, docs/DATA-EXPORT.md). `schema.ts` spreads them in.
 */

export const exportKindV = v.union(v.literal("snapshot"), v.literal("incremental"));
export type ExportKind = Infer<typeof exportKindV>;

export const exportRunStatusV = v.union(
  v.literal("running"),
  v.literal("done"),
  v.literal("failed"),
);

export const opsTables = {
  /** When each heartbeat-reporting cron last ran (convex/health.ts). */
  cronHeartbeats: defineTable({
    name: v.string(),
    lastRunAt: v.number(),
  }).index("by_name", ["name"]),

  /** The one-time upgrade jobs this deployment has started (convex/maintenance.ts). */
  upgradeJobs: defineTable({
    name: v.string(),
    startedAt: v.number(),
  }).index("by_name", ["name"]),

  /** Content API request spans waiting to be sent to the OTLP endpoint (convex/telemetry.ts). */
  telemetrySpans: defineTable({
    traceId: v.string(),
    spanId: v.string(),
    parentSpanId: v.optional(v.string()),
    name: v.string(),
    kind: v.string(),
    startMs: v.number(),
    durationMs: v.number(),
    status: v.number(),
    attributes: v.record(v.string(), v.union(v.string(), v.number(), v.boolean())),
  }),

  /** One row: whether a flush is scheduled, and how the last ones went. */
  telemetryExporter: defineTable({
    flushScheduled: v.boolean(),
    exportedSpans: v.number(),
    droppedSpans: v.number(),
    lastExportAt: v.optional(v.number()),
    lastErrorAt: v.optional(v.number()),
    lastError: v.optional(v.string()),
  }),

  /**
   * A project's export to S3-compatible storage (S3, R2, MinIO): where, with which credentials
   * (the secret sealed, lib/secrets.ts), how often, and which environments and stages.
   */
  warehouseExports: defineTable({
    projectId: v.id("projects"),
    enabled: v.boolean(),
    /** e.g. `https://s3.eu-west-1.amazonaws.com`, `https://<account>.r2.cloudflarestorage.com`. */
    endpoint: v.string(),
    region: v.string(),
    bucket: v.string(),
    /** Keys start with it (no leading or trailing slash); may be empty. */
    prefix: v.string(),
    /** `endpoint/bucket/key` (MinIO, R2) rather than `bucket.endpoint/key` (AWS). */
    pathStyle: v.boolean(),
    accessKeyId: v.string(),
    /** Sealed. */
    secretAccessKey: v.string(),
    /** Minutes between incremental runs. */
    intervalMinutes: v.number(),
    environmentIds: v.array(v.id("environments")),
    stages: v.array(v.string()),
    updatedBy: v.string(),
    updatedAt: v.number(),
  }).index("by_project", ["projectId"]),

  /** How far an export got in one environment: the change feed cursor its files reach. */
  warehouseExportStates: defineTable({
    exportId: v.id("warehouseExports"),
    environmentId: v.id("environments"),
    /** The change feed cursor the last snapshot or incremental file covers. */
    cursor: v.optional(v.string()),
    lastSnapshotAt: v.optional(v.number()),
    lastRunAt: v.optional(v.number()),
    lastSuccessAt: v.optional(v.number()),
    /** The run in progress, if any. */
    runId: v.optional(v.id("warehouseExportRuns")),
  }).index("by_export_env", ["exportId", "environmentId"]),

  /** One run: a full snapshot of an environment, or its changes since the last run. */
  warehouseExportRuns: defineTable({
    exportId: v.id("warehouseExports"),
    projectId: v.id("projects"),
    environmentId: v.id("environments"),
    kind: exportKindV,
    status: exportRunStatusV,
    /** Snapshots: `entries`, then `assets`, then `manifest`. */
    phase: v.string(),
    /** Snapshots: the page cursor within the phase. Incrementals: the feed cursor read up to. */
    cursor: v.union(v.string(), v.null()),
    /** Snapshots: the feed cursor when it started; incrementals continue from there. */
    feedCursor: v.optional(v.string()),
    /** Snapshots: the key prefix their files go under. */
    location: v.string(),
    files: v.number(),
    rows: v.number(),
    startedBy: v.string(),
    startedAt: v.number(),
    updatedAt: v.number(),
    finishedAt: v.optional(v.number()),
    error: v.optional(v.string()),
  })
    .index("by_export", ["exportId"])
    .index("by_project_status", ["projectId", "status"]),
};
