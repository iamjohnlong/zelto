/**
 * The Health page's checks (OPS-04, convex/health.ts, docs/OBSERVABILITY.md): what each
 * background job of a project looks like, judged from the facts its own tables hold. Pure, so
 * the thresholds are tested on their own.
 */

export type HealthStatus = "ok" | "warn" | "error" | "off";

export interface HealthIssue {
  /** The environment's display name, when the issue belongs to one. */
  environment?: string;
  message: string;
  at?: number;
}

export interface HealthCheck {
  id:
    | "crons"
    | "webhooks"
    | "purges"
    | "search"
    | "semantic"
    | "schedules"
    | "agents"
    | "exports"
    | "privateFiles"
    | "telemetry";
  label: string;
  status: HealthStatus;
  summary: string;
  issues: HealthIssue[];
}

export interface HealthFacts {
  now: number;
  /** When the heartbeat cron last ran; absent: never. */
  heartbeatAt?: number | undefined;
  webhooks: {
    environment: string;
    name: string;
    enabled: boolean;
    /** Deliveries in the last 24 hours that failed for good, and ones still retrying. */
    failed: number;
    retrying: number;
    lastFailure?: { at: number; message: string } | undefined;
  }[];
  purges: {
    environment: string;
    failed: number;
    /** Queued or sending for longer than STUCK_MS. */
    stuck: number;
    lastError?: { at: number; message: string } | undefined;
  }[];
  search: {
    environment: string;
    provider: string;
    /** Changes the engine hasn't received yet. */
    lag: number;
    lastSyncedAt?: number | undefined;
    lastError?: string | undefined;
    attempts: number;
    reindexing: boolean;
  }[];
  semantic: {
    environment: string;
    lag: number;
    lastSyncAt?: number | undefined;
    lastError?: string | undefined;
    failures: number;
    backfill?: "running" | "done" | "failed" | undefined;
  }[];
  schedules: {
    environment: string;
    /** Pending scheduled publishes and scheduled releases whose time passed OVERDUE_MS ago. */
    overdue: number;
    oldestRunAt?: number | undefined;
  }[];
  agents: {
    environment: string;
    failed: number;
    /** Running or queued for longer than STUCK_AGENT_MS. */
    stuck: number;
    lastError?: { at: number; message: string } | undefined;
  }[];
  exports: {
    environment: string;
    enabled: boolean;
    intervalMinutes: number;
    lastSuccessAt?: number | undefined;
    lastError?: { at: number; message: string } | undefined;
  }[];
  privateFiles: {
    /** Whether `R2_PRIVATE_BUCKET` names a bucket for files that aren't public. */
    hasPrivateBucket: boolean;
    environments: {
      environment: string;
      /** Assets that aren't public with a file in the bucket that has a public address. */
      inPublicBucket: number;
      /** Assets that aren't public whose files may be where they were while the asset was. */
      notMoved: number;
      /** Assets that stopped being public STUCK_MS ago with a file still at its old address. */
      atOldAddress: number;
      lastError?: { at: number; message: string } | undefined;
    }[];
  };
  telemetry: {
    configured: boolean;
    lastExportAt?: number | undefined;
    lastError?: { at: number; message: string } | undefined;
    dropped: number;
  };
}

const MINUTE = 60_000;
/** The heartbeat cron runs every minute; later than this and crons aren't running. */
export const HEARTBEAT_LATE_MS = 5 * MINUTE;
/** A purge queued or sending this long is stuck. */
export const STUCK_MS = 15 * MINUTE;
/** A scheduled publish or release this late hasn't run. */
export const OVERDUE_MS = 2 * MINUTE;
/** An agent run going this long is stuck. */
export const STUCK_AGENT_MS = 60 * MINUTE;
/** Unsynced changes from which a search index counts as lagging. */
export const LAG_WARN = 50;

const RANK: Record<HealthStatus, number> = { off: 0, ok: 1, warn: 2, error: 3 };

