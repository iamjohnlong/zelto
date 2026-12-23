import { ConvexError } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { runStepAgents } from "./agentRuns";
import { audit } from "./audit";
import { actorGuard, assertContentAccess } from "./contentRules";
import { describeEntry, localeChain } from "./entryView";
import { DRAFT, modelById, publishEntry } from "./entryWrites";
import { fail } from "./errors";
import { notify } from "./notify";
import { actorPermissions } from "./publishing";
import { loadSnapshot } from "./snapshot";
import { assertNotTrashed } from "./trash";
import { emitWebhookEvent, TOKEN_ACTOR } from "./webhooks";
import {
  allowedTargets,
  entryStep,
  governedLocales,
  governsLocale,
  membersActingOn,
  nextStep,
  stepsFor,
  workflowActor,
  workflowOfModel,
} from "./workflows";

/** Comments on a move are short notes, like a reviewer's reason. */
const MAX_COMMENT_LENGTH = 1000;
/** At most this many people are notified of one move. */
const MAX_NOTIFIED = 50;

/**
 * Moves an entry to another step of its model's workflow, as `actorId` (a member, or
 * `token:<id>`). The actor needs content:update (and content:publish when the step publishes),
 * the content rules' `transition` permission, and the step's own roles: entries move on to the
 * next step (whoever may enter it), back to the current step's return step (whoever may enter
 * either), or, for override roles, to any step. Moving into a step with "publish to" stages
 * publishes the draft there in the same transaction, so when publishing fails (an invalid draft,
 * a freeze) the entry stays where it was. Records the move, audits it, tells the webhooks
 * (`entry.transition`) and notifies whoever acts on the entry next.
 *
 * Per-locale workflows (L10N-07) move one locale (`locale`, which the workflow must govern):
 * its own step changes, and a publishing step publishes that locale only. Other workflows move
 * the entry as a whole; a workflow limited to some locales publishes those.
 */
