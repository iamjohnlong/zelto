import {
  type ApiData,
  assetRuleProblem,
  type EntryIssue,
  isComponentValue,
  isDeepEqual,
  isMissingValue,
  type ModelDef,
  mergeComponentEdits,
  mergeLocalized,
  mimeAllowed,
  parseRichText,
  referencedEntryIds,
  richTextComponents,
  type SchemaSnapshot,
  slugify,
  splitLocalized,
  toApi,
  toStored,
  validateEntryData,
  withItemIds,
} from "@zelto/core";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { recordEdit } from "./activity";
import { recordAgentDraft } from "./agentChanges";
import { audit } from "./audit";
import { bannedTermIssues } from "./brandKit";
import { recordEntryChange } from "./changes";
import {
  actorGuard,
  assertCanActOnEntry,
  assertCanEdit,
  type ContentGuard,
  type ValidationIssue,
  visibleIssues,
  withoutHiddenBlanks,
} from "./contentRules";
import { cacheTag, enqueuePurge } from "./delivery";
import {
  deleteDocument,
  getDocument,
  NEUTRAL_LOCALE,
  pruneStageOverlays,
  type UniqueConflict,
  uniqueConflicts,
  writeDocument,
} from "./entryStore";
import { describeEntry, localeChain } from "./entryView";
import { fail, failValidation } from "./errors";
import { assertWritable } from "./freezes";
import { assertNoChildren } from "./hierarchy";
import { changedTargets, pairedTargets } from "./inverseRefs";
import { editInverseFields, inverseCardinalityIssues, splitInverseInput } from "./inverseWrites";
import { PublishIssues } from "./publishIssues";
import { richTextEmbedIssues } from "./richTextEmbeds";
import { fillTemplatedSlugs } from "./slugTemplates";
import { getModelByApiId, loadSnapshot, modelFromRow } from "./snapshot";
import { assertCanPublishToStage } from "./stages";
import { resolveTaxonomyTerms } from "./taxonomies";
import { assertNotTrashed, moveToTrash } from "./trash";
import { customValidationIssues } from "./validatorRuns";
import { emitWebhookEvent } from "./webhooks";
import { assertEditable, assertPublishAllowed, assertSharedEditable } from "./workflows";

/**
 * Every write to an entry: create, update the draft, publish, unpublish, delete. Each one
 * validates before it writes, records an audit entry and tells the webhooks. The Studio's
 * mutations, bulk actions and the content APIs all go through these, as `userId` (a member's
 * id, or `token:<id>` for an API token).
 */

export const DRAFT = "DRAFT";
export const PUBLISHED = "PUBLISHED";

export function modelById(snapshot: SchemaSnapshot, modelId: string): ModelDef {
  const model = snapshot.models.find((candidate) => candidate.id === modelId);
  if (!model) fail("NOT_FOUND", "The entry's model no longer exists");
  return model;
}

export function assertLocale(environment: Doc<"environments">, locale: string): void {
  if (!environment.locales.some((candidate) => candidate.code === locale)) {
    fail("VALIDATION_FAILED", `Locale "${locale}" is not configured`);
  }
}

/** Checks the locales an action names: at least one, each configured. Absent means every locale. */
export function assertLocales(
  environment: Doc<"environments">,
  locales: readonly string[] | undefined,
): void {
  if (locales?.length === 0) fail("VALIDATION_FAILED", "Choose at least one locale");
  for (const locale of locales ?? []) assertLocale(environment, locale);
}

/**
 * Fills empty slugs from their source field; not from one hidden from the writer, whose value
 * the slug would show them.
 */
function fillSlugs(model: ModelDef, data: ApiData, guard: ContentGuard): void {
  const limited = guard.fields(model.id);
  for (const field of model.fields) {
    const sourceId = field.config?.slugSourceFieldId;
    if (field.type !== "slug" || !sourceId || !isMissingValue(data[field.apiId])) continue;
    const source = model.fields.find((candidate) => candidate.id === sourceId);
    if (!source || limited[source.apiId] === "hidden") continue;
    const sourceValue = data[source.apiId];
    if (typeof sourceValue !== "string") continue;
    const slug = slugify(sourceValue);
    if (slug) data[field.apiId] = slug;
  }
}

/**
 * Every reference, and every entry a rich text field embeds, must be an existing entry of an
 * allowed model in the same environment; every asset must be in the environment's library and
 * have a file type the field allows. Rich text's embedded assets and the items of embedded
 * components are checked too (lib/richTextEmbeds.ts). `prefix` starts each issue's path.
 *
 * With `before` (the same data before the write), only what the write changed is checked: a
 * field, list element or component item that's as it was passes, so a target deleted since, or
 * a rule added since, never blocks saving other edits. Publishing checks everything.
 */
