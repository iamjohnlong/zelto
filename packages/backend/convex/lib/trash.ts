import {
  type ApiData,
  localizationDrift,
  type ModelDef,
  mergeLocalized,
  pruneOverlays,
  replayLocalizedToggles,
  type SchemaSnapshot,
  type StoredData,
  toApi,
} from "@zelto/core";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { requirePermission } from "./access";
import { audit } from "./audit";
import { recordPurge, recordRestore } from "./changes";
import { actorGuard, type ContentGuard, deny } from "./contentRules";
import { cacheTag, enqueuePurge } from "./delivery";
import {
  deleteDocument,
  deleteEntryEverywhere,
  mergeLocales,
  NEUTRAL_LOCALE,
  stageDocuments,
  uniqueConflicts,
  writeDocument,
} from "./entryStore";
import { localeChain } from "./entryView";
import type { EntryAction } from "./entryWrites";
import { fail } from "./errors";
import { assertWritable } from "./freezes";
import { pairedTargets } from "./inverseRefs";
import { forgetPurgedEntry } from "./publishing";
import { loadSnapshot } from "./snapshot";
import { assertCanPublishToStage } from "./stages";
import { emitWebhookEvent } from "./webhooks";
import { assertPublishAllowed } from "./workflows";

/**
 * The trash. Deleting an entry moves its documents (every stage and locale) into
 * `trashedDocuments` and marks the `entries` row with `deletedAt`; the documents' index and
 * reference rows go with them, so no list, API, search or reference sees the entry. Its id, its
 * published versions and its draft history stay, so a restore brings it back as it was and
 * references to it resolve again. After the restore window a cron purges it for good.
 */

const DRAFT = "DRAFT";
const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_TRASH_RETENTION_DAYS = 30;

/** How long trashed entries stay restorable: `ZELTO_TRASH_RETENTION_DAYS`, else 30 days. */
export function trashRetentionMs(): number {
  const days = Number(process.env.ZELTO_TRASH_RETENTION_DAYS);
  return (Number.isFinite(days) && days > 0 ? days : DEFAULT_TRASH_RETENTION_DAYS) * DAY_MS;
}

/** Fails for an entry in the trash: it has to be restored before anything else changes it. */
export function assertNotTrashed(entry: Doc<"entries">): void {
  if (entry.deletedAt !== undefined) {
    fail("NOT_FOUND", "The entry is in the trash; restore it first");
  }
}

/** Moves an entry's documents to the trash and marks it deleted. */
export async function moveToTrash(ctx: MutationCtx, args: EntryAction): Promise<void> {
  const { entry, environment, userId } = args;
  assertNotTrashed(entry);
  const docs = await ctx.db
    .query("entryDocuments")
    .withIndex("by_entry_stage_locale", (q) => q.eq("entryId", entry._id))
    .collect();
  const snapshot = await loadSnapshot(ctx, environment._id);
  const model = snapshot.models.find((candidate) => candidate.id === entry.modelId);
  const titleField = model?.fields.find((field) => field.id === model.titleFieldId);
  const draft = model
    ? mergeLocales(
        model,
        snapshot,
        docs.filter((doc) => doc.stage === DRAFT),
        [environment.defaultLocale, ...environment.locales.map((locale) => locale.code)],
      )
    : {};
  const title = titleField ? draft[titleField.id] : undefined;

  for (const doc of docs) {
    await ctx.db.insert("trashedDocuments", {
      entryId: entry._id,
      stage: doc.stage,
      locale: doc.locale,
      data: doc.data,
      updatedAt: doc.updatedAt,
      updatedBy: doc.updatedBy,
      ...(doc.publishedAt === undefined ? {} : { publishedAt: doc.publishedAt }),
      // Slug templates: the draft's last outputs go along, so a restored slug still follows.
      ...(doc.slugOutputs === undefined ? {} : { slugOutputs: doc.slugOutputs }),
    });
    await deleteDocument(ctx, doc);
  }
  const now = Date.now();
  await ctx.db.insert("trash", {
    projectId: entry.projectId,
    environmentId: entry.environmentId,
    entryId: entry._id,
    modelId: entry.modelId,
    title: typeof title === "string" && title !== "" ? title : null,
    stages: [
      ...new Set(
        docs
          .filter((doc) => doc.locale === NEUTRAL_LOCALE && doc.stage !== DRAFT)
          .map((doc) => doc.stage),
      ),
    ],
    deletedAt: now,
    deletedBy: userId,
  });
  await ctx.db.patch(entry._id, { deletedAt: now, deletedBy: userId });
}

