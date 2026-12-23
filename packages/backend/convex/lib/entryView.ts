import {
  type ApiData,
  hierarchySlugField,
  isDeepEqual,
  type ModelDef,
  type SchemaSnapshot,
  toApi,
} from "@zelto/core";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import type { ContentGuard } from "./contentRules";
import { mergeLocales, NEUTRAL_LOCALE } from "./entryStore";
import { describeHierarchy, type HierarchyInfo } from "./hierarchy";

/** One entry as read in a stage and locale: what the Studio queries and the content APIs return. */
export interface EntryView {
  id: Id<"entries">;
  modelApiId: string;
  stage: string;
  locale: string;
  createdAt: number;
  updatedAt: number;
  publishedAt: number | null;
  /**
   * Whether the draft holds content PUBLISHED doesn't: a draft document saved since the last
   * publish whose data differs from (or is missing in) PUBLISHED. False when not published.
   */
  changed: boolean;
  /** Locales with a document in this stage. */
  localizations: string[];
  /** Stages the entry exists in. */
  documentInStages: string[];
  data: ApiData;
  /** Hierarchical models (lib/hierarchy.ts): parent, ancestors and path. */
  hierarchy?: HierarchyInfo;
}

/** The requested locale followed by its configured fallbacks, in order. */
export function localeChain(environment: Doc<"environments">, locale: string): string[] {
  const fallbacks = environment.locales.find((candidate) => candidate.code === locale)?.fallbacks;
  return [locale, ...(fallbacks ?? [])];
}

/** What reading one entry takes. */
export interface DescribeArgs {
  entry: Doc<"entries">;
  snapshot: SchemaSnapshot;
  stage: string;
  chain: readonly string[];
  /**
   * Whose read it is (lib/contentRules.ts): what they can't read is null, hidden fields are left
   * out. Null only where no reader is involved: the write path and jobs that act on stored
   * content, and requests without a token, which read by model and stage.
   */
  guard: ContentGuard | null;
}

/**
 * The entry in `stage`, its localized fields taken from the first locale in `chain` that has
 * them. Null when the entry doesn't exist in that stage, its model is gone or `guard` can't
 * read it.
 */
export async function describeEntry(
  ctx: QueryCtx | MutationCtx,
  args: DescribeArgs,
): Promise<EntryView | null> {
  const read = await describeContent(ctx, args);
  if (!read?.model.hierarchical) return read?.view ?? null;
  const { view, model, chain } = read;
  const hierarchy = await describeHierarchy(ctx, args.entry, model, args.stage, chain);
  if (hierarchy.path !== null && !(await pathReadable(ctx, args, model, hierarchy.ancestorIds))) {
    hierarchy.path = null;
  }
  return { ...view, hierarchy };
}

/** A path holds the slugs of the entry and its ancestors, so it's shown to who can read them all. */
async function pathReadable(
  ctx: QueryCtx | MutationCtx,
  args: DescribeArgs,
  model: ModelDef,
  ancestorIds: readonly Id<"entries">[],
): Promise<boolean> {
  const { guard } = args;
  if (!guard?.restricted) return true;
  const slug = hierarchySlugField(model);
  if (slug && guard.fields(model.id)[slug.apiId] === "hidden") return false;
  if (!guard.limitsRead) return true;
  const readable = await Promise.all(ancestorIds.map((id) => entryReadable(ctx, args, id)));
  return readable.every(Boolean);
}

/** What each guard's reads have settled in the current query, by stage, locales and entry. */
const settled = new WeakMap<ContentGuard, Map<string, Promise<boolean>>>();

/**
 * Whether the guard can read some of a model's entries in a stage and locale chain whatever they
 * hold: then none has to be read to know.
 */
export function readsWholeModel(
  { guard, stage, chain }: Pick<DescribeArgs, "guard" | "stage" | "chain">,
  modelId: string,
): boolean {
  return !guard?.limitsRead || guard.allows("read", { modelId, stage, locale: chain[0] });
}

