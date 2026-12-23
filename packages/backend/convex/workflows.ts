import { newId, STAGE_API_ID_PATTERN } from "@zelto/core";
import { type Infer, v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx, type QueryCtx } from "./_generated/server";
import { requirePermission } from "./lib/access";
import { audit } from "./lib/audit";
import { actorGuard, canReadEntry } from "./lib/contentRules";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { entryReader, entrySummaryV, findRows, summarizeEntries } from "./lib/publishing";
import { loadSnapshot } from "./lib/snapshot";
import { usernamesOf } from "./lib/users";
import {
  type MoveResult,
  moveEntryLocales,
  moveEntryToStep,
  notifyMove as notifyOfMove,
} from "./lib/workflowMoves";
import {
  allowedTargets,
  currentStep,
  entryStep,
  governedLocales,
  governsLocale,
  isOverride,
  localeStepsOf,
  mayEnter,
  nextStep,
  workflowActor,
  workflowOfModel,
} from "./lib/workflows";
import { type WorkflowStep, workflowStepV } from "./lib/workflowsSchema";

/**
 * Review workflows of an environment (WF-01): who sees them (everyone who reads content: the
 * editor shows an entry's step), who manages them (settings:write), moving entries between
 * steps, and what's waiting for the caller. The enforcement is in lib/workflows.ts and the moves
 * in lib/workflowMoves.ts.
 */

const MAX_STEPS = 20;
const STEP_ID_PATTERN = /^wfs_[a-z0-9]{12}$/;
const COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/;

const workflowFieldsV = v.object({
  name: v.string(),
  modelIds: v.array(v.string()),
  overrideRoleKeys: v.array(v.string()),
  steps: v.array(workflowStepV),
  /** The locales it governs (L10N-07); absent: every locale. */
  locales: v.optional(v.array(v.string())),
  /** Whether each locale of an entry moves through the steps on its own. */
  perLocale: v.optional(v.boolean()),
});
export type WorkflowFields = Infer<typeof workflowFieldsV>;

const workflowV = v.object({
  _id: v.id("workflows"),
  name: v.string(),
  modelIds: v.array(v.string()),
  overrideRoleKeys: v.array(v.string()),
  steps: v.array(workflowStepV),
  locales: v.optional(v.array(v.string())),
  perLocale: v.optional(v.boolean()),
  updatedBy: v.string(),
  /** Whether the caller's role may move entries to any step. */
  canOverride: v.boolean(),
});

async function loadEnvironment(ctx: QueryCtx | MutationCtx, environmentId: Id<"environments">) {
  const environment = await ctx.db.get(environmentId);
  if (!environment) fail("NOT_FOUND", "Environment not found");
  return environment;
}

async function loadWorkflow(ctx: QueryCtx | MutationCtx, workflowId: Id<"workflows">) {
  const workflow = await ctx.db.get(workflowId);
  if (!workflow) fail("NOT_FOUND", "Workflow not found");
  return workflow;
}

async function loadEntry(ctx: QueryCtx | MutationCtx, entryId: Id<"entries">) {
  const entry = await ctx.db.get(entryId);
  if (!entry) fail("NOT_FOUND", "Entry not found");
  return { entry, environment: await loadEnvironment(ctx, entry.environmentId) };
}

/** The steps a new workflow starts with: Draft → In review → Approved (publishing). */
function defaultSteps(environment: Doc<"environments">): WorkflowStep[] {
  const [draft, review, approved] = [newId("wfs"), newId("wfs"), newId("wfs")];
  const open = { roleKeys: [], tokenIds: [] };
  return [
    {
      id: draft,
      apiId: "DRAFT",
      name: "Draft",
      color: "#64748b",
      ...open,
      editable: true,
      publishStages: [],
    },
    {
      id: review,
      apiId: "IN_REVIEW",
      name: "In review",
      color: "#d97706",
      ...open,
      editable: false,
      returnToStepId: draft,
      publishStages: [],
    },
    {
      id: approved,
      apiId: "APPROVED",
      name: "Approved",
      color: "#16a34a",
      ...open,
      editable: false,
      returnToStepId: draft,
      publishStages: environment.stages.some((stage) => stage.apiId === "PUBLISHED")
        ? ["PUBLISHED"]
        : [],
    },
  ];
}

