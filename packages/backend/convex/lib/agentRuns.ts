import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { agentFields, PRESETS } from "./agentPresets";
import type { AgentSchedule } from "./agentsSchema";
import { audit } from "./audit";
import { actorGuard } from "./contentRules";
import { describeEntry, type EntryView } from "./entryView";
import { DRAFT } from "./entryWrites";
import { fail } from "./errors";
import { loadSnapshot } from "./snapshot";
import type { WorkflowStep } from "./workflowsSchema";

/**
 * Starting content agent runs (docs/AGENTS.md): by hand, on an agent's schedule, or when an
 * entry enters a workflow step that runs agents. A run reads up to 500 entries in batches
 * (convex/agentRuns.ts) and only ever produces suggestions; approving them writes through
 * lib/entryWrites.ts `updateDraft` as the approver (convex/agentSuggestions.ts).
 */

export const MAX_RUN_ENTRIES = 500;

/**
 * Whether a pending suggestion can be approved as it is: it has a valid value, and wasn't held
 * back before. Bulk approval takes these, as far as the caller may write them (`suggestionAccess`).
 */
export const isApprovable = (row: Doc<"agentSuggestions">) =>
  row.after !== undefined && row.problems.length === 0 && row.error === undefined;

/**
 * What `userId` may do with an environment's suggestions, by their role's content rules and field
 * access. A suggestion shows its entry's content, so it's there only for who can read that entry
 * and field, and approving it writes them. Drafts are read once per entry and locale.
 */
export async function suggestionAccess(
  ctx: QueryCtx | MutationCtx,
  environment: Doc<"environments">,
  userId: string,
) {
  const snapshot = await loadSnapshot(ctx, environment._id);
  const guard = await actorGuard(ctx, environment, userId, snapshot);
  const drafts = new Map<string, EntryView | null>();
  /** The entry's whole draft in a locale, for the rules to judge. */
  const storedDraft = async (entryId: Id<"entries">, locale: string) => {
    const key = `${entryId}|${locale}`;
    let view = drafts.get(key);
    if (view === undefined) {
      const entry = await ctx.db.get(entryId);
      view =
        entry &&
        (await describeEntry(ctx, {
          entry,
          snapshot,
          stage: DRAFT,
          chain: [locale],
          guard: null,
        }));
      drafts.set(key, view);
    }
    return view;
  };
  /** The draft in a suggestion's locale as the person may read it: null when they can't. */
  const draftOf = async (row: Doc<"agentSuggestions">) => {
    const view = await storedDraft(row.entryId, row.locale);
    return view && guard.view(view);
  };
  /** Whether they can read the entry an agent worked on; it reads the default locale first. */
  const readsEntry = async (entryId: Id<"entries">) => {
    if (!guard.limitsRead) return true;
    const view = await storedDraft(entryId, environment.defaultLocale);
    return view !== null && guard.view(view) !== null;
  };
  const fieldOf = (row: Doc<"agentSuggestions">) =>
    snapshot.models
      .find((model) => model.id === row.modelId)
      ?.fields.find((field) => field.id === row.fieldId);
  const levelOf = (row: Doc<"agentSuggestions">) => {
    const field = fieldOf(row);
    return field && guard.fields(row.modelId)[field.apiId];
  };
  const reads = async (row: Doc<"agentSuggestions">) =>
    levelOf(row) !== "hidden" && (!guard.limitsRead || (await draftOf(row)) !== null);
  const writes = async (row: Doc<"agentSuggestions">) => {
    if (!guard.restricted) return true;
    if (levelOf(row) !== undefined || !(await reads(row))) return false;
    const { modelId, locale } = row;
    const draft = await storedDraft(row.entryId, locale);
    return guard.allows("update", { modelId, locale, data: draft?.data });
  };
  return { snapshot, limited: guard.restricted, draftOf, reads, readsEntry, writes };
}