export async function checkReferences(
  ctx: MutationCtx,
  model: ModelDef,
  environmentId: Id<"environments">,
  data: ApiData,
  prefix = "",
  before?: ApiData,
): Promise<EntryIssue[]> {
  const errors: EntryIssue[] = [];
  for (const field of model.fields) {
    const value = data[field.apiId];
    if (value == null) continue;
    const was = before?.[field.apiId];
    if (was != null && isDeepEqual(value, was)) continue;
    const wasItems = was == null ? [] : field.list && Array.isArray(was) ? was : [was];
    if (field.type === "asset") {
      const items = field.list && Array.isArray(value) ? value : [value];
      for (const [index, item] of items.entries()) {
        if (wasItems.includes(item)) continue;
        const assetId = typeof item === "string" ? ctx.db.normalizeId("assets", item) : null;
        const asset = assetId ? await ctx.db.get(assetId) : null;
        const path = `${prefix}${field.list ? `${field.apiId}[${index}]` : field.apiId}`;
        if (!asset || asset.environmentId !== environmentId) {
          errors.push({
            path,
            code: "type",
            message: `${field.displayName} must be an asset of this environment`,
          });
        } else if (!mimeAllowed(field.config?.allowedMimeTypes, asset.mimeType)) {
          errors.push({
            path,
            code: "type",
            message: `${field.displayName} doesn't take ${asset.mimeType} files`,
          });
        } else {
          // Asset rules (FS-03/FT-16, core assetRules.ts): size and image dimensions.
          const problem = assetRuleProblem(field.config?.assetRules, asset);
          if (problem) {
            errors.push({
              path,
              code: "assetRule",
              message: `${field.displayName}: ${asset.fileName} ${problem}`,
            });
          }
        }
      }
      continue;
    }
    // Component items: their references and assets follow the same rules (asset rules too).
    if (field.type === "component") {
      const items = field.list && Array.isArray(value) ? value : [value];
      for (const [index, item] of items.entries()) {
        if (!isComponentValue(item)) continue;
        const row = await ctx.db
          .query("models")
          .withIndex("by_env_apiId", (q) =>
            q.eq("environmentId", environmentId).eq("apiId", item.component),
          )
          .unique();
        // Unknown components are a validation error already (validateEntry.ts).
        if (row?.kind !== "component") continue;
        const at = `${prefix}${field.apiId}${field.list ? `[${index}]` : ""}.`;
        const component = modelFromRow(row);
        // The item as it was: the one with its id, or in its place when it has none.
        const wasItem =
          item.id === undefined
            ? wasItems[index]
            : wasItems.find((other) => isComponentValue(other) && other.id === item.id);
        const wasData =
          isComponentValue(wasItem) && wasItem.component === item.component
            ? wasItem.data
            : undefined;
        errors.push(
          ...(await checkReferences(ctx, component, environmentId, item.data, at, wasData)),
        );
      }
      continue;
    }
    const ids = referencedEntryIds(field, value);
    const wasIds = was == null ? [] : referencedEntryIds(field, was);
    const allowed = field.config?.allowedModelIds ?? [];
    for (const [index, id] of ids.entries()) {
      if (wasIds.includes(id)) continue;
      const entryId = ctx.db.normalizeId("entries", id);
      const target = entryId ? await ctx.db.get(entryId) : null;
      // Trash: a trashed entry counts as missing (lib/trash.ts).
      if (
        !target ||
        target.deletedAt !== undefined ||
        target.environmentId !== environmentId ||
        !allowed.includes(target.modelId)
      ) {
        errors.push({
          path: `${prefix}${field.list && field.type === "reference" ? `${field.apiId}[${index}]` : field.apiId}`,
          code: "type",
          message:
            field.type === "reference"
              ? `${field.displayName} must reference an existing entry of an allowed model`
              : `${field.displayName} embeds an entry that doesn't exist or isn't allowed`,
        });
      }
    }
    // Rich text: embedded assets and component items (lib/richTextEmbeds.ts).
    if (field.type === "richText") {
      const wasEmbedded = wasItems.flatMap((item) => {
        const parsed = parseRichText(item);
        return "document" in parsed
          ? richTextComponents(parsed.document).map((embedded) => embedded.data)
          : [];
      });
      errors.push(
        ...(await richTextEmbedIssues(
          ctx,
          field,
          value,
          environmentId,
          `${prefix}${field.apiId}`,
          async (component, itemData, itemPrefix) =>
            wasEmbedded.some((data) => isDeepEqual(data, itemData))
              ? []
              : await checkReferences(ctx, component, environmentId, itemData, itemPrefix),
          was,
        )),
      );
    }
  }
  return errors;
}