/** Checks a workflow's settings; fails with VALIDATION_FAILED listing each problem by path. */
async function checkFields(
  ctx: MutationCtx,
  environment: Doc<"environments">,
  fields: WorkflowFields,
  workflowId: Id<"workflows"> | null,
): Promise<WorkflowFields> {
  const errors: { path: string; code: string; message: string }[] = [];
  const issue = (path: string, message: string) => errors.push({ path, code: "invalid", message });
  const name = fields.name.trim();
  if (name.length === 0 || name.length > 80) {
    issue("name", "Give the workflow a name of 1–80 characters");
  }

  const snapshot = await loadSnapshot(ctx, environment._id);
  const modelIds = [...new Set(fields.modelIds)];
  if (modelIds.length === 0) issue("modelIds", "Choose at least one model");
  if (
    modelIds.some(
      (modelId) =>
        !snapshot.models.some((model) => model.id === modelId && model.kind !== "component"),
    )
  ) {
    issue("modelIds", "Choose models of this environment");
  }
  const others = (
    await ctx.db
      .query("workflows")
      .withIndex("by_env", (q) => q.eq("environmentId", environment._id))
      .collect()
  ).filter((other) => other._id !== workflowId);
  for (const other of others) {
    const taken = modelIds.filter((modelId) => other.modelIds.includes(modelId));
    if (taken.length > 0) {
      const names = taken.map(
        (modelId) => snapshot.models.find((model) => model.id === modelId)?.displayName ?? modelId,
      );
      issue("modelIds", `${names.join(", ")} already follow the workflow "${other.name}"`);
    }
  }

  // Locales (L10N-07): the ones governed, and steps limited to some (per-locale workflows only).
  const known = (code: string) => environment.locales.some((locale) => locale.code === code);
  const locales = fields.locales && [...new Set(fields.locales)];
  if (locales && (locales.length === 0 || locales.some((code) => !known(code)))) {
    issue("locales", "Choose locales of this environment, or none for every locale");
  }
  const perLocale = fields.perLocale === true;

  const roles = await ctx.db
    .query("roles")
    .withIndex("by_project_key", (q) => q.eq("projectId", environment.projectId))
    .collect();
  const roleExists = (key: string) => roles.some((role) => role.key === key);
  if (fields.overrideRoleKeys.some((key) => !roleExists(key))) {
    issue("overrideRoleKeys", "Choose roles of this project");
  }

  if (fields.steps.length < 2 || fields.steps.length > MAX_STEPS) {
    issue("steps", `A workflow has 2–${MAX_STEPS} steps`);
  }
  const steps = fields.steps.map((step) => ({
    ...step,
    name: step.name.trim(),
    roleKeys: [...new Set(step.roleKeys)],
    tokenIds: [...new Set(step.tokenIds)],
    publishStages: [...new Set(step.publishStages)],
  }));
  for (const [index, step] of steps.entries()) {
    const path = `steps.${index}`;
    if (!STEP_ID_PATTERN.test(step.id) || steps.findIndex((s) => s.id === step.id) !== index) {
      issue(`${path}.id`, "Each step needs its own id");
    }
    if (step.name.length === 0 || step.name.length > 40) {
      issue(`${path}.name`, "Give the step a name of 1–40 characters");
    }
    if (!STAGE_API_ID_PATTERN.test(step.apiId)) {
      issue(`${path}.apiId`, "Use upper-case letters, digits and _, starting with a letter");
    } else if (steps.findIndex((s) => s.apiId === step.apiId) !== index) {
      issue(`${path}.apiId`, `Another step's API ID is ${step.apiId}`);
    }
    if (!COLOR_PATTERN.test(step.color)) issue(`${path}.color`, "Use a hex color like #d97706");
    if (step.roleKeys.some((key) => !roleExists(key))) {
      issue(`${path}.roleKeys`, "Choose roles of this project");
    }
    for (const tokenId of step.tokenIds) {
      const token = await ctx.db.get(tokenId);
      if (!token || token.environmentId !== environment._id || token.kind !== undefined) {
        issue(`${path}.tokenIds`, "Choose API tokens of this environment");
        break;
      }
    }
    if (
      step.returnToStepId !== undefined &&
      (step.returnToStepId === step.id || !steps.some((s) => s.id === step.returnToStepId))
    ) {
      issue(`${path}.returnToStepId`, "Send back to another step of this workflow");
    }
    if (
      step.publishStages.some(
        (stage) => stage === "DRAFT" || !environment.stages.some((s) => s.apiId === stage),
      )
    ) {
      issue(`${path}.publishStages`, "Choose published stages of this environment");
    }
    if (step.locales !== undefined) {
      if (!perLocale) {
        issue(
          `${path}.locales`,
          "Only workflows that move each locale on its own have locale steps",
        );
      } else if (index === 0) {
        issue(`${path}.locales`, "Every locale starts in the first step, so it applies to all");
      } else if (step.locales.length === 0 || step.locales.some((code) => !known(code))) {
        issue(`${path}.locales`, "Choose locales of this environment");
      }
    }
    // Content agents run on entering the step (lib/agentRuns.ts): agents of this environment.
    for (const agentId of step.agentIds ?? []) {
      const agent = await ctx.db.get(agentId);
      if (!agent || agent.environmentId !== environment._id) {
        issue(`${path}.agentIds`, "Choose AI agents of this environment");
        break;
      }
    }
  }
  if (steps[0] && !steps[0].editable) {
    issue("steps.0.editable", "New entries start in the first step, so it must allow editing");
  }
  if (errors.length > 0) {
    fail("VALIDATION_FAILED", errors[0]?.message ?? "The workflow is invalid", { errors });
  }
  return {
    name,
    modelIds,
    overrideRoleKeys: [...new Set(fields.overrideRoleKeys)],
    steps: steps.map((step) =>
      step.locales ? { ...step, locales: [...new Set(step.locales)] } : step,
    ),
    // Absent clears them on update (a patch drops undefined fields).
    locales,
    perLocale: perLocale || undefined,
  };
}