/**
 * The trashed documents of one stage laid out for the model as it is now: fields deleted since
 * are dropped, and a field whose localization changed meanwhile moves between the neutral
 * document and the default locale's, as the schema change did for live entries. Component
 * fields and the fields inside components move like the schema change moved live entries:
 * the changes are read off where values sit (`localizationDrift`) and replayed
 * (`replayLocalizedToggles`, docs/LOCALIZATION.md).
 */
function layOut(
  model: ModelDef,
  snapshot: SchemaSnapshot,
  docs: readonly Doc<"trashedDocuments">[],
  environment: Doc<"environments">,
): Map<string, StoredData> {
  const { defaultLocale } = environment;
  const neutralDoc = docs.find((doc) => doc.locale === NEUTRAL_LOCALE);
  const defaultDoc = docs.find((doc) => doc.locale === defaultLocale);
  const laid = new Map<string, StoredData>([[NEUTRAL_LOCALE, {}]]);
  for (const doc of docs) if (doc.locale !== NEUTRAL_LOCALE) laid.set(doc.locale, {});
  const put = (locale: string, fieldId: string, value: unknown) => {
    const data = laid.get(locale) ?? {};
    data[fieldId] = value;
    laid.set(locale, data);
  };
  const trashed = stageDocuments(docs);
  const stage = replayLocalizedToggles({
    modelId: model.id,
    after: snapshot,
    toggles: localizationDrift(model, snapshot, trashed),
    docs: trashed,
    defaultLocale,
    chains: Object.fromEntries(
      environment.locales.map((locale) => [locale.code, [locale.code, ...locale.fallbacks]]),
    ),
  });
  for (const field of model.fields) {
    if (field.type === "component") continue;
    if (field.localized) {
      let found = false;
      for (const doc of docs) {
        if (doc.locale === NEUTRAL_LOCALE || !(field.id in doc.data)) continue;
        put(doc.locale, field.id, doc.data[field.id]);
        found = true;
      }
      if (!found && neutralDoc && field.id in neutralDoc.data) {
        put(defaultLocale, field.id, neutralDoc.data[field.id]);
      }
    } else if (neutralDoc && field.id in neutralDoc.data) {
      put(NEUTRAL_LOCALE, field.id, neutralDoc.data[field.id]);
    } else if (defaultDoc && field.id in defaultDoc.data) {
      put(NEUTRAL_LOCALE, field.id, defaultDoc.data[field.id]);
    }
  }
  // Component values (structure, overlays, localized copies) as laid out for the schema now.
  for (const field of model.fields) {
    if (field.type !== "component") continue;
    if (field.id in stage.neutral) put(NEUTRAL_LOCALE, field.id, stage.neutral[field.id]);
    for (const [locale, data] of Object.entries(stage.locales)) {
      if (field.id in data) put(locale, field.id, data[field.id]);
    }
  }
  const structure = laid.get(NEUTRAL_LOCALE) ?? {};
  for (const [locale, data] of laid) {
    if (locale === NEUTRAL_LOCALE) continue;
    const pruned = pruneOverlays(model, snapshot, structure, data);
    if (pruned) laid.set(locale, pruned);
  }
  return laid;
}

/** A trashed entry's documents, every stage and locale. */
export async function trashedDocs(
  ctx: QueryCtx | MutationCtx,
  entryId: Id<"entries">,
): Promise<Doc<"trashedDocuments">[]> {
  return await ctx.db
    .query("trashedDocuments")
    .withIndex("by_entry", (q) => q.eq("entryId", entryId))
    .collect();
}

/** A trashed entry's content in one stage and locale, as content rules judge it. */
interface TrashedContent {
  /** Undefined when the stage has no locale's document. */
  locale: string | undefined;
  /** By apiId, as a restore would lay it out; empty when the model is gone. */
  shown: ApiData;
  /**
   * `shown` for rules to judge. Undefined when the entry holds values of a deleted field (or the
   * model is gone): a condition may be on that field, so only rules without conditions can allow
   * anything on it.
   */
  data: ApiData | undefined;
}

