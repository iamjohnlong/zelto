import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import { requirePermission } from "./lib/access";
import { suggestionAccess } from "./lib/agentRuns";
import { actorGuard, allowedLocales, contentGuard } from "./lib/contentRules";
import { NEUTRAL_LOCALE } from "./lib/entryStore";
import { DRAFT } from "./lib/entryWrites";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { hasLocalizedContent, ownLocalizedValues } from "./lib/itemPaths";
import { entryReader, findRows } from "./lib/publishing";
import { loadSnapshot } from "./lib/snapshot";

/**
 * The project home's widgets beyond `dashboard.overview` (ED-13, docs/DASHBOARD.md):
 * translation status, content health, and which widgets each member hid. Both counts are
 * bounded reads, cheap enough for a live dashboard; their accuracy is documented with them.
 */

/** How many recently edited entries translation status looks at, over every model. */
export const TRANSLATION_SAMPLE = 100;
/** Counts stop here (as in convex/dashboard.ts); a count at the cap reads "N+". */
const COUNT_CAP = 500;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Content health's default for "stale", as the Content health agent's (lib/agentWork.ts). */
const DEFAULT_STALE_DAYS = 180;
/** Open findings counted for content health. */
const FINDINGS_CAP = 1000;
/** Rows content health looks at per check for a limited role: it reads each one's entry. */
const JUDGED_ROWS = 300;

async function loadEnvironment(ctx: QueryCtx, environmentId: Id<"environments">) {
  const environment = await ctx.db.get(environmentId);
  if (!environment) fail("NOT_FOUND", "Environment not found");
  return environment;
}

/**
 * Per locale other than the default: how many entries of the models with localized content
 * have content in it (translated), how many of those the default locale's draft was saved
 * after (outdated), and how many have none (missing), as the Details card's locale statuses
 * count them. `values` counts the default locale's localized values in those entries and how
 * many the locale has its own of: top-level localized fields, and the localized inner fields
 * of shared components per item (a localized component field counts as one value; see
 * lib/itemPaths.ts `ownLocalizedValues`). Looks at the `TRANSLATION_SAMPLE` most recently
 * edited drafts, shared across the models; `sampled < total` says the numbers are a sample.
 * Entries the caller can't read are skipped.
 */