/** The environment's workflows, with whether the caller may override each. */
export const list = query({
  args: { environmentId: v.id("environments") },
  returns: v.array(workflowV),
  handler: async (ctx, { environmentId }) => {
    const environment = await loadEnvironment(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    const actor = await workflowActor(ctx, environment.projectId, userId);
    const workflows = await ctx.db
      .query("workflows")
      .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
      .collect();
    return workflows.map((workflow) => ({
      _id: workflow._id,
      name: workflow.name,
      modelIds: workflow.modelIds,
      overrideRoleKeys: workflow.overrideRoleKeys,
      steps: workflow.steps,
      ...(workflow.locales ? { locales: workflow.locales } : {}),
      ...(workflow.perLocale ? { perLocale: true } : {}),
      updatedBy: workflow.updatedBy,
      canOverride: isOverride(workflow, actor),
    }));
  },
});

/** Adds a workflow as `actorId`, who may change settings. */
export async function createWorkflow(
  ctx: MutationCtx,
  environment: Doc<"environments">,
  actorId: string,
  fields: WorkflowFields,
): Promise<Id<"workflows">> {
  const values = await checkFields(ctx, environment, fields, null);
  const workflowId = await ctx.db.insert("workflows", {
    projectId: environment.projectId,
    environmentId: environment._id,
    ...values,
    createdBy: actorId,
    updatedBy: actorId,
  });
  await audit(ctx, {
    projectId: environment.projectId,
    environmentId: environment._id,
    actorId,
    action: "workflow.create",
    targetType: "workflow",
    targetId: workflowId,
    details: { name: values.name, steps: values.steps.map((step) => step.name) },
  });
  return workflowId;
}

export const create = mutation({
  args: {
    environmentId: v.id("environments"),
    name: v.string(),
    modelIds: v.array(v.string()),
    overrideRoleKeys: v.array(v.string()),
    /** Absent: Draft → In review → Approved, publishing to PUBLISHED. */
    steps: v.optional(v.array(workflowStepV)),
    locales: v.optional(v.array(v.string())),
    perLocale: v.optional(v.boolean()),
  },
  returns: v.id("workflows"),
  handler: async (ctx, { environmentId, steps, ...fields }) => {
    const environment = await loadEnvironment(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "settings:write");
    return await createWorkflow(ctx, environment, userId, {
      ...fields,
      steps: steps ?? defaultSteps(environment),
    });
  },
});

/**
 * Replaces a workflow's settings as `actorId`. Entries in a step that's removed go back to the
 * first step; models taken out of it are no longer under a workflow.
 */
export async function updateWorkflow(
  ctx: MutationCtx,
  workflow: Doc<"workflows">,
  actorId: string,
  fields: WorkflowFields,
): Promise<void> {
  const environment = await loadEnvironment(ctx, workflow.environmentId);
  const values = await checkFields(ctx, environment, fields, workflow._id);
  await ctx.db.patch(workflow._id, { ...values, updatedBy: actorId });
  await audit(ctx, {
    projectId: workflow.projectId,
    environmentId: workflow.environmentId,
    actorId,
    action: "workflow.update",
    targetType: "workflow",
    targetId: workflow._id,
    details: { name: values.name, steps: values.steps.map((step) => step.name) },
  });
}

export const update = mutation({
  args: { workflowId: v.id("workflows"), ...workflowFieldsV.fields },
  returns: v.null(),
  handler: async (ctx, { workflowId, ...fields }) => {
    const workflow = await loadWorkflow(ctx, workflowId);
    const { userId } = await requirePermission(ctx, workflow.projectId, "settings:write");
    await updateWorkflow(ctx, workflow, userId, fields);
    return null;
  },
});

/** Deletes a workflow: its models publish directly again. Past moves stay in entries' history. */
export async function removeWorkflow(
  ctx: MutationCtx,
  workflow: Doc<"workflows">,
  actorId: string,
): Promise<void> {
  await ctx.db.delete(workflow._id);
  await audit(ctx, {
    projectId: workflow.projectId,
    environmentId: workflow.environmentId,
    actorId,
    action: "workflow.delete",
    targetType: "workflow",
    targetId: workflow._id,
    details: { name: workflow.name },
  });
}

export const remove = mutation({
  args: { workflowId: v.id("workflows") },
  returns: v.null(),
  handler: async (ctx, { workflowId }) => {
    const workflow = await loadWorkflow(ctx, workflowId);
    const { userId } = await requirePermission(ctx, workflow.projectId, "settings:write");
    await removeWorkflow(ctx, workflow, userId);
    return null;
  },
});

const transitionV = v.object({
  _id: v.id("entryTransitions"),
  from: v.string(),
  to: v.string(),
  actor: v.union(v.string(), v.null()),
  /** The actor is an API token. */
  byToken: v.boolean(),
  comment: v.union(v.string(), v.null()),
  publishedTo: v.array(v.string()),
  /** Per-locale workflows: the locale that moved. */
  locale: v.union(v.string(), v.null()),
  at: v.number(),
});

/**
 * An entry's place in its model's workflow: the steps, the one it's in, where the caller may
 * move it, and its moves so far (newest first). Null when the model has no workflow. Per-locale
 * workflows (L10N-07) answer for `locale` (default: the default locale), with each governed
 * locale's step in `localeSteps`; `governed` is false for a locale the workflow doesn't cover.
 */
export const entryState = query({
  args: { entryId: v.id("entries"), locale: v.optional(v.string()) },
  returns: v.union(
    v.null(),
    v.object({
      workflowId: v.id("workflows"),
      name: v.string(),
      steps: v.array(workflowStepV),
      currentStepId: v.string(),
      moves: v.array(
        v.object({
          stepId: v.string(),
          kind: v.union(v.literal("next"), v.literal("return"), v.literal("override")),
        }),
      ),
      canOverride: v.boolean(),
      history: v.array(transitionV),
      perLocale: v.boolean(),
      /** The locale the state is for: null when the entry moves as a whole. */
      locale: v.union(v.string(), v.null()),
      governed: v.boolean(),
      /** The workflow's locales; null: every locale. */
      locales: v.union(v.array(v.string()), v.null()),
      localeSteps: v.array(v.object({ locale: v.string(), stepId: v.string() })),
    }),
  ),
  handler: async (ctx, { entryId, locale: requested }) => {
    const { entry, environment } = await loadEntry(ctx, entryId);
    const { userId, permissions } = await requirePermission(
      ctx,
      environment.projectId,
      "content:read",
    );
    // Content permissions: nothing about an entry the caller can't read (lib/contentRules.ts).
    if (!(await canReadEntry(ctx, await actorGuard(ctx, environment, userId), { entry }))) {
      return null;
    }
    const workflow = await workflowOfModel(ctx, environment._id, entry.modelId);
    if (!workflow) return null;
    const actor = await workflowActor(ctx, environment.projectId, userId);
    const perLocale = workflow.perLocale === true;
    const locale = perLocale ? (requested ?? environment.defaultLocale) : null;
    const governed = locale === null ? true : governsLocale(workflow, locale);
    const step = await entryStep(ctx, workflow, entry, locale);
    const rows = perLocale ? await localeStepsOf(ctx, entry._id) : [];
    const localeSteps = perLocale
      ? governedLocales(workflow, environment).map((code) => ({
          locale: code,
          stepId: currentStep(
            workflow,
            entry,
            code,
            rows.find((row) => row.locale === code)?.stepId,
          ).id,
        }))
      : [];
    const mayMove = permissions.includes("content:update") && governed;
    const moves = mayMove
      ? allowedTargets(workflow, step, actor, locale)
          .filter(
            (move) =>
              move.step.publishStages.length === 0 || permissions.includes("content:publish"),
          )
          .map((move) => ({ stepId: move.step.id, kind: move.kind }))
      : [];
    const transitions = await ctx.db
      .query("entryTransitions")
      .withIndex("by_entry", (q) => q.eq("entryId", entryId))
      .order("desc")
      .take(30);
    const names = await usernamesOf(
      ctx,
      transitions.filter((row) => !row.actorId.startsWith("token:")).map((row) => row.actorId),
    );
    return {
      workflowId: workflow._id,
      name: workflow.name,
      steps: workflow.steps,
      currentStepId: step.id,
      moves,
      canOverride: isOverride(workflow, actor),
      perLocale,
      locale,
      governed,
      locales: workflow.locales ?? null,
      localeSteps,
      history: transitions.map((row) => ({
        _id: row._id,
        from: row.fromName,
        to: row.toName,
        actor: names.get(row.actorId) ?? null,
        byToken: row.actorId.startsWith("token:"),
        comment: row.comment ?? null,
        publishedTo: row.publishedTo,
        locale: row.locale ?? null,
        at: row._creationTime,
      })),
    };
  },
});

/**
 * Moves an entry to a step (by id or apiId) of its workflow, with an optional comment; in a
 * per-locale workflow, one locale of it.
 */
export const move = mutation({
  args: {
    entryId: v.id("entries"),
    step: v.string(),
    comment: v.optional(v.string()),
    locale: v.optional(v.string()),
  },
  returns: v.object({ from: v.string(), to: v.string(), publishedTo: v.array(v.string()) }),
  handler: async (ctx, args) => {
    const { entry, environment } = await loadEntry(ctx, args.entryId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:update");
    return await moveEntryToStep(ctx, {
      entry,
      environment,
      actorId: userId,
      step: args.step,
      comment: args.comment,
      locale: args.locale,
    });
  },
});

const moveResultV = v.object({
  from: v.string(),
  to: v.string(),
  publishedTo: v.array(v.string()),
  locale: v.optional(v.string()),
});

/**
 * A content API move (REST `/transition`, the MCP tool) as a transaction of its own: the REST
 * write mutation answers errors instead of throwing, so a failed move of several locales would
 * keep the locales moved before it. Run through `ctx.runMutation`, a failure rolls all of them
 * back and reaches the caller as the thrown error (lib/workflowMoves.ts `moveEntryLocales`).
 */
export const moveAtomically = internalMutation({
  args: {
    entryId: v.id("entries"),
    actorId: v.string(),
    step: v.string(),
    comment: v.optional(v.string()),
    locales: v.optional(v.array(v.string())),
  },
  returns: v.object({ ...moveResultV.fields, locales: v.optional(v.array(moveResultV)) }),
  handler: async (ctx, args): Promise<MoveResult & { locales?: MoveResult[] }> => {
    const { entry, environment } = await loadEntry(ctx, args.entryId);
    return await moveEntryLocales(ctx, {
      entry,
      environment,
      actorId: args.actorId,
      step: args.step,
      comment: args.comment,
      locales: args.locales,
    });
  },
});

/** Tells whoever acts on an entry next that it moved (lib/workflowMoves.ts). */
export const notifyMove = internalMutation({
  args: { transitionId: v.id("entryTransitions") },
  returns: v.null(),
  handler: async (ctx, { transitionId }) => {
    const transition = await ctx.db.get(transitionId);
    if (transition) await notifyOfMove(ctx, transition);
    return null;
  },
});

/** At most this many entries in "Waiting for you". */
const WAITING_LIMIT = 20;
/** Entries looked at for ones the caller can read and move, over all the steps. */
const WAITING_SCAN = 1000;

/**
 * Entries waiting for the caller: in a step past the first whose next step the caller may move
 * them into. Most recently moved first.
 */
export const waiting = query({
  args: { environmentId: v.id("environments") },
  returns: v.array(
    v.object({
      entry: entrySummaryV,
      workflowName: v.string(),
      step: v.object({ name: v.string(), color: v.string() }),
      next: v.string(),
      since: v.number(),
      /** Per-locale workflows: the locale waiting. */
      locale: v.optional(v.string()),
    }),
  ),
  handler: async (ctx, { environmentId }) => {
    const environment = await loadEnvironment(ctx, environmentId);
    const { userId, permissions } = await requirePermission(
      ctx,
      environment.projectId,
      "content:read",
    );
    if (!permissions.includes("content:update")) return [];
    const actor = await workflowActor(ctx, environment.projectId, userId);
    const workflows = await ctx.db
      .query("workflows")
      .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
      .collect();
    const found: {
      entry: Doc<"entries">;
      workflow: Doc<"workflows">;
      step: WorkflowStep;
      next: WorkflowStep;
      locale?: string;
    }[] = [];
    const actsOn = (next: WorkflowStep | undefined): next is WorkflowStep =>
      next !== undefined &&
      mayEnter(next, actor) &&
      (next.publishStages.length === 0 || permissions.includes("content:publish"));
    // Content permissions: entries the caller can't read are left out (lib/contentRules.ts).
    const canRead = entryReader(ctx, await actorGuard(ctx, environment, userId));
    const shows = async (workflow: Doc<"workflows">, entry: Doc<"entries">) =>
      entry.deletedAt === undefined &&
      workflow.modelIds.includes(entry.modelId) &&
      (await canRead(entry._id));
    const steps = workflows.reduce((total, workflow) => total + workflow.steps.length - 1, 0);
    const bounds = {
      take: WAITING_LIMIT,
      scan: Math.max(Math.floor(WAITING_SCAN / Math.max(steps, 1)), WAITING_LIMIT),
    };
    for (const workflow of workflows) {
      const governed = workflow.perLocale ? governedLocales(workflow, environment) : [];
      for (const step of workflow.steps.slice(1)) {
        const entries = ctx.db
          .query("entries")
          .withIndex("by_env_workflowStep", (q) =>
            q.eq("environmentId", environmentId).eq("workflowStepId", step.id),
          );
        if (!workflow.perLocale) {
          const next = nextStep(workflow, step);
          if (!actsOn(next)) continue;
          found.push(
            ...(await findRows(ctx, entries, bounds, async (entry) =>
              (await shows(workflow, entry)) ? [{ entry, workflow, step, next }] : [],
            )),
          );
          continue;
        }
        // Per-locale workflows (L10N-07): each locale's own step, else the shared one.
        const moves = new Map<string, WorkflowStep>();
        for (const locale of governed) {
          const next = nextStep(workflow, step, locale);
          if (actsOn(next) && (!step.locales || step.locales.includes(locale))) {
            moves.set(locale, next);
          }
        }
        if (moves.size === 0) continue;
        const rows = ctx.db
          .query("entryLocaleSteps")
          .withIndex("by_env_step", (q) =>
            q.eq("environmentId", environmentId).eq("stepId", step.id),
          );
        found.push(
          ...(await findRows(ctx, rows, bounds, async ({ entryId, locale }) => {
            const next = moves.get(locale);
            const entry = next ? await ctx.db.get(entryId) : null;
            if (!next || !entry || !(await shows(workflow, entry))) return [];
            return [{ entry, workflow, step, next, locale }];
          })),
          ...(await findRows(ctx, entries, bounds, async (entry) => {
            if (!(await shows(workflow, entry))) return [];
            const own = new Set((await localeStepsOf(ctx, entry._id)).map((row) => row.locale));
            return [...moves]
              .filter(([locale]) => !own.has(locale))
              .map(([locale, next]) => ({ entry, workflow, step, next, locale }));
          })),
        );
      }
    }
    // When each arrived in its step: its latest move.
    const arrivals = await Promise.all(
      found.map(async ({ entry }) => {
        const last = await ctx.db
          .query("entryTransitions")
          .withIndex("by_entry", (q) => q.eq("entryId", entry._id))
          .order("desc")
          .first();
        return last?._creationTime ?? entry.updatedAt;
      }),
    );
    const ordered = found
      .map((item, index) => ({ ...item, since: arrivals[index] ?? 0 }))
      .sort((a, b) => b.since - a.since)
      .slice(0, WAITING_LIMIT);
    const summaries = await summarizeEntries(
      ctx,
      environment,
      userId,
      ordered.map((item) => item.entry._id),
    );
    return ordered.flatMap((item) => {
      const summary = summaries.get(item.entry._id);
      return summary && summary !== "hidden"
        ? [
            {
              entry: summary,
              workflowName: item.workflow.name,
              step: { name: item.step.name, color: item.step.color },
              next: item.next.name,
              since: item.since,
              ...(item.locale ? { locale: item.locale } : {}),
            },
          ]
        : [];
    });
  },
});
