import { type ModelDef, type SchemaSnapshot, searchableLocations } from "@zelto/core";
import { type Infer, v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { hashToken as sha256Hex } from "./apiTokens";
import { loadView, type QueryScope } from "./contentQuery";
import { hidesSearchText } from "./contentRules";
import { type EmbeddingConfig, embeddingConfig } from "./embeddings";
import { NEUTRAL_LOCALE } from "./entryStore";
import type { EntryView } from "./entryView";
import type { RemoteCall } from "./remoteCalls";
import { RemoteDataError } from "./remoteContent";

/**
 * Semantic search (AI-06, docs/SEMANTIC-SEARCH.md), the query and mutation side.
 *
 * Indexing: each entry's searchable text (`searchText`, rich text included) per stage and locale
 * (the neutral document's text joined with the locale's) is chunked, embedded and stored in the
 * RAG component, in the namespace `<environmentId>:<stage>:<locale>` under the entry's id, with
 * its model as a filter. A sync run follows the change feed (lib/changes.ts queues one when a
 * change is recorded, `convex/semantic.ts` runs it) and re-embeds only text that changed.
 *
 * Searching: vector search runs only in actions, so a Content API query that filters with
 * `_similar` (or asks for `related`) renders a lookup as a remote call for its HTTP action, the
 * way remote fields do (lib/remoteResolve.ts): the action embeds the text, searches, and runs the
 * query again with the ranked ids, which then drive the query engine like `_search` does.
 */

/** The `sourceId` that marks a remote call as a semantic lookup. */
export const SIMILAR_SOURCE = "zelto:similar";
/** How many of the most similar entries a lookup considers by default, and at most. */
export const DEFAULT_SIMILAR_LIMIT = 50;
export const MAX_SIMILAR_LIMIT = 200;
/** The longest `_similar` text. */
export const MAX_SIMILAR_TEXT = 2_000;
/** Lookups one request runs at most: every `_similar` is one, and every entry's `related`. */
export const MAX_LOOKUPS = 25;

/** What `_similar` asks for: entries like `text`, or like the entry `id`. */
export interface SimilarRequest {
  text?: string;
  id?: string;
  /** The lowest similarity (cosine, -1 to 1) to include. */
  threshold?: number;
  limit: number;
}

/** A semantic lookup as its HTTP action runs it (lib/semanticSearch.ts). */
export interface SimilarCallBody {
  modelIds: string[];
  stage: string;
  /** The locale chain: each locale's namespace is searched, an entry ranks by its best. */
  locales: string[];
  text?: string;
  id?: string;
  threshold?: number;
  limit: number;
}

export interface SimilarHit {
  id: string;
  score: number;
}

export const similarCall = (body: SimilarCallBody): RemoteCall => ({
  sourceId: SIMILAR_SOURCE,
  method: "POST",
  path: "",
  body: JSON.stringify(body),
});

export const isSimilarCall = (call: RemoteCall) => call.sourceId === SIMILAR_SOURCE;

export const hitV = v.object({ id: v.string(), score: v.number() });

/** What the Studio shows of a semantic hit, like `entries.summaries`, with its similarity. */
export const hitSummaryV = v.object({
  id: v.id("entries"),
  modelApiId: v.string(),
  title: v.union(v.string(), v.null()),
  documentInStages: v.array(v.string()),
  updatedAt: v.number(),
  score: v.number(),
  /** The searchable text's start, for the Copilot. */
  excerpt: v.string(),
});
export type HitSummary = Infer<typeof hitSummaryV>;

/** `_similar`'s value: text, or `{ text | id, threshold?, limit? }`; an error message otherwise. */
export function parseSimilar(value: unknown): SimilarRequest | { error: string } {
  if (typeof value === "string") value = { text: value };
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { error: "_similar takes text, or { text | id, threshold?, limit? }" };
  }
  const { text, id, threshold, limit, ...rest }: Record<string, unknown> = { ...value };
  const unknown = Object.keys(rest)[0];
  if (unknown !== undefined) return { error: `_similar has no "${unknown}"` };
  const given = (item: unknown) => item !== undefined && item !== null;
  if (given(text) === given(id)) return { error: "_similar takes either text or id" };
  if (given(text) && (typeof text !== "string" || text.trim() === "")) {
    return { error: "_similar.text must be non-empty text" };
  }
  if (typeof text === "string" && text.length > MAX_SIMILAR_TEXT) {
    return { error: `_similar.text is longer than ${MAX_SIMILAR_TEXT} characters` };
  }
  if (given(id) && typeof id !== "string") return { error: "_similar.id must be an entry id" };
  if (given(threshold) && (typeof threshold !== "number" || threshold < -1 || threshold > 1)) {
    return { error: "_similar.threshold must be a number from -1 to 1" };
  }
  if (
    given(limit) &&
    (typeof limit !== "number" ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > MAX_SIMILAR_LIMIT)
  ) {
    return { error: `_similar.limit must be a whole number from 1 to ${MAX_SIMILAR_LIMIT}` };
  }
  return {
    ...(typeof text === "string" ? { text: text.trim() } : {}),
    ...(typeof id === "string" ? { id } : {}),
    ...(typeof threshold === "number" ? { threshold } : {}),
    limit: typeof limit === "number" ? limit : DEFAULT_SIMILAR_LIMIT,
  };
}

