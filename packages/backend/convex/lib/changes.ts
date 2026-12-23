import {
  type ApiData,
  type ModelDef,
  mergeLocalized,
  type SchemaSnapshot,
  toApi,
} from "@zelto/core";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import type { ChangeAction } from "./apiExtrasSchema";
import type { ContentGuard } from "./contentRules";
import { purgeForChange } from "./delivery";
import { NEUTRAL_LOCALE } from "./entryStore";
import { kickSearchSync } from "./externalSearch";
import { queueSemanticSync } from "./semantic";
import { loadModel, loadSnapshot } from "./snapshot";

/**
 * The change feed (API-07): every content change of an environment, in commit order, for
 * static builds, search indexers and warehouses that sync incrementally.
 *
 * Ordering: each environment has one `changeFeeds` row holding its latest sequence number. A
 * change reads and increments it in the same transaction as the write it records. Convex runs
 * mutations serializably (OCC), so two writes that both take a number conflict and one retries:
 * numbers follow commit order, without gaps. A reader that has seen number N has therefore seen
 * every change before N, and a cursor (the last number read) never skips one. The price is that
 * content writes in one environment serialize on that row: they still run concurrently, but
 * Convex retries the ones that collide, so an environment's write throughput is bounded by how
 * fast single-row commits go (hundreds per second), not by the number of writers.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_CHANGES_RETENTION_DAYS = 30;
export const DEFAULT_CHANGES_PAGE = 100;
export const MAX_CHANGES_PAGE = 500;

/** How long changes are kept: `ZELTO_CHANGES_RETENTION_DAYS`, else 30 days. */
export function changesRetentionMs(): number {
  const days = Number(process.env.ZELTO_CHANGES_RETENTION_DAYS);
  return (Number.isFinite(days) && days > 0 ? days : DEFAULT_CHANGES_RETENTION_DAYS) * DAY_MS;
}

async function record(
  ctx: MutationCtx,
  change: Omit<Doc<"contentChanges">, "_id" | "_creationTime" | "sequence">,
): Promise<void> {
  const { environmentId } = change;
  const feed = await ctx.db
    .query("changeFeeds")
    .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
    .unique();
  const sequence = (feed?.lastSequence ?? 0) + 1;
  if (feed) await ctx.db.patch(feed._id, { lastSequence: sequence });
  else await ctx.db.insert("changeFeeds", { environmentId, lastSequence: sequence });
  await ctx.db.insert("contentChanges", { ...change, sequence });
  // CDN purges (lib/delivery.ts): a published change purges the cached reads that hold it.
  await purgeForChange(ctx, change);
  // External search engines (lib/externalSearch.ts): an entry change wakes the syncer.
  if (change.type === "entry") await kickSearchSync(ctx, environmentId);
  // Semantic search (lib/semantic.ts): an entry change queues a sync of the vector index.
  if (change.type === "entry") await queueSemanticSync(ctx, environmentId);
}

/** The stages a trashed entry was in: its draft and the trash row's published stages. */
async function trashedStages(ctx: MutationCtx, entryId: Id<"entries">): Promise<string[]> {
  const item = await ctx.db
    .query("trash")
    .withIndex("by_entry", (q) => q.eq("entryId", entryId))
    .unique();
  return ["DRAFT", ...(item?.stages ?? [])];
}

/**
 * Records a write of lib/entryWrites.ts, from its webhook event. `stage` is null for a delete,
 * which touched every stage the entry was in.
 */
export async function recordEntryChange(
  ctx: MutationCtx,
  args: {
    event: "entry.create" | "entry.update" | "entry.publish" | "entry.unpublish" | "entry.delete";
    entry: Doc<"entries">;
    model: ModelDef;
    stage: string | null;
    locales?: string[] | undefined;
  },
): Promise<void> {
  const { entry, model } = args;
  const actions = {
    "entry.create": "create",
    "entry.update": "update",
    "entry.publish": "publish",
    "entry.unpublish": "unpublish",
    "entry.delete": "delete",
  } as const satisfies Record<typeof args.event, ChangeAction>;
  await record(ctx, {
    environmentId: entry.environmentId,
    type: "entry",
    action: actions[args.event],
    targetId: entry._id,
    modelId: model.id,
    modelApiId: model.apiId,
    stages: args.stage === null ? await trashedStages(ctx, entry._id) : [args.stage],
    ...(args.locales ? { locales: args.locales } : {}),
  });
}

/**
 * Records a change to one of an entry's variants (lib/variants.ts). It's a change of the entry,
 * with the variant's id: readers and CDN purges keyed by the entry see it (docs/VARIANTS.md).
 */
