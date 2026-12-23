import {
  type ApiData,
  createBrandLinter,
  type FieldDef,
  isComponentValue,
  lintEntry,
  matchesFilter,
  type SchemaSnapshot,
  TERM_WITHIN_PREFIX,
  validateEntryData,
} from "@zelto/core";
import { generateText, jsonSchema, Output } from "ai";
import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  internalAction,
  internalMutation,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { permissionsOf, requirePermission } from "./lib/access";
import { agentFields, PRESETS } from "./lib/agentPresets";
import {
  isApprovable,
  MAX_RUN_ENTRIES,
  rescheduleAgent,
  scheduledEntries,
  startAgentRun,
  suggestionAccess,
} from "./lib/agentRuns";
import {
  type AgentRunStatus,
  agentPresetV,
  agentRunStatusV,
  agentTriggerV,
  severityV,
  suggestionItemV,
  suggestionKindV,
  tokenUsageV,
} from "./lib/agentsSchema";
import {
  type AgentContext,
  type AgentEntry,
  type Ask,
  type LinkResult,
  runAgentOnEntry,
  type SuggestionDraft,
} from "./lib/agentWork";
import { aiModel, meteredModel, modelFor } from "./lib/ai";
import { audit } from "./lib/audit";
import { brandInstructionsFor, loadBrandKit } from "./lib/brandKit";
import { actorGuard, assertFieldsVisible, withoutHiddenFields } from "./lib/contentRules";
import { describeEntry, localeChain } from "./lib/entryView";
import { DRAFT } from "./lib/entryWrites";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { EMPTY_GLOSSARY } from "./lib/glossary";
import { locateInner, withInnerValues } from "./lib/itemPaths";
import { logEvent } from "./lib/log";
import { actorPermissions } from "./lib/publishing";
import { getModelByApiId, loadSnapshot } from "./lib/snapshot";
import { fieldTermChoices, getTerm, subtreeTerms } from "./lib/taxonomies";
import { usernamesOf } from "./lib/users";

/**
 * Content agent runs (AI-03, docs/AGENTS.md): starting them by hand, running them in batches of
 * scheduled actions, their schedule, and listing them. A batch reads the next entries
 * (`claimBatch`), lets the agent work on each outside a transaction (`processBatch`), and stores
 * the suggestions with their brand kit warnings and validation problems (`recordBatch`). Nothing
 * here writes content.
 */

/** Runs where a filtered view is resolved scan at most this many entries of the model. */
const VIEW_SCAN = 1000;
const MAX_ERRORS_KEPT = 100;
const MAX_BRAND_WARNINGS = 10;

const targetV = v.union(
  v.object({ kind: v.literal("entries"), entryIds: v.array(v.id("entries")) }),
  v.object({ kind: v.literal("model"), modelApiId: v.string() }),
  v.object({ kind: v.literal("view"), viewId: v.id("contentViews") }),
);

async function loadAgent(
  ctx: MutationCtx,
  environment: Doc<"environments">,
  preset: Doc<"contentAgents">["preset"],
) {
  const agent = await ctx.db
    .query("contentAgents")
    .withIndex("by_env_preset", (q) => q.eq("environmentId", environment._id).eq("preset", preset))
    .unique();
  if (!agent) {
    fail("NOT_FOUND", `${PRESETS[preset].name} isn't set up: turn it on in Settings → AI agents`);
  }
  return agent;
}

/**
 * Runs an agent on entries: some entries, every entry of a model, or a saved view's entries (at
 * most 500). Needs content:update, since its suggestions are for drafts the caller may edit.
 */
