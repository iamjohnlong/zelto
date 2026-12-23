import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  action,
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { requirePermission } from "./lib/access";
import { audit } from "./lib/audit";
import { ChangeFeedError, type ChangePage, listChanges } from "./lib/changes";
import { assertReadsEverything } from "./lib/contentRules";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { errorMessage, logEvent } from "./lib/log";
import { exportKindV } from "./lib/opsSchema";
import { checkRemoteUrl, type Outbound, RemoteFetchError, safeFetch } from "./lib/remoteFetch";
import { canSealSecrets, checkKeptSecret, openSecret, sealSecret } from "./lib/secrets";
import { putObject, type S3Target } from "./lib/sigv4";
import { loadSnapshot } from "./lib/snapshot";
import {
  ASSET_MODEL,
  assetRow,
  currentEntryRows,
  deleteExport,
  type ExportRow,
  entryRows,
  exportKey,
  exportSchema,
  jsonLinesFiles,
  keyStamp,
} from "./lib/warehouse";

/**
 * Warehouse export (OPS-05, docs/DATA-EXPORT.md): writes a project's content to S3-compatible
 * storage as JSON Lines, for Snowflake, BigQuery, Databricks, DuckDB or Athena to load. The first
 * run of an environment is a full snapshot (one folder per model); later runs, on the configured
 * interval, write the changes since the last file from the change feed (lib/changes.ts). Rows
 * are flattened by apiId (lib/warehouse.ts). Runs are actions that sign their own PUTs
 * (lib/sigv4.ts), send them through the guarded fetch, and continue in fresh actions when they
 * run long.
 */

const SECRET_PURPOSE = "warehouse-export";
/** Entries and changes per page; assets per page. */
const ENTRY_PAGE = 50;
const ASSET_PAGE = 200;
const CHANGE_PAGE = 200;
/** An action works this long, then continues in a new one. */
const STEP_MS = 45_000;
/** A running run that made no progress this long was lost; the sweep fails it. */
const LOST_MS = 15 * 60_000;
/** Runs are kept this long. */
const RUN_RETENTION_MS = 30 * 24 * 60 * 60_000;
export const MIN_INTERVAL_MINUTES = 5;
export const MAX_INTERVAL_MINUTES = 7 * 24 * 60;
const BUCKET_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

const purposeOf = (projectId: Id<"projects">) => `${SECRET_PURPOSE}:${projectId}`;

const settingsArgs = {
  enabled: v.boolean(),
  endpoint: v.string(),
  region: v.string(),
  bucket: v.string(),
  prefix: v.string(),
  pathStyle: v.boolean(),
  accessKeyId: v.string(),
  /** Absent: keep the stored one. */
  secretAccessKey: v.optional(v.string()),
  intervalMinutes: v.number(),
  environmentIds: v.array(v.id("environments")),
  stages: v.array(v.string()),
};

const configOf = (ctx: QueryCtx | MutationCtx, projectId: Id<"projects">) =>
  ctx.db
    .query("warehouseExports")
    .withIndex("by_project", (q) => q.eq("projectId", projectId))
    .first();

/**
 * The project's export settings (without the secret; null before it's set up), each
 * environment's state, recent runs, and whether secrets can be stored at all.
 */