export async function moveEntryToStep(
  ctx: MutationCtx,
  args: {
    entry: Doc<"entries">;
    environment: Doc<"environments">;
    actorId: string;
    /** The target step's id or apiId. */
    step: string;
    comment?: string | undefined;
    /** Per-locale workflows: the locale to move. */
    locale?: string | undefined;
  },
): Promise<{ from: string; to: string; publishedTo: string[] }> {
  const { entry, environment, actorId } = args;
  assertNotTrashed(entry); // Trash (lib/trash.ts)
  const workflow = await workflowOfModel(ctx, environment._id, entry.modelId);
  if (!workflow) fail("VALIDATION_FAILED", "This entry's model has no workflow");
  let locale: string | null = null;
  if (!workflow.perLocale && args.locale) {
    fail(
      "VALIDATION_FAILED",
      `"${workflow.name}" moves entries as a whole, not by locale: leave out the locale`,
    );
  }
  if (workflow.perLocale) {
    if (!args.locale) {
      fail(
        "VALIDATION_FAILED",
        `"${workflow.name}" moves each locale on its own: name the locale to move (${governedLocales(workflow, environment).join(", ")})`,
        { locales: governedLocales(workflow, environment) },
      );
    }
    if (!environment.locales.some((candidate) => candidate.code === args.locale)) {
      fail("VALIDATION_FAILED", `"${args.locale}" isn't a locale here`);
    }
    if (!governsLocale(workflow, args.locale)) {
      fail("VALIDATION_FAILED", `"${workflow.name}" doesn't cover ${args.locale}`);
    }
    locale = args.locale;
  }
  const target = stepsFor(workflow, locale).find(
    (step) => step.id === args.step || step.apiId === args.step,
  );
  if (!target) {
    fail(
      "NOT_FOUND",
      `The workflow "${workflow.name}" has no step "${args.step}"${locale ? ` for ${locale}` : ""}`,
    );
  }
  const from = await entryStep(ctx, workflow, entry, locale);
  if (target.id === from.id) {
    fail("CONFLICT", `The entry is already in "${from.name}"${locale ? ` in ${locale}` : ""}`);
  }

  const permissions = await actorPermissions(ctx, environment, actorId);
  if (!permissions) fail("FORBIDDEN", "You no longer have access to the project");
  if (!permissions.includes("content:update")) {
    fail("FORBIDDEN", "Moving entries between workflow steps needs content:update");
  }
  if (target.publishStages.length > 0 && !permissions.includes("content:publish")) {
    fail("FORBIDDEN", `"${target.name}" publishes the entry, which needs content:publish`);
  }
  const actor = await workflowActor(ctx, environment.projectId, actorId);
  if (!allowedTargets(workflow, from, actor, locale).some((move) => move.step.id === target.id)) {
    const next = nextStep(workflow, from, locale);
    fail(
      "FORBIDDEN",
      next?.id === target.id || from.returnToStepId === target.id
        ? `Your role can't move entries into "${target.name}"`
        : `From "${from.name}", entries move on to the next step${from.returnToStepId ? " or back to its return step" : ""}; only override roles move them anywhere`,
    );
  }
  const snapshot = await loadSnapshot(ctx, environment._id);
  const model = modelById(snapshot, entry.modelId);
  const contentLocale = locale ?? environment.defaultLocale;
  const draft = await describeEntry(ctx, {
    entry,
    snapshot,
    stage: DRAFT,
    chain: localeChain(environment, contentLocale),
    guard: null,
  });
  // Content permissions (lib/contentRules.ts): conditions see the draft in the moved locale
  // (the default locale when the entry moves as a whole).
  const tokenId = actorId.startsWith(TOKEN_ACTOR)
    ? ctx.db.normalizeId("apiTokens", actorId.slice(TOKEN_ACTOR.length))
    : null;
  await assertContentAccess(ctx, {
    projectId: environment.projectId,
    environmentId: environment._id,
    principal: tokenId ? { kind: "token", tokenId } : { kind: "user", userId: actorId },
    action: "transition",
    modelId: entry.modelId,
    locale: contentLocale,
    stage: DRAFT,
    ...(draft ? { data: draft.data } : {}),
  });
  const comment = args.comment?.trim() || undefined;
  if (comment && comment.length > MAX_COMMENT_LENGTH) {
    fail("VALIDATION_FAILED", `Keep the comment under ${MAX_COMMENT_LENGTH} characters`);
  }

  // The new step first: publishing checks that the entry is in a step that publishes there.
  if (locale) {
    const row = await ctx.db
      .query("entryLocaleSteps")
      .withIndex("by_entry_locale", (q) => q.eq("entryId", entry._id).eq("locale", locale))
      .unique();
    if (row) await ctx.db.patch(row._id, { stepId: target.id });
    else {
      await ctx.db.insert("entryLocaleSteps", {
        projectId: environment.projectId,
        environmentId: environment._id,
        entryId: entry._id,
        locale,
        stepId: target.id,
      });
    }
  } else {
    await ctx.db.patch(entry._id, { workflowStepId: target.id });
  }
  // A per-locale move publishes its locale; a workflow limited to locales publishes those.
  let publishLocales: string[] | undefined;
  if (locale) publishLocales = [locale];
  else if (workflow.locales) {
    const drafts = await ctx.db
      .query("entryDocuments")
      .withIndex("by_entry_stage_locale", (q) => q.eq("entryId", entry._id).eq("stage", DRAFT))
      .collect();
    const governed = governedLocales(workflow, environment);
    publishLocales = drafts.map((doc) => doc.locale).filter((code) => governed.includes(code));
  }
  for (const stage of target.publishStages) {
    if (publishLocales?.length === 0) break;
    const fresh = await ctx.db.get(entry._id);
    if (!fresh) fail("NOT_FOUND", "Entry not found");
    await publishEntry(ctx, {
      entry: fresh,
      environment,
      userId: actorId,
      toStage: stage,
      locales: publishLocales,
    });
  }
  const transitionId = await ctx.db.insert("entryTransitions", {
    projectId: environment.projectId,
    environmentId: environment._id,
    entryId: entry._id,
    workflowId: workflow._id,
    fromStepId: from.id,
    fromName: from.name,
    toStepId: target.id,
    toName: target.name,
    actorId,
    ...(comment ? { comment } : {}),
    ...(locale ? { locale } : {}),
    publishedTo: target.publishStages,
  });
  await audit(ctx, {
    projectId: environment.projectId,
    environmentId: environment._id,
    actorId,
    action: "entry.transition",
    targetType: "entry",
    targetId: entry._id,
    details: {
      workflow: workflow.name,
      from: from.name,
      to: target.name,
      ...(comment ? { comment } : {}),
      ...(locale ? { locale } : {}),
    },
  });
  await emitWebhookEvent(ctx, {
    environment,
    event: "entry.transition",
    actorId,
    // A move isn't in a stage: webhooks limited to stages hear it too.
    entry: { id: entry._id, modelId: model.id, modelApiId: model.apiId, stage: null },
    transition: {
      workflow: { id: workflow._id, name: workflow.name },
      from: { apiId: from.apiId, name: from.name },
      to: { apiId: target.apiId, name: target.name },
      comment: comment ?? null,
      publishedTo: target.publishStages,
      ...(locale ? { locale } : {}),
    },
    ...(draft ? { loadData: async () => draft.data } : {}),
  });
  // Content agents: a step can run agents on entries entering it (lib/agentRuns.ts).
  await runStepAgents(ctx, { entry, environment, step: target, actorId });

  // Many people may act on it next: they're told in a transaction of its own (`notifyMove`).
  await ctx.scheduler.runAfter(0, internal.workflows.notifyMove, { transitionId });
  return { from: from.apiId, to: target.apiId, publishedTo: target.publishStages };
}

