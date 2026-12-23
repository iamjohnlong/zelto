import { toApi } from "@zelto/core";
import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { mergeLocales, NEUTRAL_LOCALE } from "./entryStore";
import { type DescribeArgs, describeEntry, draftChanged, type EntryView } from "./entryView";

/**
 * The release perspective: content as it will read once a release runs. In the stage an item
 * targets, a publish item reads the entry's DRAFT (its chosen locales, plus the shared fields)
 * over what the stage holds now, and an unpublish item hides the entry (or its chosen locales).
 * Items that already ran are left out: the stage holds them. A reader who can't read a publish
 * item's content in DRAFT sees what the stage holds now.
 */
export interface ReleasePerspective {
  releaseId: string;
  /** The release's items still to run, by entry id; null when there's no such release. */
  items: Promise<ReadonlyMap<string, Doc<"releaseItems">> | null>;
}

/** Perspectives loaded during one request, keyed by the request's shared view cache. */
const loaded = new WeakMap<object, Map<string, ReleasePerspective>>();

/**
 * The perspective of `releaseId` in `environment`, loaded once per request (`request` is any
 * object that lives as long as the request, e.g. its view cache).
 */
export function releasePerspective(
  ctx: QueryCtx,
  environment: Doc<"environments">,
  releaseId: string,
  request: object,
): ReleasePerspective {
  let perspectives = loaded.get(request);
  if (!perspectives) {
    perspectives = new Map();
    loaded.set(request, perspectives);
  }
  let perspective = perspectives.get(releaseId);
  if (!perspective) {
    perspective = {
      releaseId,
      items: (async () => {
        const id = ctx.db.normalizeId("releases", releaseId);
        const release = id ? await ctx.db.get(id) : null;
        if (!release || release.environmentId !== environment._id) return null;
        const items = await ctx.db
          .query("releaseItems")
          .withIndex("by_release", (q) => q.eq("releaseId", release._id))
          .collect();
        return new Map(
          items.filter((item) => item.status !== "done").map((item) => [item.entryId, item]),
        );
      })(),
    };
    perspectives.set(releaseId, perspective);
  }
  return perspective;
}

/**
 * The entry in `stage` once `item` (which targets `stage`) has run; null when it won't be
 * there. Mirrors describeEntry over the documents the stage will hold.
 */
export async function describeInRelease(
  ctx: QueryCtx,
  args: DescribeArgs & { item: Doc<"releaseItems"> },
): Promise<EntryView | null> {
  const { entry, snapshot, stage, item, guard } = args;
  const model = snapshot.models.find((candidate) => candidate.id === entry.modelId);
  if (!model) return null;
  const docs = await ctx.db
    .query("entryDocuments")
    .withIndex("by_entry_stage_locale", (q) => q.eq("entryId", entry._id))
    .collect();
  const byLocale = new Map(
    docs.filter((doc) => doc.stage === stage).map((doc) => [doc.locale, doc]),
  );
  if (item.action === "unpublish") {
    if (!item.locales) return null;
    for (const locale of item.locales) byLocale.delete(locale);
  } else {
    const draft = docs.filter((doc) => doc.stage === "DRAFT");
    // Without a draft the publish fails, and the stage stays as it is.
    if (!draft.some((doc) => doc.locale === NEUTRAL_LOCALE)) return await describeEntry(ctx, args);
    for (const doc of draft) {
      if (doc.locale === NEUTRAL_LOCALE || !item.locales || item.locales.includes(doc.locale)) {
        byLocale.set(doc.locale, doc);
      }
    }
  }
  const neutral = byLocale.get(NEUTRAL_LOCALE);
  if (!neutral) return null;
  const stageDocs = [...byLocale.values()];
  const stages = new Set(
    docs.filter((doc) => doc.locale === NEUTRAL_LOCALE).map((doc) => doc.stage),
  );
  stages.add(stage);
  const dataIn = (chain: readonly string[]) =>
    toApi(model, snapshot, mergeLocales(model, snapshot, stageDocs, chain));
  const chain = guard
    ? guard.readableChain("read", args.chain, { modelId: model.id, stage }, dataIn)
    : args.chain;
  if (guard && item.action === "publish") {
    const inDraft = { modelId: model.id, stage: "DRAFT" };
    const readable =
      guard.allows("read", { ...inDraft, locale: chain[0], data: dataIn(chain) }) &&
      guard.readableChain("read", chain, inDraft, dataIn).length === chain.length;
    if (!readable) return await describeEntry(ctx, args);
  }
  const view: EntryView = {
    id: entry._id,
    modelApiId: model.apiId,
    stage,
    locale: chain[0] ?? NEUTRAL_LOCALE,
    createdAt: entry._creationTime,
    updatedAt: neutral.updatedAt,
    publishedAt:
      docs.find((doc) => doc.stage === "PUBLISHED" && doc.locale === NEUTRAL_LOCALE)?.publishedAt ??
      null,
    changed: draftChanged(docs),
    localizations: stageDocs.map((doc) => doc.locale).filter((code) => code !== NEUTRAL_LOCALE),
    documentInStages: [...stages],
    data: dataIn(chain),
  };
  return guard ? guard.view(view) : view;
}
