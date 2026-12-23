import {
  type ApiData,
  type LocaleLayer,
  type ModelDef,
  mergeLocalized,
  type StoredData,
  toApi,
} from "@zelto/core";
import type { Doc } from "../_generated/dataModel";
import type { QueryScope } from "./contentQuery";
import { NEUTRAL_LOCALE } from "./entryStore";

/**
 * An entry's published versions for the content APIs (PUB-03): `history` and `version(revision:)`
 * in GraphQL, `/<collection>/<id>/versions[/<revision>]` in REST. Every publish is one revision
 * of the entry (numbered across stages), stored as one `entryVersions` row per document it
 * copied: the neutral one and each published locale's. Versions past the environment's
 * retention are deleted (convex/versionRetention.ts).
 */

/** At most this many history items per read. */
export const MAX_HISTORY = 100;
/** Rows read for one version: its own and earlier revisions' (for locales it didn't publish). */
const MAX_VERSION_ROWS = 1000;

export interface VersionSummary {
  revision: number;
  stage: string;
  /** The locales the revision published. */
  locales: string[];
  createdAt: number;
}

export interface VersionDetail extends VersionSummary {
  /** The first locale of the read's chain. */
  locale: string;
  /** The version's values in the read's locales (with fallbacks), by apiId. */
  data: ApiData;
}

type VersionRow = Doc<"entryVersions">;

/** A revision's values in `chain`: the neutral row plus each locale's latest row up to it. */
function versionData(
  scope: QueryScope,
  model: ModelDef,
  neutral: VersionRow,
  rows: readonly VersionRow[],
  chain: readonly string[],
): ApiData {
  const layers: LocaleLayer[] = chain.flatMap((locale) => {
    // Rows are newest first: a locale the revision didn't publish keeps its earlier content.
    const row = rows.find(
      (candidate) =>
        candidate.stage === neutral.stage &&
        candidate.locale === locale &&
        candidate.revision <= neutral.revision,
    );
    return row ? [{ locale, data: row.data as StoredData }] : [];
  });
  return toApi(
    model,
    scope.snapshot,
    mergeLocalized(model, scope.snapshot, neutral.data as StoredData, layers),
  );
}

/**
 * The locales of a revision the caller may read the version in (content rules' `readVersions`,
 * judged on each locale's content), or null when it can read none. A revision of the neutral
 * document alone is judged in the read's first locale.
 */
function readableLocales(
  scope: QueryScope,
  model: ModelDef,
  neutral: VersionRow,
  revisionRows: readonly VersionRow[],
): string[] | null {
  const locales = revisionRows.map((row) => row.locale).filter((code) => code !== NEUTRAL_LOCALE);
  const { guard } = scope;
  if (!guard?.restricted) return locales;
  const allows = (locale: string) =>
    guard.allows("readVersions", {
      modelId: model.id,
      locale,
      stage: neutral.stage,
      data: versionData(scope, model, neutral, revisionRows, [locale]),
    });
  if (locales.length === 0) return allows(scope.chain[0] ?? NEUTRAL_LOCALE) ? [] : null;
  const readable = locales.filter(allows);
  return readable.length > 0 ? readable : null;
}

/**
 * The entry's versions in `stages`, newest first, `skip` then `first` of them. A revision the
 * caller can't read in any of its locales is left out.
 */
export async function listVersions(
  scope: QueryScope,
  entry: Doc<"entries">,
  model: ModelDef,
  options: { stages: readonly string[]; first: number; skip: number },
): Promise<VersionSummary[]> {
  const wanted = options.skip + options.first;
  const found: VersionSummary[] = [];
  let group: VersionRow[] = [];
  const flush = () => {
    const neutral = group.find((row) => row.locale === NEUTRAL_LOCALE);
    if (neutral && options.stages.includes(neutral.stage)) {
      const locales = readableLocales(scope, model, neutral, group);
      if (locales) {
        found.push({
          revision: neutral.revision,
          stage: neutral.stage,
          locales,
          createdAt: neutral._creationTime,
        });
      }
    }
    group = [];
  };
  const rows = scope.ctx.db
    .query("entryVersions")
    .withIndex("by_entry_revision", (q) => q.eq("entryId", entry._id))
    .order("desc");
  let scanned = 0;
  for await (const row of rows) {
    if (group[0] && group[0].revision !== row.revision) {
      flush();
      if (found.length >= wanted) break;
    }
    group.push(row);
    if (++scanned >= MAX_VERSION_ROWS) break;
  }
  if (found.length < wanted) flush();
  return found.slice(options.skip, wanted);
}

/**
 * Revision `revision` of the entry in the read's locale chain, or null when there's no such
 * revision, its stage isn't one of `stages`, or content rules hide it.
 */
export async function loadVersion(
  scope: QueryScope,
  entry: Doc<"entries">,
  model: ModelDef,
  revision: number,
  stages: readonly string[],
): Promise<VersionDetail | null> {
  const rows = await scope.ctx.db
    .query("entryVersions")
    .withIndex("by_entry_revision", (q) => q.eq("entryId", entry._id).lte("revision", revision))
    .order("desc")
    .take(MAX_VERSION_ROWS);
  const neutral = rows.find((row) => row.revision === revision && row.locale === NEUTRAL_LOCALE);
  if (!neutral || !stages.includes(neutral.stage)) return null;
  const { guard } = scope;
  const { stage } = neutral;
  const dataIn = (chain: readonly string[]) => versionData(scope, model, neutral, rows, chain);
  const chain = guard
    ? guard.readableChain("readVersions", scope.chain, { modelId: model.id, stage }, dataIn)
    : scope.chain;
  const locale = chain[0] ?? NEUTRAL_LOCALE;
  const data = dataIn(chain);
  if (guard && !guard.allows("readVersions", { modelId: model.id, locale, stage, data })) {
    return null;
  }
  return {
    revision,
    stage,
    locales: rows
      .filter((row) => row.revision === revision && row.locale !== NEUTRAL_LOCALE)
      .map((row) => row.locale),
    createdAt: neutral._creationTime,
    locale,
    data: guard ? guard.strip(model.id, data) : data,
  };
}
