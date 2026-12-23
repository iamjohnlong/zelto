import { ConvexError, type Infer, v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { permissionsOf } from "./access";
import { currentPermissions } from "./apiTokens";
import { audit } from "./audit";
import {
  actorGuard,
  allowedLocales,
  assertCanActOnEntry,
  type ContentGuard,
  canReadEntry,
} from "./contentRules";
import { entryLabeler } from "./entryLabels";
import { assertLocales, publishEntry, unpublishEntry } from "./entryWrites";
import { fail } from "./errors";
import { notify, schedulerToTell } from "./notify";
import type { EntryActionKind, RunError } from "./publishingSchema";
import { assertCanPublishToStage, publishStagesOf } from "./stages";
import { TOKEN_ACTOR } from "./webhooks";

/**
 * Publishing later: scheduled publishes and unpublishes of one entry (`scheduledActions`,
 * convex/scheduling.ts) and releases, named groups of them that run together
 * (`releases` + `releaseItems`, convex/releases.ts). Both write through publishEntry and
 * unpublishEntry, as the person (or API token) who scheduled or ran them, whose permission is
 * checked when the work runs, not when it was planned.
 */

/** A ConvexError raised by the checks of a write, as it's stored; other errors are rethrown. */
export function runErrorOf(error: unknown): RunError {
  if (!(error instanceof ConvexError)) throw error;
  const data: unknown = error.data;
  if (typeof data === "object" && data !== null && "code" in data && "message" in data) {
    return {
      code: String(data.code),
      message: String(data.message),
      ...("details" in data && data.details !== undefined ? { details: data.details } : {}),
    };
  }
  return { code: "FAILED", message: String(data) };
}

/**
 * What `actorId` (a member, or `token:<id>`) may do in the environment's project now; null when
 * they can't act in it at all any more (removed, or the token was revoked or expired). An MCP
 * connection acts for the person who approved it, so it may do only what they still may.
 */
export async function actorPermissions(
  ctx: QueryCtx | MutationCtx,
  environment: Doc<"environments">,
  actorId: string,
): Promise<readonly string[] | null> {
  if (!actorId.startsWith(TOKEN_ACTOR)) {
    return await permissionsOf(ctx, environment.projectId, actorId);
  }
  const tokenId = ctx.db.normalizeId("apiTokens", actorId.slice(TOKEN_ACTOR.length));
  const token = tokenId ? await ctx.db.get(tokenId) : null;
  // An MCP OAuth token's access part is short-lived and refreshed; work it scheduled runs while
  // its grant lasts (lib/oauth.ts).
  const expiresAt = token?.oauth?.refreshExpiresAt ?? token?.expiresAt;
  if (
    !token ||
    token.environmentId !== environment._id ||
    (expiresAt !== undefined && expiresAt <= Date.now())
  ) {
    return null;
  }
  return await currentPermissions(ctx, token);
}

export interface PlannedAction {
  entryId: Id<"entries">;
  action: EntryActionKind;
  /** The stage published to, or unpublished from. */
  stage: string;
  locales?: string[] | undefined;
}

/**
 * Publishes or unpublishes one entry as `actorId`, once they may still publish. Like the write
 * path itself, every check runs before anything is written, so a ConvexError leaves no trace.
 * `who` names the actor in the errors ("The person who scheduled this").
 */
export async function runPlannedAction(
  ctx: MutationCtx,
  args: PlannedAction & { environment: Doc<"environments">; actorId: string; who: string },
): Promise<void> {
  const { environment, actorId } = args;
  const entry = await ctx.db.get(args.entryId);
  if (!entry || entry.environmentId !== environment._id) {
    fail("NOT_FOUND", "The entry no longer exists");
  }
  const permissions = await actorPermissions(ctx, environment, actorId);
  if (!permissions) fail("FORBIDDEN", `${args.who} no longer has access to the project`);
  if (!permissions.includes("content:publish")) {
    fail("FORBIDDEN", `${args.who} is no longer allowed to publish (content:publish)`);
  }
  const target = { entry, environment, userId: actorId, locales: args.locales };
  if (args.action === "publish") {
    await publishEntry(ctx, { ...target, toStage: args.stage });
  } else {
    await unpublishEntry(ctx, { ...target, fromStage: args.stage });
  }
}

/** Checks the target of a planned action: the stage and locales must exist. */
export function checkPlan(
  environment: Doc<"environments">,
  plan: { stage: string; locales?: string[] | undefined },
): void {
  if (plan.stage === "DRAFT" || !environment.stages.some((stage) => stage.apiId === plan.stage)) {
    fail("VALIDATION_FAILED", `Can't publish to or unpublish from stage "${plan.stage}"`);
  }
  assertLocales(environment, plan.locales);
}

/** Scheduled times must be ahead of now, and within ten years. */
export function checkRunAt(runAt: number, now = Date.now()): void {
  if (!Number.isFinite(runAt) || runAt <= now) {
    fail("VALIDATION_FAILED", "Choose a time in the future");
  }
  if (runAt > now + 10 * 365 * 24 * 60 * 60 * 1000) {
    fail("VALIDATION_FAILED", "Choose a time within the next ten years");
  }
}

/**
 * Whether the scheduled function behind pending work died without recording why (an error that
 * isn't a write check, e.g. a transaction limit): its row would otherwise wait forever.
 */
export async function jobCrashed(
  ctx: QueryCtx,
  jobId: Id<"_scheduled_functions"> | undefined,
): Promise<string | null> {
  if (!jobId) return null;
  const job = await ctx.db.system.get(jobId);
  return job?.state.kind === "failed" ? job.state.error : null;
}

export const entrySummaryV = v.object({
  id: v.id("entries"),
  title: v.union(v.string(), v.null()),
  modelApiId: v.string(),
  modelName: v.string(),
});
export type EntrySummary = Infer<typeof entrySummaryV>;

/**
 * How many documents a query may still read while it keeps under `share` of what Convex lets one
 * read (documents, index ranges and bytes); 0 when it should stop.
 */
async function readRoom(ctx: QueryCtx, share: number): Promise<number> {
  const metrics = await ctx.meta.getTransactionMetrics();
  const { databaseQueries, documentsRead, bytesRead } = metrics;
  const left = ({ used, remaining }: typeof bytesRead) => (used + remaining) * share - used;
  if (left(databaseQueries) <= 0 || left(bytesRead) <= 0) return 0;
  return Math.max(Math.floor(left(documentsRead)), 0);
}

/** A list of planned work reads until it has used this much of what one query can read. */
const LIST_SHARE = 0.75;
/** Looking for readable rows among others stops earlier: describing the ones found reads more. */
const SCAN_SHARE = 0.5;

/** Whether the caller can read an entry (in some locale of its draft), judged once per request. */
export function entryReader(
  ctx: QueryCtx,
  guard: ContentGuard,
): (entryId: Id<"entries">) => Promise<boolean> {
  const judged = new Map<Id<"entries">, Promise<boolean>>();
  return async (entryId) => {
    if (!guard.limitsRead) return true;
    let readable = judged.get(entryId);
    if (!readable) {
      readable = ctx.db
        .get(entryId)
        .then(async (entry) => entry !== null && (await canReadEntry(ctx, guard, { entry })));
      judged.set(entryId, readable);
    }
    return await readable;
  };
}

/**
 * The first `take` things `pick` makes of `rows`, in order: for lists that leave out what the
 * caller can't read, so that doesn't use up their places. Gives up after `scan` rows, or when
 * the query has read about half of what it can.
 */
export async function findRows<T, R>(
  ctx: QueryCtx,
  rows: AsyncIterable<T>,
  bounds: { take: number; scan: number },
  pick: (row: T) => Promise<R[]>,
): Promise<R[]> {
  const found: R[] = [];
  let scanned = 0;
  for await (const row of rows) {
    found.push(...(await pick(row)));
    scanned += 1;
    if (found.length >= bounds.take || scanned >= bounds.scan) break;
    if ((await readRoom(ctx, SCAN_SHARE)) === 0) break;
  }
  return found.slice(0, bounds.take);
}

const NEUTRAL_PROBLEM = "The entry has problems in content you can't read";

/**
 * A stored error about an entry as `guard`'s reader may see it: without problems of fields hidden
 * from them and of locales they can't read. Its message says so when any were left out.
 */
export async function readableError(
  ctx: QueryCtx,
  guard: ContentGuard,
  entryId: Id<"entries">,
  error: RunError,
): Promise<RunError> {
  const details: unknown = error.details;
  if (!guard.restricted || typeof details !== "object" || details === null) return error;
  const entry = (await readRoom(ctx, 0.9)) > 0 ? await ctx.db.get(entryId) : null;
  if (!entry) return { code: error.code, message: NEUTRAL_PROBLEM };
  const fields = guard.fields(entry.modelId);
  const locales = guard.limitsRead
    ? await allowedLocales(ctx, guard, { entry, action: "read", stage: "DRAFT" })
    : null;
  /** Whether what `about` names (a field by `path` or `field`, and a `locale`) is readable. */
  const readable = (about: unknown): boolean => {
    if (typeof about !== "object" || about === null) return true;
    const path = "path" in about ? String(about.path) : "field" in about ? String(about.field) : "";
    const [root = ""] = path.split(/[.[]/);
    if (fields[root] === "hidden") return false;
    return !("locale" in about) || !locales || locales.includes(String(about.locale));
  };
  if ("errors" in details && Array.isArray(details.errors)) {
    const errors = details.errors.filter(readable);
    if (errors.length === details.errors.length) return error;
    const message =
      errors.length > 0
        ? "The entry has problems, some of them in content you can't read"
        : NEUTRAL_PROBLEM;
    return { code: error.code, message, ...(errors.length > 0 ? { details: { errors } } : {}) };
  }
  const named = "locales" in details && Array.isArray(details.locales) ? details.locales : [];
  return readable(details) && named.every(readable)
    ? error
    : { code: error.code, message: NEUTRAL_PROBLEM };
}

/** Errors of a run as a whole; any other is the failed entry's, which its item shows. */
const RUN_ERRORS: Record<string, true> = { TOO_LARGE: true, ITEMS_FAILED: true };

/**
 * Why the release's last run failed, for `guard`'s reader: a restricted one isn't told what an
 * entry's problem is here, but on its item, when they can read it.
 */
export function readableReleaseError(
  guard: ContentGuard,
  release: Doc<"releases">,
): RunError | undefined {
  const { error } = release;
  if (!error || !guard.restricted || RUN_ERRORS[error.code]) return error;
  return { code: error.code, message: "One of the entries couldn't be published or unpublished" };
}

/** The items of one release that a token may see, their errors as it may read them. */
export interface ListedItems {
  items: Doc<"releaseItems">[];
  /** Items left out: in stages the token doesn't read, or on entries its role can't. */
  hidden: number;
  /** Whether the request stopped before it had looked at every item. */
  truncated: boolean;
}

/** `item` with its error and problem as `guard`'s reader may see them. */
export async function readableItem(
  ctx: QueryCtx,
  guard: ContentGuard,
  item: Doc<"releaseItems">,
): Promise<Doc<"releaseItems">> {
  const { entryId, error, problem } = item;
  if (!guard.restricted || (!error && !problem)) return item;
  return {
    ...item,
    ...(error ? { error: await readableError(ctx, guard, entryId, error) } : {}),
    ...(problem ? { problem: await readableError(ctx, guard, entryId, problem) } : {}),
  };
}

/** Items looked at per release for a token whose role limits reading: each entry is judged. */
const MAX_JUDGED = 1000;

/**
 * The items of `releases` that a token reading `stages` with `guard` may see, at most `limit`
 * looked at in each. One request can't read any number of them: releases still to run come
 * first, most recently changed first, and once it has read enough the rest are `truncated`.
 */
export async function listReleaseItems(
  ctx: QueryCtx,
  args: {
    guard: ContentGuard;
    stages: readonly string[];
    releases: readonly Doc<"releases">[];
    limit?: number;
  },
): Promise<(release: Doc<"releases">) => ListedItems> {
  const { guard, stages } = args;
  const canRead = entryReader(ctx, guard);
  const listed = new Map<Id<"releases">, ListedItems>();
  const finished = (release: Doc<"releases">) => Number(release.status === "done");
  const ordered = args.releases.toSorted(
    (a, b) => finished(a) - finished(b) || b.updatedAt - a.updatedAt,
  );
  for (const release of ordered) {
    const list: ListedItems = { items: [], hidden: 0, truncated: false };
    listed.set(release._id, list);
    const limit = Math.min(
      await readRoom(ctx, LIST_SHARE),
      args.limit ?? Number.POSITIVE_INFINITY,
      guard.limitsRead ? MAX_JUDGED : Number.POSITIVE_INFINITY,
    );
    if (limit === 0) {
      list.truncated = true;
      continue;
    }
    const rows = await ctx.db
      .query("releaseItems")
      .withIndex("by_release", (q) => q.eq("releaseId", release._id))
      .take(limit + 1);
    list.truncated = rows.length > limit;
    for (const item of rows.slice(0, limit)) {
      if (!stages.includes(item.stage)) {
        list.hidden += 1;
        continue;
      }
      if (guard.limitsRead && (await readRoom(ctx, LIST_SHARE)) === 0) {
        list.truncated = true;
        break;
      }
      if (!(await canRead(item.entryId))) {
        list.hidden += 1;
        continue;
      }
      list.items.push(await readableItem(ctx, guard, item));
    }
  }
  return (release) => listed.get(release._id) ?? { items: [], hidden: 0, truncated: true };
}

/**
 * What lists of planned work show `userId` for each entry: its draft title (in the default
 * locale) and model. In the map, null is an entry that no longer exists and "hidden" one the
 * caller can't read in any locale of its draft, for the list to leave out. Entries the query has
 * no room left to read aren't in the map: the first ones come first.
 */
export async function summarizeEntries(
  ctx: QueryCtx,
  environment: Doc<"environments">,
  userId: string,
  entryIds: Iterable<Id<"entries">>,
): Promise<Map<Id<"entries">, EntrySummary | "hidden" | null>> {
  const labeler = await entryLabeler(ctx, environment, userId);
  const summaries = new Map<Id<"entries">, EntrySummary | "hidden" | null>();
  for (const entryId of new Set(entryIds)) {
    if ((await readRoom(ctx, LIST_SHARE)) === 0) break;
    const label = await labeler.entry(entryId);
    if (!label) {
      summaries.set(entryId, "hidden");
      continue;
    }
    const { id, title, modelApiId, modelName } = label;
    // Without a model there's nothing to open: the entry (or its model) is gone for good.
    summaries.set(entryId, modelApiId ? { id, title, modelApiId, modelName } : null);
  }
  return summaries;
}

/**
 * Plans a publish or unpublish of `entry` at `runAt`, run as `actorId`: the row and its scheduled
 * function are written together, so neither exists without the other.
 */
export async function scheduleEntryAction(
  ctx: MutationCtx,
  args: PlannedAction & {
    environment: Doc<"environments">;
    actorId: string;
    runAt: number;
    timezone?: string | undefined;
  },
): Promise<Id<"scheduledActions">> {
  const { environment } = args;
  const entry = await ctx.db.get(args.entryId);
  if (!entry || entry.environmentId !== environment._id) fail("NOT_FOUND", "Entry not found");
  checkPlan(environment, args);
  checkRunAt(args.runAt);
  await assertCanPublishToStage(ctx, {
    projectId: entry.projectId,
    userId: args.actorId,
    stage: args.stage,
  });
  const scheduleId = await ctx.db.insert("scheduledActions", {
    projectId: entry.projectId,
    environmentId: environment._id,
    entryId: entry._id,
    action: args.action,
    stage: args.stage,
    ...(args.locales ? { locales: args.locales } : {}),
    runAt: args.runAt,
    ...(args.timezone ? { timezone: args.timezone } : {}),
    status: "pending",
    createdBy: args.actorId,
  });
  const jobId = await ctx.scheduler.runAt(args.runAt, internal.scheduling.run, { scheduleId });
  await ctx.db.patch(scheduleId, { jobId });
  await audit(ctx, {
    projectId: entry.projectId,
    environmentId: environment._id,
    actorId: args.actorId,
    action: "schedule.create",
    targetType: "entry",
    targetId: entry._id,
    details: {
      action: args.action,
      stage: args.stage,
      runAt: args.runAt,
      ...(args.locales ? { locales: args.locales } : {}),
    },
  });
  return scheduleId;
}

/** Fails unless the release can start (again): not done, not running, with something to run. */
export async function assertRunnable(
  ctx: MutationCtx,
  release: Doc<"releases">,
  actorId: string,
): Promise<void> {
  if (release.status === "done") fail("CONFLICT", "The release has already run");
  if (release.status === "running" && !(await jobCrashed(ctx, release.jobId))) {
    fail("CONFLICT", "The release is running");
  }
  const first = await ctx.db
    .query("releaseItems")
    .withIndex("by_release", (q) => q.eq("releaseId", release._id))
    .first();
  if (!first) fail("VALIDATION_FAILED", "Add entries to the release first");
  // It runs as `actorId`, whoever added its items; each is checked again when it runs.
  await assertCanDoItems(ctx, release, actorId);
}

/** Fails unless `actorId` may do the planned action themselves; the caller checks content:publish. */
export async function assertCanPlan(
  ctx: MutationCtx,
  environment: Doc<"environments">,
  actorId: string,
  plan: Omit<PlannedAction, "entryId"> & { entry: Doc<"entries"> | null },
): Promise<void> {
  const { entry, action, stage, locales } = plan;
  await assertCanPublishToStage(ctx, {
    projectId: environment.projectId,
    userId: actorId,
    stage,
  });
  // An entry that's gone has nothing left to judge.
  if (!entry) return;
  await assertCanActOnEntry(ctx, { entry, environment, userId: actorId, action, stage, locales });
}

/** Fails unless `actorId` may do every item of the release that hasn't run themselves. */
async function assertCanDoItems(
  ctx: MutationCtx,
  release: Doc<"releases">,
  actorId: string,
): Promise<void> {
  const environment = await ctx.db.get(release.environmentId);
  if (!environment) fail("NOT_FOUND", "Environment not found");
  const guard = await actorGuard(ctx, environment, actorId);
  // Someone nothing limits can do any item, however many there are.
  if (!guard.restricted && !(await publishStagesOf(ctx, release.projectId, actorId))) return;
  const stages = new Set<string>();
  const items = ctx.db
    .query("releaseItems")
    .withIndex("by_release", (q) => q.eq("releaseId", release._id));
  for await (const item of items) {
    if (item.status === "done") continue;
    // Without content rules only the stage matters: each is judged once.
    if (!guard.restricted && stages.has(item.stage)) continue;
    stages.add(item.stage);
    const entry = guard.restricted ? await ctx.db.get(item.entryId) : null;
    try {
      await assertCanPlan(ctx, environment, actorId, { ...item, entry });
    } catch (caught) {
      if (runErrorOf(caught).code !== "FORBIDDEN") throw caught;
      const who = actorId.startsWith(TOKEN_ACTOR) ? "this token" : "your role";
      const to = item.action === "publish" ? "to" : "from";
      fail(
        "FORBIDDEN",
        `This takes the right to ${item.action} every entry of the release ${to} ${item.stage}, which ${who} doesn't have`,
        { itemId: item._id, stage: item.stage },
      );
    }
  }
}

/** Whose work a release is: who scheduled or ran it, else who made it. */
const plannedBy = (release: Doc<"releases">) =>
  release.status === "open" ? release.createdBy : (release.runBy ?? release.createdBy);

/**
 * Before `actorId` runs, moves, cancels or deletes what someone else planned: they must be
 * allowed to do every item that hasn't run themselves. Planning your own needs nothing more.
 */
export async function assertCanTakeOver(
  ctx: MutationCtx,
  release: Doc<"releases">,
  actorId: string,
): Promise<void> {
  if (actorId !== plannedBy(release)) await assertCanDoItems(ctx, release, actorId);
}

/**
 * Tells whoever scheduled `release` that it won't run as they planned, when `actorId` is someone
 * else. `change`: what happened, given the name of who did it.
 */
export async function tellReleaseScheduler(
  ctx: MutationCtx,
  release: Doc<"releases">,
  actorId: string,
  change: (who: string) => string,
): Promise<void> {
  if (release.status !== "scheduled") return;
  const told = await schedulerToTell(ctx, plannedBy(release), actorId);
  if (!told) return;
  await notify(ctx, {
    userId: told.userId,
    projectId: release.projectId,
    kind: "scheduleChanged",
    message: `Release “${release.name}” won't run at its time: ${change(told.who)}`,
    actorId,
  });
}

/**
 * Before `actorId` moves or cancels a pending action: someone else's takes the right to do it
 * themselves. Then tells whoever scheduled it; `change` completes "Your scheduled publish of
 * “Title” …" given the name of who did it. The title and a link are there only if they can read
 * the entry.
 */
export async function takeOverAction(
  ctx: MutationCtx,
  schedule: Doc<"scheduledActions">,
  actorId: string,
  change: (who: string) => string,
): Promise<void> {
  if (actorId === schedule.createdBy) return;
  const environment = await ctx.db.get(schedule.environmentId);
  if (!environment) fail("NOT_FOUND", "Environment not found");
  const entry = await ctx.db.get(schedule.entryId);
  await assertCanPlan(ctx, environment, actorId, { ...schedule, entry });
  const told = await schedulerToTell(ctx, schedule.createdBy, actorId);
  if (!told) return;
  const label =
    entry && (await (await entryLabeler(ctx, environment, told.userId)).entry(entry._id));
  await notify(ctx, {
    userId: told.userId,
    projectId: schedule.projectId,
    kind: "scheduleChanged",
    ...(label ? { entryId: label.id } : {}),
    message: `Your scheduled ${schedule.action} of ${label?.title ? `“${label.title}”` : "an entry"} ${change(told.who)}`,
    actorId,
  });
}

/** Starts running the release now, as `actorId` (convex/releases.ts `execute`). */
export async function startRelease(
  ctx: MutationCtx,
  release: Doc<"releases">,
  actorId: string,
): Promise<void> {
  await assertRunnable(ctx, release, actorId);
  if (release.status === "scheduled" && release.jobId) await ctx.scheduler.cancel(release.jobId);
  await tellReleaseScheduler(ctx, release, actorId, (who) => `${who} ran it before that`);
  const now = Date.now();
  const jobId = await ctx.scheduler.runAfter(0, internal.releases.execute, {
    releaseId: release._id,
  });
  await ctx.db.patch(release._id, {
    status: "running",
    runBy: actorId,
    runAt: now,
    timezone: undefined,
    jobId,
    updatedAt: now,
  });
  await audit(ctx, {
    projectId: release.projectId,
    environmentId: release.environmentId,
    actorId,
    action: "release.run",
    targetType: "release",
    targetId: release._id,
    details: { name: release.name },
  });
}

/** Takes a scheduled release off the schedule, as `actorId`: it's open again. */
export async function unscheduleRelease(
  ctx: MutationCtx,
  release: Doc<"releases">,
  actorId: string,
): Promise<void> {
  if (release.jobId) await ctx.scheduler.cancel(release.jobId);
  await ctx.db.patch(release._id, {
    status: "open",
    runAt: undefined,
    timezone: undefined,
    jobId: undefined,
    updatedAt: Date.now(),
  });
  await audit(ctx, {
    projectId: release.projectId,
    environmentId: release.environmentId,
    actorId,
    action: "release.schedule",
    targetType: "release",
    targetId: release._id,
    details: { name: release.name, runAt: null },
  });
}

/**
 * Call when `actorId` changes what a release will do. A scheduled release runs as whoever
 * scheduled it, so it holds only what they scheduled: a change by anyone else takes it off the
 * schedule and tells them (`change` as for `tellReleaseScheduler`). Returns whether it did.
 * Callers check `assertCanTakeOver` before they change anything.
 */
export async function releaseChanging(
  ctx: MutationCtx,
  release: Doc<"releases">,
  actorId: string,
  change: (who: string) => string,
): Promise<boolean> {
  if (release.status !== "scheduled" || actorId === plannedBy(release)) return false;
  await unscheduleRelease(ctx, release, actorId);
  await tellReleaseScheduler(ctx, release, actorId, change);
  return true;
}

/**
 * Lets go of an entry that's being deleted for good (lib/trash.ts purges): its pending scheduled
 * actions are cancelled, and it leaves every release that hasn't run, with a note on the
 * release. Finished schedules and releases keep it as history ("Deleted entry").
 */
export async function forgetPurgedEntry(
  ctx: MutationCtx,
  entry: Doc<"entries">,
  actorId: string,
): Promise<void> {
  const now = Date.now();
  const pending = await ctx.db
    .query("scheduledActions")
    .withIndex("by_entry_status", (q) => q.eq("entryId", entry._id).eq("status", "pending"))
    .collect();
  for (const schedule of pending) {
    if (schedule.jobId) await ctx.scheduler.cancel(schedule.jobId);
    await ctx.db.patch(schedule._id, {
      status: "cancelled",
      finishedAt: now,
      error: { code: "NOT_FOUND", message: "The entry was deleted for good" },
    });
  }
  const items = await ctx.db
    .query("releaseItems")
    .withIndex("by_entry", (q) => q.eq("entryId", entry._id))
    .collect();
  for (const item of items) {
    const release = await ctx.db.get(item.releaseId);
    if (!release || release.status === "done" || release.status === "running") continue;
    await ctx.db.delete(item._id);
    await releaseChanging(ctx, release, actorId, () => "an entry in it was deleted for good");
    await ctx.db.patch(release._id, {
      updatedAt: now,
      notes: [
        ...(release.notes ?? []),
        { at: now, message: "An entry was deleted for good and left the release" },
      ],
    });
    await audit(ctx, {
      projectId: release.projectId,
      environmentId: release.environmentId,
      actorId,
      action: "release.item.remove",
      targetType: "release",
      targetId: release._id,
      details: { name: release.name, entryId: entry._id, reason: "entry deleted for good" },
    });
  }
}