export async function recordVariantChange(
  ctx: MutationCtx,
  args: {
    action: "create" | "update" | "publish" | "unpublish" | "delete";
    entry: Doc<"entries">;
    model: ModelDef;
    variantId: Id<"entryVariants">;
    stages: string[];
    locales?: string[] | undefined;
  },
): Promise<void> {
  await record(ctx, {
    environmentId: args.entry.environmentId,
    type: "entry",
    action: args.action,
    targetId: args.entry._id,
    modelId: args.model.id,
    modelApiId: args.model.apiId,
    stages: args.stages,
    ...(args.locales ? { locales: args.locales } : {}),
    variantId: args.variantId,
  });
}

/** Records a restore from the trash into `stages` (lib/trash.ts). */
export async function recordRestore(
  ctx: MutationCtx,
  args: { entry: Doc<"entries">; model: ModelDef; stages: string[] },
): Promise<void> {
  await record(ctx, {
    environmentId: args.entry.environmentId,
    type: "entry",
    action: "restore",
    targetId: args.entry._id,
    modelId: args.model.id,
    modelApiId: args.model.apiId,
    stages: args.stages,
  });
}

/** Records a purge from the trash (lib/trash.ts); call it before the trash row goes. */
export async function recordPurge(ctx: MutationCtx, entry: Doc<"entries">): Promise<void> {
  const model = await loadModel(ctx, entry.environmentId, entry.modelId);
  await record(ctx, {
    environmentId: entry.environmentId,
    type: "entry",
    action: "purge",
    targetId: entry._id,
    modelId: entry.modelId,
    ...(model ? { modelApiId: model.apiId } : {}),
    stages: await trashedStages(ctx, entry._id),
  });
}

/** Records an asset upload, metadata change or deletion (convex/assets.ts). */
export async function recordAssetChange(
  ctx: MutationCtx,
  args: {
    environmentId: Id<"environments">;
    assetId: Id<"assets">;
    action: "create" | "update" | "delete";
  },
): Promise<void> {
  await record(ctx, {
    environmentId: args.environmentId,
    type: "asset",
    action: args.action,
    targetId: args.assetId,
    stages: [],
  });
}

/** A change as the APIs return it. */
export interface ChangeJson {
  /** Pass it as `since` to read the changes after this one. */
  cursor: string;
  type: "entry" | "asset";
  action: ChangeAction;
  /** The entry's or asset's id. */
  id: string;
  /** The entry's model apiId; null for assets. */
  model: string | null;
  /** The stages it touched that the reader may read; empty for assets. */
  stages: string[];
  /** The locales it touched; null when all (or none) of them. */
  locales: string[] | null;
  /** When it happened (ISO 8601). */
  at: string;
  /** The entry's variant it changed (docs/VARIANTS.md); absent for changes to the entry itself. */
  variant?: string;
}

export interface ChangePage {
  changes: ChangeJson[];
  /** The cursor to read on from: the last change scanned, even if it was left out. */
  cursor: string;
  /** Whether more changes follow already. */
  hasMore: boolean;
}

/** A feed read the reader got wrong: BAD_REQUEST, or CURSOR_EXPIRED past the retention. */
export class ChangeFeedError extends Error {
  constructor(
    readonly code: "BAD_REQUEST" | "CURSOR_EXPIRED",
    message: string,
  ) {
    super(message);
  }
}

/** An entry's content in `stage` per locale (neutral fields merged in), by apiId. */
function perLocale(
  model: ModelDef,
  snapshot: SchemaSnapshot,
  docs: readonly { locale: string; data: Record<string, unknown> }[],
): { locale: string; data: ApiData }[] {
  const neutral = docs.find((doc) => doc.locale === NEUTRAL_LOCALE)?.data ?? {};
  return docs
    .filter((doc) => doc.locale !== NEUTRAL_LOCALE)
    .map((doc) => ({
      locale: doc.locale,
      data: toApi(model, snapshot, mergeLocalized(model, snapshot, neutral, [doc])),
    }));
}

/**
 * Whether a restricted reader may read the entry in `stage`, judged on its content there; for a
 * change that took the content away, on what is left: the trashed copy, else the draft. With no
 * content anywhere (purged), only rules without conditions can allow it.
 */
async function mayRead(
  ctx: QueryCtx,
  guard: ContentGuard,
  snapshot: SchemaSnapshot,
  entryId: Id<"entries">,
  model: ModelDef,
  stage: string,
): Promise<boolean> {
  const live = await ctx.db
    .query("entryDocuments")
    .withIndex("by_entry_stage_locale", (q) => q.eq("entryId", entryId))
    .collect();
  let docs: { locale: string; data: Record<string, unknown> }[] = live.filter(
    (doc) => doc.stage === stage,
  );
  if (docs.length === 0) {
    const trashed = await ctx.db
      .query("trashedDocuments")
      .withIndex("by_entry", (q) => q.eq("entryId", entryId))
      .collect();
    docs = trashed.filter((doc) => doc.stage === stage);
  }
  if (docs.length === 0) docs = live.filter((doc) => doc.stage === "DRAFT");
  const contents = perLocale(model, snapshot, docs);
  if (contents.length === 0) return guard.allows("read", { modelId: model.id, stage });
  return contents.some(({ locale, data }) =>
    guard.allows("read", { modelId: model.id, locale, stage, data }),
  );
}