export const start = mutation({
  args: { environmentId: v.id("environments"), preset: agentPresetV, target: targetV },
  returns: v.id("agentRuns"),
  handler: async (ctx, args) => {
    const environment = await ctx.db.get(args.environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    const { userId } = await requirePermission(ctx, environment.projectId, "content:update");
    const agent = await loadAgent(ctx, environment, args.preset);
    const snapshot = await loadSnapshot(ctx, environment._id);
    // Content permissions: agents only read what the person may read (lib/contentRules.ts).
    const guard = await actorGuard(ctx, environment, userId, snapshot);
    const { target } = args;
    let entries: Doc<"entries">[] = [];
    let scope: string;
    if (target.kind === "entries") {
      if (target.entryIds.length > MAX_RUN_ENTRIES) {
        fail(
          "VALIDATION_FAILED",
          `An agent run takes at most ${MAX_RUN_ENTRIES} entries; you picked ${target.entryIds.length}`,
          { limit: MAX_RUN_ENTRIES },
        );
      }
      for (const entryId of target.entryIds) {
        const entry = await ctx.db.get(entryId);
        if (entry) entries.push(entry);
      }
      scope = `${target.entryIds.length} ${target.entryIds.length === 1 ? "entry" : "entries"}`;
    } else {
      const view = target.kind === "view" ? await ctx.db.get(target.viewId) : null;
      if (target.kind === "view") {
        if (!view || view.environmentId !== environment._id) fail("NOT_FOUND", "View not found");
        if (!view.shared && view.ownerId !== userId) fail("NOT_FOUND", "View not found");
      }
      const model = view
        ? snapshot.models.find((candidate) => candidate.id === view.modelId)
        : getModelByApiId(snapshot, target.kind === "model" ? target.modelApiId : "");
      if (!model) fail("NOT_FOUND", "The view's model no longer exists");
      const limit = view ? VIEW_SCAN : MAX_RUN_ENTRIES;
      const rows = (
        await ctx.db
          .query("entries")
          .withIndex("by_env_model", (q) =>
            q.eq("environmentId", environment._id).eq("modelId", model.id),
          )
          .order("desc")
          .take(limit + 1)
      ).filter((row) => row.deletedAt === undefined);
      if (rows.length > limit) {
        fail(
          "VALIDATION_FAILED",
          view
            ? `${model.displayName} has more than ${VIEW_SCAN} entries, too many to filter for a run: select entries instead`
            : `${model.displayName} has more than ${MAX_RUN_ENTRIES} entries: run the agent on a view or a selection`,
          { limit: MAX_RUN_ENTRIES },
        );
      }
      entries = rows;
      scope = view ? `View “${view.name}”` : `All ${model.displayName} entries`;
      if (view) {
        assertFieldsVisible(
          guard,
          model,
          view.config.filters.map((filter) => filter.field),
        );
        // Taxonomy filters on `@<termId>`: the term and every term below it.
        const within = new Map<string, Set<string>>();
        for (const filter of view.config.filters) {
          const value = filter.value;
          if (typeof value !== "string" || !value.startsWith(TERM_WITHIN_PREFIX)) continue;
          const term = await getTerm(ctx, environment._id, value.slice(TERM_WITHIN_PREFIX.length));
          const subtree = term ? await subtreeTerms(ctx, term) : [];
          within.set(value, new Set(subtree.map((row) => row.termId)));
        }
        const chain = localeChain(environment, environment.defaultLocale);
        const matching: Doc<"entries">[] = [];
        for (const entry of rows) {
          const read = await describeEntry(ctx, { entry, snapshot, stage: DRAFT, chain, guard });
          if (read && view.config.filters.every((f) => matchesFilter(model, read, f, within))) {
            matching.push(entry);
          }
        }
        entries = matching;
      }
    }
    if (guard.limitsRead) {
      const chain = localeChain(environment, environment.defaultLocale);
      const readable: Doc<"entries">[] = [];
      for (const entry of entries) {
        const read = await describeEntry(ctx, { entry, snapshot, stage: DRAFT, chain, guard });
        if (read) readable.push(entry);
      }
      entries = readable;
    }
    if (entries.length === 0) fail("VALIDATION_FAILED", "There are no entries to run the agent on");
    return await startAgentRun(ctx, {
      agent,
      environment,
      entryIds: entries.map((entry) => entry._id),
      trigger: "manual",
      startedBy: userId,
      scope,
    });
  },
});

/** Stops a run; suggestions it already made stay for review. */
export const cancel = mutation({
  args: { runId: v.id("agentRuns") },
  returns: v.null(),
  handler: async (ctx, args) => {
    const run = await ctx.db.get(args.runId);
    if (!run) fail("NOT_FOUND", "Run not found");
    const { userId } = await requirePermission(ctx, run.projectId, "content:update");
    if (run.status !== "queued" && run.status !== "running") {
      fail("CONFLICT", "The run has already finished");
    }
    if (run.jobId) {
      const job = await ctx.db.system.get(run.jobId);
      if (job?.state.kind === "pending") await ctx.scheduler.cancel(run.jobId);
    }
    await ctx.db.patch(run._id, { status: "cancelled", finishedAt: Date.now() });
    await audit(ctx, {
      projectId: run.projectId,
      environmentId: run.environmentId,
      actorId: userId,
      action: "agent.cancel",
      targetType: "agentRun",
      targetId: run._id,
      details: { agent: PRESETS[run.preset].name },
    });
    return null;
  },
});

/** How many suggestions one call deletes; the rest go in follow-up calls. */
const DELETE_BATCH = 400;

/** Deletes a finished run and its suggestions (decided ones too; the audit log keeps the decisions). */
export const remove = mutation({
  args: { runId: v.id("agentRuns") },
  returns: v.null(),
  handler: async (ctx, args) => {
    const run = await ctx.db.get(args.runId);
    if (!run) fail("NOT_FOUND", "Run not found");
    const { userId } = await requirePermission(ctx, run.projectId, "content:update");
    if (run.status === "queued" || run.status === "running") {
      fail("CONFLICT", "Cancel the run before deleting it");
    }
    await ctx.db.delete(run._id);
    await ctx.runMutation(internal.agentRuns.purgeSuggestions, { runId: run._id });
    await audit(ctx, {
      projectId: run.projectId,
      environmentId: run.environmentId,
      actorId: userId,
      action: "agent.deleteRun",
      targetType: "agentRun",
      targetId: run._id,
      details: { agent: PRESETS[run.preset].name, scope: run.scope },
    });
    return null;
  },
});

/** Deletes a deleted run's suggestions, a batch at a time. */
export const purgeSuggestions = internalMutation({
  args: { runId: v.id("agentRuns") },
  returns: v.null(),
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("agentSuggestions")
      .withIndex("by_run", (q) => q.eq("runId", args.runId))
      .take(DELETE_BATCH);
    for (const row of rows) await ctx.db.delete(row._id);
    if (rows.length === DELETE_BATCH) {
      await ctx.scheduler.runAfter(0, internal.agentRuns.purgeSuggestions, args);
    }
    return null;
  },
});

