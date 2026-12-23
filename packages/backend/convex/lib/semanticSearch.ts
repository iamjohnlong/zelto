import { defaultChunker, RAG } from "@convex-dev/rag";
import { embedMany } from "ai";
import { ConvexError } from "convex/values";
import { components, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { type AiUse, meteredModel } from "./ai";
import { type EmbeddingConfig, type EmbeddingPurpose, embeddingConfig } from "./embeddings";
import { fail } from "./errors";
import { errorMessage, logEvent } from "./log";
import { limitPublicLookups } from "./rateLimits";
import { callKey, type RemoteCall, type RemoteOutcome } from "./remoteCalls";
import {
  type HitSummary,
  MAX_LOOKUPS,
  MAX_SIMILAR_LIMIT,
  MAX_SIMILAR_TEXT,
  namespaceOf,
  type SimilarCallBody,
  type SimilarHit,
} from "./semantic";

/** Studio searches and suggestions read drafts: what editors work on. */
const DRAFT = "DRAFT";

/**
 * Semantic search, the action side (docs/SEMANTIC-SEARCH.md): embedding, indexing into the RAG
 * component and vector search. Queries and mutations live in lib/semantic.ts and
 * convex/semantic.ts.
 */

/** Convex vector search returns at most this many chunks. */
const MAX_VECTOR_RESULTS = 256;

type ModelFilters = { model: string };

/** The RAG component for the configured model: one namespace per environment, stage and locale. */
const ragFor = (config: EmbeddingConfig) =>
  new RAG<ModelFilters>(components.rag, {
    embeddingDimension: config.dimension,
    textEmbeddingModel: config.model,
    filterNames: ["model"],
  });

/** The embedding model, or SEMANTIC_SEARCH_DISABLED saying how to set one up. */
export function requireEmbeddings(): EmbeddingConfig {
  const config = embeddingConfig();
  if ("reason" in config) {
    throw new ConvexError({ code: "SEMANTIC_SEARCH_DISABLED", message: config.reason });
  }
  return config;
}

/** Embeds `texts` in order, metered as the `embeddings` feature (lib/ai.ts). */
export async function embedTexts(
  ctx: ActionCtx,
  use: Omit<AiUse, "feature">,
  config: EmbeddingConfig,
  texts: string[],
  purpose: EmbeddingPurpose,
): Promise<number[][]> {
  if (texts.length === 0) return [];
  const metered = { ...use, feature: "embeddings", model: config.modelId };
  const { embeddings } = await meteredModel(ctx, metered, async () => {
    const result = await embedMany({
      model: config.model,
      values: texts,
      providerOptions: config.options(purpose),
    });
    return { embeddings: result.embeddings, usage: { inputTokens: result.usage.tokens } };
  });
  for (const embedding of embeddings) {
    if (embedding.length !== config.dimension) {
      throw new ConvexError({
        code: "SEMANTIC_SEARCH_FAILED",
        message: `${config.modelId} returned ${embedding.length} dimensions, not ${config.dimension}: set ZELTO_EMBEDDINGS_DIMENSIONS to its size`,
      });
    }
  }
  return embeddings;
}

/** The direction of several unit vectors together: their normalized mean. */
function meanVector(vectors: number[][]): number[] | null {
  const [first] = vectors;
  if (!first) return null;
  const sum = new Array<number>(first.length).fill(0);
  for (const vector of vectors) {
    const length = Math.hypot(...vector) || 1;
    vector.forEach((value, index) => {
      sum[index] = (sum[index] ?? 0) + value / length;
    });
  }
  const length = Math.hypot(...sum) || 1;
  return sum.map((value) => value / length);
}

/**
 * The vector an entry is searched by ("more like this"): its stored chunks' mean, from the first
 * locale of the chain it's indexed in; an entry that isn't indexed yet has its text embedded.
 */
async function entryVector(
  ctx: ActionCtx,
  config: EmbeddingConfig,
  use: Omit<AiUse, "feature">,
  args: { environmentId: Id<"environments">; entryId: string; stage: string; locales: string[] },
): Promise<number[] | null> {
  const source = await ctx.runQuery(internal.semantic.sourceOf, args);
  if (!source) return null;
  const rag = ragFor(config);
  if (source.contentHash) {
    const entry = await rag.findEntryByContentHash(ctx, {
      namespace: source.namespace,
      key: args.entryId,
      contentHash: source.contentHash,
    });
    if (entry) {
      const chunks = await rag.listChunks(ctx, {
        entryId: entry.entryId,
        paginationOpts: { numItems: 32, cursor: null },
        includeEmbeddings: true,
      });
      const vector = meanVector(
        chunks.page.flatMap((chunk) => (chunk.embedding ? [chunk.embedding] : [])),
      );
      if (vector) return vector;
    }
  }
  // Not indexed (yet): the start of its text stands for it.
  const [embedding] = await embedTexts(ctx, use, config, [source.text.slice(0, 8_000)], "document");
  return embedding ?? null;
}

/**
 * The entries of `modelIds` most similar to `text` or to the entry `id`, best first: each
 * locale of the chain is searched (its namespace), and an entry ranks by its best chunk. The
 * entry `id` itself and `excludeIds` are left out. Reading permissions aren't checked here: the
 * callers load the hits as their reader.
 */
export async function searchSimilar(
  ctx: ActionCtx,
  args: SimilarCallBody & {
    environmentId: Id<"environments">;
    projectId: Id<"projects">;
    userId?: string;
    excludeIds?: readonly string[];
  },
): Promise<SimilarHit[]> {
  const config = requireEmbeddings();
  const use = {
    projectId: args.projectId,
    environmentId: args.environmentId,
    ...(args.userId ? { userId: args.userId } : {}),
  };
  let vector: number[] | null = null;
  if (args.id !== undefined) {
    vector = await entryVector(ctx, config, use, {
      environmentId: args.environmentId,
      entryId: args.id,
      stage: args.stage,
      locales: args.locales,
    });
  } else if (args.text !== undefined) {
    [vector = null] = await embedTexts(ctx, use, config, [args.text], "query");
  }
  if (!vector || args.modelIds.length === 0) return [];
  const rag = ragFor(config);
  const excluded = new Set([...(args.excludeIds ?? []), ...(args.id ? [args.id] : [])]);
  const best = new Map<string, number>();
  for (const locale of [...new Set(args.locales)]) {
    const { results, entries } = await rag.search(ctx, {
      namespace: namespaceOf(args.environmentId, args.stage, locale),
      query: vector,
      // Entries have several chunks: ask for more than needed, then keep each entry's best.
      limit: Math.min(MAX_VECTOR_RESULTS, (args.limit + excluded.size) * 3),
      filters: args.modelIds.map((model) => ({ name: "model" as const, value: model })),
      ...(args.threshold !== undefined ? { vectorScoreThreshold: args.threshold } : {}),
    });
    const keys = new Map(entries.map((entry) => [entry.entryId, entry.key]));
    for (const result of results) {
      const key = keys.get(result.entryId);
      if (!key || excluded.has(key)) continue;
      best.set(key, Math.max(best.get(key) ?? -Infinity, result.score));
    }
  }
  return [...best]
    .sort((a, b) => b[1] - a[1])
    .slice(0, args.limit)
    .map(([id, score]) => ({ id, score }));
}

/**
 * Runs the semantic lookups a Content API query asked for (lib/semantic.ts `lookupSimilar`), for
 * its HTTP action (lib/remoteResolve.ts `withRemoteData`): MAX_LOOKUPS per request, `before` of
 * them made already, and those of a request without a token (`publicRequest`) within a limit of
 * their own. Never throws: a failed or refused lookup is an outcome the query reports.
 */
export async function resolveSimilarCalls(
  ctx: ActionCtx,
  environmentId: Id<"environments">,
  calls: readonly RemoteCall[],
  options: { before: number; publicRequest: Request | undefined },
): Promise<Record<string, RemoteOutcome>> {
  const results: Record<string, RemoteOutcome> = {};
  if (calls.length === 0) return results;
  const { publicRequest } = options;
  const refuse = (refused: readonly RemoteCall[], message: string) => {
    for (const call of refused) {
      results[callKey(call)] = { ok: false, code: "SEMANTIC_SEARCH_LIMITED", message };
    }
  };
  const left = Math.max(0, MAX_LOOKUPS - options.before);
  const allowed = calls.slice(0, left);
  refuse(
    calls.slice(left),
    `A request can run at most ${MAX_LOOKUPS} semantic lookups (each _similar, and related on each entry): split it up`,
  );
  if (publicRequest && allowed.length > 0) {
    const limited = await limitPublicLookups(ctx, publicRequest, environmentId, allowed.length);
    if (limited) {
      const seconds = Math.max(1, Math.ceil(limited.retryAfterMs / 1000));
      refuse(allowed, `Too many semantic searches: try again in ${seconds} seconds`);
      return results;
    }
  }
  const projectId = await ctx.runQuery(internal.semantic.projectOf, { environmentId });
  for (const call of allowed) {
    const key = callKey(call);
    try {
      if (!projectId) fail("NOT_FOUND", "The environment is gone");
      const body: SimilarCallBody = JSON.parse(call.body ?? "{}");
      results[key] = {
        ok: true,
        data: await searchSimilar(ctx, { ...body, environmentId, projectId }),
      };
    } catch (error) {
      const { code, message } = errorInfo(error);
      results[key] = {
        ok: false,
        code: code === "SEMANTIC_SEARCH_DISABLED" ? code : "SEMANTIC_SEARCH_FAILED",
        message: `Semantic search failed: ${message}`,
      };
    }
  }
  return results;
}

/**
 * One sync step of an environment's index: a batch of changed entries from the change feed
 * (`feed`), or of the backfill's walk over every entry (`backfill`). Embeds the documents whose
 * text changed, writes them to the RAG component, drops removed ones and records the step; the
 * step's mutation queues the next one. A failure is recorded and retried with backoff.
 */
export async function runSyncStep(
  ctx: ActionCtx,
  environmentId: Id<"environments">,
  mode: "feed" | "backfill",
  startedAt?: number,
): Promise<void> {
  const step = { environmentId, mode, ...(startedAt !== undefined ? { startedAt } : {}) };
  const work = await ctx.runQuery(internal.semantic.work, step);
  if (work.kind !== "work") {
    await ctx.runMutation(internal.semantic.release, {
      ...step,
      ...(work.kind === "off" ? { reason: work.reason } : {}),
      gap: work.kind === "gap",
    });
    return;
  }
  try {
    const config = requireEmbeddings();
    const rag = ragFor(config);
    // Chunks: paragraphs of up to about 1,000 characters (the RAG component's chunker).
    const chunked = work.upserts.map((doc) => ({
      ...doc,
      chunks: defaultChunker(doc.text).filter((chunk) => chunk.trim() !== ""),
    }));
    const vectors = await embedTexts(
      ctx,
      { projectId: work.projectId, environmentId },
      config,
      chunked.flatMap((doc) => doc.chunks),
      "document",
    );
    let next = 0;
    for (const doc of chunked) {
      await rag.add(ctx, {
        namespace: doc.namespace,
        key: doc.entryId,
        chunks: doc.chunks.map((text) => ({ text, embedding: vectors[next++] ?? [] })),
        filterValues: [{ name: "model", value: doc.modelId }],
        contentHash: doc.contentHash,
      });
    }
    for (const doc of work.deletes) {
      const namespace = await rag.getNamespace(ctx, { namespace: doc.namespace });
      if (namespace) {
        await rag.deleteByKey(ctx, { namespaceId: namespace.namespaceId, key: doc.entryId });
      }
    }
    await ctx.runMutation(internal.semantic.commit, {
      ...step,
      upserted: chunked.map(({ entryId, modelId, stage, locale, contentHash, chunks }) => ({
        entryId,
        modelId,
        stage,
        locale,
        contentHash,
        chunks: chunks.length,
      })),
      deleted: work.deletes.map(({ entryId, stage, locale }) => ({ entryId, stage, locale })),
      ...(work.through !== undefined ? { through: work.through } : {}),
      ...(work.backfill ? { backfill: work.backfill } : {}),
    });
  } catch (error) {
    const { message } = errorInfo(error);
    await ctx.runMutation(internal.semantic.recordFailure, { ...step, message });
  }
}

/** Search results for the Studio and the Copilot, drafts as `userId` may read them, best first. */
export async function searchAs(
  ctx: ActionCtx,
  args: {
    environmentId: Id<"environments">;
    projectId: Id<"projects">;
    userId: string;
    locale: string;
    modelIds: string[];
    text?: string;
    id?: string;
    limit: number;
    /** The lowest similarity to include. */
    threshold?: number;
  },
): Promise<HitSummary[]> {
  const { environmentId, userId, locale } = args;
  if (args.modelIds.length === 0) return [];
  const reads = await ctx.runQuery(internal.semantic.reading, {
    environmentId,
    userId,
    locale,
    ...(args.id !== undefined ? { likeId: args.id } : {}),
  });
  if (!reads) return [];
  const hits = await searchSimilar(ctx, {
    environmentId,
    projectId: args.projectId,
    userId,
    modelIds: args.modelIds,
    stage: DRAFT,
    locales: reads.locales,
    ...(args.text !== undefined ? { text: args.text } : {}),
    ...(args.id !== undefined ? { id: args.id } : {}),
    // Entries the person can't read don't take a place among the closest.
    limit: reads.limited ? MAX_SIMILAR_LIMIT : args.limit,
    ...(args.threshold !== undefined ? { threshold: args.threshold } : {}),
  });
  return await ctx.runQuery(internal.semantic.summarize, {
    environmentId,
    userId,
    stage: DRAFT,
    locale,
    hits,
    limit: args.limit,
  });
}

/**
 * The Copilot's `searchContent` (convex/copilot.ts): entries about `query` for answering
 * questions about the content, as the Copilot's member reads them.
 */
export async function searchContentFor(
  ctx: ActionCtx,
  args: { environmentId: Id<"environments">; userId: string; query: string },
) {
  const who = await ctx.runQuery(internal.semantic.copilotReader, {
    environmentId: args.environmentId,
    userId: args.userId,
  });
  if ("error" in who) return who;
  const results = await searchAs(ctx, {
    environmentId: args.environmentId,
    projectId: who.projectId,
    userId: args.userId,
    locale: who.defaultLocale,
    modelIds: who.modelIds,
    text: args.query.slice(0, MAX_SIMILAR_TEXT),
    limit: 8,
  });
  return {
    entries: results.map((hit) => ({
      id: hit.id,
      model: hit.modelApiId,
      title: hit.title,
      published: hit.documentInStages.includes("PUBLISHED"),
      similarity: Math.round(hit.score * 100) / 100,
      excerpt: hit.excerpt,
    })),
  };
}

/**
 * The code and message of a failed lookup or sync, for API callers and the Studio: what a
 * ConvexError says. Anything else is the deployment's business, and only logged.
 */
function errorInfo(error: unknown): { code?: string; message: string } {
  const data = error instanceof ConvexError ? error.data : undefined;
  if (typeof data === "object" && data !== null && "message" in data) {
    return {
      ...("code" in data && typeof data.code === "string" ? { code: data.code } : {}),
      message: String(data.message),
    };
  }
  logEvent("error", "semantic.failed", { error: errorMessage(error) });
  return { message: "the search index couldn't be reached" };
}