/**
 * The environment's changes after the `since` cursor (from the oldest kept one without it),
 * as a reader who may read `stages` under `guard` sees them: changes in other stages and to
 * entries it can't read are left out, so a page can come back short (even empty) while
 * `hasMore` is true.
 */
export async function listChanges(
  ctx: QueryCtx,
  args: {
    environment: Doc<"environments">;
    stages: readonly string[];
    /** Null for a reader without content rules of their own (lib/contentRules.ts). */
    guard: ContentGuard | null;
    since?: string | undefined;
    limit?: number | undefined;
  },
): Promise<ChangePage> {
  const { environment, guard } = args;
  const environmentId = environment._id;
  const limit = args.limit ?? DEFAULT_CHANGES_PAGE;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_CHANGES_PAGE) {
    throw new ChangeFeedError(
      "BAD_REQUEST",
      `limit must be a whole number from 1 to ${MAX_CHANGES_PAGE}`,
    );
  }
  // A cursor is `<environment id>.<sequence>`: an alias-scoped token can find itself reading
  // another environment after a promotion, whose numbers mean something else.
  const [cursorEnvironment, cursorSequence] = args.since?.split(".") ?? [];
  if (args.since !== undefined && !/^\d{1,15}$/.test(cursorSequence ?? "")) {
    throw new ChangeFeedError("BAD_REQUEST", "since must be a cursor the feed returned");
  }
  if (args.since !== undefined && cursorEnvironment !== environmentId) {
    throw new ChangeFeedError(
      "CURSOR_EXPIRED",
      "This cursor is from another environment (was an alias promoted?): resync, then read on without `since`",
    );
  }
  const since = cursorSequence === undefined ? undefined : Number(cursorSequence);
  const feed = await ctx.db
    .query("changeFeeds")
    .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
    .unique();
  const last = feed?.lastSequence ?? 0;
  const oldest = await ctx.db
    .query("contentChanges")
    .withIndex("by_env_sequence", (q) => q.eq("environmentId", environmentId))
    .first();
  if (since !== undefined) {
    if (since > last) throw new ChangeFeedError("BAD_REQUEST", "This cursor isn't from this feed");
    // Numbers have no gaps, so a missing number after `since` was purged.
    if ((oldest?.sequence ?? last + 1) > since + 1) {
      throw new ChangeFeedError(
        "CURSOR_EXPIRED",
        "Changes after this cursor are past the retention period: resync, then read on without `since`",
      );
    }
  }
  const after = since ?? (oldest ? oldest.sequence - 1 : last);
  const rows = await ctx.db
    .query("contentChanges")
    .withIndex("by_env_sequence", (q) => q.eq("environmentId", environmentId).gt("sequence", after))
    .take(limit + 1);
  const page = rows.slice(0, limit);

  const restricted = guard?.limitsRead ? guard : undefined;
  const snapshot = restricted?.snapshot ?? (await loadSnapshot(ctx, environmentId));
  const modelsById = new Map(snapshot.models.map((model) => [model.id, model]));
  const readable = new Map<string, Promise<boolean>>();
  const changes: ChangeJson[] = [];
  for (const row of page) {
    const model = row.modelId === undefined ? undefined : modelsById.get(row.modelId);
    let stages = row.stages;
    if (row.type === "entry") {
      stages = stages.filter((stage) => args.stages.includes(stage));
      if (stages.length === 0) continue;
      if (restricted) {
        const entryId = ctx.db.normalizeId("entries", row.targetId);
        if (!entryId || !model) continue;
        const allowed: string[] = [];
        for (const stage of stages) {
          const key = `${entryId}|${stage}`;
          let check = readable.get(key);
          if (!check) {
            check = mayRead(ctx, restricted, snapshot, entryId, model, stage);
            readable.set(key, check);
          }
          if (await check) allowed.push(stage);
        }
        if (allowed.length === 0) continue;
        stages = allowed;
      }
    }
    changes.push({
      cursor: `${environmentId}.${row.sequence}`,
      type: row.type,
      action: row.action,
      id: row.targetId,
      model: row.type === "entry" ? (model?.apiId ?? row.modelApiId ?? null) : null,
      stages,
      locales: row.locales ?? null,
      at: new Date(row._creationTime).toISOString(),
      ...(row.variantId ? { variant: row.variantId } : {}),
    });
  }
  return {
    changes,
    cursor: `${environmentId}.${page.at(-1)?.sequence ?? after}`,
    hasMore: rows.length > limit,
  };
}