/** Tells whoever acts on the entry next that it moved; nobody when it's gone or moved on since. */
export async function notifyMove(
  ctx: MutationCtx,
  transition: Doc<"entryTransitions">,
): Promise<void> {
  const { actorId, comment } = transition;
  const locale = transition.locale ?? null;
  const [entry, environment, workflow] = await Promise.all([
    ctx.db.get(transition.entryId),
    ctx.db.get(transition.environmentId),
    ctx.db.get(transition.workflowId),
  ]);
  if (!entry || !environment || !workflow) return;
  const target = await entryStep(ctx, workflow, entry, locale);
  if (target.id !== transition.toStepId) return;
  const snapshot = await loadSnapshot(ctx, environment._id);
  const model = snapshot.models.find((candidate) => candidate.id === entry.modelId);
  if (!model) return;
  const contentLocale = locale ?? environment.defaultLocale;
  const draft = await describeEntry(ctx, {
    entry,
    snapshot,
    stage: DRAFT,
    chain: localeChain(environment, contentLocale),
    guard: null,
  });
  const titleField = model.fields.find((field) => field.id === model.titleFieldId);
  const titleValue = titleField ? draft?.data[titleField.apiId] : undefined;
  const recipients = (await membersActingOn(ctx, workflow, target, locale)).filter(
    (userId) => userId !== actorId,
  );
  for (const userId of recipients.slice(0, MAX_NOTIFIED)) {
    // The title only for who can read it: in this locale, with the field not hidden from them.
    const guard = await actorGuard(ctx, environment, userId, snapshot);
    const readable =
      draft && titleField
        ? guard.allows("read", {
            modelId: model.id,
            locale: contentLocale,
            stage: DRAFT,
            data: draft.data,
          }) && guard.fields(model.id)[titleField.apiId] !== "hidden"
        : false;
    const title =
      readable && typeof titleValue === "string" && titleValue ? `“${titleValue}”` : "an entry";
    await notify(ctx, {
      userId,
      projectId: environment.projectId,
      kind: "workflow",
      entryId: entry._id,
      message: `Moved ${title}${locale ? ` (${locale})` : ""} to ${target.name}${comment ? `: ${comment}` : ""}`,
      actorId,
    });
  }
}

/** One locale's move, or the entry's when its workflow moves entries as a whole. */
export interface MoveResult {
  from: string;
  to: string;
  publishedTo: string[];
  /** Per-locale workflows: the locale moved. */
  locale?: string;
}

/**
 * The content APIs' move (GraphQL `moveTo<Model>Step`, REST `/transition`, MCP
 * `move_entry_step`): the entry as a whole, or, in a per-locale workflow, each of `locales` in
 * turn under the same rules as `moveEntryToStep`. A locale that can't move (publishing
 * included) throws with the locale named, so the caller's transaction rolls every locale back:
 * run it in a mutation of its own (REST: `workflows.moveAtomically`; GraphQL's mutation
 * requests are one). Without locales, a per-locale workflow fails naming its locales.
 */
export async function moveEntryLocales(
  ctx: MutationCtx,
  args: {
    entry: Doc<"entries">;
    environment: Doc<"environments">;
    actorId: string;
    step: string;
    comment?: string | undefined;
    locales?: readonly string[] | undefined;
  },
): Promise<MoveResult & { locales?: MoveResult[] }> {
  const { locales: requested, ...move } = args;
  if (!requested || requested.length === 0) return await moveEntryToStep(ctx, move);
  const locales = [...new Set(requested)];
  const moved: MoveResult[] = [];
  for (const locale of locales) {
    const entry = await ctx.db.get(args.entry._id);
    if (!entry) fail("NOT_FOUND", "Entry not found");
    try {
      moved.push({ ...(await moveEntryToStep(ctx, { ...move, entry, locale })), locale });
    } catch (error) {
      const data: unknown = error instanceof ConvexError ? error.data : null;
      if (locales.length === 1 || typeof data !== "object" || data === null) throw error;
      // Which locale failed; the whole request is rolled back.
      const details: unknown = "details" in data ? data.details : undefined;
      throw new ConvexError({
        ...data,
        message: `${locale}: ${"message" in data ? String(data.message) : "can't move"}`,
        details: {
          ...(typeof details === "object" && details !== null ? details : {}),
          locale,
        },
      });
    }
  }
  const [first] = moved;
  return {
    from: first?.from ?? "",
    to: first?.to ?? "",
    publishedTo: [...new Set(moved.flatMap((item) => item.publishedTo))],
    locales: moved,
  };
}