/**
 * Whether `describeEntry` shows the entry `id` with these args. A query settles it once per
 * entry, so describing a whole tree reads each ancestor once; a mutation asks again each time,
 * since it may have changed the entry meanwhile.
 */
export function entryReadable(
  ctx: QueryCtx | MutationCtx,
  args: Omit<DescribeArgs, "entry">,
  id: Id<"entries">,
): Promise<boolean> {
  const { guard, stage, chain, snapshot } = args;
  const judge = async () => {
    const entry = await ctx.db.get(id);
    if (!entry) return false;
    if (readsWholeModel(args, entry.modelId)) return true;
    return (await describeContent(ctx, { snapshot, stage, chain, guard, entry })) !== null;
  };
  if (!guard?.limitsRead || "insert" in ctx.db) return judge();
  let known = settled.get(guard);
  if (!known) {
    known = new Map();
    settled.set(guard, known);
  }
  const key = `${stage}|${chain.join(",")}|${id}`;
  let answer = known.get(key);
  if (!answer) {
    answer = judge();
    known.set(key, answer);
  }
  return answer;
}

/** `describeEntry` without the entry's place in its hierarchy; `chain`: the locales read. */
export async function describeContent(
  ctx: QueryCtx | MutationCtx,
  args: DescribeArgs,
): Promise<{ view: EntryView; model: ModelDef; chain: readonly string[] } | null> {
  const { entry, snapshot, stage, guard } = args;
  const model = snapshot.models.find((candidate) => candidate.id === entry.modelId);
  if (!model) return null;
  const docs = await ctx.db
    .query("entryDocuments")
    .withIndex("by_entry_stage_locale", (q) => q.eq("entryId", entry._id))
    .collect();
  const stageDocs = docs.filter((doc) => doc.stage === stage);
  const neutral = stageDocs.find((doc) => doc.locale === NEUTRAL_LOCALE);
  if (!neutral) return null;
  const dataIn = (chain: readonly string[]) =>
    toApi(model, snapshot, mergeLocales(model, snapshot, stageDocs, chain));
  const chain = guard
    ? guard.readableChain("read", args.chain, { modelId: model.id, stage }, dataIn)
    : args.chain;
  const described: EntryView = {
    id: entry._id,
    modelApiId: model.apiId,
    stage,
    locale: chain[0] ?? NEUTRAL_LOCALE,
    createdAt: entry._creationTime,
    updatedAt: neutral.updatedAt,
    // When the entry was last published, in every stage (as Hygraph reports it), so a draft
    // can tell whether it has changed since.
    publishedAt:
      docs.find((doc) => doc.stage === "PUBLISHED" && doc.locale === NEUTRAL_LOCALE)?.publishedAt ??
      null,
    changed: draftChanged(docs),
    localizations: stageDocs.map((doc) => doc.locale).filter((code) => code !== NEUTRAL_LOCALE),
    documentInStages: docs.filter((doc) => doc.locale === NEUTRAL_LOCALE).map((doc) => doc.stage),
    data: dataIn(chain),
  };
  const view = guard ? guard.view(described) : described;
  return view && { view, model, chain };
}

/**
 * Whether an entry's draft holds content PUBLISHED doesn't (`EntryView.changed`), from all its
 * documents: by content, not only times, so restoring the published version reads as published.
 */
export function draftChanged(docs: readonly Doc<"entryDocuments">[]): boolean {
  const published = docs.filter((doc) => doc.stage === "PUBLISHED");
  const publishedAt = published.find((doc) => doc.locale === NEUTRAL_LOCALE)?.publishedAt;
  if (publishedAt === undefined) return false;
  // Stored values without cleared ones: a restore writes null for fields the version lacked.
  const values = (data: Record<string, unknown> | undefined) =>
    Object.fromEntries(Object.entries(data ?? {}).filter(([, value]) => value !== null));
  return docs.some(
    (doc) =>
      doc.stage === "DRAFT" &&
      doc.updatedAt > publishedAt &&
      !isDeepEqual(
        values(doc.data),
        values(published.find((live) => live.locale === doc.locale)?.data),
      ),
  );
}