/**
 * Tells the environment's webhooks about a change to an entry. `stage` is null for deletes;
 * the entry's data is read (in the stage) only if a webhook wants it.
 */
async function emitEntryEvent(
  ctx: MutationCtx,
  args: {
    event: "entry.create" | "entry.update" | "entry.publish" | "entry.unpublish" | "entry.delete";
    environment: Doc<"environments">;
    snapshot: SchemaSnapshot;
    entry: Doc<"entries">;
    model: ModelDef;
    stage: string | null;
    locales?: string[];
    actorId: string;
    /** Two-way references: the entries whose inverse fields the write changed (lib/inverseRefs.ts). */
    affected?: Id<"entries">[];
  },
) {
  const { environment, snapshot, entry, stage } = args;
  // Change feed: every write is also a numbered change of the environment (lib/changes.ts).
  await recordEntryChange(ctx, args);
  // Two-way references: cached reads of the entries on the inverse side are stale too.
  const affected = args.affected ?? [];
  if (affected.length > 0) {
    await enqueuePurge(ctx, environment._id, affected.map(cacheTag.entry), args.event);
  }
  // The default locale's view, unless the event concerns only other locales.
  const locale =
    !args.locales || args.locales.includes(environment.defaultLocale)
      ? environment.defaultLocale
      : (args.locales[0] ?? environment.defaultLocale);
  await emitWebhookEvent(ctx, {
    environment,
    event: args.event,
    actorId: args.actorId,
    entry: {
      id: entry._id,
      modelId: args.model.id,
      modelApiId: args.model.apiId,
      stage,
      ...(args.locales ? { locales: args.locales } : {}),
    },
    ...(affected.length > 0 ? { affectedEntryIds: affected } : {}),
    ...(stage && args.event !== "entry.unpublish"
      ? {
          loadData: async () =>
            (
              await describeEntry(ctx, {
                entry,
                snapshot,
                stage,
                chain: localeChain(environment, locale),
                guard: null,
              })
            )?.data,
        }
      : {}),
  });
}

/**
 * Creates an entry of `modelApiId` whose DRAFT holds `data` (fields left out get their initial
 * value) in `locale`, or the default locale. Every check runs before anything is written.
 */