export const get = query({
  args: { projectId: v.id("projects") },
  handler: async (ctx, { projectId }) => {
    await requirePermission(ctx, projectId, "settings:read");
    const config = await configOf(ctx, projectId);
    if (!config) return { canSealSecrets: canSealSecrets(), settings: null, states: [], runs: [] };
    const { secretAccessKey, ...settings } = config;
    const states = await Promise.all(
      config.environmentIds.map(async (environmentId) => {
        const [environment, state] = await Promise.all([
          ctx.db.get(environmentId),
          ctx.db
            .query("warehouseExportStates")
            .withIndex("by_export_env", (q) =>
              q.eq("exportId", config._id).eq("environmentId", environmentId),
            )
            .unique(),
        ]);
        return {
          environmentId,
          environment: environment?.displayName ?? "Deleted environment",
          apiId: environment?.apiId ?? null,
          cursor: state?.cursor ?? null,
          lastSnapshotAt: state?.lastSnapshotAt ?? null,
          lastRunAt: state?.lastRunAt ?? null,
          lastSuccessAt: state?.lastSuccessAt ?? null,
          running: state?.runId !== undefined,
        };
      }),
    );
    const runs = await ctx.db
      .query("warehouseExportRuns")
      .withIndex("by_export", (q) => q.eq("exportId", config._id))
      .order("desc")
      .take(15);
    const names = new Map(states.map((state) => [state.environmentId, state.environment]));
    return {
      canSealSecrets: canSealSecrets(),
      settings: { ...settings, hasSecret: secretAccessKey.length > 0 },
      states,
      runs: runs.map((run) => ({
        _id: run._id,
        environment: names.get(run.environmentId) ?? "Deleted environment",
        kind: run.kind,
        status: run.status,
        phase: run.phase,
        location: run.location,
        files: run.files,
        rows: run.rows,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt ?? null,
        error: run.error ?? null,
      })),
    };
  },
});

/**
 * Creates or updates the project's export (settings:write, by someone who may read all of the
 * project's content). The secret key is sealed.
 */