/** Starts a run of `agent` over `entryIds`; entries of models it has nothing to do in are skipped. */
export async function startAgentRun(
  ctx: MutationCtx,
  args: {
    agent: Doc<"contentAgents">;
    environment: Doc<"environments">;
    entryIds: Id<"entries">[];
    trigger: Doc<"agentRuns">["trigger"];
    startedBy: string;
    scope: string;
  },
): Promise<Id<"agentRuns">> {
  const { agent, environment } = args;
  const info = PRESETS[agent.preset];
  if (!agent.enabled) {
    fail("CONFLICT", `${info.name} is turned off: turn it on in Settings → AI agents`);
  }
  const ids = [...new Set(args.entryIds)];
  if (ids.length > MAX_RUN_ENTRIES) {
    fail(
      "VALIDATION_FAILED",
      `An agent run takes at most ${MAX_RUN_ENTRIES} entries; this one has ${ids.length}. Pick fewer entries or a narrower view.`,
      { limit: MAX_RUN_ENTRIES },
    );
  }
  if ((info.usesAi || agent.readability) && !process.env.ANTHROPIC_API_KEY) {
    fail(
      "CONFLICT",
      "AI isn't set up: set ANTHROPIC_API_KEY on the Convex deployment (npx convex env set ANTHROPIC_API_KEY …)",
    );
  }
  const snapshot = await loadSnapshot(ctx, environment._id);
  const entryIds: Id<"entries">[] = [];
  for (const entryId of ids) {
    const entry = await ctx.db.get(entryId);
    const model = snapshot.models.find((candidate) => candidate.id === entry?.modelId);
    if (!entry || entry.environmentId !== environment._id || entry.deletedAt !== undefined) {
      continue;
    }
    if (model && agentFields(agent.preset, agent, model, snapshot).length > 0) {
      entryIds.push(entryId);
    }
  }
  if (entryIds.length === 0) {
    fail(
      "VALIDATION_FAILED",
      `${info.name} has no fields to work on in these entries: choose its models and fields in Settings → AI agents`,
    );
  }
  const runId = await ctx.db.insert("agentRuns", {
    projectId: environment.projectId,
    environmentId: environment._id,
    agentId: agent._id,
    preset: agent.preset,
    trigger: args.trigger,
    startedBy: args.startedBy,
    scope: args.scope,
    status: "queued",
    entryIds,
    processed: 0,
    suggestions: 0,
    findings: 0,
    usage: { calls: 0, inputTokens: 0, outputTokens: 0 },
    errors: [],
  });
  const jobId = await ctx.scheduler.runAfter(0, internal.agentRuns.processBatch, { runId });
  await ctx.db.patch(runId, { jobId });
  await audit(ctx, {
    projectId: environment.projectId,
    environmentId: environment._id,
    actorId: args.startedBy,
    action: "agent.run",
    targetType: "agentRun",
    targetId: runId,
    details: { agent: info.name, trigger: args.trigger, entries: entryIds.length },
  });
  return runId;
}

/** The next time a schedule fires after `now` (UTC). */
export function nextScheduledRun(schedule: AgentSchedule, now: number): number {
  const next = new Date(now);
  next.setUTCSeconds(0, 0);
  next.setUTCHours(schedule.hour, schedule.minute);
  if (schedule.frequency === "weekly") {
    const days = ((schedule.weekday ?? 1) - next.getUTCDay() + 7) % 7;
    next.setUTCDate(next.getUTCDate() + days);
    if (next.getTime() <= now) next.setUTCDate(next.getUTCDate() + 7);
  } else if (next.getTime() <= now) {
    next.setUTCDate(next.getUTCDate() + 1);
  }
  return next.getTime();
}

/** Cancels the agent's pending scheduled run and, when it's on and has a schedule, plans the next. */
export async function rescheduleAgent(
  ctx: MutationCtx,
  agent: Doc<"contentAgents">,
  now = Date.now(),
): Promise<void> {
  if (agent.scheduleJobId) {
    const job = await ctx.db.system.get(agent.scheduleJobId);
    if (job?.state.kind === "pending") await ctx.scheduler.cancel(agent.scheduleJobId);
  }
  if (!agent.enabled || !agent.schedule) {
    await ctx.db.patch(agent._id, { scheduleJobId: undefined, nextRunAt: undefined });
    return;
  }
  const nextRunAt = nextScheduledRun(agent.schedule, now);
  const scheduleJobId = await ctx.scheduler.runAt(nextRunAt, internal.agentRuns.scheduledRun, {
    agentId: agent._id,
  });
  await ctx.db.patch(agent._id, { scheduleJobId, nextRunAt });
}

/**
 * The entries a scheduled run covers: the most recently created entries of the models the agent
 * works on, at most 500.
 */
