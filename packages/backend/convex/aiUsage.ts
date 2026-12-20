import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation } from "./_generated/server";
import { requirePermission } from "./lib/access";
import {
  assertWithinBudget,
  budgetOf,
  countTokens,
  defaultUserPerMinute,
  limitAiRequest,
  nextDayStart,
  nextMonthStart,
  totalRow,
  utcDay,
  utcMonth,
} from "./lib/aiBudgets";
import { audit } from "./lib/audit";
import { currentUserId } from "./lib/auth";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { aiOutcomeV } from "./lib/usageSchema";

/**
 * AI metering and budgets (AI-08, docs/USAGE.md). `lib/ai.ts` `meteredModel` calls `admit`
 * before each model call and `record` after it; Settings → AI reads and saves the budgets.
 */

/**
 * Lets an AI call through, or fails with BUDGET_EXCEEDED or RATE_LIMITED. Returns the person it
 * counts against: the one given, else the caller (actions pass their identity on).
 */
export const admit = internalMutation({
  args: { projectId: v.id("projects"), feature: v.string(), userId: v.optional(v.string()) },
  returns: v.object({ userId: v.union(v.string(), v.null()) }),
  handler: async (ctx, args) => {
    const userId = args.userId ?? (await currentUserId(ctx));
    const use = { projectId: args.projectId, feature: args.feature, ...(userId ? { userId } : {}) };
    await assertWithinBudget(ctx, use);
    await limitAiRequest(ctx, use);
    return { userId };
  },
});

/** Records one AI call (or one agent step): the raw event, the day's rollup and the totals. */
export const record = internalMutation({
  args: {
    projectId: v.id("projects"),
    environmentId: v.optional(v.id("environments")),
    userId: v.optional(v.string()),
    feature: v.string(),
    model: v.string(),
    inputTokens: v.number(),
    outputTokens: v.number(),
    durationMs: v.number(),
    outcome: aiOutcomeV,
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const now = Date.now();
    await ctx.db.insert("aiUsageEvents", args);
    const day = utcDay(now);
    const userId = args.userId ?? "";
    const daily = await ctx.db
      .query("aiUsageDaily")
      .withIndex("by_key", (q) =>
        q
          .eq("projectId", args.projectId)
          .eq("day", day)
          .eq("feature", args.feature)
          .eq("userId", userId)
          .eq("model", args.model),
      )
      .unique();
    const errors = args.outcome === "error" ? 1 : 0;
    if (daily) {
      await ctx.db.patch(daily._id, {
        calls: daily.calls + 1,
        errors: daily.errors + errors,
        inputTokens: daily.inputTokens + args.inputTokens,
        outputTokens: daily.outputTokens + args.outputTokens,
        durationMs: daily.durationMs + args.durationMs,
      });
    } else {
      await ctx.db.insert("aiUsageDaily", {
        projectId: args.projectId,
        day,
        feature: args.feature,
        userId,
        model: args.model,
        calls: 1,
        errors,
        inputTokens: args.inputTokens,
        outputTokens: args.outputTokens,
        durationMs: args.durationMs,
      });
    }
    await countTokens(
      ctx,
      {
        projectId: args.projectId,
        feature: args.feature,
        ...(args.userId ? { userId: args.userId } : {}),
      },
      args.inputTokens + args.outputTokens,
      now,
    );
    return null;
  },
});

const limitV = v.union(v.number(), v.null());

/**
 * Settings → AI: the budgets, this month's and the caller's usage against them, and the
 * deployment's embeddings provider.
 */
export const settings = query({
  args: { projectId: v.id("projects") },
  handler: async (ctx, { projectId }) => {
    const { userId } = await requirePermission(ctx, projectId, "settings:read");
    const now = Date.now();
    const budget = await budgetOf(ctx, projectId);
    const [month, today] = await Promise.all([
      totalRow(ctx, projectId, utcMonth(now), "project"),
      totalRow(ctx, projectId, utcDay(now), `user:${userId}`),
    ]);
    return {
      monthlyTokens: budget?.monthlyTokens ?? null,
      userDailyTokens: budget?.userDailyTokens ?? null,
      agentMonthlyTokens: budget?.agentMonthlyTokens ?? null,
      userPerMinute: budget?.userPerMinute ?? null,
      defaultUserPerMinute: defaultUserPerMinute(),
      usedThisMonth: month?.tokens ?? 0,
      usedTodayByYou: today?.tokens ?? 0,
      monthResetsAt: nextMonthStart(now),
      dayResetsAt: nextDayStart(now),
      // Models and their providers: convex/aiModels.ts `options`.
      embeddings: process.env.ZELTO_EMBEDDINGS_PROVIDER || null,
      retentionDays: retentionDays(),
    };
  },
});

/** Saves the project's AI budgets; null removes a limit. */
export const saveBudget = mutation({
  args: {
    projectId: v.id("projects"),
    monthlyTokens: limitV,
    userDailyTokens: limitV,
    agentMonthlyTokens: limitV,
    userPerMinute: limitV,
  },
  returns: v.null(),
  handler: async (ctx, { projectId, ...limits }) => {
    const { userId } = await requirePermission(ctx, projectId, "settings:write");
    for (const [name, value] of Object.entries(limits)) {
      if (value !== null && (!Number.isInteger(value) || value < 0)) {
        fail("VALIDATION_FAILED", "Limits are whole numbers of 0 or more", {
          errors: [{ path: name, code: "min", message: "Use a whole number of 0 or more" }],
        });
      }
    }
    const existing = await budgetOf(ctx, projectId);
    const value = {
      monthlyTokens: limits.monthlyTokens ?? undefined,
      userDailyTokens: limits.userDailyTokens ?? undefined,
      agentMonthlyTokens: limits.agentMonthlyTokens ?? undefined,
      userPerMinute: limits.userPerMinute ?? undefined,
      // A new monthly budget warns again at its own 80%.
      warnedMonth:
        existing?.monthlyTokens === (limits.monthlyTokens ?? undefined)
          ? existing?.warnedMonth
          : undefined,
      updatedBy: userId,
    };
    if (existing) await ctx.db.replace(existing._id, { projectId, ...value });
    else await ctx.db.insert("aiBudgets", { projectId, ...value });
    await audit(ctx, {
      projectId,
      actorId: userId,
      action: "aiBudget.update",
      targetType: "project",
      targetId: projectId,
      details: limits,
    });
    return null;
  },
});

/** How long raw AI usage events are kept: ZELTO_AI_USAGE_RETENTION_DAYS (default 90). */
function retentionDays(): number {
  const raw = process.env.ZELTO_AI_USAGE_RETENTION_DAYS;
  const value = raw === undefined || raw.trim() === "" ? Number.NaN : Number(raw);
  return Number.isInteger(value) && value > 0 ? value : 90;
}

/** Deletes raw AI usage events past the retention, a batch at a time (crons.ts). */
export const purgeEvents = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const cutoff = Date.now() - retentionDays() * 24 * 60 * 60 * 1000;
    const old = await ctx.db
      .query("aiUsageEvents")
      .withIndex("by_creation_time", (q) => q.lt("_creationTime", cutoff))
      .take(500);
    for (const row of old) await ctx.db.delete(row._id);
    if (old.length === 500) await ctx.scheduler.runAfter(0, internal.aiUsage.purgeEvents, {});
    return null;
  },
});