export async function createEntry(
  ctx: MutationCtx,
  args: {
    environment: Doc<"environments">;
    userId: string;
    modelApiId: string;
    locale?: string | undefined;
    data: Record<string, unknown>;
  },
): Promise<Id<"entries">> {
  const { environment, userId } = args;
  const snapshot = await loadSnapshot(ctx, environment._id);
  const model = getModelByApiId(snapshot, args.modelApiId);
  if (model.kind === "component") {
    fail("VALIDATION_FAILED", `"${model.apiId}" is a component; it has no entries of its own`);
  }
  // Content freeze: creating an entry edits drafts of its model (lib/freezes.ts).
  await assertWritable(ctx, { environment, modelId: model.id, action: "edit", userId });
  if (model.kind === "singleton") {
    const existing = await ctx.db
      .query("entries")
      .withIndex("by_env_model", (q) =>
        q.eq("environmentId", environment._id).eq("modelId", model.id),
      )
      // Trash: a trashed singleton entry doesn't count (lib/trash.ts).
      .filter((q) => q.eq(q.field("deletedAt"), undefined))
      .first();
    if (existing)
      fail("SINGLETON_EXISTS", `"${model.apiId}" already has its entry`, {
        entryId: existing._id,
      });
  }
  const locale = args.locale ?? environment.defaultLocale;
  assertLocale(environment, locale);

  // Two-way references: inverse fields store nothing; their values link the owning entries to
  // the new entry once it exists (lib/inverseWrites.ts).
  const { own: input, edits: inverseEdits } = splitInverseInput(model, args.data);
  const apiData: ApiData = {};
  for (const field of model.fields) {
    if (field.initialValue !== undefined) apiData[field.apiId] = field.initialValue;
  }
  Object.assign(apiData, input);
  fillSlugs(model, apiData, await actorGuard(ctx, environment, userId, snapshot));
  // Slug templates, through references too (lib/slugTemplates.ts).
  const slugOutputs = await fillTemplatedSlugs(ctx, {
    environment,
    userId,
    snapshot,
    model,
    locale,
    outputs: { neutral: {}, localized: {} },
    data: apiData,
  });
  const result = validateEntryData(model, snapshot, apiData, { mode: "draft" });
  const guard = await actorGuard(ctx, environment, userId, snapshot);
  if (!result.ok) failValidation(visibleIssues(guard, model, result.errors));
  // Custom validators that run on drafts, in their sandbox (lib/customValidators.ts).
  const customErrors = await customValidationIssues(ctx, {
    environmentId: environment._id,
    model,
    snapshot,
    data: apiData,
    locale,
    mode: "draft",
  });
  if (customErrors.length > 0) failValidation(visibleIssues(guard, model, customErrors));
  const referenceErrors = await checkReferences(ctx, model, environment._id, apiData);
  if (referenceErrors.length > 0) failValidation(referenceErrors);
  // Two-way references: an entry whose inverse field takes one entry can't get a second.
  const cardinalityErrors = await inverseCardinalityIssues(ctx, {
    snapshot,
    model,
    entryId: null,
    data: apiData,
  });
  if (cardinalityErrors.length > 0) failValidation(cardinalityErrors);
  // Taxonomies: terms named by apiId become ids, then leaf-only and subtree rules (lib/taxonomies.ts).
  const termErrors = await resolveTaxonomyTerms(ctx, model, environment._id, apiData);
  if (termErrors.length > 0) failValidation(termErrors);
  // Content permissions: the role's rules and field access (lib/contentRules.ts).
  await assertCanEdit(ctx, {
    environment,
    userId,
    snapshot,
    model,
    action: "create",
    locale,
    current: null,
    after: apiData,
    input,
  });

  const now = Date.now();
  const entryId = await ctx.db.insert("entries", {
    projectId: environment.projectId,
    environmentId: environment._id,
    modelId: model.id,
    createdBy: userId,
    updatedBy: userId,
    updatedAt: now,
    revision: 0,
  });
  const entry = (await ctx.db.get(entryId)) as Doc<"entries">;
  // Localized components (docs/LOCALIZATION.md): items get ids, then the structure goes to "*"
  // and the locale's own values (overlays included) to its document.
  const stored = withItemIds(model, snapshot, toStored(model, snapshot, apiData));
  const { neutral, localized } = splitLocalized(model, snapshot, stored);
  const write = { entry, stage: DRAFT, model, snapshot, userId, now };
  await writeDocument(ctx, {
    ...write,
    locale: NEUTRAL_LOCALE,
    data: neutral,
    slugOutputs: slugOutputs.neutral,
  });
  await writeDocument(ctx, {
    ...write,
    locale,
    data: localized,
    slugOutputs: slugOutputs.localized,
  });
  await recordDraft(ctx, { entryId, locale, data: stored, userId, now });
  await audit(ctx, {
    projectId: environment.projectId,
    environmentId: environment._id,
    actorId: userId,
    action: "entry.create",
    targetType: "entry",
    targetId: entryId,
    details: { model: model.apiId, locale },
  });
  await emitEntryEvent(ctx, {
    event: "entry.create",
    environment,
    snapshot,
    entry,
    model,
    stage: DRAFT,
    locales: [locale],
    actorId: userId,
  });
  await editInverseFields(ctx, {
    entry,
    environment,
    userId,
    snapshot,
    model,
    locale,
    edits: inverseEdits,
  });
  return entryId;
}

/** Saves within this long of an author's last snapshot (same locale) update it. */
export const DRAFT_HISTORY_WINDOW_MS = 5 * 60 * 1000;

/** Records the draft in the author's history, coalescing saves into 5-minute snapshots. */
async function recordDraft(
  ctx: MutationCtx,
  args: {
    entryId: Id<"entries">;
    locale: string;
    data: Record<string, unknown>;
    userId: string;
    now: number;
  },
) {
  const latest = await ctx.db
    .query("draftHistory")
    .withIndex("by_entry_author", (q) => q.eq("entryId", args.entryId).eq("createdBy", args.userId))
    .order("desc")
    .first();
  if (
    latest &&
    // An agent's rows stay its own, so each can be undone (lib/agentChanges.ts).
    latest.source === undefined &&
    latest.locale === args.locale &&
    args.now - latest._creationTime < DRAFT_HISTORY_WINDOW_MS
  ) {
    await ctx.db.patch(latest._id, { data: args.data, updatedAt: args.now });
    return;
  }
  await ctx.db.insert("draftHistory", {
    entryId: args.entryId,
    locale: args.locale,
    data: args.data,
    createdBy: args.userId,
    updatedAt: args.now,
  });
}

export interface EntryAction {
  entry: Doc<"entries">;
  environment: Doc<"environments">;
  userId: string;
}

/**
 * Merges `data` into the entry's DRAFT in `locale`; fails before writing when it's invalid.
 * A component field with a value in `bases` (what the saver's editor last saw of it, the
 * locale's own view) merges three ways onto the stored one (core componentMerge.ts), so a
 * concurrent save of other blocks or inner fields survives; other fields replace what's
 * stored. Returns where both changed the same value and this save won (paths, as
 * `mergeComponentValue` names them).
 */