export async function loadSemanticSettings(
  ctx: QueryCtx,
  environmentId: Id<"environments">,
): Promise<Doc<"semanticSettings"> | null> {
  return await ctx.db
    .query("semanticSettings")
    .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
    .unique();
}

/**
 * Whether a model can be indexed: entries (not components) with searchable fields, inside
 * their components too (docs/LOCALIZATION.md: per locale, their own text).
 */
export function isSearchableModel(model: ModelDef, snapshot: SchemaSnapshot): boolean {
  if (model.kind === "component") return false;
  const found = searchableLocations(model, snapshot);
  return found.neutral || found.localized;
}

/** The models the settings index: the chosen ones, else every searchable one. */
export function indexedModels(
  snapshot: SchemaSnapshot,
  settings: Pick<Doc<"semanticSettings">, "modelIds"> | null,
): ModelDef[] {
  return snapshot.models.filter(
    (model) =>
      isSearchableModel(model, snapshot) &&
      (!settings?.modelIds || settings.modelIds.includes(model.id)),
  );
}

/** What a lookup gave a query. */
export type SimilarLookup =
  /** Off, unavailable here, or failed: `code` and `message` for the API's error. */
  | { status: "error"; code: SemanticErrorCode; message: string }
  /** Asked for: the HTTP action runs it and the query again; nothing matches for now. */
  | { status: "pending" }
  | { status: "ready"; hits: SimilarHit[] };

export type SemanticErrorCode =
  | "SEMANTIC_SEARCH_DISABLED"
  | "SEMANTIC_SEARCH_UNAVAILABLE"
  | "SEMANTIC_SEARCH_LIMITED"
  | "SEMANTIC_SEARCH_FAILED";

/** Why live queries, mutations and the Studio's playground can't run semantic lookups. */
export const SEMANTIC_UNAVAILABLE =
  "Semantic search (_similar, related) runs in the HTTP Content API only (/graphql, /rest/v1): not in live queries, mutations or the playground";

/**
 * Entries of `models` most similar to the request, best first, through the request's remote
 * data (`scope.remote`). `like` is the entry an `id` request compares with, as the caller reads
 * it; it is left out itself.
 *
 * Similarity is worked out on all of an entry's searchable text, so a model whose text is partly
 * hidden from the caller isn't searched or compared with, only locales the caller may read are
 * searched, and entries the caller can't read don't take a place among the closest.
 */