export const save = mutation({
  args: { projectId: v.id("projects"), ...settingsArgs },
  returns: v.id("warehouseExports"),
  handler: async (ctx, { projectId, secretAccessKey, ...args }) => {
    const { userId } = await requirePermission(ctx, projectId, "settings:write");
    await assertReadsEverything(ctx, projectId, userId, "set up a data export");
    const field = (name: string, message: string) =>
      fail("VALIDATION_FAILED", message, { field: name });
    let endpoint: string;
    try {
      endpoint = checkRemoteUrl(args.endpoint.trim()).toString().replace(/\/+$/, "");
    } catch (error) {
      if (error instanceof RemoteFetchError) field("endpoint", error.message);
      throw error;
    }
    const bucket = args.bucket.trim();
    if (!BUCKET_PATTERN.test(bucket)) {
      field("bucket", "Bucket names are 3–63 lowercase letters, digits, dots and dashes");
    }
    const region = args.region.trim();
    if (!/^[a-z0-9-]{1,32}$/.test(region)) {
      field("region", "Give the bucket's region, e.g. us-east-1 (R2: auto)");
    }
    const prefix = args.prefix.trim().replace(/^\/+|\/+$/g, "");
    if (
      prefix.length > 200 ||
      /[\\{}^%`[\]"<>~#|]/.test(prefix) ||
      prefix.split("/").some((part) => part === "." || part === "..")
    ) {
      field(
        "prefix",
        "Use up to 200 letters, digits, dashes, dots and slashes, without . or .. folders",
      );
    }
    const accessKeyId = args.accessKeyId.trim();
    if (!accessKeyId) field("accessKeyId", "Give the access key id");
    if (
      !Number.isInteger(args.intervalMinutes) ||
      args.intervalMinutes < MIN_INTERVAL_MINUTES ||
      args.intervalMinutes > MAX_INTERVAL_MINUTES
    ) {
      field("intervalMinutes", "Run every 5 minutes to 7 days");
    }
    if (args.environmentIds.length === 0) field("environmentIds", "Pick at least one environment");
    const environments = await Promise.all(args.environmentIds.map((id) => ctx.db.get(id)));
    if (environments.some((environment) => environment?.projectId !== projectId)) {
      field("environmentIds", "Pick environments of this project");
    }
    const stages = [...new Set(args.stages)];
    if (stages.length === 0) field("stages", "Pick at least one stage");
    const known = new Set(
      environments.flatMap((environment) => environment?.stages.map((stage) => stage.apiId) ?? []),
    );
    const unknown = stages.filter((stage) => !known.has(stage));
    if (unknown.length > 0) field("stages", `No stage ${unknown.join(", ")} in these environments`);

    const existing = await configOf(ctx, projectId);
    const secret = secretAccessKey?.trim();
    if (!secret && !existing) field("secretAccessKey", "Give the secret access key");
    checkKeptSecret({
      kept: !secret && existing !== null,
      from: [existing?.endpoint],
      to: [endpoint],
      field: "secretAccessKey",
      label: "The secret access key",
    });
    if (secret && !canSealSecrets()) {
      field(
        "secretAccessKey",
        "Set the ZELTO_ENCRYPTION_KEY deployment variable (32+ random characters) to store keys",
      );
    }
    const settings = {
      ...args,
      endpoint,
      bucket,
      region,
      prefix,
      accessKeyId,
      environmentIds: [...new Set(args.environmentIds)],
      stages,
      ...(secret ? { secretAccessKey: await sealSecret(secret, purposeOf(projectId)) } : {}),
      updatedBy: userId,
      updatedAt: Date.now(),
    };
    let exportId: Id<"warehouseExports">;
    if (existing) {
      await ctx.db.patch(existing._id, settings);
      exportId = existing._id;
    } else {
      exportId = await ctx.db.insert("warehouseExports", {
        projectId,
        secretAccessKey: "",
        ...settings,
      });
    }
    await audit(ctx, {
      projectId,
      actorId: userId,
      action: "warehouseExport.update",
      targetType: "warehouseExport",
      targetId: exportId,
      details: {
        enabled: args.enabled,
        endpoint,
        bucket,
        prefix,
        secretChanged: Boolean(secret),
      },
    });
    return exportId;
  },
});

/** Deletes the export's settings, state and run history; files already written stay. */
export const remove = mutation({
  args: { projectId: v.id("projects") },
  returns: v.null(),
  handler: async (ctx, { projectId }) => {
    const { userId } = await requirePermission(ctx, projectId, "settings:write");
    const config = await configOf(ctx, projectId);
    if (!config) return null;
    await deleteExport(ctx, config);
    await audit(ctx, {
      projectId,
      actorId: userId,
      action: "warehouseExport.delete",
      targetType: "warehouseExport",
      targetId: config._id,
    });
    return null;
  },
});

/** Starts a run in each environment that has none running; returns how many started. */
async function startRuns(
  ctx: MutationCtx,
  config: Doc<"warehouseExports">,
  kind: "snapshot" | "incremental",
  startedBy: string,
  due?: (state: Doc<"warehouseExportStates"> | null) => boolean,
): Promise<number> {
  const now = Date.now();
  let started = 0;
  for (const environmentId of config.environmentIds) {
    const environment = await ctx.db.get(environmentId);
    if (!environment) continue;
    const state = await ctx.db
      .query("warehouseExportStates")
      .withIndex("by_export_env", (q) =>
        q.eq("exportId", config._id).eq("environmentId", environmentId),
      )
      .unique();
    if (state?.runId) {
      const running = await ctx.db.get(state.runId);
      if (running?.status === "running" && running.updatedAt > now - LOST_MS) continue;
      if (running?.status === "running") {
        await ctx.db.patch(running._id, {
          status: "failed",
          error: "The run stopped making progress",
          finishedAt: now,
          updatedAt: now,
        });
      }
    }
    if (due && !due(state)) continue;
    // Without a cursor there's nothing to continue from: start with a snapshot.
    const runKind = kind === "incremental" && state?.cursor ? "incremental" : "snapshot";
    const feed = await ctx.db
      .query("changeFeeds")
      .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
      .unique();
    const runId = await ctx.db.insert("warehouseExportRuns", {
      exportId: config._id,
      projectId: config.projectId,
      environmentId,
      kind: runKind,
      status: "running",
      phase: runKind === "snapshot" ? "schema" : "changes",
      cursor: runKind === "snapshot" ? null : (state?.cursor ?? null),
      ...(runKind === "snapshot"
        ? { feedCursor: `${environmentId}.${feed?.lastSequence ?? 0}` }
        : {}),
      location: runKind === "snapshot" ? `snapshots/${keyStamp(now)}` : "changes",
      files: 0,
      rows: 0,
      startedBy,
      startedAt: now,
      updatedAt: now,
    });
    if (state) await ctx.db.patch(state._id, { runId, lastRunAt: now });
    else {
      await ctx.db.insert("warehouseExportStates", {
        exportId: config._id,
        environmentId,
        runId,
        lastRunAt: now,
      });
    }
    await ctx.scheduler.runAfter(0, internal.warehouseExports.runStep, { runId });
    started += 1;
  }
  return started;
}

/** Runs the export now: a full snapshot, or the changes since the last run (settings:write). */
export const runNow = mutation({
  args: { projectId: v.id("projects"), kind: exportKindV },
  returns: v.number(),
  handler: async (ctx, { projectId, kind }) => {
    const { userId } = await requirePermission(ctx, projectId, "settings:write");
    const config = await configOf(ctx, projectId);
    if (!config) fail("NOT_FOUND", "Set up the export first");
    return await startRuns(ctx, config, kind, userId);
  },
});

/** The cron (convex/crons.ts): starts the runs that are due, and fails lost ones. */
export const sweep = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const now = Date.now();
    const configs = await ctx.db.query("warehouseExports").take(500);
    for (const config of configs) {
      if (!config.enabled || !(await ctx.db.get(config.projectId))) continue;
      await startRuns(
        ctx,
        config,
        "incremental",
        "system",
        (state) => !state?.lastRunAt || state.lastRunAt <= now - config.intervalMinutes * 60_000,
      );
    }
    return null;
  },
});

interface RunContext {
  run: Doc<"warehouseExportRuns">;
  config: Doc<"warehouseExports">;
  environment: Doc<"environments">;
  projectSlug: string;
}

/** What a run needs: itself, its export, environment and project slug; null when it's over. */
export const runContext = internalQuery({
  args: { runId: v.id("warehouseExportRuns") },
  handler: async (ctx, { runId }): Promise<RunContext | null> => {
    const run = await ctx.db.get(runId);
    if (run?.status !== "running") return null;
    const [config, environment, project] = await Promise.all([
      ctx.db.get(run.exportId),
      ctx.db.get(run.environmentId),
      ctx.db.get(run.projectId),
    ]);
    if (!config || !environment || !project) return null;
    return { run, config, environment, projectSlug: project.slug };
  },
});

const partName = (index: number) => `part-${String(index).padStart(5, "0")}`;

interface SnapshotPage {
  groups: Record<string, ExportRow[]>;
  continueCursor: string;
  isDone: boolean;
}

type ChangesPage =
  | { expired: true }
  | { expired: false; rows: ExportRow[]; cursor: string; hasMore: boolean; count: number };

/** The export's schema file: the environment's models as tables (lib/warehouse.ts). */
export const schemaFile = internalQuery({
  args: { environmentId: v.id("environments") },
  handler: async (ctx, { environmentId }) => exportSchema(await loadSnapshot(ctx, environmentId)),
});

/** One page of a snapshot: entries (in `stages`) or assets, grouped by model apiId. */
export const snapshotPage = internalQuery({
  args: {
    environmentId: v.id("environments"),
    stages: v.array(v.string()),
    phase: v.union(v.literal("entries"), v.literal("assets")),
    cursor: v.union(v.string(), v.null()),
  },
  handler: async (ctx, args): Promise<SnapshotPage> => {
    const groups: Record<string, ExportRow[]> = {};
    const add = (model: string, rows: ExportRow[]) => {
      if (rows.length > 0) groups[model] = [...(groups[model] ?? []), ...rows];
    };
    if (args.phase === "assets") {
      const page = await ctx.db
        .query("assets")
        .withIndex("by_env", (q) => q.eq("environmentId", args.environmentId))
        .paginate({ cursor: args.cursor, numItems: ASSET_PAGE });
      add(ASSET_MODEL, page.page.map(assetRow));
      return { groups, continueCursor: page.continueCursor, isDone: page.isDone };
    }
    const snapshot = await loadSnapshot(ctx, args.environmentId);
    const page = await ctx.db
      .query("entries")
      .withIndex("by_env_model", (q) => q.eq("environmentId", args.environmentId))
      .paginate({ cursor: args.cursor, numItems: ENTRY_PAGE });
    for (const entry of page.page) {
      const model = snapshot.models.find((candidate) => candidate.id === entry.modelId);
      // Trashed entries aren't content any more (lib/trash.ts).
      if (!model || entry.deletedAt !== undefined) continue;
      const docs = await ctx.db
        .query("entryDocuments")
        .withIndex("by_entry_stage_locale", (q) => q.eq("entryId", entry._id))
        .collect();
      for (const stage of args.stages) {
        add(
          model.apiId,
          entryRows(
            model,
            snapshot,
            entry,
            stage,
            docs.filter((doc) => doc.stage === stage),
          ),
        );
      }
    }
    return { groups, continueCursor: page.continueCursor, isDone: page.isDone };
  },
});

/**
 * The rows of the changes after `since`: for each entry a change touched, its rows in each stage
 * the change touched (which replace earlier rows of that entry and stage), or a delete row where
 * it's gone; assets likewise. `expired` when the cursor is past the feed's retention.
 */
export const changesPage = internalQuery({
  args: {
    environmentId: v.id("environments"),
    stages: v.array(v.string()),
    since: v.union(v.string(), v.null()),
  },
  handler: async (ctx, { environmentId, stages, since }): Promise<ChangesPage> => {
    const environment = await ctx.db.get(environmentId);
    if (!environment) return { expired: true };
    let page: ChangePage;
    try {
      page = await listChanges(ctx, {
        environment,
        stages,
        guard: null,
        ...(since ? { since } : {}),
        limit: CHANGE_PAGE,
      });
    } catch (error) {
      if (error instanceof ChangeFeedError) return { expired: true as const };
      throw error;
    }
    const snapshot = await loadSnapshot(ctx, environmentId);
    // The newest change of each entry/asset and stage wins: its current rows say it all.
    const latest = new Map<
      string,
      { change: (typeof page.changes)[number]; stage: string | null }
    >();
    for (const change of page.changes) {
      for (const stage of change.type === "asset" ? [null] : change.stages) {
        latest.set(`${change.id}|${stage}`, { change, stage });
      }
    }
    const rows: ExportRow[] = [];
    for (const { change, stage } of latest.values()) {
      const meta = {
        _op: "upsert",
        _sequence: Number(change.cursor.split(".")[1]),
        _changedAt: change.at,
      };
      if (stage === null) {
        const assetId = ctx.db.normalizeId("assets", change.id);
        const asset = assetId ? await ctx.db.get(assetId) : null;
        rows.push(
          asset
            ? { ...meta, ...assetRow(asset) }
            : { ...meta, _op: "delete", _id: change.id, _model: ASSET_MODEL, _stage: null },
        );
        continue;
      }
      const entryId = ctx.db.normalizeId("entries", change.id);
      if (!entryId) continue;
      const current = await currentEntryRows(
        ctx,
        snapshot,
        entryId,
        [stage],
        change.model ?? undefined,
      );
      for (const row of current.upserts) rows.push({ ...meta, ...row });
      for (const row of current.deletes) rows.push({ ...meta, _op: "delete", ...row });
    }
    return {
      expired: false,
      rows,
      cursor: page.cursor,
      hasMore: page.hasMore,
      count: page.changes.length,
    };
  },
});

/** Records a run's progress; for incrementals also the state's cursor, so a failure resumes. */
export const progress = internalMutation({
  args: {
    runId: v.id("warehouseExportRuns"),
    phase: v.optional(v.string()),
    cursor: v.optional(v.union(v.string(), v.null())),
    files: v.number(),
    rows: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, { runId, files, rows, ...patch }) => {
    const run = await ctx.db.get(runId);
    if (run?.status !== "running") return null;
    await ctx.db.patch(runId, {
      ...patch,
      files: run.files + files,
      rows: run.rows + rows,
      updatedAt: Date.now(),
    });
    if (run.kind === "incremental" && typeof patch.cursor === "string") {
      const state = await stateOf(ctx, run);
      if (state) await ctx.db.patch(state._id, { cursor: patch.cursor });
    }
    return null;
  },
});

const stateOf = (ctx: MutationCtx, run: Doc<"warehouseExportRuns">) =>
  ctx.db
    .query("warehouseExportStates")
    .withIndex("by_export_env", (q) =>
      q.eq("exportId", run.exportId).eq("environmentId", run.environmentId),
    )
    .unique();

/** An incremental whose cursor expired becomes a snapshot. */
export const restartAsSnapshot = internalMutation({
  args: { runId: v.id("warehouseExportRuns") },
  returns: v.null(),
  handler: async (ctx, { runId }) => {
    const run = await ctx.db.get(runId);
    if (run?.status !== "running") return null;
    const feed = await ctx.db
      .query("changeFeeds")
      .withIndex("by_env", (q) => q.eq("environmentId", run.environmentId))
      .unique();
    const now = Date.now();
    await ctx.db.patch(runId, {
      kind: "snapshot",
      phase: "schema",
      cursor: null,
      feedCursor: `${run.environmentId}.${feed?.lastSequence ?? 0}`,
      location: `snapshots/${keyStamp(now)}`,
      updatedAt: now,
    });
    return null;
  },
});

/** Ends a run: done (moving the state on) or failed. */
export const finishRun = internalMutation({
  args: { runId: v.id("warehouseExportRuns"), error: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { runId, error }) => {
    const run = await ctx.db.get(runId);
    if (run?.status !== "running") return null;
    const now = Date.now();
    await ctx.db.patch(runId, {
      status: error === undefined ? "done" : "failed",
      ...(error === undefined ? {} : { error }),
      finishedAt: now,
      updatedAt: now,
    });
    const state = await stateOf(ctx, run);
    if (state) {
      await ctx.db.patch(state._id, {
        runId: undefined,
        ...(error === undefined ? { lastSuccessAt: now } : {}),
        ...(error === undefined && run.kind === "snapshot"
          ? { cursor: run.feedCursor, lastSnapshotAt: now }
          : {}),
      });
    }
    const old = await ctx.db
      .query("warehouseExportRuns")
      .withIndex("by_export", (q) =>
        q.eq("exportId", run.exportId).lt("_creationTime", now - RUN_RETENTION_MS),
      )
      .take(20);
    for (const row of old) await ctx.db.delete(row._id);
    return null;
  },
});

const PUT_TIMEOUT_MS = 60_000;
/** Enough of an answer for S3's error code and message. */
const MAX_ANSWER_BYTES = 10_000;

const jsonBytes = (value: unknown, indent?: number) =>
  new TextEncoder().encode(`${JSON.stringify(value, null, indent)}\n`).buffer;

/**
 * Writes one object of the export through the guarded fetch: the endpoint's address is checked
 * on every request, and a redirect is an error (its target isn't what was signed).
 */
const write = (
  ctx: Outbound,
  target: S3Target,
  key: string,
  body: ArrayBuffer,
  contentType = "application/json",
) =>
  putObject(
    (url, init) =>
      safeFetch(ctx, url, init, {
        timeoutMs: PUT_TIMEOUT_MS,
        maxBytes: MAX_ANSWER_BYTES,
        followRedirects: false,
        truncate: true,
      }),
    target,
    key,
    body,
    contentType,
  );

const JSON_LINES = "application/x-ndjson";

/** Opens the export's secret key; a missing or unreadable one fails the run with a reason. */
async function targetOf(config: Doc<"warehouseExports">): Promise<S3Target> {
  let secretAccessKey: string;
  try {
    secretAccessKey = await openSecret(config.secretAccessKey, purposeOf(config.projectId));
  } catch {
    throw new Error(
      "The secret access key can't be read (was ZELTO_ENCRYPTION_KEY changed?): enter it again",
    );
  }
  return {
    endpoint: config.endpoint,
    region: config.region,
    bucket: config.bucket,
    pathStyle: config.pathStyle,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey },
  };
}

/**
 * Runs one export run for up to STEP_MS, then continues in a new action. Snapshots write
 * `schema.json`, then each page's rows as `<Model>/part-NNNNN.jsonl`, then `manifest.json`
 * and the environment's `latest.json`. Incrementals write one `changes/<day>/<from>-<to>.jsonl`
 * per page of the change feed, or `<from>-<to>-part-NNNNN.jsonl` files when it's too large.
 */
export const runStep = internalAction({
  args: { runId: v.id("warehouseExportRuns") },
  returns: v.null(),
  handler: async (ctx, { runId }): Promise<null> => {
    const deadline = Date.now() + STEP_MS;
    let context: RunContext | null = await ctx.runQuery(internal.warehouseExports.runContext, {
      runId,
    });
    if (!context) return null;
    const { config, environment, projectSlug } = context;
    const base = exportKey(config.prefix, projectSlug, environment.apiId);
    try {
      const target = await targetOf(config);
      while (context && Date.now() < deadline) {
        const { run } = context;
        if (run.kind === "snapshot") {
          const folder = exportKey(base, run.location);
          if (run.phase === "schema") {
            const schema = await ctx.runQuery(internal.warehouseExports.schemaFile, {
              environmentId: environment._id,
            });
            await write(ctx, target, `${folder}/schema.json`, jsonBytes(schema, 2));
            await ctx.runMutation(internal.warehouseExports.progress, {
              runId,
              phase: "entries",
              cursor: null,
              files: 1,
              rows: 0,
            });
          } else if (run.phase === "entries" || run.phase === "assets") {
            const page: SnapshotPage = await ctx.runQuery(internal.warehouseExports.snapshotPage, {
              environmentId: environment._id,
              stages: config.stages,
              phase: run.phase,
              cursor: run.cursor,
            });
            let rows = 0;
            let files = 0;
            for (const [model, modelRows] of Object.entries(page.groups)) {
              for (const body of jsonLinesFiles(modelRows)) {
                // Parts are numbered by the run's file count: a model's numbers may skip some.
                await write(
                  ctx,
                  target,
                  `${folder}/${model}/${partName(run.files + files)}.jsonl`,
                  body,
                  JSON_LINES,
                );
                files += 1;
              }
              rows += modelRows.length;
            }
            await ctx.runMutation(internal.warehouseExports.progress, {
              runId,
              ...(page.isDone
                ? { phase: run.phase === "entries" ? "assets" : "manifest", cursor: null }
                : { cursor: page.continueCursor }),
              files,
              rows,
            });
          } else {
            const manifest = {
              format: "zelto-warehouse-export/1",
              project: projectSlug,
              environment: environment.apiId,
              stages: config.stages,
              snapshot: folder,
              startedAt: new Date(run.startedAt).toISOString(),
              finishedAt: new Date().toISOString(),
              rows: run.rows,
              files: run.files,
              /** Incremental files continue after this change feed cursor. */
              cursor: run.feedCursor ?? null,
            };
            await write(ctx, target, `${folder}/manifest.json`, jsonBytes(manifest, 2));
            await write(ctx, target, `${base}/latest.json`, jsonBytes(manifest, 2));
            await ctx.runMutation(internal.warehouseExports.progress, {
              runId,
              files: 2,
              rows: 0,
            });
            await ctx.runMutation(internal.warehouseExports.finishRun, { runId });
            logEvent("info", "export.done", {
              kind: "snapshot",
              environment: environment._id,
              rows: run.rows,
              files: run.files + 2,
            });
            return null;
          }
        } else {
          const page: ChangesPage = await ctx.runQuery(internal.warehouseExports.changesPage, {
            environmentId: environment._id,
            stages: config.stages,
            since: run.cursor,
          });
          if (page.expired) {
            logEvent("warn", "export.cursor_expired", { environment: environment._id });
            await ctx.runMutation(internal.warehouseExports.restartAsSnapshot, { runId });
          } else {
            let files = 0;
            if (page.rows.length > 0) {
              const from = Number(run.cursor?.split(".")[1] ?? 0) + 1;
              const to = Number(page.cursor.split(".")[1]);
              const day = new Date().toISOString().slice(0, 10);
              const range = `${String(from).padStart(12, "0")}-${String(to).padStart(12, "0")}`;
              const bodies = jsonLinesFiles(page.rows);
              for (const body of bodies) {
                const name = bodies.length === 1 ? range : `${range}-${partName(files)}`;
                await write(
                  ctx,
                  target,
                  exportKey(base, "changes", day, `${name}.jsonl`),
                  body,
                  JSON_LINES,
                );
                files += 1;
              }
            }
            await ctx.runMutation(internal.warehouseExports.progress, {
              runId,
              cursor: page.cursor,
              files,
              rows: page.rows.length,
            });
            if (!page.hasMore) {
              await ctx.runMutation(internal.warehouseExports.finishRun, { runId });
              logEvent("info", "export.done", {
                kind: "incremental",
                environment: environment._id,
                rows: run.rows + page.rows.length,
                files: run.files + files,
              });
              return null;
            }
          }
        }
        context = await ctx.runQuery(internal.warehouseExports.runContext, { runId });
      }
      if (context) await ctx.scheduler.runAfter(0, internal.warehouseExports.runStep, { runId });
    } catch (error) {
      const message = errorMessage(error);
      logEvent("error", "export.failed", {
        environment: environment._id,
        kind: context?.run.kind,
        error: message,
      });
      await ctx.runMutation(internal.warehouseExports.finishRun, { runId, error: message });
    }
    return null;
  },
});

/** The export's settings for a connection test, as someone who may change them. */
export const testContext = internalQuery({
  args: { projectId: v.id("projects") },
  handler: async (
    ctx,
    { projectId },
  ): Promise<{ config: Doc<"warehouseExports">; slug: string }> => {
    await requirePermission(ctx, projectId, "settings:write");
    const [config, project] = await Promise.all([configOf(ctx, projectId), ctx.db.get(projectId)]);
    if (!config || !project) fail("NOT_FOUND", "Save the export settings first");
    return { config, slug: project.slug };
  },
});

/** Writes `_zelto/connection-test.json` under the prefix, to check the bucket and keys. */
export const testConnection = action({
  args: { projectId: v.id("projects") },
  returns: v.object({ ok: v.boolean(), message: v.string() }),
  handler: async (ctx, { projectId }): Promise<{ ok: boolean; message: string }> => {
    const { config, slug } = await ctx.runQuery(internal.warehouseExports.testContext, {
      projectId,
    });
    const key = exportKey(config.prefix, slug, "_zelto", "connection-test.json");
    try {
      await write(ctx, await targetOf(config), key, jsonBytes({ at: new Date().toISOString() }));
      return { ok: true, message: `Wrote ${config.bucket}/${key}` };
    } catch (error) {
      return { ok: false, message: errorMessage(error) };
    }
  },
});