export async function updateDraft(
  ctx: MutationCtx,
  args: EntryAction & {
    locale: string;
    data: Record<string, unknown>;
    bases?: Record<string, unknown> | undefined;
    /** AI-10: the fields (apiIds) of `data` an agent set; recorded so they can be undone. */
    agentFields?: readonly string[] | undefined;
  },
): Promise<string[]> {
  const { entry, environment, userId } = args;
  assertNotTrashed(entry); // Trash (lib/trash.ts)
  // Content freeze: editing drafts of the model may be frozen (lib/freezes.ts).
  await assertWritable(ctx, {
    environment,
    modelId: entry.modelId,
    action: "edit",
    userId,
    entryId: entry._id,
  });
  // Review workflows: a step can lock drafts, per locale if so (lib/workflows.ts).
  await assertEditable(ctx, { entry, environment, locale: args.locale });
  assertLocale(environment, args.locale);
  const snapshot = await loadSnapshot(ctx, environment._id);
  const model = modelById(snapshot, entry.modelId);
  // Two-way references: inverse fields store nothing; their values save the owning entries
  // instead (lib/inverseWrites.ts). A save of inverse fields alone leaves this entry as it is.
  const { own, edits: inverseEdits } = splitInverseInput(model, args.data);
  const input = await withoutHiddenBlanks(ctx, {
    environment,
    userId,
    snapshot,
    model,
    input: own,
  });
  await editInverseFields(ctx, {
    entry,
    environment,
    userId,
    snapshot,
    model,
    locale: args.locale,
    edits: inverseEdits,
  });
  if (inverseEdits.length > 0 && Object.keys(input).length === 0) return [];

  const neutralDoc = await getDocument(ctx, entry._id, DRAFT, NEUTRAL_LOCALE);
  const localeDoc = await getDocument(ctx, entry._id, DRAFT, args.locale);
  // The locale's own view: shared values plus its own localized ones, without fallbacks.
  const current = toApi(
    model,
    snapshot,
    mergeLocalized(
      model,
      snapshot,
      neutralDoc?.data ?? {},
      localeDoc ? [{ locale: args.locale, data: localeDoc.data }] : [],
    ),
  );
  const { data, conflicts } = args.bases
    ? mergeComponentEdits(model, snapshot, { data: input, bases: args.bases, current })
    : { data: input, conflicts: [] };
  const apiData: ApiData = { ...current, ...data };
  fillSlugs(model, apiData, await actorGuard(ctx, environment, userId, snapshot));
  // Slug templates: kept in step while they hold the template's last output (lib/slugTemplates.ts).
  const slugOutputs = await fillTemplatedSlugs(ctx, {
    environment,
    userId,
    snapshot,
    model,
    locale: args.locale,
    outputs: {
      neutral: neutralDoc?.slugOutputs ?? {},
      localized: localeDoc?.slugOutputs ?? {},
    },
    data: apiData,
  });
  const result = validateEntryData(model, snapshot, apiData, { mode: "draft" });
  const guard = await actorGuard(ctx, environment, userId, snapshot);
  const read = { modelId: model.id, locale: args.locale, stage: DRAFT, data: current };
  const sees = { readable: guard.allows("read", read), given: data };
  if (!result.ok) failValidation(visibleIssues(guard, model, result.errors, sees));
  // Custom validators that run on drafts, in their sandbox (lib/customValidators.ts).
  const customErrors = await customValidationIssues(ctx, {
    environmentId: environment._id,
    model,
    snapshot,
    data: apiData,
    locale: args.locale,
    mode: "draft",
  });
  if (customErrors.length > 0) failValidation(visibleIssues(guard, model, customErrors, sees));
  // Only what this save changed, so old data that broke a rule since can't block other edits.
  const referenceErrors = await checkReferences(ctx, model, environment._id, data, "", current);
  if (referenceErrors.length > 0) failValidation(referenceErrors);
  // Two-way references: an entry whose inverse field takes one entry can't get a second.
  const cardinalityErrors = await inverseCardinalityIssues(ctx, {
    snapshot,
    model,
    entryId: entry._id,
    data,
    before: current,
  });
  if (cardinalityErrors.length > 0) failValidation(cardinalityErrors);
  // Taxonomies: the changed terms only, so a term deleted since can't block other edits.
  const termErrors = await resolveTaxonomyTerms(
    ctx,
    model,
    environment._id,
    apiData,
    Object.keys(data),
  );
  if (termErrors.length > 0) failValidation(termErrors);
  // Content permissions: the role's rules and field access (lib/contentRules.ts).
  await assertCanEdit(ctx, {
    environment,
    userId,
    snapshot,
    model,
    action: "update",
    locale: args.locale,
    current,
    before: localeDoc ? current : undefined,
    after: apiData,
    input: data,
  });

  const now = Date.now();
  const stored = withItemIds(model, snapshot, toStored(model, snapshot, apiData));
  const { neutral, localized } = splitLocalized(model, snapshot, stored);
  // Review workflows: shared values are locked while any governed locale is (lib/workflows.ts).
  await assertSharedEditable(ctx, {
    entry,
    environment,
    before: neutralDoc?.data ?? {},
    after: neutral,
  });
  const write = { entry, stage: DRAFT, model, snapshot, userId, now };
  await writeDocument(ctx, {
    ...write,
    locale: NEUTRAL_LOCALE,
    data: neutral,
    slugOutputs: slugOutputs.neutral,
  });
  await writeDocument(ctx, {
    ...write,
    locale: args.locale,
    data: localized,
    slugOutputs: slugOutputs.localized,
  });
  // Items removed from the structure lose their values in every locale (docs/LOCALIZATION.md).
  await pruneStageOverlays(ctx, { entryId: entry._id, stage: DRAFT, model, snapshot, neutral });
  // Agent changes (lib/agentChanges.ts): an agent's fields get an undoable row of their own.
  const agentFields = (args.agentFields ?? []).filter((apiId) => apiId in data);
  if (agentFields.length > 0) {
    await recordAgentDraft(ctx, {
      entry,
      model,
      locale: args.locale,
      fields: agentFields,
      before: current,
      stored,
      userId,
      now,
    });
  }
  if (agentFields.length < Object.keys(data).length) {
    await recordDraft(ctx, { entryId: entry._id, locale: args.locale, data: stored, userId, now });
  }
  // Activity feed: consecutive saves by one person count on one row (lib/activity.ts).
  await recordEdit(ctx, { entry, locale: args.locale, actorId: userId });
  await ctx.db.patch(entry._id, { updatedAt: now, updatedBy: userId });
  await emitEntryEvent(ctx, {
    event: "entry.update",
    environment,
    snapshot,
    entry,
    model,
    stage: DRAFT,
    locales: [args.locale],
    actorId: userId,
  });
  return conflicts;
}

