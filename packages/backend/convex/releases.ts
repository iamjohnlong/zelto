import { ConvexError, type Infer, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx, type QueryCtx } from "./_generated/server";
import { requirePermission } from "./lib/access";
import { audit } from "./lib/audit";
import { actorGuard, type ContentGuard } from "./lib/contentRules";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { notifyPublishFailed } from "./lib/notify";
import {
  assertCanPlan,
  assertCanTakeOver,
  assertRunnable,
  checkPlan,
  checkRunAt,
  entrySummaryV,
  jobCrashed,
  readableError,
  readableItem,
  readableReleaseError,
  releaseChanging,
  runErrorOf,
  runPlannedAction,
  startRelease,
  summarizeEntries,
  tellReleaseScheduler,
  unscheduleRelease,
} from "./lib/publishing";
import {
  entryActionV,
  type ReleaseStatus,
  type RunError,
  releaseItemStatusV,
  releaseStatusV,
  runErrorV,
} from "./lib/publishingSchema";
import {
  addCost,
  BYTE_BUDGET,
  costContext,
  fits,
  itemCost,
  READ_BUDGET,
  type RunCost,
  WRITE_BUDGET,
  ZERO_COST,
} from "./lib/releaseRuns";
import { loadSnapshot } from "./lib/snapshot";
import { usernamesOf } from "./lib/users";

/**
 * Releases (PUB-05): named groups of publishes and unpublishes that run together, now or at a
 * set time, as the person who ran or scheduled them (their permission is checked per item when
 * it runs), so a scheduled one whose items someone else changes is open again. A release that
 * fits one transaction runs atomically: every item applies or none does. A bigger one runs only
 * when `allowBatched`, in batches that each commit on their own, with a per-item failure report.
 * A check runs every item's publish checks without writing.
 */

const WHO = "The person who ran this release";
/** Item writes per batch get this share of the transaction budget. */
const BATCH_SHARE = 0.5;
/** Items looked at per batch, and changed per call. */
const BATCH_SCAN = 200;
const MAX_ADD = 100;

/** Releases whose items and settings can still change: not running, not done. */
const EDITABLE: Record<ReleaseStatus, boolean> = {
  open: true,
  scheduled: true,
  running: false,
  done: false,
  failed: true,
  partial: true,
};

async function loadRelease(ctx: QueryCtx, releaseId: Id<"releases">) {
  const release = await ctx.db.get(releaseId);
  if (!release) fail("NOT_FOUND", "Release not found");
  const environment = await ctx.db.get(release.environmentId);
  if (!environment) fail("NOT_FOUND", "Environment not found");
  return { release, environment };
}

function assertEditable(release: Doc<"releases">) {
  if (!EDITABLE[release.status]) {
    fail(
      "CONFLICT",
      release.status === "running" ? "The release is running" : "The release has already run",
    );
  }
}

async function itemsOf(ctx: QueryCtx, releaseId: Id<"releases">) {
  return await ctx.db
    .query("releaseItems")
    .withIndex("by_release", (q) => q.eq("releaseId", releaseId))
    .collect();
}

const countsV = v.object({ pending: v.number(), done: v.number(), failed: v.number() });

function countItems(items: Doc<"releaseItems">[]) {
  const counts = { pending: 0, done: 0, failed: 0 };
  for (const item of items) counts[item.status] += 1;
  return counts;
}

/** A release as the Studio shows it to `guard`'s reader; a run whose job died reads as failed. */
async function present(
  ctx: QueryCtx,
  guard: ContentGuard,
  release: Doc<"releases">,
  items: Doc<"releaseItems">[],
) {
  const error = readableReleaseError(guard, release);
  const crashed =
    release.status === "scheduled" || release.status === "running"
      ? await jobCrashed(ctx, release.jobId)
      : null;
  return {
    _id: release._id,
    name: release.name,
    ...(release.description ? { description: release.description } : {}),
    status: crashed ? "failed" : release.status,
    ...(release.runAt !== undefined ? { runAt: release.runAt } : {}),
    ...(release.timezone ? { timezone: release.timezone } : {}),
    allowBatched: release.allowBatched,
    updatedAt: release.updatedAt,
    ...(release.mode ? { mode: release.mode } : {}),
    ...(release.startedAt !== undefined ? { startedAt: release.startedAt } : {}),
    ...(release.finishedAt !== undefined ? { finishedAt: release.finishedAt } : {}),
    ...(crashed ? { error: { code: "CRASHED", message: crashed } } : error ? { error } : {}),
    ...(release.checkedAt !== undefined ? { checkedAt: release.checkedAt } : {}),
    ...(release.estimate ? { estimate: release.estimate } : {}),
    ...(release.notes ? { notes: release.notes } : {}),
    itemCount: items.length,
    counts: countItems(items),
    problems: items.filter((item) => item.problem).length,
  } satisfies Infer<typeof releaseV>;
}