const runV = v.object({
  _id: v.id("agentRuns"),
  _creationTime: v.number(),
  preset: agentPresetV,
  agentName: v.string(),
  trigger: agentTriggerV,
  startedBy: v.string(),
  startedByName: v.union(v.string(), v.null()),
  scope: v.string(),
  status: agentRunStatusV,
  total: v.number(),
  processed: v.number(),
  suggestions: v.number(),
  findings: v.number(),
  /**
   * Suggestions and findings still waiting for a decision, of what the caller can read: at most
   * 1000 counted, and 300 over all the runs returned for a role limited to some content.
   */
  pending: v.number(),
  /** Of those, how many "Approve all" would approve: valid, not held back, the caller's to write. */
  approvable: v.number(),
  usage: tokenUsageV,
  errors: v.array(v.object({ entryId: v.optional(v.id("entries")), message: v.string() })),
  /** How many more errors there were, about entries the caller can't read. */
  hiddenErrors: v.number(),
  error: v.optional(v.string()),
  finishedAt: v.optional(v.number()),
});

/** How many waiting suggestions are counted per run, and in all for a role limited to some content. */
const COUNTED = 1000;
const COUNTED_LIMITED = 300;

/**
 * What a run says about single entries, for `userId`: its waiting suggestions as they may read and
 * approve them, and its errors, those about entries they can't read only as a number.
 */