/**
 * Copies the DRAFT (all its locales, or `locales`) to `toStage` (PUBLISHED by default) and
 * records a version. Every check runs before anything is written; returns the new revision.
 * When the stage already holds exactly the draft's shared and selected locales' content, nothing
 * is written (no version, audit row or event) and the entry's current revision is returned.
 *
 * `sharedOnly` copies just the values every locale shares, for a stage that holds nothing else
 * (lib/migrations.ts). They show in every locale, so the checks on who may publish cover all.
 */
export async function publishEntry(
  ctx: MutationCtx,
  args: EntryAction & {
    locales?: string[] | undefined;
    toStage?: string | undefined;
    sharedOnly?: boolean | undefined;
  },
): Promise<number> {
  const { entry, environment, userId } = args;
  assertNotTrashed(entry); // Trash (lib/trash.ts)
  assertLocales(environment, args.locales);
  const toStage = args.toStage ?? PUBLISHED;
  if (toStage === DRAFT || !environment.stages.some((stage) => stage.apiId === toStage)) {
    fail("VALIDATION_FAILED", `Can't publish to stage "${toStage}"`);
  }
  // Stages: the caller's role may be limited to some stages (lib/stages.ts).
  await assertCanPublishToStage(ctx, { projectId: entry.projectId, userId, stage: toStage });
  // Content freeze: publishing to this stage may be frozen (lib/freezes.ts).
  await assertWritable(ctx, {
    environment,
    modelId: entry.modelId,
    action: "publish",
    stage: toStage,
    userId,
    entryId: entry._id,
  });
  // Review workflows: under a workflow, publishing happens through its steps (lib/workflows.ts).
  await assertPublishAllowed(ctx, { entry, environment, userId, toStage, locales: args.locales });
  const snapshot = await loadSnapshot(ctx, environment._id);
  const model = modelById(snapshot, entry.modelId);
  const draftDocs = await ctx.db
    .query("entryDocuments")
    .withIndex("by_entry_stage_locale", (q) => q.eq("entryId", entry._id).eq("stage", DRAFT))
    .collect();
  const neutral = draftDocs.find((doc) => doc.locale === NEUTRAL_LOCALE);
  if (!neutral) fail("NOT_FOUND", "The entry has no draft");
  const localeDocs = draftDocs.filter((doc) => doc.locale !== NEUTRAL_LOCALE);
  const locales = args.sharedOnly ? [] : (args.locales ?? localeDocs.map((doc) => doc.locale));
  const selected = locales.map((locale) => {
    const doc = localeDocs.find((candidate) => candidate.locale === locale);
    if (!doc) fail("VALIDATION_FAILED", `The draft has no "${locale}" content`);
    return doc;
  });
  // Content permissions: the role's rules, per published locale (lib/contentRules.ts).
  await assertCanActOnEntry(ctx, { ...args, action: "publish", stage: toStage });

  // Every problem at once (PUB-08, lib/publishIssues.ts): each locale's validation, reference
  // rules, banned terms and unique values taken in the target stage, then the shared ones'.
  const issues = new PublishIssues();
  const unique = { model, environmentId: environment._id, stage: toStage, entryId: entry._id };
  const uniqueIssues = (conflicts: UniqueConflict[]) =>
    conflicts.map(({ field, message }) => ({ path: field.apiId, code: "unique", message }));
  // Content permissions: problems with what the publisher can't see are told without the value.
  const guard = await actorGuard(ctx, environment, userId, snapshot);
  let readsShared = selected.length === 0;
  for (const doc of selected) {
    const merged = mergeLocalized(model, snapshot, neutral.data, [
      { locale: doc.locale, data: doc.data },
    ]);
    const apiData = toApi(model, snapshot, merged);
    const at = { locale: doc.locale, model, snapshot, data: apiData };
    const read = { modelId: model.id, locale: doc.locale, stage: DRAFT, data: apiData };
    const readable = guard.allows("read", read);
    readsShared ||= readable;
    const visible = (found: ValidationIssue[]) => visibleIssues(guard, model, found, { readable });
    const result = validateEntryData(model, snapshot, apiData, { mode: "publish" });
    if (!result.ok) issues.add(visible(result.errors), at);
    // References: targets still exist (not trashed) in allowed models; assets still allowed.
    issues.add(visible(await checkReferences(ctx, model, environment._id, apiData)), at);
    // Brand kit: banned terms block publishing when the kit says so (lib/brandKit.ts).
    const terms = { environmentId: environment._id, model, snapshot, locale: doc.locale };
    issues.add(visible(await bannedTermIssues(ctx, { ...terms, data: apiData })), at);
    // Custom validators that run on publish (lib/customValidators.ts).
    const custom = { ...terms, data: apiData, mode: "publish" as const };
    issues.add(visible(await customValidationIssues(ctx, custom)), at);
    const conflicts = await uniqueConflicts(ctx, { ...unique, locale: doc.locale, data: doc.data });
    issues.add(visible(uniqueIssues(conflicts)), at);
  }
  const shared = { ...unique, locale: NEUTRAL_LOCALE, data: neutral.data };
  const taken = uniqueIssues(await uniqueConflicts(ctx, shared));
  issues.add(visibleIssues(guard, model, taken, { readable: readsShared }));
  issues.failIfAny();

  const stageDocs = await ctx.db
    .query("entryDocuments")
    .withIndex("by_entry_stage_locale", (q) => q.eq("entryId", entry._id).eq("stage", toStage))
    .collect();
  const unchanged = [neutral, ...selected].every((doc) => {
    const current = stageDocs.find((candidate) => candidate.locale === doc.locale);
    return current !== undefined && isDeepEqual(current.data, doc.data);
  });
  if (unchanged) return entry.revision;

  const now = Date.now();
  const revision = entry.revision + 1;
  // Two-way references: what the stage links to before and after (lib/inverseRefs.ts).
  const linked = { snapshot, model, entryId: entry._id, stage: toStage };
  const linkedBefore = await pairedTargets(ctx, linked);
  for (const doc of [neutral, ...selected]) {
    await writeDocument(ctx, {
      entry,
      stage: toStage,
      locale: doc.locale,
      data: doc.data,
      model,
      snapshot,
      userId,
      now,
      publishedAt: now,
    });
    await ctx.db.insert("entryVersions", {
      projectId: entry.projectId,
      environmentId: entry.environmentId,
      entryId: entry._id,
      revision,
      stage: toStage,
      locale: doc.locale,
      data: doc.data,
      createdBy: userId,
    });
  }
  // Locales not published now keep their documents in the stage; the new structure may have
  // dropped items they hold values of (docs/LOCALIZATION.md).
  await pruneStageOverlays(ctx, {
    entryId: entry._id,
    stage: toStage,
    model,
    snapshot,
    neutral: neutral.data,
  });
  await ctx.db.patch(entry._id, { revision, firstPublishedAt: entry.firstPublishedAt ?? now });
  await audit(ctx, {
    projectId: entry.projectId,
    environmentId: entry.environmentId,
    actorId: userId,
    action: "entry.publish",
    targetType: "entry",
    targetId: entry._id,
    details: { stage: toStage, locales, revision },
  });
  await emitEntryEvent(ctx, {
    event: "entry.publish",
    environment,
    snapshot,
    entry,
    model,
    stage: toStage,
    locales,
    actorId: userId,
    affected: changedTargets(linkedBefore, await pairedTargets(ctx, linked)),
  });
  return revision;
}