export async function scheduledEntries(
  ctx: MutationCtx,
  agent: Doc<"contentAgents">,
): Promise<{ entryIds: Id<"entries">[]; scope: string }> {
  const snapshot = await loadSnapshot(ctx, agent.environmentId);
  const models = snapshot.models.filter(
    (model) => agentFields(agent.preset, agent, model, snapshot).length > 0,
  );
  const entries: Doc<"entries">[] = [];
  for (const model of models) {
    const rows = await ctx.db
      .query("entries")
      .withIndex("by_env_model", (q) =>
        q.eq("environmentId", agent.environmentId).eq("modelId", model.id),
      )
      .order("desc")
      .take(MAX_RUN_ENTRIES);
    entries.push(...rows.filter((row) => row.deletedAt === undefined));
  }
  entries.sort((a, b) => b.updatedAt - a.updatedAt);
  return {
    entryIds: entries.slice(0, MAX_RUN_ENTRIES).map((entry) => entry._id),
    scope: `Scheduled: ${models.map((model) => model.pluralApiId).join(", ") || "no models"}`,
  };
}

/**
 * Workflow hook (lib/workflowMoves.ts): an entry entering `step` starts a run of each agent the
 * step names, as the person who moved it. An agent that can't run (turned off, no fields here,
 * no AI key) is skipped: it never blocks the move.
 */
export async function runStepAgents(
  ctx: MutationCtx,
  args: {
    entry: Doc<"entries">;
    environment: Doc<"environments">;
    step: WorkflowStep;
    actorId: string;
  },
): Promise<void> {
  for (const agentId of args.step.agentIds ?? []) {
    const agent = await ctx.db.get(agentId);
    if (!agent || agent.environmentId !== args.environment._id || !agent.enabled) continue;
    try {
      await startAgentRun(ctx, {
        agent,
        environment: args.environment,
        entryIds: [args.entry._id],
        trigger: "workflow",
        startedBy: args.actorId,
        scope: `Workflow step “${args.step.name}”`,
      });
    } catch {
      // startAgentRun checks everything before it writes, so a refusal leaves nothing behind.
    }
  }
}

/**
 * AI-05: with "collect in a release" on, an approved change puts its entry in the agent's open
 * release (created when there's none), so it goes live when someone who may publish runs the
 * release. Agents themselves never publish.
 */
export async function collectInRelease(
  ctx: MutationCtx,
  args: { agent: Doc<"contentAgents">; entry: Doc<"entries">; userId: string },
): Promise<Id<"releases">> {
  const { agent, entry } = args;
  let release = agent.releaseId ? await ctx.db.get(agent.releaseId) : null;
  if (release?.status !== "open") {
    const name = `${PRESETS[agent.preset].name} suggestions`;
    const releaseId = await ctx.db.insert("releases", {
      projectId: agent.projectId,
      environmentId: agent.environmentId,
      name,
      description:
        "Changes approved from the AI agent's suggestions. Review and run it to publish them.",
      status: "open",
      allowBatched: false,
      createdBy: args.userId,
      updatedAt: Date.now(),
    });
    await audit(ctx, {
      projectId: agent.projectId,
      environmentId: agent.environmentId,
      actorId: args.userId,
      action: "release.create",
      targetType: "release",
      targetId: releaseId,
      details: { name, agent: PRESETS[agent.preset].name },
    });
    await ctx.db.patch(agent._id, { releaseId });
    release = await ctx.db.get(releaseId);
    if (!release) fail("NOT_FOUND", "Release not found");
  }
  const items = await ctx.db
    .query("releaseItems")
    .withIndex("by_entry", (q) => q.eq("entryId", entry._id))
    .collect();
  if (!items.some((item) => item.releaseId === release._id)) {
    await ctx.db.insert("releaseItems", {
      releaseId: release._id,
      environmentId: entry.environmentId,
      entryId: entry._id,
      modelId: entry.modelId,
      action: "publish",
      stage: "PUBLISHED",
      status: "pending",
    });
    await ctx.db.patch(release._id, { updatedAt: Date.now() });
    await audit(ctx, {
      projectId: agent.projectId,
      environmentId: agent.environmentId,
      actorId: args.userId,
      action: "release.item.add",
      targetType: "release",
      targetId: release._id,
      details: {
        name: release.name,
        entries: [entry._id],
        action: "publish",
        stage: "PUBLISHED",
      },
    });
  }
  return release._id;
}