/** One stage of a trashed entry (`docs`: that stage's documents), per locale. */
function trashedContents(
  model: ModelDef | undefined,
  snapshot: SchemaSnapshot,
  docs: readonly Doc<"trashedDocuments">[],
  environment: Doc<"environments">,
  withFallbacks: boolean,
): TrashedContent[] {
  const codes = docs.map((doc) => doc.locale).filter((locale) => locale !== NEUTRAL_LOCALE);
  const locales = codes.length > 0 ? codes : [undefined];
  if (!model) return locales.map((locale) => ({ locale, shown: {}, data: undefined }));
  const known = docs.every((doc) =>
    Object.keys(doc.data).every((id) => model.fields.some((field) => field.id === id)),
  );
  const laid = layOut(model, snapshot, docs, environment);
  const neutral = laid.get(NEUTRAL_LOCALE) ?? {};
  return locales.map((locale) => {
    const chain = !locale ? [] : withFallbacks ? localeChain(environment, locale) : [locale];
    const layers = chain.flatMap((code) => {
      const data = laid.get(code);
      return data ? [{ locale: code, data }] : [];
    });
    const shown = toApi(model, snapshot, mergeLocalized(model, snapshot, neutral, layers));
    return { locale, shown, data: known ? shown : undefined };
  });
}

/**
 * What a restricted reader sees of a trashed entry with these `docs`: null when they can't read
 * its draft (or, without a draft, another stage) in any locale; else its title from the first
 * locale they can, null when it's hidden from them.
 */
export function readTrashed(args: {
  row: Doc<"trash">;
  docs: readonly Doc<"trashedDocuments">[];
  environment: Doc<"environments">;
  snapshot: SchemaSnapshot;
  guard: ContentGuard;
}): { title: string | null } | null {
  const { row, docs, environment, snapshot, guard } = args;
  const model = snapshot.models.find((candidate) => candidate.id === row.modelId);
  const own = new Set(docs.map((doc) => doc.stage));
  const order = [environment.defaultLocale, ...environment.locales.map((locale) => locale.code)];
  const rank = (locale: string | undefined) => {
    const index = locale === undefined ? -1 : order.indexOf(locale);
    return index < 0 ? order.length : index;
  };
  for (const stage of own.has(DRAFT) ? [DRAFT] : own) {
    const readable = trashedContents(
      model,
      snapshot,
      docs.filter((doc) => doc.stage === stage),
      environment,
      true,
    )
      .filter(({ locale, data }) =>
        guard.allows("read", { modelId: row.modelId, stage, locale, data }),
      )
      .sort((a, b) => rank(a.locale) - rank(b.locale));
    if (readable.length === 0) continue;
    const titleField = model?.fields.find((field) => field.id === model.titleFieldId);
    const titles = readable.map(({ shown }) =>
      titleField ? guard.strip(row.modelId, shown)[titleField.apiId] : undefined,
    );
    const title = titles.find((value) => typeof value === "string" && value !== "");
    return { title: typeof title === "string" ? title : null };
  }
  return null;
}

/**
 * Restoring and purging need what deleting the entry did: the rules must allow `delete` in every
 * locale of its draft (lib/entryWrites.ts `removeEntry`).
 */
export async function assertCanDeleteTrashed(ctx: MutationCtx, args: EntryAction): Promise<void> {
  const { entry, environment, userId } = args;
  const guard = await actorGuard(ctx, environment, userId);
  const { snapshot } = guard;
  if (!snapshot) return;
  const model = snapshot.models.find((candidate) => candidate.id === entry.modelId);
  const docs = (await trashedDocs(ctx, entry._id)).filter((doc) => doc.stage === DRAFT);
  for (const { locale, data } of trashedContents(model, snapshot, docs, environment, false)) {
    if (!guard.allows("delete", { modelId: entry.modelId, locale, data })) {
      deny("delete", model, { locale });
    }
  }
}

/**
 * Putting a trashed entry back into the stages it was published to needs what publishing it
 * there does: the permission, the role's stages, no freeze, a workflow step that publishes there
 * (the one the entry comes back in, or an override role), and rules that allow `publish` in every
 * locale that comes back, judged on the content that does.
 */
async function assertCanRepublish(
  ctx: MutationCtx,
  args: EntryAction & {
    model: ModelDef;
    snapshot: SchemaSnapshot;
    stages: readonly { stage: string; docs: Doc<"trashedDocuments">[] }[];
  },
): Promise<void> {
  const { entry, environment, userId, model, snapshot } = args;
  if (args.stages.length === 0) return;
  await requirePermission(ctx, entry.projectId, "content:publish");
  const guard = await actorGuard(ctx, environment, userId, snapshot);
  for (const { stage, docs } of args.stages) {
    await assertCanPublishToStage(ctx, { projectId: entry.projectId, userId, stage });
    await assertWritable(ctx, {
      environment,
      modelId: model.id,
      action: "publish",
      stage,
      userId,
      entryId: entry._id,
    });
    const codes = docs.map((doc) => doc.locale).filter((locale) => locale !== NEUTRAL_LOCALE);
    await assertPublishAllowed(ctx, {
      entry,
      environment,
      userId,
      toStage: stage,
      // Content without a locale of its own is every locale's.
      locales: codes.length > 0 ? codes : environment.locales.map((locale) => locale.code),
    });
    if (!guard.restricted) continue;
    for (const { locale, data } of trashedContents(model, snapshot, docs, environment, false)) {
      if (!guard.allows("publish", { modelId: model.id, locale, stage, data })) {
        deny("publish", model, { locale, stage });
      }
    }
  }
}

