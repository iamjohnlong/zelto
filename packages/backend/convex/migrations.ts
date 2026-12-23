import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, internalQuery, type QueryCtx } from "./_generated/server";
import { requireAnyOf, tokenCaller } from "./configAsCode";
import { requireStage } from "./lib/apiTokens";
import { audit } from "./lib/audit";
import { contentGuard } from "./lib/contentRules";
import { DRAFT } from "./lib/entryWrites";
import { fail } from "./lib/errors";
import {
  createMigrationEntries,
  migrationCreateV,
  migrationPage,
  migrationWriteV,
  writeMigrationBatch,
} from "./lib/migrations";
import { migrationCountsV } from "./lib/migrationsSchema";

/**
 * The management API's migration endpoints, for `zelto migrate` (lib/configHttp.ts): the
 * migrations recorded in the token's environment, starting, checkpointing and finishing a run,
 * reading a model's entries a page at a time and writing a batch of changes. Reading needs
 * content:read; running a migration content:update (plus content:create to create entries and
 * content:publish to republish them). Migrations work on drafts, so reading and writing entries
 * takes a token that reads DRAFT.
 */

const runView = (run: Doc<"migrationRuns">) => ({
  id: run._id,
  name: run.name,
  checksum: run.checksum,
  status: run.status,
  checkpoint: run.checkpoint ?? null,
  counts: run.counts,
  startedAt: new Date(run._creationTime).toISOString(),
  startedBy: run.startedBy,
  appliedAt: run.appliedAt === undefined ? null : new Date(run.appliedAt).toISOString(),
  appliedBy: run.appliedBy ?? null,
});

/** The environment's migration runs, newest first. */
export const runs = internalQuery({
  args: { token: v.string() },
  handler: async (ctx, args) => {
    const { token, environment } = await tokenCaller(ctx, args.token);
    requireAnyOf(token, ["content:read"], "read migrations");
    const rows = await ctx.db
      .query("migrationRuns")
      .withIndex("by_env_name", (q) => q.eq("environmentId", environment._id))
      .take(1000);
    return {
      migrations: rows.sort((a, b) => b._creationTime - a._creationTime).map(runView),
    };
  },
});

const ZERO = { seen: 0, changed: 0, created: 0, failed: 0, republished: 0 };

/**
 * Starts a run of the migration `name`. Answers `skip` when it was applied already (unless
 * `force`), `resume` with the checkpoint when a run of the same script was interrupted, else
 * `start`. A running run of a changed script is abandoned.
 */
export const start = internalMutation({
  args: { token: v.string(), name: v.string(), checksum: v.string(), force: v.boolean() },
  handler: async (ctx, args) => {
    const { token, environment } = await tokenCaller(ctx, args.token);
    requireAnyOf(token, ["content:update"], "run migrations");
    const name = args.name.trim();
    if (!name || name.length > 200) fail("VALIDATION_FAILED", "Name the migration (1–200 chars)");
    const previous = await ctx.db
      .query("migrationRuns")
      .withIndex("by_env_name", (q) => q.eq("environmentId", environment._id).eq("name", name))
      .collect();
    const applied = previous.filter((run) => run.status === "applied").at(-1);
    if (applied && !args.force) return { action: "skip" as const, run: runView(applied) };
    const running = previous.find((run) => run.status === "running");
    if (running && running.checksum === args.checksum && !args.force) {
      return { action: "resume" as const, run: runView(running) };
    }
    if (running) await ctx.db.patch(running._id, { status: "abandoned" });
    const runId = await ctx.db.insert("migrationRuns", {
      projectId: environment.projectId,
      environmentId: environment._id,
      name,
      checksum: args.checksum,
      status: "running",
      counts: ZERO,
      startedBy: `token:${token._id}`,
    });
    const run = await ctx.db.get(runId);
    if (!run) fail("NOT_FOUND", "Run not found");
    return { action: "start" as const, run: runView(run) };
  },
});