const releaseV = v.object({
  _id: v.id("releases"),
  name: v.string(),
  description: v.optional(v.string()),
  status: releaseStatusV,
  runAt: v.optional(v.number()),
  timezone: v.optional(v.string()),
  allowBatched: v.boolean(),
  updatedAt: v.number(),
  mode: v.optional(v.union(v.literal("atomic"), v.literal("batched"))),
  startedAt: v.optional(v.number()),
  finishedAt: v.optional(v.number()),
  error: v.optional(runErrorV),
  checkedAt: v.optional(v.number()),
  estimate: v.optional(v.object({ writes: v.number(), atomic: v.boolean() })),
  notes: v.optional(v.array(v.object({ at: v.number(), message: v.string() }))),
  itemCount: v.number(),
  counts: countsV,
  problems: v.number(),
});

/** The environment's releases, most recently changed first. */
export const list = query({
  args: { environmentId: v.id("environments") },
  returns: v.array(releaseV),
  handler: async (ctx, { environmentId }) => {
    const environment = await ctx.db.get(environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    const guard = await actorGuard(ctx, environment, userId);
    const releases = await ctx.db
      .query("releases")
      .withIndex("by_env_runAt", (q) => q.eq("environmentId", environmentId))
      .take(200);
    const presented = await Promise.all(
      releases.map(async (release) =>
        present(ctx, guard, release, await itemsOf(ctx, release._id)),
      ),
    );
    return presented.sort((a, b) => b.updatedAt - a.updatedAt);
  },
});

/** One release with its items, who runs it and the transaction budget it's measured against. */
export const get = query({
  args: { releaseId: v.id("releases") },
  returns: v.union(
    v.null(),
    v.object({
      release: releaseV,
      runBy: v.union(v.string(), v.null()),
      budget: v.object({ writes: v.number(), reads: v.number(), bytes: v.number() }),
      items: v.array(
        v.object({
          _id: v.id("releaseItems"),
          entryId: v.id("entries"),
          entry: v.union(entrySummaryV, v.null()),
          action: entryActionV,
          stage: v.string(),
          locales: v.optional(v.array(v.string())),
          status: releaseItemStatusV,
          error: v.optional(runErrorV),
          problem: v.optional(runErrorV),
        }),
      ),
      /** How many items are on entries the caller can't read, left out of `items`. */
      hidden: v.number(),
      /** How many more items there are than one read can show; ones with problems come first. */
      more: v.number(),
    }),
  ),
  handler: async (ctx, { releaseId }) => {
    const release = await ctx.db.get(releaseId);
    if (!release) return null;
    const environment = await ctx.db.get(release.environmentId);
    if (!environment) return null;
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    const items = await itemsOf(ctx, releaseId);
    const urgent = items.filter((item) => item.error || item.problem);
    const entries = await summarizeEntries(
      ctx,
      environment,
      userId,
      [...urgent, ...items].map((item) => item.entryId),
    );
    const guard = await actorGuard(ctx, environment, userId);
    const read = items.filter((item) => entries.has(item.entryId));
    const shown: (Doc<"releaseItems"> & { entry: Infer<typeof entrySummaryV> | null })[] = [];
    for (const item of read) {
      const entry = entries.get(item.entryId) ?? null;
      if (entry !== "hidden") shown.push({ ...(await readableItem(ctx, guard, item)), entry });
    }
    const runBy = release.runBy ?? release.createdBy;
    const names = await usernamesOf(ctx, [runBy]);
    return {
      release: await present(ctx, guard, release, items),
      runBy: names.get(runBy) ?? null,
      budget: { writes: WRITE_BUDGET, reads: READ_BUDGET, bytes: BYTE_BUDGET },
      hidden: read.length - shown.length,
      more: items.length - read.length,
      items: shown.map((item) => ({
        _id: item._id,
        entryId: item.entryId,
        entry: item.entry,
        action: item.action,
        stage: item.stage,
        ...(item.locales ? { locales: item.locales } : {}),
        status: item.status,
        ...(item.error ? { error: item.error } : {}),
        ...(item.problem ? { problem: item.problem } : {}),
      })),
    };
  },
});

function cleanName(name: string) {
  const trimmed = name.trim();
  if (!trimmed) fail("VALIDATION_FAILED", "Give the release a name");
  if (trimmed.length > 120) fail("VALIDATION_FAILED", "Keep the name under 120 characters");
  return trimmed;
}

/** Creates an open release as `actorId` (a member, or `token:<id>` for the MCP server). */
export async function createRelease(
  ctx: MutationCtx,
  environment: Doc<"environments">,
  actorId: string,
  args: { name: string; description?: string | undefined; allowBatched?: boolean | undefined },
): Promise<Id<"releases">> {
  const name = cleanName(args.name);
  const releaseId = await ctx.db.insert("releases", {
    projectId: environment.projectId,
    environmentId: environment._id,
    name,
    ...(args.description?.trim() ? { description: args.description.trim() } : {}),
    status: "open",
    allowBatched: args.allowBatched ?? false,
    createdBy: actorId,
    updatedAt: Date.now(),
  });
  await audit(ctx, {
    projectId: environment.projectId,
    environmentId: environment._id,
    actorId,
    action: "release.create",
    targetType: "release",
    targetId: releaseId,
    details: { name },
  });
  return releaseId;
}

export const create = mutation({
  args: {
    environmentId: v.id("environments"),
    name: v.string(),
    description: v.optional(v.string()),
    allowBatched: v.optional(v.boolean()),
  },
  returns: v.id("releases"),
  handler: async (ctx, { environmentId, ...args }) => {
    const environment = await ctx.db.get(environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    const { userId } = await requirePermission(ctx, environment.projectId, "content:publish");
    return await createRelease(ctx, environment, userId, args);
  },
});

/**
 * Renames the release, or changes its description or whether it may run in batches: that one
 * changes how it runs, so `unscheduled` as for adding.
 */
export const update = mutation({
  args: {
    releaseId: v.id("releases"),
    name: v.optional(v.string()),
    description: v.optional(v.string()),
    allowBatched: v.optional(v.boolean()),
  },
  returns: v.object({ unscheduled: v.boolean() }),
  handler: async (ctx, args) => {
    const { release } = await loadRelease(ctx, args.releaseId);
    const { userId } = await requirePermission(ctx, release.projectId, "content:publish");
    if (release.status === "running") fail("CONFLICT", "The release is running");
    let unscheduled = false;
    if (args.allowBatched !== undefined && args.allowBatched !== release.allowBatched) {
      if (release.status === "scheduled") await assertCanTakeOver(ctx, release, userId);
      unscheduled = await releaseChanging(
        ctx,
        release,
        userId,
        (who) => `${who} changed whether it may run in batches`,
      );
    }
    const name = args.name === undefined ? release.name : cleanName(args.name);
    await ctx.db.patch(release._id, {
      name,
      ...(args.description !== undefined ? { description: args.description.trim() } : {}),
      ...(args.allowBatched !== undefined ? { allowBatched: args.allowBatched } : {}),
      updatedAt: Date.now(),
    });
    await audit(ctx, {
      projectId: release.projectId,
      environmentId: release.environmentId,
      actorId: userId,
      action: "release.update",
      targetType: "release",
      targetId: release._id,
      details: {
        name,
        ...(args.allowBatched !== undefined ? { allowBatched: args.allowBatched } : {}),
      },
    });
    return { unscheduled };
  },
});

export const remove = mutation({
  args: { releaseId: v.id("releases") },
  returns: v.null(),
  handler: async (ctx, { releaseId }) => {
    const { release } = await loadRelease(ctx, releaseId);
    const { userId } = await requirePermission(ctx, release.projectId, "content:publish");
    if (release.status === "running" && !(await jobCrashed(ctx, release.jobId))) {
      fail("CONFLICT", "The release is running");
    }
    await assertCanTakeOver(ctx, release, userId);
    if (release.status === "scheduled" && release.jobId) await ctx.scheduler.cancel(release.jobId);
    await tellReleaseScheduler(ctx, release, userId, (who) => `${who} deleted it`);
    for (const item of await itemsOf(ctx, releaseId)) await ctx.db.delete(item._id);
    await ctx.db.delete(releaseId);
    await audit(ctx, {
      projectId: release.projectId,
      environmentId: release.environmentId,
      actorId: userId,
      action: "release.delete",
      targetType: "release",
      targetId: releaseId,
      details: { name: release.name },
    });
    return null;
  },
});

const addItemsArgs = {
  entryIds: v.array(v.id("entries")),
  action: entryActionV,
  stage: v.optional(v.string()),
  locales: v.optional(v.array(v.string())),
};
const addItemsV = v.object(addItemsArgs);

/**
 * Adds entries to the release as `actorId` with one action (publish to, or unpublish from,
 * `stage`; PUBLISHED by default), optionally for some locales, that they may do themselves. An
 * entry already in the release has its action replaced. `unscheduled`: someone else had
 * scheduled the release, and it's open again; that takes the right to do all of it. The caller
 * checks content:publish.
 */
export async function addReleaseItems(
  ctx: MutationCtx,
  release: Doc<"releases">,
  environment: Doc<"environments">,
  actorId: string,
  args: Infer<typeof addItemsV>,
): Promise<{ added: number; updated: number; unscheduled: boolean }> {
  assertEditable(release);
  if (args.entryIds.length === 0) return { added: 0, updated: 0, unscheduled: false };
  if (args.entryIds.length > MAX_ADD) {
    fail("VALIDATION_FAILED", `Add at most ${MAX_ADD} entries at once`);
  }
  const plan = { stage: args.stage ?? "PUBLISHED", locales: args.locales };
  checkPlan(environment, plan);
  if (release.status === "scheduled") await assertCanTakeOver(ctx, release, actorId);
  const existing = new Map(
    (await itemsOf(ctx, release._id)).map((item) => [item.entryId, item] as const),
  );
  let added = 0;
  let updated = 0;
  for (const entryId of new Set(args.entryIds)) {
    const entry = await ctx.db.get(entryId);
    if (!entry || entry.environmentId !== environment._id) {
      fail("NOT_FOUND", "An entry to add isn't in this environment");
    }
    await assertCanPlan(ctx, environment, actorId, { entry, action: args.action, ...plan });
    const fields = {
      action: args.action,
      stage: plan.stage,
      locales: plan.locales,
      status: "pending" as const,
      error: undefined,
      problem: undefined,
    };
    const item = existing.get(entryId);
    if (item) {
      await ctx.db.patch(item._id, fields);
      updated += 1;
    } else {
      await ctx.db.insert("releaseItems", {
        releaseId: release._id,
        environmentId: environment._id,
        entryId,
        modelId: entry.modelId,
        ...fields,
      });
      added += 1;
    }
  }
  const unscheduled = await releaseChanging(
    ctx,
    release,
    actorId,
    (who) => `${who} added or changed entries in it`,
  );
  await itemsChanged(ctx, release._id);
  await audit(ctx, {
    projectId: release.projectId,
    environmentId: release.environmentId,
    actorId,
    action: "release.item.add",
    targetType: "release",
    targetId: release._id,
    details: {
      name: release.name,
      entries: [...new Set(args.entryIds)],
      action: args.action,
      stage: plan.stage,
      ...(plan.locales ? { locales: plan.locales } : {}),
    },
  });
  return { added, updated, unscheduled };
}

/** Marks a release's items as changed: the last check no longer describes them. */
async function itemsChanged(ctx: MutationCtx, releaseId: Id<"releases">) {
  await ctx.db.patch(releaseId, {
    updatedAt: Date.now(),
    checkedAt: undefined,
    estimate: undefined,
  });
}

export const addItems = mutation({
  args: { releaseId: v.id("releases"), ...addItemsArgs },
  returns: v.object({ added: v.number(), updated: v.number(), unscheduled: v.boolean() }),
  handler: async (ctx, { releaseId, ...args }) => {
    const { release, environment } = await loadRelease(ctx, releaseId);
    const { userId } = await requirePermission(ctx, release.projectId, "content:publish");
    return await addReleaseItems(ctx, release, environment, userId, args);
  },
});

/** Takes an entry out of the release; `unscheduled` as for adding. */
export const removeItem = mutation({
  args: { itemId: v.id("releaseItems") },
  returns: v.object({ unscheduled: v.boolean() }),
  handler: async (ctx, { itemId }) => {
    const item = await ctx.db.get(itemId);
    if (!item) fail("NOT_FOUND", "Release item not found");
    const { release } = await loadRelease(ctx, item.releaseId);
    const { userId } = await requirePermission(ctx, release.projectId, "content:publish");
    assertEditable(release);
    if (release.status === "scheduled") await assertCanTakeOver(ctx, release, userId);
    await ctx.db.delete(itemId);
    const unscheduled = await releaseChanging(
      ctx,
      release,
      userId,
      (who) => `${who} removed an entry from it`,
    );
    await itemsChanged(ctx, release._id);
    await audit(ctx, {
      projectId: release.projectId,
      environmentId: release.environmentId,
      actorId: userId,
      action: "release.item.remove",
      targetType: "release",
      targetId: release._id,
      details: { name: release.name, entryId: item.entryId },
    });
    return { unscheduled };
  },
});

/**
 * Moves every item of `sourceId` into `targetId` and deletes the source. Where both have the
 * same entry, the target's item stays and the source's is dropped (`skipped`). Each moved item
 * needs the rights adding it does, and the source the rights deleting it does; `unscheduled`
 * says so of the target.
 */
export const merge = mutation({
  args: { sourceId: v.id("releases"), targetId: v.id("releases") },
  returns: v.object({ moved: v.number(), skipped: v.number(), unscheduled: v.boolean() }),
  handler: async (ctx, { sourceId, targetId }) => {
    if (sourceId === targetId) fail("VALIDATION_FAILED", "Choose another release to merge into");
    const { release: source } = await loadRelease(ctx, sourceId);
    const { release: target, environment } = await loadRelease(ctx, targetId);
    if (source.environmentId !== target.environmentId) {
      fail("VALIDATION_FAILED", "Releases can only merge within one environment");
    }
    const { userId } = await requirePermission(ctx, source.projectId, "content:publish");
    assertEditable(source);
    assertEditable(target);
    await assertCanTakeOver(ctx, source, userId);
    if (target.status === "scheduled") await assertCanTakeOver(ctx, target, userId);
    const taken = new Set((await itemsOf(ctx, targetId)).map((item) => item.entryId));
    let moved = 0;
    let skipped = 0;
    for (const item of await itemsOf(ctx, sourceId)) {
      if (taken.has(item.entryId)) {
        await ctx.db.delete(item._id);
        skipped += 1;
      } else {
        const entry = await ctx.db.get(item.entryId);
        if (!entry) fail("NOT_FOUND", "An entry in the release no longer exists");
        await assertCanPlan(ctx, environment, userId, { ...item, entry });
        await ctx.db.patch(item._id, {
          releaseId: targetId,
          status: "pending",
          error: undefined,
          problem: undefined,
        });
        moved += 1;
      }
    }
    await tellReleaseScheduler(
      ctx,
      source,
      userId,
      (who) => `${who} merged it into “${target.name}”`,
    );
    if (source.status === "scheduled" && source.jobId) await ctx.scheduler.cancel(source.jobId);
    await ctx.db.delete(sourceId);
    const unscheduled =
      moved > 0 &&
      (await releaseChanging(
        ctx,
        target,
        userId,
        (who) => `${who} merged “${source.name}” into it`,
      ));
    await itemsChanged(ctx, targetId);
    await audit(ctx, {
      projectId: target.projectId,
      environmentId: target.environmentId,
      actorId: userId,
      action: "release.merge",
      targetType: "release",
      targetId,
      details: { from: source.name, into: target.name, moved, skipped },
    });
    return { moved, skipped, unscheduled };
  },
});

/** Items that a run still has to do, and what it would cost, as far as the budget allows. */
async function plannedRun(
  ctx: MutationCtx,
  release: Doc<"releases">,
  environment: Doc<"environments">,
  share = 1,
) {
  const items = (await itemsOf(ctx, release._id)).filter((item) => item.status !== "done");
  const context = await costContext(ctx, environment, await loadSnapshot(ctx, environment._id));
  let cost: RunCost = ZERO_COST;
  const within: Doc<"releaseItems">[] = [];
  for (const item of items) {
    const next = addCost(cost, await itemCost(ctx, context, item));
    if (!fits(next, share)) return { items, within, cost: next, atomic: false };
    cost = next;
    within.push(item);
  }
  return { items, within, cost, atomic: true };
}

const DRY_RUN = "DRY_RUN";
const ITEM_FAILED = "ITEM_FAILED";

/**
 * Runs items in one transaction as `actorId`. `atomic`: marks each done, and on the first
 * failure throws ITEM_FAILED (with the item and its error) so the caller's sub-transaction
 * rolls everything back. `check`: tries every item, then throws DRY_RUN with the problems so
 * nothing it wrote stays. Called through ctx.runMutation for that rollback.
 */
export const apply = internalMutation({
  args: {
    releaseId: v.id("releases"),
    itemIds: v.array(v.id("releaseItems")),
    actorId: v.string(),
    mode: v.union(v.literal("atomic"), v.literal("check")),
  },
  returns: v.null(),
  handler: async (ctx, { releaseId, itemIds, actorId, mode }) => {
    const { environment } = await loadRelease(ctx, releaseId);
    const problems: { itemId: Id<"releaseItems">; error: RunError }[] = [];
    for (const itemId of itemIds) {
      const item = await ctx.db.get(itemId);
      if (!item) continue;
      try {
        await runPlannedAction(ctx, { ...item, environment, actorId, who: WHO });
      } catch (caught) {
        const error = runErrorOf(caught);
        if (mode === "atomic") {
          throw new ConvexError({
            code: ITEM_FAILED,
            message: error.message,
            details: { itemId, error },
          });
        }
        problems.push({ itemId, error });
        continue;
      }
      if (mode === "atomic") await ctx.db.patch(itemId, { status: "done", error: undefined });
    }
    if (mode === "check") {
      throw new ConvexError({ code: DRY_RUN, message: "Checked", details: { problems } });
    }
    return null;
  },
});

/** The per-item errors a DRY_RUN or ITEM_FAILED error carries. */
function itemErrorsOf(error: RunError): { itemId: string; error: RunError }[] {
  const details: unknown = error.details;
  if (typeof details !== "object" || details === null) return [];
  const list: unknown[] =
    "problems" in details && Array.isArray(details.problems) ? details.problems : [details];
  const found: { itemId: string; error: RunError }[] = [];
  for (const entry of list) {
    if (typeof entry !== "object" || entry === null) continue;
    if (!("itemId" in entry) || typeof entry.itemId !== "string" || !("error" in entry)) continue;
    const inner: unknown = entry.error;
    if (typeof inner !== "object" || inner === null) continue;
    found.push({
      itemId: entry.itemId,
      error: {
        code: "code" in inner ? String(inner.code) : "FAILED",
        message: "message" in inner ? String(inner.message) : "Failed",
        ...("details" in inner && inner.details !== undefined ? { details: inner.details } : {}),
      },
    });
  }
  return found;
}

/**
 * Checks the release without changing anything: every item's publish or unpublish runs as the
 * caller in a transaction that's then rolled back, in order, so items also see each other (two
 * publishes of one unique slug clash). Records each item's problem and whether the run fits
 * one transaction. A release too big for one transaction is checked as far as it fits.
 */
export const check = mutation({
  args: { releaseId: v.id("releases") },
  returns: v.object({
    checked: v.number(),
    total: v.number(),
    problems: v.number(),
    atomic: v.boolean(),
  }),
  handler: async (ctx, { releaseId }) => {
    const { release, environment } = await loadRelease(ctx, releaseId);
    const { userId } = await requirePermission(ctx, release.projectId, "content:publish");
    const plan = await plannedRun(ctx, release, environment);
    let problems: { itemId: string; error: RunError }[] = [];
    try {
      await ctx.runMutation(internal.releases.apply, {
        releaseId,
        itemIds: plan.within.map((item) => item._id),
        actorId: userId,
        mode: "check",
      });
    } catch (caught) {
      const error = runErrorOf(caught);
      if (error.code !== DRY_RUN) throw caught;
      problems = itemErrorsOf(error);
    }
    for (const item of plan.within) {
      const problem = problems.find((candidate) => candidate.itemId === item._id)?.error;
      if (problem || item.problem) await ctx.db.patch(item._id, { problem });
    }
    await ctx.db.patch(releaseId, {
      checkedAt: Date.now(),
      estimate: { writes: plan.cost.writes, atomic: plan.atomic },
    });
    return {
      checked: plan.within.length,
      total: plan.items.length,
      problems: problems.length,
      atomic: plan.atomic,
    };
  },
});

/** Runs the release now, as the caller. */
export const run = mutation({
  args: { releaseId: v.id("releases") },
  returns: v.null(),
  handler: async (ctx, { releaseId }) => {
    const { release } = await loadRelease(ctx, releaseId);
    const { userId } = await requirePermission(ctx, release.projectId, "content:publish");
    await startRelease(ctx, release, userId);
    return null;
  },
});

/** Schedules the release to run at `runAt` as `actorId`; scheduling again moves it. */
export async function scheduleRelease(
  ctx: MutationCtx,
  release: Doc<"releases">,
  actorId: string,
  runAt: number,
  timezone: string | undefined,
): Promise<void> {
  await assertRunnable(ctx, release, actorId);
  checkRunAt(runAt);
  if (release.status === "scheduled" && release.jobId) await ctx.scheduler.cancel(release.jobId);
  await tellReleaseScheduler(
    ctx,
    release,
    actorId,
    (who) => `${who} scheduled it for another time, and it runs as them`,
  );
  const jobId = await ctx.scheduler.runAt(runAt, internal.releases.execute, {
    releaseId: release._id,
  });
  await ctx.db.patch(release._id, {
    status: "scheduled",
    runAt,
    timezone,
    runBy: actorId,
    jobId,
    updatedAt: Date.now(),
  });
  await audit(ctx, {
    projectId: release.projectId,
    environmentId: release.environmentId,
    actorId,
    action: "release.schedule",
    targetType: "release",
    targetId: release._id,
    details: { name: release.name, runAt },
  });
}

/** Runs the release at `runAt`, as the caller; scheduling again moves it. */
export const schedule = mutation({
  args: { releaseId: v.id("releases"), runAt: v.number(), timezone: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, { releaseId, runAt, timezone }) => {
    const { release } = await loadRelease(ctx, releaseId);
    const { userId } = await requirePermission(ctx, release.projectId, "content:publish");
    await scheduleRelease(ctx, release, userId, runAt, timezone);
    return null;
  },
});

/** Takes the release off the schedule; it stays open. */
export const unschedule = mutation({
  args: { releaseId: v.id("releases") },
  returns: v.null(),
  handler: async (ctx, { releaseId }) => {
    const { release } = await loadRelease(ctx, releaseId);
    const { userId } = await requirePermission(ctx, release.projectId, "content:publish");
    if (release.status !== "scheduled") fail("CONFLICT", "The release isn't scheduled");
    await assertCanTakeOver(ctx, release, userId);
    await unscheduleRelease(ctx, release, userId);
    await tellReleaseScheduler(ctx, release, userId, (who) => `${who} took it off the schedule`);
    return null;
  },
});

/**
 * Starts a run (now, or at the scheduled time). Items that failed last time are tried again;
 * done ones stay done. Atomic when the remaining items fit one transaction; otherwise batched
 * if allowed, or failed with TOO_LARGE.
 */
export const execute = internalMutation({
  args: { releaseId: v.id("releases") },
  returns: v.null(),
  handler: async (ctx, { releaseId }) => {
    const release = await ctx.db.get(releaseId);
    if (!release || (release.status !== "scheduled" && release.status !== "running")) return null;
    const environment = await ctx.db.get(release.environmentId);
    if (!environment) return null;
    const now = Date.now();
    for (const item of await itemsOf(ctx, releaseId)) {
      if (item.status === "failed") {
        await ctx.db.patch(item._id, { status: "pending", error: undefined });
      }
    }
    const start = {
      status: "running" as const,
      startedAt: now,
      runAt: release.runAt ?? now,
      error: undefined,
      finishedAt: undefined,
      updatedAt: now,
    };
    const plan = await plannedRun(ctx, release, environment);
    if (plan.atomic) {
      const actorId = release.runBy ?? release.createdBy;
      try {
        await ctx.runMutation(internal.releases.apply, {
          releaseId,
          itemIds: plan.items.map((item) => item._id),
          actorId,
          mode: "atomic",
        });
        await ctx.db.patch(releaseId, {
          ...start,
          mode: "atomic",
          status: "done",
          finishedAt: Date.now(),
        });
      } catch (caught) {
        const error = runErrorOf(caught);
        const [failed] = itemErrorsOf(error);
        const item = failed
          ? plan.items.find((candidate) => candidate._id === failed.itemId)
          : undefined;
        if (item && failed) await ctx.db.patch(item._id, { status: "failed", error: failed.error });
        const guard = await actorGuard(ctx, environment, actorId);
        const told =
          item && failed
            ? await readableError(ctx, guard, item.entryId, failed.error)
            : (failed?.error ?? error);
        await ctx.db.patch(releaseId, {
          ...start,
          mode: "atomic",
          status: "failed",
          finishedAt: Date.now(),
          error: {
            code: failed?.error.code ?? error.code,
            message: `Nothing was published: ${failed?.error.message ?? error.message}`,
          },
        });
        await notifyPublishFailed(ctx, {
          projectId: release.projectId,
          userId: actorId,
          message: `Release “${release.name}” failed. Nothing was published: ${told.message}`,
        });
      }
      return null;
    }
    if (!release.allowBatched) {
      await ctx.db.patch(releaseId, {
        ...start,
        status: "failed",
        finishedAt: Date.now(),
        error: {
          code: "TOO_LARGE",
          message: `Too big to run in one transaction (over ${WRITE_BUDGET.toLocaleString("en-US")} writes, or too much data). Allow a non-atomic run to run it in batches.`,
        },
      });
      await notifyPublishFailed(ctx, {
        projectId: release.projectId,
        userId: release.runBy ?? release.createdBy,
        message: `Release “${release.name}” is too big to run in one transaction`,
      });
      return null;
    }
    const jobId = await ctx.scheduler.runAfter(0, internal.releases.executeBatch, { releaseId });
    await ctx.db.patch(releaseId, { ...start, mode: "batched", jobId });
    return null;
  },
});

/**
 * One batch of a non-atomic run: as many pending items as fit half a transaction, each applied
 * or failed on its own; then the next batch, or the outcome.
 */
export const executeBatch = internalMutation({
  args: { releaseId: v.id("releases") },
  returns: v.null(),
  handler: async (ctx, { releaseId }) => {
    const release = await ctx.db.get(releaseId);
    if (release?.status !== "running") return null;
    const environment = await ctx.db.get(release.environmentId);
    if (!environment) return null;
    const actorId = release.runBy ?? release.createdBy;
    const pending = await ctx.db
      .query("releaseItems")
      .withIndex("by_release_status", (q) => q.eq("releaseId", releaseId).eq("status", "pending"))
      .take(BATCH_SCAN);
    const context = await costContext(ctx, environment, await loadSnapshot(ctx, environment._id));
    let cost: RunCost = ZERO_COST;
    let ran = 0;
    for (const item of pending) {
      const next = addCost(cost, await itemCost(ctx, context, item));
      if (ran > 0 && !fits(next, BATCH_SHARE)) break;
      cost = next;
      ran += 1;
      try {
        await runPlannedAction(ctx, { ...item, environment, actorId, who: WHO });
        await ctx.db.patch(item._id, { status: "done" });
      } catch (caught) {
        await ctx.db.patch(item._id, { status: "failed", error: runErrorOf(caught) });
      }
    }
    if (ran < pending.length || pending.length === BATCH_SCAN) {
      const jobId = await ctx.scheduler.runAfter(0, internal.releases.executeBatch, { releaseId });
      await ctx.db.patch(releaseId, { jobId });
      return null;
    }
    const counts = countItems(await itemsOf(ctx, releaseId));
    await ctx.db.patch(releaseId, {
      status: counts.failed === 0 ? "done" : counts.done === 0 ? "failed" : "partial",
      finishedAt: Date.now(),
      updatedAt: Date.now(),
      ...(counts.failed > 0
        ? {
            error: {
              code: "ITEMS_FAILED",
              message: `${counts.failed} of ${counts.done + counts.failed} items failed`,
            },
          }
        : {}),
    });
    // Notification emails (lib/notify.ts): tell whoever ran it when items failed.
    if (counts.failed > 0) {
      await notifyPublishFailed(ctx, {
        projectId: release.projectId,
        userId: actorId,
        message: `Release “${release.name}”: ${counts.failed} of ${counts.done + counts.failed} items failed`,
      });
    }
    return null;
  },
});