export async function lookupSimilar(
  scope: QueryScope,
  models: readonly ModelDef[],
  request: Pick<SimilarRequest, "text" | "threshold" | "limit">,
  like: EntryView | null,
): Promise<SimilarLookup> {
  const config = embeddingConfig();
  if ("reason" in config) {
    return { status: "error", code: "SEMANTIC_SEARCH_DISABLED", message: config.reason };
  }
  const settings = await loadSemanticSettings(scope.ctx, scope.environment._id);
  if (!settings?.enabled) {
    return {
      status: "error",
      code: "SEMANTIC_SEARCH_DISABLED",
      message: `Semantic search is off in the ${scope.environment.apiId} environment: turn it on in Settings → Search`,
    };
  }
  const { guard, snapshot } = scope;
  const indexed = indexedModels(snapshot, settings);
  const covered = models.filter((model) => indexed.some((candidate) => candidate.id === model.id));
  const hiding = (model: ModelDef) => hidesSearchText(guard, model, snapshot);
  const searched = covered.filter((model) => !hiding(model));
  const likeModel = snapshot.models.find((model) => model.apiId === like?.modelApiId);
  const refused =
    likeModel && hiding(likeModel) ? [likeModel] : searched.length === 0 ? covered : [];
  if (refused.length > 0) {
    return {
      status: "error",
      code: "SEMANTIC_SEARCH_DISABLED",
      message: `Semantic search isn't available on ${refused.map((model) => model.apiId).join(", ")}: your role hides some of the text it compares`,
    };
  }
  if (searched.length === 0) {
    return {
      status: "error",
      code: "SEMANTIC_SEARCH_DISABLED",
      message: `${models.map((model) => model.apiId).join(", ") || "These models"} isn't indexed for semantic search: give it searchable fields and select it in Settings → Search`,
    };
  }
  if (!scope.remote) {
    return { status: "error", code: "SEMANTIC_SEARCH_UNAVAILABLE", message: SEMANTIC_UNAVAILABLE };
  }
  let locales: readonly string[] = scope.chain;
  for (const model of likeModel ? [...searched, likeModel] : searched) {
    const target = { modelId: model.id, stage: scope.stage };
    const readable = guard?.readableChain("read", scope.chain, target);
    if (readable) locales = locales.filter((locale) => readable.includes(locale));
  }
  const call = similarCall({
    modelIds: searched.map((model) => model.id),
    stage: scope.stage,
    locales: [...locales],
    ...(request.text !== undefined ? { text: request.text } : {}),
    ...(like ? { id: like.id } : {}),
    ...(request.threshold !== undefined ? { threshold: request.threshold } : {}),
    limit: guard?.limitsRead ? MAX_SIMILAR_LIMIT : request.limit,
  });
  let data: unknown;
  try {
    data = scope.remote.get(call);
  } catch (error) {
    if (!(error instanceof RemoteDataError)) throw error;
    if (error.code === "REMOTE_UNAVAILABLE") {
      return {
        status: "error",
        code: "SEMANTIC_SEARCH_UNAVAILABLE",
        message: SEMANTIC_UNAVAILABLE,
      };
    }
    const { code, message } = error;
    return {
      status: "error",
      code:
        code === "SEMANTIC_SEARCH_DISABLED" || code === "SEMANTIC_SEARCH_LIMITED"
          ? code
          : "SEMANTIC_SEARCH_FAILED",
      message,
    };
  }
  if (data === null) return { status: "pending" };
  const hits = Array.isArray(data)
    ? data.filter(
        (hit): hit is SimilarHit =>
          typeof hit === "object" &&
          hit !== null &&
          typeof hit.id === "string" &&
          typeof hit.score === "number",
      )
    : [];
  if (!guard?.limitsRead) return { status: "ready", hits };
  const views = await Promise.all(hits.map((hit) => loadView(scope, hit.id)));
  return {
    status: "ready",
    hits: hits.filter((_, index) => views[index] !== null).slice(0, request.limit),
  };
}

/** The RAG namespace of an environment's stage and locale. */
export const namespaceOf = (environmentId: string, stage: string, locale: string) =>
  `${environmentId}:${stage}:${locale}`;

/** Identifies the embedding model in content hashes: a new model re-embeds everything. */
export const modelKeyOf = (config: Pick<EmbeddingConfig, "provider" | "modelId" | "dimension">) =>
  `${config.provider}:${config.modelId}:${config.dimension}`;

/** One document's text as it is indexed. */
export interface IndexDoc {
  stage: string;
  locale: string;
  namespace: string;
  text: string;
  contentHash: string;
}

/**
 * What an entry's index should hold: per stage, each locale document's searchable text after
 * the neutral document's. Documents without text aren't indexed.
 */
export async function indexDocsOf(
  ctx: QueryCtx,
  entry: Doc<"entries">,
  modelKey: string,
): Promise<IndexDoc[]> {
  const docs = await ctx.db
    .query("entryDocuments")
    .withIndex("by_entry_stage_locale", (q) => q.eq("entryId", entry._id))
    .collect();
  const result: IndexDoc[] = [];
  for (const doc of docs) {
    if (doc.locale === NEUTRAL_LOCALE) continue;
    const neutral = docs.find(
      (candidate) => candidate.stage === doc.stage && candidate.locale === NEUTRAL_LOCALE,
    );
    // An entry exists in a stage when its neutral document does.
    if (!neutral) continue;
    const text = [neutral.searchText, doc.searchText].filter((part) => part.trim()).join("\n");
    if (!text.trim()) continue;
    result.push({
      stage: doc.stage,
      locale: doc.locale,
      namespace: namespaceOf(entry.environmentId, doc.stage, doc.locale),
      text,
      contentHash: await sha256Hex(`${modelKey}\n${text}`),
    });
  }
  return result;
}

/** How soon after a change the index syncs: changes made together are embedded together. */
const SYNC_DELAY_MS = 2_000;

/**
 * Queues a sync of the environment's semantic index after a content change; called where the
 * change feed records it (lib/changes.ts). One run at a time: a run that ends with changes left
 * queues the next one.
 */
export async function queueSemanticSync(
  ctx: MutationCtx,
  environmentId: Id<"environments">,
): Promise<void> {
  const settings = await loadSemanticSettings(ctx, environmentId);
  if (!settings?.enabled || settings.syncScheduledAt !== undefined) return;
  if ("reason" in embeddingConfig()) return;
  await ctx.db.patch(settings._id, { syncScheduledAt: Date.now() });
  await ctx.scheduler.runAfter(SYNC_DELAY_MS, internal.semantic.sync, { environmentId });
}