/** The running run `runId` of the token's environment. */
async function runningRun(ctx: QueryCtx, environmentId: Id<"environments">, runId: string) {
  const id = ctx.db.normalizeId("migrationRuns", runId);
  const run = id ? await ctx.db.get(id) : null;
  if (!run || run.environmentId !== environmentId) fail("NOT_FOUND", "Migration run not found");
  if (run.status !== "running") fail("CONFLICT", `This run is ${run.status}, not running`);
  return run;
}

/** Saves where a run is, after a batch was written, and its counts so far. */
export const checkpoint = internalMutation({
  args: {
    token: v.string(),
    runId: v.string(),
    checkpoint: v.string(),
    counts: migrationCountsV,
  },
  handler: async (ctx, args) => {
    const { token, environment } = await tokenCaller(ctx, args.token);
    requireAnyOf(token, ["content:update"], "run migrations");
    const run = await runningRun(ctx, environment._id, args.runId);
    await ctx.db.patch(run._id, { checkpoint: args.checkpoint, counts: args.counts });
    return { ok: true };
  },
});

/** Records a run as applied, so running the migration again skips it. */
export const finish = internalMutation({
  args: { token: v.string(), runId: v.string(), counts: migrationCountsV },
  handler: async (ctx, args) => {
    const { token, environment } = await tokenCaller(ctx, args.token);
    requireAnyOf(token, ["content:update"], "run migrations");
    const run = await runningRun(ctx, environment._id, args.runId);
    const actorId = `token:${token._id}`;
    await ctx.db.patch(run._id, {
      status: "applied",
      counts: args.counts,
      appliedAt: Date.now(),
      appliedBy: actorId,
    });
    await audit(ctx, {
      projectId: environment.projectId,
      environmentId: environment._id,
      actorId,
      action: "migration.apply",
      targetType: "migration",
      targetId: run._id,
      details: { name: run.name, checksum: run.checksum, ...args.counts },
    });
    const done = await ctx.db.get(run._id);
    if (!done) fail("NOT_FOUND", "Run not found");
    return { run: runView(done) };
  },
});

/** A page of a model's entries, as a migration transforms them. */
export const entries = internalQuery({
  args: {
    token: v.string(),
    model: v.string(),
    cursor: v.union(v.string(), v.null()),
    numItems: v.number(),
  },
  handler: async (ctx, args) => {
    const { token, environment } = await tokenCaller(ctx, args.token);
    requireAnyOf(token, ["content:read"], "read content");
    requireStage(token, DRAFT);
    const guard = await contentGuard(ctx, {
      environment,
      principal: { kind: "token", tokenId: token._id },
    });
    return await migrationPage(ctx, {
      environment,
      stages: token.stages,
      guard,
      modelApiId: args.model,
      cursor: args.cursor,
      numItems: args.numItems,
    });
  },
});

/** Writes a batch of patches; republishing needs content:publish. */
export const write = internalMutation({
  args: { token: v.string(), writes: v.array(migrationWriteV) },
  handler: async (ctx, args) => {
    const { token, environment } = await tokenCaller(ctx, args.token);
    requireAnyOf(token, ["content:update"], "change drafts");
    requireStage(token, DRAFT);
    if (args.writes.some((write) => write.republish)) {
      requireAnyOf(token, ["content:publish"], "republish");
    }
    return {
      results: await writeMigrationBatch(ctx, {
        environment,
        userId: `token:${token._id}`,
        writes: args.writes,
      }),
    };
  },
});

/** Creates entries; publishing them needs content:publish. */
export const create = internalMutation({
  args: { token: v.string(), creates: v.array(migrationCreateV) },
  handler: async (ctx, args) => {
    const { token, environment } = await tokenCaller(ctx, args.token);
    requireAnyOf(token, ["content:create"], "create entries");
    requireStage(token, DRAFT);
    if (args.creates.some((create) => (create.publish ?? []).length > 0)) {
      requireAnyOf(token, ["content:publish"], "publish");
    }
    return {
      results: await createMigrationEntries(ctx, {
        environment,
        userId: `token:${token._id}`,
        creates: args.creates,
      }),
    };
  },
});