export const translationStatus = query({
  args: { environmentId: v.id("environments") },
  returns: v.object({
    models: v.array(v.object({ apiId: v.string(), displayName: v.string() })),
    sampled: v.number(),
    /** Draft entries of those models, capped at 500. */
    total: v.number(),
    locales: v.array(
      v.object({
        code: v.string(),
        displayName: v.string(),
        translated: v.number(),
        outdated: v.number(),
        missing: v.number(),
        values: v.object({ source: v.number(), translated: v.number() }),
      }),
    ),
  }),
  handler: async (ctx, { environmentId }) => {
    const environment = await loadEnvironment(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    const snapshot = await loadSnapshot(ctx, environment._id);
    const models = snapshot.models.filter(
      (model) => model.kind !== "component" && hasLocalizedContent(model, snapshot),
    );
    const targets = environment.locales.filter(
      (locale) => locale.code !== environment.defaultLocale,
    );
    const empty = { models: [], sampled: 0, total: 0, locales: [] };
    if (models.length === 0 || targets.length === 0) return empty;
    const guard = await contentGuard(ctx, {
      environment,
      principal: { kind: "user", userId },
      snapshot,
    });
    const perModel = Math.ceil(TRANSLATION_SAMPLE / models.length);
    const drafts = (modelId: string) =>
      ctx.db
        .query("entryDocuments")
        .withIndex("by_list", (q) =>
          q
            .eq("environmentId", environment._id)
            .eq("modelId", modelId)
            .eq("stage", DRAFT)
            .eq("locale", NEUTRAL_LOCALE),
        );
    let total = 0;
    const sample: Doc<"entryDocuments">[] = [];
    for (const model of models) {
      // The total stops at the cap (as the overview's counts do); the sample takes the newest.
      total += (await drafts(model.id).take(COUNT_CAP)).length;
      sample.push(...(await drafts(model.id).order("desc").take(perModel)));
    }
    sample.sort((a, b) => b.updatedAt - a.updatedAt);
    const counts = new Map(
      targets.map((locale) => [
        locale.code,
        { translated: 0, outdated: 0, values: { source: 0, translated: 0 } },
      ]),
    );
    let sampled = 0;
    for (const neutral of sample.slice(0, TRANSLATION_SAMPLE)) {
      if (guard.limitsRead) {
        const entry = await ctx.db.get(neutral.entryId);
        const readable =
          entry && (await allowedLocales(ctx, guard, { entry, action: "read", stage: DRAFT }));
        if (!readable || readable.length === 0) continue;
      }
      sampled += 1;
      const docOf = (locale: string) =>
        ctx.db
          .query("entryDocuments")
          .withIndex("by_entry_stage_locale", (q) =>
            q.eq("entryId", neutral.entryId).eq("stage", DRAFT).eq("locale", locale),
          )
          .unique();
      const source = await docOf(environment.defaultLocale);
      const model = models.find((candidate) => candidate.id === neutral.modelId);
      const sourceValues =
        source && model
          ? ownLocalizedValues(model, snapshot, neutral.data, source.data)
          : new Set<string>();
      for (const locale of targets) {
        const doc = await docOf(locale.code);
        const count = counts.get(locale.code);
        if (!count) continue;
        count.values.source += sourceValues.size;
        if (!doc) continue;
        count.translated += 1;
        if (source && source.updatedAt > doc.updatedAt) count.outdated += 1;
        if (!model) continue;
        for (const key of ownLocalizedValues(model, snapshot, neutral.data, doc.data)) {
          if (sourceValues.has(key)) count.values.translated += 1;
        }
      }
    }
    return {
      models: models.map((model) => ({ apiId: model.apiId, displayName: model.displayName })),
      sampled,
      // Restricted readers get no total of entries they may not read.
      total: guard.limitsRead ? sampled : total,
      locales: targets.map((locale) => {
        const count = counts.get(locale.code) ?? {
          translated: 0,
          outdated: 0,
          values: { source: 0, translated: 0 },
        };
        return {
          code: locale.code,
          displayName: locale.displayName,
          translated: count.translated,
          outdated: count.outdated,
          missing: sampled - count.translated,
          values: count.values,
        };
      }),
    };
  },
});

/**
 * Content health at a glance: the open findings of the latest finished Content health agent
 * run (by severity, and the most common kinds), plus two checks that need no agent: drafts not
 * edited for the agent's stale limit (180 days unless configured, capped at 500) and open tasks
 * past due. What the caller can't read isn't counted.
 */
export const contentHealth = query({
  args: { environmentId: v.id("environments") },
  returns: v.object({
    run: v.union(
      v.object({
        id: v.id("agentRuns"),
        finishedAt: v.number(),
        processed: v.number(),
        open: v.number(),
        errors: v.number(),
        warnings: v.number(),
        info: v.number(),
        top: v.array(v.object({ title: v.string(), count: v.number() })),
      }),
      v.null(),
    ),
    agentEnabled: v.boolean(),
    stale: v.object({ count: v.number(), days: v.number() }),
    overdueTasks: v.number(),
  }),
  handler: async (ctx, { environmentId }) => {
    const environment = await loadEnvironment(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    const now = Date.now();
    const snapshot = await loadSnapshot(ctx, environment._id);
    const guard = await actorGuard(ctx, environment, userId, snapshot);
    const readsEntry = entryReader(ctx, guard);
    /** The first `take` of `rows` that `reads` allows. */
    const visible = async <T>(
      rows: AsyncIterable<T> & { take: (count: number) => Promise<T[]> },
      take: number,
      reads: (row: T) => Promise<boolean>,
    ): Promise<T[]> =>
      guard.restricted
        ? await findRows(ctx, rows, { take, scan: JUDGED_ROWS }, async (row) =>
            (await reads(row)) ? [row] : [],
          )
        : await rows.take(take);
    const agent = await ctx.db
      .query("contentAgents")
      .withIndex("by_env_preset", (q) =>
        q.eq("environmentId", environment._id).eq("preset", "contentHealth"),
      )
      .unique();
    let run: Doc<"agentRuns"> | null = null;
    if (agent) {
      const runs = await ctx.db
        .query("agentRuns")
        .withIndex("by_agent", (q) => q.eq("agentId", agent._id))
        .order("desc")
        .take(10);
      run = runs.find((candidate) => candidate.status === "done") ?? null;
    }
    let summary = null;
    if (run?.finishedAt !== undefined) {
      const runId = run._id;
      const pending = await visible(
        ctx.db
          .query("agentSuggestions")
          .withIndex("by_run_status", (q) => q.eq("runId", runId).eq("status", "pending")),
        FINDINGS_CAP,
        (await suggestionAccess(ctx, environment, userId)).reads,
      );
      const titles = new Map<string, number>();
      for (const row of pending) titles.set(row.title, (titles.get(row.title) ?? 0) + 1);
      summary = {
        id: run._id,
        finishedAt: run.finishedAt,
        processed: run.processed,
        open: pending.length,
        errors: pending.filter((row) => row.severity === "error").length,
        warnings: pending.filter((row) => row.severity === "warning").length,
        info: pending.filter((row) => row.severity === "info").length,
        top: [...titles]
          .map(([title, count]) => ({ title, count }))
          .sort((a, b) => b.count - a.count)
          .slice(0, 4),
      };
    }

    // As the Tasks page's Overdue view lists them.
    const overdue = await visible(
      ctx.db
        .query("tasks")
        .withIndex("by_env_status_due", (q) =>
          q
            .eq("environmentId", environment._id)
            .eq("status", "open")
            .gt("dueAt", 0)
            .lt("dueAt", now),
        ),
      COUNT_CAP,
      async ({ entryId, modelId, field }) => {
        if (modelId && field && guard.fields(modelId)[field] === "hidden") return false;
        return !entryId || (await readsEntry(entryId));
      },
    );
    const days = agent?.staleAfterDays ?? DEFAULT_STALE_DAYS;
    let stale = 0;
    for (const model of snapshot.models) {
      if (stale >= COUNT_CAP) break;
      if (model.kind === "component") continue;
      const drafts = ctx.db.query("entryDocuments").withIndex("by_list", (q) =>
        q
          .eq("environmentId", environment._id)
          .eq("modelId", model.id)
          .eq("stage", DRAFT)
          .eq("locale", NEUTRAL_LOCALE)
          .lt("updatedAt", now - days * DAY_MS),
      );
      const counted = await visible(drafts, COUNT_CAP - stale, (doc) => readsEntry(doc.entryId));
      stale += counted.length;
    }
    return {
      run: summary,
      agentEnabled: agent?.enabled ?? false,
      stale: { count: stale, days },
      overdueTasks: overdue.length,
    };
  },
});

/** The widgets the caller hid on this project's home. */
export const preferences = query({
  args: { projectId: v.id("projects") },
  returns: v.object({ hidden: v.array(v.string()) }),
  handler: async (ctx, { projectId }) => {
    const { userId } = await requirePermission(ctx, projectId, "content:read");
    const row = await ctx.db
      .query("dashboardPreferences")
      .withIndex("by_user_project", (q) => q.eq("userId", userId).eq("projectId", projectId))
      .unique();
    return { hidden: row?.hidden ?? [] };
  },
});

/** Hides or shows one widget on the caller's project home. */
export const setHidden = mutation({
  args: { projectId: v.id("projects"), widget: v.string(), hidden: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { projectId, widget, hidden }) => {
    const { userId } = await requirePermission(ctx, projectId, "content:read");
    if (!/^[a-zA-Z][\w-]{0,63}$/.test(widget)) fail("VALIDATION_FAILED", "Unknown widget");
    const row = await ctx.db
      .query("dashboardPreferences")
      .withIndex("by_user_project", (q) => q.eq("userId", userId).eq("projectId", projectId))
      .unique();
    const next = new Set(row?.hidden ?? []);
    if (hidden) next.add(widget);
    else next.delete(widget);
    if (row) await ctx.db.patch(row._id, { hidden: [...next] });
    else await ctx.db.insert("dashboardPreferences", { userId, projectId, hidden: [...next] });
    return null;
  },
});