export async function unpublishEntry(
  ctx: MutationCtx,
  args: EntryAction & { fromStage?: string | undefined; locales?: string[] | undefined },
): Promise<void> {
  const { entry, environment, userId } = args;
  assertNotTrashed(entry); // Trash (lib/trash.ts)
  const fromStage = args.fromStage ?? PUBLISHED;
  if (fromStage === DRAFT) fail("VALIDATION_FAILED", "Delete the entry to remove its draft");
  assertLocales(environment, args.locales);
  // Stages: the stage must exist, and the caller's role may be limited to some (lib/stages.ts).
  if (!environment.stages.some((stage) => stage.apiId === fromStage)) {
    fail("VALIDATION_FAILED", `Can't unpublish from stage "${fromStage}"`);
  }
  await assertCanPublishToStage(ctx, { projectId: entry.projectId, userId, stage: fromStage });
  // Content freeze: unpublishing from this stage may be frozen (lib/freezes.ts).
  await assertWritable(ctx, {
    environment,
    modelId: entry.modelId,
    action: "unpublish",
    stage: fromStage,
    userId,
    entryId: entry._id,
  });
  // Content permissions: the role's rules, per unpublished locale (lib/contentRules.ts).
  await assertCanActOnEntry(ctx, { ...args, action: "unpublish", stage: fromStage });
  const docs = await ctx.db
    .query("entryDocuments")
    .withIndex("by_entry_stage_locale", (q) => q.eq("entryId", entry._id).eq("stage", fromStage))
    .collect();
  const { locales } = args;
  const snapshot = await loadSnapshot(ctx, environment._id);
  const model = snapshot.models.find((candidate) => candidate.id === entry.modelId);
  // Two-way references: the entries the stage stops linking to (lib/inverseRefs.ts).
  const linked = model ? { snapshot, model, entryId: entry._id, stage: fromStage } : null;
  const linkedBefore = linked ? await pairedTargets(ctx, linked) : [];
  for (const doc of docs) {
    if (!locales || locales.includes(doc.locale)) await deleteDocument(ctx, doc);
  }
  await audit(ctx, {
    projectId: entry.projectId,
    environmentId: entry.environmentId,
    actorId: userId,
    action: "entry.unpublish",
    targetType: "entry",
    targetId: entry._id,
    details: { stage: fromStage, ...(locales ? { locales } : {}) },
  });
  if (model && linked) {
    await emitEntryEvent(ctx, {
      event: "entry.unpublish",
      environment,
      snapshot,
      entry,
      model,
      stage: fromStage,
      ...(locales ? { locales } : {}),
      actorId: userId,
      affected: changedTargets(linkedBefore, await pairedTargets(ctx, linked)),
    });
  }
}