export interface RestoreResult {
  /** Unique values another published entry took meanwhile: the draft needs a change. */
  conflicts: { field: string; value: string | number }[];
  /** Locales no longer configured, whose content was dropped. */
  droppedLocales: string[];
  /** Stages the entry was restored into. */
  stages: string[];
}

/**
 * Restores a trashed entry under its old id: always its draft, and with `published` the other
 * stages it was in (e.g. PUBLISHED) exactly as they were. Restoring a published state whose
 * unique values another entry took meanwhile fails with UNIQUE_VIOLATION before anything is
 * written; a draft-only restore succeeds and reports those conflicts instead. The draft coming
 * back counts as editing for content freezes; the other stages need what publishing does.
 */
export async function restoreFromTrash(
  ctx: MutationCtx,
  args: EntryAction & { published: boolean },
): Promise<RestoreResult> {
  const { entry, environment, userId } = args;
  const item = await ctx.db
    .query("trash")
    .withIndex("by_entry", (q) => q.eq("entryId", entry._id))
    .unique();
  if (!item || entry.deletedAt === undefined) fail("NOT_FOUND", "The entry isn't in the trash");
  const snapshot = await loadSnapshot(ctx, environment._id);
  const model = snapshot.models.find((candidate) => candidate.id === entry.modelId);
  if (!model) fail("NOT_FOUND", "The entry's model was deleted; it can't be restored");
  if (model.kind === "singleton") {
    const live = await ctx.db
      .query("entries")
      .withIndex("by_env_model", (q) =>
        q.eq("environmentId", environment._id).eq("modelId", model.id),
      )
      .filter((q) => q.eq(q.field("deletedAt"), undefined))
      .first();
    if (live) {
      fail("SINGLETON_EXISTS", `"${model.apiId}" already has its entry`, { entryId: live._id });
    }
  }

  const trashed = await trashedDocs(ctx, entry._id);
  const configured = new Set(environment.locales.map((locale) => locale.code));
  const droppedLocales = [
    ...new Set(
      trashed
        .map((doc) => doc.locale)
        .filter((locale) => locale !== NEUTRAL_LOCALE && !configured.has(locale)),
    ),
  ];
  const stageExists = (stage: string) => environment.stages.some((s) => s.apiId === stage);
  const stages = [
    DRAFT,
    ...(args.published
      ? [...new Set(trashed.map((doc) => doc.stage))].filter((s) => s !== DRAFT && stageExists(s))
      : []),
  ];
  const plans = stages.map((stage) => {
    const docs = trashed.filter((doc) => doc.stage === stage);
    const laid = layOut(model, snapshot, docs, environment);
    for (const locale of droppedLocales) laid.delete(locale);
    return {
      stage,
      laid,
      publishedAt: docs.find((doc) => doc.locale === NEUTRAL_LOCALE)?.publishedAt,
    };
  });

  // Every check runs before anything is written.
  await assertWritable(ctx, {
    environment,
    modelId: model.id,
    action: "edit",
    userId,
    entryId: entry._id,
  });
  await assertCanRepublish(ctx, {
    ...args,
    model,
    snapshot,
    stages: stages
      .filter((stage) => stage !== DRAFT)
      .map((stage) => ({
        stage,
        docs: trashed.filter((doc) => doc.stage === stage && !droppedLocales.includes(doc.locale)),
      })),
  });
  const unique = { model, environmentId: environment._id, entryId: entry._id };
  // Content permissions: a conflict names the field and its value, so only to who can see them.
  const guard = await actorGuard(ctx, environment, userId, snapshot);
  const readable = new Map<string, (string | undefined)[]>();
  const sees = (stage: string, locale: string, field: ModelDef["fields"][number]): boolean => {
    let locales = readable.get(stage);
    if (!locales) {
      const docs = trashed.filter((doc) => doc.stage === stage);
      locales = trashedContents(model, snapshot, docs, environment, true)
        .filter((content) =>
          guard.allows("read", {
            modelId: model.id,
            stage,
            locale: content.locale,
            data: content.data,
          }),
        )
        .map((content) => content.locale);
      readable.set(stage, locales);
    }
    if (guard.fields(model.id)[field.apiId] === "hidden") return false;
    return locale === NEUTRAL_LOCALE ? locales.length > 0 : locales.includes(locale);
  };
  for (const plan of plans) {
    if (plan.stage === DRAFT) continue;
    for (const [locale, data] of plan.laid) {
      const taken = await uniqueConflicts(ctx, { ...unique, stage: plan.stage, locale, data });
      const conflict = taken.find(({ field }) => sees(plan.stage, locale, field)) ?? taken[0];
      if (!conflict) continue;
      const { field, value, message } = conflict;
      if (sees(plan.stage, locale, field)) {
        fail("UNIQUE_VIOLATION", message, { field: field.apiId, value });
      }
      fail("UNIQUE_VIOLATION", "Another entry already uses one of this entry's unique values");
    }
  }
  const conflicts: RestoreResult["conflicts"] = [];
  const draft = plans.find((plan) => plan.stage === DRAFT);
  if (!args.published && draft && stageExists("PUBLISHED")) {
    for (const [locale, data] of draft.laid) {
      const taken = await uniqueConflicts(ctx, { ...unique, stage: "PUBLISHED", locale, data });
      for (const { field, value } of taken) {
        if (sees(DRAFT, locale, field)) conflicts.push({ field: field.apiId, value });
      }
    }
  }

  const now = Date.now();
  for (const plan of plans) {
    for (const [locale, data] of plan.laid) {
      const slugOutputs =
        plan.stage === DRAFT
          ? trashed.find((doc) => doc.stage === DRAFT && doc.locale === locale)?.slugOutputs
          : undefined;
      await writeDocument(ctx, {
        entry,
        stage: plan.stage,
        locale,
        data,
        model,
        snapshot,
        userId,
        now,
        ...(plan.stage !== DRAFT && plan.publishedAt !== undefined
          ? { publishedAt: plan.publishedAt }
          : {}),
        ...(slugOutputs === undefined ? {} : { slugOutputs }),
      });
    }
  }
  for (const doc of trashed) await ctx.db.delete(doc._id);
  await ctx.db.delete(item._id);
  await ctx.db.patch(entry._id, {
    deletedAt: undefined,
    deletedBy: undefined,
    updatedBy: userId,
    updatedAt: now,
  });
  await audit(ctx, {
    projectId: entry.projectId,
    environmentId: entry.environmentId,
    actorId: userId,
    action: "entry.restore",
    targetType: "entry",
    targetId: entry._id,
    details: { stages, ...(droppedLocales.length > 0 ? { droppedLocales } : {}) },
  });
  // Change feed (lib/changes.ts).
  await recordRestore(ctx, { entry, model, stages });
  // To the APIs' consumers a restore is the entry appearing again in each stage.
  for (const stage of stages) {
    // Two-way references: the entries whose inverse fields show it again (lib/inverseRefs.ts).
    const affected = await pairedTargets(ctx, { snapshot, model, entryId: entry._id, stage });
    if (affected.length > 0) {
      await enqueuePurge(ctx, environment._id, affected.map(cacheTag.entry), "entry.restore");
    }
    await emitWebhookEvent(ctx, {
      environment,
      event: stage === DRAFT ? "entry.create" : "entry.publish",
      actorId: userId,
      entry: { id: entry._id, modelId: model.id, modelApiId: model.apiId, stage },
      ...(affected.length > 0 ? { affectedEntryIds: affected } : {}),
    });
  }
  return { conflicts, droppedLocales, stages };
}

/** Deletes a trashed entry for good: documents, versions, history and the entry itself. */
export async function purgeTrashed(
  ctx: MutationCtx,
  args: { entryId: Id<"entries">; userId: string; projectId: Id<"projects"> },
): Promise<void> {
  const entry = await ctx.db.get(args.entryId);
  if (!entry || entry.deletedAt === undefined) fail("NOT_FOUND", "The entry isn't in the trash");
  // Scheduling and releases let go of it (lib/publishing.ts).
  await forgetPurgedEntry(ctx, entry, args.userId);
  // Change feed (lib/changes.ts): recorded while the trash row still says which stages it left.
  await recordPurge(ctx, entry);
  await deleteEntryEverywhere(ctx, entry._id);
  await audit(ctx, {
    projectId: args.projectId,
    environmentId: entry.environmentId,
    actorId: args.userId,
    action: "entry.purge",
    targetType: "entry",
    targetId: entry._id,
    details: { modelId: entry.modelId },
  });
}
