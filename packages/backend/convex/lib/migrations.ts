import { isDeepEqual, type ModelDef, mergeLocalized, toApi } from "@zelto/core";
import { type Infer, v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import type { ContentGuard } from "./contentRules";
import { NEUTRAL_LOCALE } from "./entryStore";
import { createEntry, DRAFT, publishEntry, updateDraft } from "./entryWrites";
import { fail } from "./errors";
import { getModelByApiId, loadSnapshot } from "./snapshot";
import { describeError } from "./transfer";

/**
 * Content migrations (ENV-06): the pages of entries `zelto migrate` transforms, and its writes.
 * Writes go through the shared write path (lib/entryWrites.ts) as the token, so they're
 * validated, permission-checked and announced to webhooks like any other edit.
 */

export const MAX_MIGRATION_PAGE = 100;
export const MAX_MIGRATION_BATCH = 50;

/** One entry as a migration sees it: its DRAFT per locale, by apiId. */
export interface MigrationEntry {
  id: string;
  model: string;
  createdAt: string;
  updatedAt: string;
  /** Each locale's DRAFT data: the locale-neutral fields plus the locale's own. */
  locales: Record<string, Record<string, unknown>>;
  /** The stages the entry is in (DRAFT included), of those the token reads. */
  stages: string[];
  /** Of those, the stages other than DRAFT with exactly the DRAFT's content. */
  unchanged: string[];
}

/** The entry's documents, by stage and then locale. */
async function documentsOf(ctx: QueryCtx, entryId: Id<"entries">) {
  const docs = await ctx.db
    .query("entryDocuments")
    .withIndex("by_entry_stage_locale", (q) => q.eq("entryId", entryId))
    .collect();
  const byStage: Record<string, Record<string, Doc<"entryDocuments">>> = {};
  for (const doc of docs) {
    byStage[doc.stage] ??= {};
    (byStage[doc.stage] as Record<string, Doc<"entryDocuments">>)[doc.locale] = doc;
  }
  return byStage;
}

/** The stages other than DRAFT whose every document equals the DRAFT's in the same locale. */
function unchangedStages(byStage: Record<string, Record<string, Doc<"entryDocuments">>>) {
  const draft = byStage[DRAFT] ?? {};
  return Object.entries(byStage)
    .filter(
      ([stage, docs]) =>
        stage !== DRAFT &&
        docs[NEUTRAL_LOCALE] !== undefined &&
        Object.entries(docs).every(([locale, doc]) => {
          const source = draft[locale];
          return source !== undefined && isDeepEqual(source.data, doc.data);
        }),
    )
    .map(([stage]) => stage);
}

/** One page of a model's entries (trashed ones left out), oldest first. */
export async function migrationPage(
  ctx: QueryCtx,
  args: {
    environment: Doc<"environments">;
    /** The stages the token reads, DRAFT included. */
    stages: readonly string[];
    guard: ContentGuard;
    modelApiId: string;
    cursor: string | null;
    numItems: number;
  },
): Promise<{ entries: MigrationEntry[]; continueCursor: string; isDone: boolean }> {
  const { environment, guard } = args;
  const snapshot = await loadSnapshot(ctx, environment._id);
  const model: ModelDef = getModelByApiId(snapshot, args.modelApiId);
  if (model.kind === "component") {
    fail("VALIDATION_FAILED", `"${model.apiId}" is a component; it has no entries of its own`);
  }
  // `entries` by creation: writes don't move entries, so cursors stay valid while migrating.
  const page = await ctx.db
    .query("entries")
    .withIndex("by_env_model", (q) =>
      q.eq("environmentId", environment._id).eq("modelId", model.id),
    )
    .paginate({
      cursor: args.cursor,
      numItems: Math.min(Math.max(args.numItems, 1), MAX_MIGRATION_PAGE),
    });
  const entries: MigrationEntry[] = [];
  for (const row of page.page) {
    if (row.deletedAt !== undefined) continue;
    const byStage = await documentsOf(ctx, row._id);
    const draft = byStage[DRAFT];
    const neutral = draft?.[NEUTRAL_LOCALE];
    if (!draft || !neutral) continue;
    const locales: Record<string, Record<string, unknown>> = {};
    for (const [locale, doc] of Object.entries(draft)) {
      if (locale === NEUTRAL_LOCALE) continue;
      const data = toApi(model, snapshot, mergeLocalized(model, snapshot, neutral.data, [doc]));
      // Content permissions: locales the token can't read are left out, hidden fields too.
      if (
        guard.restricted &&
        !guard.allows("read", { modelId: model.id, locale, stage: DRAFT, data })
      ) {
        continue;
      }
      locales[locale] = guard.strip(model.id, data);
    }
    if (Object.keys(locales).length === 0) continue;
    entries.push({
      id: row._id,
      model: model.apiId,
      createdAt: new Date(row._creationTime).toISOString(),
      updatedAt: new Date(row.updatedAt).toISOString(),
      locales,
      stages: Object.keys(byStage).filter(
        (stage) => byStage[stage]?.[NEUTRAL_LOCALE] && args.stages.includes(stage),
      ),
      unchanged: unchangedStages(byStage).filter((stage) => args.stages.includes(stage)),
    });
  }
  return { entries, continueCursor: page.continueCursor, isDone: page.isDone };
}

export const migrationWriteV = v.object({
  entryId: v.string(),
  /** Partial data by apiId, per locale; merged into the DRAFT like any edit. */
  patches: v.array(v.object({ locale: v.string(), data: v.record(v.string(), v.any()) })),
  /** Publish again to the stages that held exactly the DRAFT before these patches. */
  republish: v.boolean(),
});
export type MigrationWrite = Infer<typeof migrationWriteV>;

export interface MigrationWriteResult {
  entryId: string;
  status: "updated" | "failed";
  /** The stages published again. */
  republished: string[];
  error?: string;
}

/** Applies a batch of patches as `userId`; each entry stands on its own, failures are reported. */
export async function writeMigrationBatch(
  ctx: MutationCtx,
  args: { environment: Doc<"environments">; userId: string; writes: MigrationWrite[] },
): Promise<MigrationWriteResult[]> {
  const { environment, userId } = args;
  if (args.writes.length > MAX_MIGRATION_BATCH) {
    fail("VALIDATION_FAILED", `Send at most ${MAX_MIGRATION_BATCH} entries at once`);
  }
  const results: MigrationWriteResult[] = [];
  for (const write of args.writes) {
    try {
      const entryId = ctx.db.normalizeId("entries", write.entryId);
      const entry = entryId ? await ctx.db.get(entryId) : null;
      if (!entry || entry.environmentId !== environment._id) {
        fail("NOT_FOUND", `Entry "${write.entryId}" not found`);
      }
      const before = await documentsOf(ctx, entry._id);
      const stages = write.republish ? unchangedStages(before) : [];
      for (const patch of write.patches) {
        const current = await ctx.db.get(entry._id);
        if (!current) fail("NOT_FOUND", "The entry was deleted during the migration");
        await updateDraft(ctx, {
          entry: current,
          environment,
          userId,
          locale: patch.locale,
          data: patch.data,
        });
      }
      const republished: string[] = [];
      for (const stage of stages) {
        const current = await ctx.db.get(entry._id);
        if (!current) break;
        const locales = Object.keys(before[stage] ?? {}).filter((l) => l !== NEUTRAL_LOCALE);
        await publishEntry(ctx, {
          entry: current,
          environment,
          userId,
          toStage: stage,
          // A stage every locale was unpublished from still holds the shared values.
          ...(locales.length > 0 ? { locales } : { sharedOnly: true }),
        });
        republished.push(stage);
      }
      results.push({ entryId: write.entryId, status: "updated", republished });
    } catch (error) {
      results.push({
        entryId: write.entryId,
        status: "failed",
        republished: [],
        error: describeError(error),
      });
    }
  }
  return results;
}

export const migrationCreateV = v.object({
  model: v.string(),
  /** Absent: the environment's default locale. */
  locale: v.optional(v.string()),
  data: v.record(v.string(), v.any()),
  /** Publish the new entry to these stages. */
  publish: v.optional(v.array(v.string())),
});
export type MigrationCreate = Infer<typeof migrationCreateV>;

export interface MigrationCreateResult {
  status: "created" | "failed";
  entryId?: string;
  error?: string;
}

/** Creates entries as `userId`, each on its own; failures are reported. */
export async function createMigrationEntries(
  ctx: MutationCtx,
  args: { environment: Doc<"environments">; userId: string; creates: MigrationCreate[] },
): Promise<MigrationCreateResult[]> {
  const { environment, userId } = args;
  if (args.creates.length > MAX_MIGRATION_BATCH) {
    fail("VALIDATION_FAILED", `Send at most ${MAX_MIGRATION_BATCH} entries at once`);
  }
  const results: MigrationCreateResult[] = [];
  for (const create of args.creates) {
    try {
      const entryId = await createEntry(ctx, {
        environment,
        userId,
        modelApiId: create.model,
        locale: create.locale,
        data: create.data,
      });
      for (const stage of create.publish ?? []) {
        const entry = await ctx.db.get(entryId);
        if (!entry) break;
        await publishEntry(ctx, { entry, environment, userId, toStage: stage });
      }
      results.push({ status: "created", entryId });
    } catch (error) {
      results.push({ status: "failed", error: describeError(error) });
    }
  }
  return results;
}