export async function removeEntry(ctx: MutationCtx, args: EntryAction): Promise<void> {
  const { entry, environment, userId } = args;
  // Content permissions: the role's rules, in every locale (lib/contentRules.ts).
  await assertCanActOnEntry(ctx, { entry, environment, userId, action: "delete" });
  // Content freeze: deleting edits the draft and unpublishes every stage (lib/freezes.ts).
  await assertWritable(ctx, {
    environment,
    modelId: entry.modelId,
    action: "delete",
    userId,
    entryId: entry._id,
  });
  // Hierarchies: an entry with children stays until they move or go (lib/hierarchy.ts).
  await assertNoChildren(ctx, entry);
  const snapshot = await loadSnapshot(ctx, environment._id);
  const model = snapshot.models.find((candidate) => candidate.id === entry.modelId);
  // Two-way references: the entries its published stages link to lose it (lib/inverseRefs.ts).
  const affected = model
    ? await pairedTargets(ctx, { snapshot, model, entryId: entry._id, stage: null })
    : [];
  // Trash: deleting moves the entry to the trash; it's purged later (lib/trash.ts).
  await moveToTrash(ctx, args);
  await audit(ctx, {
    projectId: entry.projectId,
    environmentId: entry.environmentId,
    actorId: userId,
    action: "entry.delete",
    targetType: "entry",
    targetId: entry._id,
    details: { modelId: entry.modelId },
  });
  if (model) {
    await emitEntryEvent(ctx, {
      event: "entry.delete",
      environment,
      snapshot,
      entry,
      model,
      stage: null,
      actorId: userId,
      affected,
    });
  }
}