async function runReader(ctx: QueryCtx, environment: Doc<"environments">, userId: string) {
  const access = await suggestionAccess(ctx, environment, userId);
  // Judging a limited role's access reads each suggestion's and error's entry.
  let left = access.limited ? COUNTED_LIMITED : Number.POSITIVE_INFINITY;
  return async (run: Doc<"agentRuns">) => {
    const rows =
      left > 0
        ? await ctx.db
            .query("agentSuggestions")
            .withIndex("by_run_status", (q) => q.eq("runId", run._id).eq("status", "pending"))
            .take(Math.min(COUNTED, left))
        : [];
    left -= rows.length;
    let pending = 0;
    let approvable = 0;
    for (const row of rows) {
      if (!(await access.reads(row))) continue;
      pending += 1;
      if (isApprovable(row) && (await access.writes(row))) approvable += 1;
    }
    const errors: typeof run.errors = [];
    for (const error of run.errors) {
      if (error.entryId !== undefined) {
        if (left <= 0) continue;
        left -= 1;
        if (!(await access.readsEntry(error.entryId))) continue;
      }
      errors.push(error);
    }
    return { pending, approvable, errors, hiddenErrors: run.errors.length - errors.length };
  };
}

/** The environment's recent runs, newest first. */
export const list = query({
  args: { environmentId: v.id("environments") },
  returns: v.array(runV),
  handler: async (ctx, args) => {
    const environment = await ctx.db.get(args.environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    const runs = await ctx.db
      .query("agentRuns")
      .withIndex("by_env", (q) => q.eq("environmentId", environment._id))
      .order("desc")
      .take(50);
    const names = await usernamesOf(
      ctx,
      runs.map((run) => run.startedBy),
    );
    const asSeen = await runReader(ctx, environment, userId);
    const views: (typeof runV.type)[] = [];
    for (const run of runs) {
      views.push({
        _id: run._id,
        _creationTime: run._creationTime,
        preset: run.preset,
        agentName: PRESETS[run.preset].name,
        trigger: run.trigger,
        startedBy: run.startedBy,
        startedByName: names.get(run.startedBy) ?? null,
        scope: run.scope,
        status: run.status,
        total: run.entryIds.length,
        processed: run.processed,
        suggestions: run.suggestions,
        findings: run.findings,
        ...(await asSeen(run)),
        usage: run.usage,
        ...(run.error ? { error: run.error } : {}),
        ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
      });
    }
    return views;
  },
});

/** One run, as `list` returns it, or null when it's gone. */
export const get = query({
  args: { runId: v.id("agentRuns") },
  returns: v.union(runV, v.null()),
  handler: async (ctx, args) => {
    const run = await ctx.db.get(args.runId);
    if (!run) return null;
    const { userId } = await requirePermission(ctx, run.projectId, "content:read");
    const environment = await ctx.db.get(run.environmentId);
    if (!environment) return null;
    const asSeen = await runReader(ctx, environment, userId);
    const names = await usernamesOf(ctx, [run.startedBy]);
    return {
      _id: run._id,
      _creationTime: run._creationTime,
      preset: run.preset,
      agentName: PRESETS[run.preset].name,
      trigger: run.trigger,
      startedBy: run.startedBy,
      startedByName: names.get(run.startedBy) ?? null,
      scope: run.scope,
      status: run.status,
      total: run.entryIds.length,
      processed: run.processed,
      suggestions: run.suggestions,
      findings: run.findings,
      ...(await asSeen(run)),
      usage: run.usage,
      ...(run.error ? { error: run.error } : {}),
      ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
    };
  },
});

// ---------------------------------------------------------------------------------------------
// Processing

/** What a batch works on; spelled out, since this file's action reads it. */
interface Batch {
  projectId: Id<"projects">;
  environmentId: Id<"environments">;
  startedBy: string;
  context: Omit<AgentContext, "now">;
  entries: (AgentEntry & { id: Id<"entries"> })[];
  /** Where the batch starts in the run's entries, and its entry ids (skipped ones included). */
  start: number;
  slice: Id<"entries">[];
}

/** The asset ids a value holds, inside components too. */
function assetIdsIn(
  snapshot: SchemaSnapshot,
  field: FieldDef,
  value: unknown,
  depth = 0,
): string[] {
  const items = field.list && Array.isArray(value) ? value : [value];
  if (field.type === "asset")
    return items.filter((item): item is string => typeof item === "string");
  if (field.type !== "component" || depth > 3) return [];
  return items.flatMap((item) => {
    if (!isComponentValue(item)) return [];
    const component = snapshot.models.find((model) => model.apiId === item.component);
    return (component?.fields ?? []).flatMap((nested) =>
      assetIdsIn(snapshot, nested, item.data[nested.apiId], depth + 1),
    );
  });
}

/**
 * Marks the run running and loads its next batch: the entries (their drafts per locale), the
 * agent's settings and what it needs besides (brand kit, glossary, terms, assets). The agent
 * reads as whoever started the run, with the access they have now: entries, locales and fields
 * they can't read are left out, and a run whose starter can't edit any more stops. Null when the
 * run was cancelled, stopped or is gone.
 */
export const claimBatch = internalMutation({
  args: { runId: v.id("agentRuns") },
  handler: async (ctx, args): Promise<Batch | null> => {
    const run = await ctx.db.get(args.runId);
    if (!run || (run.status !== "queued" && run.status !== "running")) return null;
    const agent = await ctx.db.get(run.agentId);
    const environment = await ctx.db.get(run.environmentId);
    if (!agent || !environment) {
      await ctx.db.patch(run._id, {
        status: "failed",
        error: "The agent or its environment was deleted",
        finishedAt: Date.now(),
      });
      return null;
    }
    const permissions = await actorPermissions(ctx, environment, run.startedBy);
    if (!permissions?.includes("content:update")) {
      await ctx.db.patch(run._id, {
        status: "failed",
        error: "Whoever started this run can't edit content here any more",
        finishedAt: Date.now(),
      });
      return null;
    }
    if (run.status === "queued") await ctx.db.patch(run._id, { status: "running" });
    const full = await loadSnapshot(ctx, environment._id);
    const guard = await actorGuard(ctx, environment, run.startedBy, full);
    // What the agent works with; entries are read by the full schema, which rules may test.
    const snapshot = withoutHiddenFields(guard, full);
    const slice = run.entryIds.slice(run.processed, run.processed + PRESETS[run.preset].batchSize);
    const wanted = new Set([environment.defaultLocale, ...agent.targetLocales]);
    const entries: Batch["entries"] = [];
    for (const entryId of slice) {
      const entry = await ctx.db.get(entryId);
      if (!entry || entry.deletedAt !== undefined) continue;
      const read = (locale: string) =>
        describeEntry(ctx, { entry, snapshot: full, stage: DRAFT, chain: [locale], guard });
      const first = await read(environment.defaultLocale);
      if (!first) continue;
      const data: Record<string, ApiData> = { [environment.defaultLocale]: first.data };
      const unreadable: string[] = [];
      for (const { code } of environment.locales) {
        const needed = wanted.has(code) || first.localizations.includes(code);
        if (!needed || data[code]) continue;
        const view = await read(code);
        if (view) data[code] = view.data;
        else unreadable.push(code);
      }
      const { _id: id, modelId, updatedAt } = entry;
      entries.push({ id, modelId, updatedAt, data, unreadable });
    }

    const terms: AgentContext["terms"] = {};
    const assets: AgentContext["assets"] = {};
    const models = snapshot.models.filter((model) =>
      entries.some((entry) => entry.modelId === model.id),
    );
    if (run.preset === "tagger") {
      for (const model of models) {
        for (const field of agentFields("tagger", agent, model, snapshot)) {
          if (field.type !== "taxonomy" || terms[field.id]) continue;
          terms[field.id] = await fieldTermChoices(
            ctx,
            environment._id,
            field,
            environment.defaultLocale,
          );
        }
      }
    }
    if (run.preset === "contentHealth") {
      for (const entry of entries) {
        const model = models.find((candidate) => candidate.id === entry.modelId);
        for (const data of Object.values(entry.data)) {
          for (const field of model?.fields ?? []) {
            for (const id of assetIdsIn(snapshot, field, data[field.apiId])) {
              const assetId = ctx.db.normalizeId("assets", id);
              if (!assetId || assets[id]) continue;
              const asset = await ctx.db.get(assetId);
              if (asset)
                assets[id] = { fileName: asset.fileName, kind: asset.kind, alt: asset.alt };
            }
          }
        }
      }
    }
    const glossary = await ctx.db
      .query("glossaries")
      .withIndex("by_environment", (q) => q.eq("environmentId", environment._id))
      .unique();
    const brand: Record<string, string> = {};
    for (const locale of environment.locales) {
      brand[locale.code] = await brandInstructionsFor(ctx, environment, locale.code);
    }
    return {
      projectId: run.projectId,
      environmentId: run.environmentId,
      startedBy: run.startedBy,
      context: {
        preset: run.preset,
        settings: {
          enabled: agent.enabled,
          modelIds: agent.modelIds,
          fields: agent.fields,
          ...(agent.instructions ? { instructions: agent.instructions } : {}),
          targetLocales: agent.targetLocales,
          onlyEmpty: agent.onlyEmpty,
          collectInRelease: agent.collectInRelease,
          ...(agent.staleAfterDays !== undefined ? { staleAfterDays: agent.staleAfterDays } : {}),
          ...(agent.readability !== undefined ? { readability: agent.readability } : {}),
        },
        defaultLocale: environment.defaultLocale,
        locales: environment.locales.map((locale) => ({
          code: locale.code,
          displayName: locale.displayName,
        })),
        snapshot,
        brand,
        brandKit: await loadBrandKit(ctx, environment._id),
        glossary: glossary
          ? { terms: glossary.terms, doNotTranslate: glossary.doNotTranslate }
          : EMPTY_GLOSSARY,
        terms,
        assets,
      },
      entries,
      start: run.processed,
      slice,
    };
  },
});

/** The code and message of an error a function threw (ConvexError data), or its message. */
function errorInfo(error: unknown): {
  code: string | null;
  message: string;
  retryAfterMs?: number;
} {
  const data: unknown = error instanceof ConvexError ? error.data : undefined;
  if (typeof data === "object" && data !== null && "message" in data) {
    const code = "code" in data && typeof data.code === "string" ? data.code : null;
    const details = "details" in data ? data.details : undefined;
    const retryAfterMs =
      typeof details === "object" &&
      details !== null &&
      "retryAfterMs" in details &&
      typeof details.retryAfterMs === "number"
        ? details.retryAfterMs
        : undefined;
    return {
      code,
      message: String(data.message),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }
  return { code: null, message: error instanceof Error ? error.message : String(error) };
}

/** One batch of a run: the agent works on each entry, then the results are recorded. */
export const processBatch = internalAction({
  args: { runId: v.id("agentRuns") },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const batch: Batch | null = await ctx.runMutation(internal.agentRuns.claimBatch, args);
    if (!batch) return null;
    const usage = { calls: 0, inputTokens: 0, outputTokens: 0 };
    const ask: Ask = async <T>(request: {
      instructions: string;
      prompt: string;
      schema: Record<string, unknown>;
    }) => {
      const result = await meteredModel(
        ctx,
        {
          projectId: batch.projectId,
          environmentId: batch.environmentId,
          userId: batch.startedBy,
          feature: `agent:${batch.context.preset}`,
        },
        async () =>
          generateText({
            model: aiModel(await modelFor(ctx, batch.projectId, "assist")),
            output: Output.object({ schema: jsonSchema<T>(request.schema) }),
            maxOutputTokens: 8000,
            instructions: request.instructions,
            prompt: request.prompt,
          }),
      );
      usage.calls += 1;
      usage.inputTokens += result.usage.inputTokens ?? 0;
      usage.outputTokens += result.usage.outputTokens ?? 0;
      return result.output;
    };
    const context: AgentContext = { ...batch.context, now: Date.now() };
    const links = new Map<string, Promise<LinkResult>>();
    const results: { entryId: Id<"entries">; drafts: SuggestionDraft[] }[] = [];
    const errors: { entryId: Id<"entries">; message: string }[] = [];
    let stop: string | undefined;
    let retryAfterMs: number | undefined;
    // Where the run stands after this batch: past its last entry, or at the entry it stopped on.
    let processed = batch.start + batch.slice.length;
    for (const entry of batch.entries) {
      const entryId = entry.id;
      try {
        results.push({ entryId, drafts: await runAgentOnEntry(context, ask, entry, links, ctx) });
      } catch (error) {
        const info = errorInfo(error);
        if (
          info.code === "RATE_LIMITED" ||
          info.code === "BUDGET_EXCEEDED" ||
          info.code === "CONFLICT"
        ) {
          processed = batch.start + batch.slice.indexOf(entryId);
          // Rate limited: picks up from this entry once the person's limit allows. Out of
          // budget, no AI key or the provider refuses: every other entry would fail too.
          if (info.code === "RATE_LIMITED") retryAfterMs = info.retryAfterMs ?? 60_000;
          else stop = info.message;
          break;
        }
        errors.push({ entryId, message: info.message });
      }
    }
    await ctx.runMutation(internal.agentRuns.recordBatch, {
      runId: args.runId,
      processed,
      results,
      errors,
      usage,
      ...(stop !== undefined ? { stop } : {}),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    });
    return null;
  },
});

const draftV = v.object({
  locale: v.string(),
  fieldId: v.optional(v.string()),
  item: v.optional(suggestionItemV),
  kind: suggestionKindV,
  severity: severityV,
  title: v.string(),
  reasoning: v.string(),
  before: v.optional(v.any()),
  after: v.optional(v.any()),
});

/**
 * Stores a batch's suggestions, each with the brand kit's warnings and the validation problems
 * that would stop it from being saved (AI-05), and moves the run on: the next batch, a pause
 * for the rate limit, or the end.
 */
export const recordBatch = internalMutation({
  args: {
    runId: v.id("agentRuns"),
    processed: v.number(),
    results: v.array(v.object({ entryId: v.id("entries"), drafts: v.array(draftV) })),
    errors: v.array(v.object({ entryId: v.id("entries"), message: v.string() })),
    usage: tokenUsageV,
    stop: v.optional(v.string()),
    retryAfterMs: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const run = await ctx.db.get(args.runId);
    if (run?.status !== "running") return null;
    const snapshot = await loadSnapshot(ctx, run.environmentId);
    const kit = await loadBrandKit(ctx, run.environmentId);
    let suggestions = 0;
    let findings = 0;
    for (const { entryId, drafts } of args.results) {
      const entry = await ctx.db.get(entryId);
      const model = snapshot.models.find((candidate) => candidate.id === entry?.modelId);
      if (!entry || !model) continue;
      const pending = await ctx.db
        .query("agentSuggestions")
        .withIndex("by_entry_status", (q) => q.eq("entryId", entryId).eq("status", "pending"))
        .collect();
      const drafted = new Map<string, ApiData>();
      for (const draft of drafts) {
        const field = model.fields.find((candidate) => candidate.id === draft.fieldId);
        let problems: { path: string; code: string; message: string }[] = [];
        let brandWarnings: string[] = [];
        if (field && draft.after !== undefined) {
          let current = drafted.get(draft.locale);
          if (!current) {
            const view = await describeEntry(ctx, {
              entry,
              snapshot,
              stage: DRAFT,
              chain: [draft.locale],
              guard: null,
            });
            current = view?.data ?? {};
            drafted.set(draft.locale, current);
          }
          // A value inside an item: checked where it goes, in the item's field (lib/itemPaths.ts).
          const inside = draft.item && locateInner(model, snapshot, current, "api", draft.item);
          const value = inside
            ? withInnerValues(
                snapshot,
                "api",
                field,
                current[field.apiId],
                new Map([[inside.item.id, { [inside.inner.id]: draft.after }]]),
              )
            : draft.after;
          const at = inside ? inside.positionPath : field.apiId;
          const result = validateEntryData(
            model,
            snapshot,
            { ...current, [field.apiId]: value },
            { mode: "draft" },
          );
          problems = result.ok
            ? []
            : result.errors.filter(
                (error) =>
                  error.path === at ||
                  error.path.startsWith(`${at}.`) ||
                  error.path.startsWith(`${at}[`),
              );
          brandWarnings = (
            inside
              ? lintEntry(
                  inside.item.component,
                  snapshot,
                  { [inside.inner.apiId]: draft.after },
                  createBrandLinter(kit, draft.locale),
                )
              : lintEntry(
                  model,
                  snapshot,
                  { [field.apiId]: draft.after },
                  createBrandLinter(kit, draft.locale),
                )
          )
            .slice(0, MAX_BRAND_WARNINGS)
            .map((issue) => `“${issue.text}”: ${issue.message}`);
        }
        // A newer run's suggestion for the same thing replaces an older one still waiting.
        for (const older of pending) {
          if (
            older.runId !== run._id &&
            older.agentId === run.agentId &&
            older.locale === draft.locale &&
            older.fieldId === draft.fieldId &&
            older.item?.id === draft.item?.id &&
            older.item?.fieldId === draft.item?.fieldId &&
            older.title === draft.title
          ) {
            await ctx.db.patch(older._id, { status: "superseded" });
          }
        }
        await ctx.db.insert("agentSuggestions", {
          projectId: run.projectId,
          environmentId: run.environmentId,
          runId: run._id,
          agentId: run.agentId,
          preset: run.preset,
          entryId,
          modelId: model.id,
          ...draft,
          brandWarnings,
          problems,
          status: "pending",
        });
        if (draft.kind === "change") suggestions += 1;
        else findings += 1;
      }
    }
    const done = args.processed >= run.entryIds.length;
    const finished = args.stop !== undefined || (done && args.retryAfterMs === undefined);
    const patch: Partial<Doc<"agentRuns">> = {
      processed: Math.min(args.processed, run.entryIds.length),
      suggestions: run.suggestions + suggestions,
      findings: run.findings + findings,
      usage: {
        calls: run.usage.calls + args.usage.calls,
        inputTokens: run.usage.inputTokens + args.usage.inputTokens,
        outputTokens: run.usage.outputTokens + args.usage.outputTokens,
      },
      errors: [...run.errors, ...args.errors].slice(0, MAX_ERRORS_KEPT),
    };
    if (finished) {
      const status: AgentRunStatus = args.stop !== undefined ? "failed" : "done";
      await ctx.db.patch(run._id, {
        ...patch,
        status,
        ...(args.stop !== undefined ? { error: args.stop } : {}),
        finishedAt: Date.now(),
      });
      // One structured line per finished run, for log streams (docs/OBSERVABILITY.md).
      logEvent(status === "failed" ? "error" : "info", "agent.run", {
        run: run._id,
        preset: run.preset,
        environment: run.environmentId,
        outcome: status,
        processed: patch.processed,
        suggestions: patch.suggestions,
        entryErrors: patch.errors?.length,
        error: args.stop,
      });
      return null;
    }
    const jobId = await ctx.scheduler.runAfter(
      args.retryAfterMs ?? 0,
      internal.agentRuns.processBatch,
      { runId: run._id },
    );
    await ctx.db.patch(run._id, { ...patch, jobId });
    return null;
  },
});

/**
 * An agent's scheduled run: the newest entries of the models it works on, as the person who set
 * the schedule (while they may still edit content), then the next one is planned.
 */
export const scheduledRun = internalMutation({
  args: { agentId: v.id("contentAgents") },
  returns: v.null(),
  handler: async (ctx, args) => {
    const agent = await ctx.db.get(args.agentId);
    if (!agent?.enabled || !agent.schedule) return null;
    const environment = await ctx.db.get(agent.environmentId);
    if (!environment) return null;
    const permissions = await permissionsOf(ctx, agent.projectId, agent.updatedBy);
    if (permissions?.includes("content:update")) {
      const { entryIds, scope } = await scheduledEntries(ctx, agent);
      if (entryIds.length > 0) {
        try {
          await startAgentRun(ctx, {
            agent,
            environment,
            entryIds,
            trigger: "schedule",
            startedBy: agent.updatedBy,
            scope,
          });
        } catch {
          // Nothing to do here (no fields, no AI key): checked before anything is written.
        }
      }
    }
    await rescheduleAgent(ctx, { ...agent, scheduleJobId: undefined });
    return null;
  },
});