/** The worst of `statuses`; `off` when every check is off. */
export function worstStatus(statuses: readonly HealthStatus[]): HealthStatus {
  return statuses.reduce<HealthStatus>(
    (worst, status) => (RANK[status] > RANK[worst] ? status : worst),
    "off",
  );
}

/** `1 run`, `2 runs`; `many` for irregular plurals (`deliveries`). */
const plural = (count: number, word: string, many = `${word}s`) =>
  `${count} ${count === 1 ? word : many}`;

export function healthChecks(facts: HealthFacts): HealthCheck[] {
  const { now } = facts;
  const checks: HealthCheck[] = [];

  const beat = facts.heartbeatAt;
  checks.push({
    id: "crons",
    label: "Cron jobs",
    status: beat === undefined || now - beat > HEARTBEAT_LATE_MS ? "error" : "ok",
    summary:
      beat === undefined
        ? "The heartbeat cron hasn't run yet"
        : now - beat > HEARTBEAT_LATE_MS
          ? "The heartbeat cron is late: scheduled jobs may not be running"
          : "Running on schedule",
    issues: [],
  });

  const hooks = facts.webhooks.filter((hook) => hook.enabled);
  const failedHooks = hooks.filter((hook) => hook.failed > 0);
  const retrying = hooks.reduce((sum, hook) => sum + hook.retrying, 0);
  checks.push({
    id: "webhooks",
    label: "Webhooks",
    status:
      hooks.length === 0 ? "off" : failedHooks.length > 0 ? "error" : retrying > 0 ? "warn" : "ok",
    summary:
      hooks.length === 0
        ? "No enabled webhooks"
        : failedHooks.length > 0
          ? `${plural(
              failedHooks.reduce((sum, hook) => sum + hook.failed, 0),
              "delivery",
              "deliveries",
            )} failed in the last 24 hours`
          : retrying > 0
            ? `${plural(retrying, "delivery", "deliveries")} retrying`
            : `${plural(hooks.length, "webhook")} delivering`,
    issues: hooks
      .filter((hook) => hook.failed > 0 || hook.retrying > 0)
      .map((hook) => ({
        environment: hook.environment,
        message: `${hook.name}: ${hook.failed} failed, ${hook.retrying} retrying${hook.lastFailure ? ` (last: ${hook.lastFailure.message})` : ""}`,
        ...(hook.lastFailure ? { at: hook.lastFailure.at } : {}),
      })),
  });

  const purgeFailed = facts.purges.reduce((sum, row) => sum + row.failed, 0);
  const purgeStuck = facts.purges.reduce((sum, row) => sum + row.stuck, 0);
  checks.push({
    id: "purges",
    label: "CDN purges",
    status:
      facts.purges.length === 0
        ? "off"
        : purgeFailed > 0
          ? "error"
          : purgeStuck > 0
            ? "warn"
            : "ok",
    summary:
      facts.purges.length === 0
        ? "Caching is off, or no purge target is set"
        : purgeFailed > 0
          ? `${plural(purgeFailed, "purge")} failed`
          : purgeStuck > 0
            ? `${plural(purgeStuck, "purge")} waiting for more than 15 minutes`
            : "Purges are going through",
    issues: facts.purges
      .filter((row) => row.failed > 0 || row.stuck > 0)
      .map((row) => ({
        environment: row.environment,
        message: `${row.failed} failed, ${row.stuck} waiting${row.lastError ? ` (last: ${row.lastError.message})` : ""}`,
        ...(row.lastError ? { at: row.lastError.at } : {}),
      })),
  });

  const searchBad = facts.search.filter((row) => row.lastError !== undefined && row.attempts > 0);
  const searchLag = facts.search.filter((row) => row.lag >= LAG_WARN && !row.reindexing);
  checks.push({
    id: "search",
    label: "External search",
    status:
      facts.search.length === 0
        ? "off"
        : searchBad.length > 0
          ? "error"
          : searchLag.length > 0
            ? "warn"
            : "ok",
    summary:
      facts.search.length === 0
        ? "No external search engine"
        : searchBad.length > 0
          ? "Syncing fails"
          : `${plural(Math.max(0, ...facts.search.map((row) => row.lag)), "change")} behind`,
    issues: facts.search
      .filter((row) => row.lag > 0 || row.lastError !== undefined)
      .map((row) => ({
        environment: row.environment,
        message: `${row.provider}: ${plural(row.lag, "change")} behind${row.reindexing ? ", reindexing" : ""}${row.lastError && row.attempts > 0 ? ` (${row.lastError})` : ""}`,
        ...(row.lastSyncedAt !== undefined ? { at: row.lastSyncedAt } : {}),
      })),
  });

  const semanticBad = facts.semantic.filter(
    (row) => (row.failures > 0 && row.lastError !== undefined) || row.backfill === "failed",
  );
  const semanticLag = facts.semantic.filter((row) => row.lag >= LAG_WARN);
  checks.push({
    id: "semantic",
    label: "Semantic index",
    status:
      facts.semantic.length === 0
        ? "off"
        : semanticBad.length > 0
          ? "error"
          : semanticLag.length > 0 || facts.semantic.some((row) => row.backfill === "running")
            ? "warn"
            : "ok",
    summary:
      facts.semantic.length === 0
        ? "Semantic search is off"
        : semanticBad.length > 0
          ? "Indexing fails"
          : facts.semantic.some((row) => row.backfill === "running")
            ? "Backfilling"
            : `${plural(Math.max(0, ...facts.semantic.map((row) => row.lag)), "change")} behind`,
    issues: facts.semantic
      .filter((row) => row.lag > 0 || row.lastError !== undefined || row.backfill !== undefined)
      .map((row) => ({
        environment: row.environment,
        message: `${plural(row.lag, "change")} behind${row.backfill && row.backfill !== "done" ? `, backfill ${row.backfill}` : ""}${row.lastError && row.failures > 0 ? ` (${row.lastError})` : ""}`,
        ...(row.lastSyncAt !== undefined ? { at: row.lastSyncAt } : {}),
      })),
  });

  const overdue = facts.schedules.reduce((sum, row) => sum + row.overdue, 0);
  checks.push({
    id: "schedules",
    label: "Scheduled publishing",
    status: overdue > 0 ? "error" : "ok",
    summary: overdue > 0 ? `${plural(overdue, "scheduled action")} overdue` : "Nothing overdue",
    issues: facts.schedules
      .filter((row) => row.overdue > 0)
      .map((row) => ({
        environment: row.environment,
        message: `${plural(row.overdue, "scheduled action")} should have run`,
        ...(row.oldestRunAt !== undefined ? { at: row.oldestRunAt } : {}),
      })),
  });

  const agentFailed = facts.agents.reduce((sum, row) => sum + row.failed, 0);
  const agentStuck = facts.agents.reduce((sum, row) => sum + row.stuck, 0);
  checks.push({
    id: "agents",
    label: "AI agent runs",
    status: agentFailed > 0 ? "error" : agentStuck > 0 ? "warn" : "ok",
    summary:
      agentFailed > 0
        ? `${plural(agentFailed, "run")} failed in the last 24 hours`
        : agentStuck > 0
          ? `${plural(agentStuck, "run")} running for over an hour`
          : "No failed runs",
    issues: facts.agents
      .filter((row) => row.failed > 0 || row.stuck > 0)
      .map((row) => ({
        environment: row.environment,
        message: `${row.failed} failed, ${row.stuck} stuck${row.lastError ? ` (last: ${row.lastError.message})` : ""}`,
        ...(row.lastError ? { at: row.lastError.at } : {}),
      })),
  });

  // Failed runs count for every configured export (manual runs too); lateness only when scheduled.
  const exports = facts.exports;
  const scheduled = exports.filter((row) => row.enabled);
  const exportBad = exports.filter(
    (row) => row.lastError !== undefined && (row.lastSuccessAt ?? 0) < row.lastError.at,
  );
  const exportLate = scheduled.filter(
    (row) =>
      row.lastSuccessAt !== undefined && now - row.lastSuccessAt > 3 * row.intervalMinutes * MINUTE,
  );
  checks.push({
    id: "exports",
    label: "Warehouse export",
    status:
      exports.length === 0
        ? "off"
        : exportBad.length > 0
          ? "error"
          : exportLate.length > 0
            ? "warn"
            : scheduled.length === 0
              ? "off"
              : "ok",
    summary:
      exports.length === 0
        ? "No warehouse export"
        : exportBad.length > 0
          ? "The last run failed"
          : exportLate.length > 0
            ? "Runs are late"
            : scheduled.length === 0
              ? "Runs only when started"
              : "Exporting on schedule",
    issues: [...exportBad, ...exportLate.filter((row) => !exportBad.includes(row))].map((row) => ({
      environment: row.environment,
      message:
        row.lastError && exportBad.includes(row)
          ? row.lastError.message
          : "No successful run in 3 intervals",
      ...(row.lastError ? { at: row.lastError.at } : {}),
    })),
  });

  const { hasPrivateBucket, environments } = facts.privateFiles;
  const exposed = environments.filter((row) => row.inPublicBucket > 0);
  const notMoved = environments.filter((row) => row.notMoved > 0);
  const waiting = environments.filter((row) => row.atOldAddress > 0);
  checks.push({
    id: "privateFiles",
    label: "Private files",
    status: exposed.length > 0 || notMoved.length > 0 || waiting.length > 0 ? "error" : "ok",
    summary:
      exposed.length > 0
        ? `Files that aren't public are in a bucket with a public address: ${hasPrivateBucket ? "" : "set R2_PRIVATE_BUCKET, then "}run assetMigration:start '{"to":"r2"}'`
        : notMoved.length > 0
          ? "Files that aren't public may have an address from when they were: run maintenance:upgrade"
          : waiting.length > 0
            ? "Files of assets that aren't public anymore still answer at their old address"
            : "Kept away from public addresses",
    issues: [
      ...exposed.map((row) => ({
        environment: row.environment,
        message: `${plural(row.inPublicBucket, "asset")} in the public bucket`,
      })),
      ...notMoved.map((row) => ({
        environment: row.environment,
        message: `${plural(row.notMoved, "asset")} not moved to a new address yet`,
      })),
      ...waiting.map((row) => ({
        environment: row.environment,
        message: `${plural(row.atOldAddress, "asset")} at an old address${row.lastError ? ` (last: ${row.lastError.message})` : ""}`,
        ...(row.lastError ? { at: row.lastError.at } : {}),
      })),
    ],
  });

  const telemetry = facts.telemetry;
  const telemetryFailing =
    telemetry.lastError !== undefined && (telemetry.lastExportAt ?? 0) < telemetry.lastError.at;
  checks.push({
    id: "telemetry",
    label: "OpenTelemetry export",
    status: !telemetry.configured ? "off" : telemetryFailing ? "error" : "ok",
    summary: !telemetry.configured
      ? "ZELTO_OTEL_ENDPOINT isn't set"
      : telemetryFailing
        ? "Sending spans fails"
        : telemetry.lastExportAt === undefined
          ? "Waiting for the first request"
          : "Sending spans",
    issues:
      telemetry.configured && (telemetryFailing || telemetry.dropped > 0)
        ? [
            {
              message: `${telemetry.lastError?.message ?? "Spans were dropped"}${telemetry.dropped > 0 ? ` (${plural(telemetry.dropped, "span")} dropped so far)` : ""}`,
              ...(telemetry.lastError ? { at: telemetry.lastError.at } : {}),
            },
          ]
        : [],
  });

  return checks;
}
