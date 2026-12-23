import { csvCell } from "@zelto/core";
import { v } from "convex/values";
import { components, internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type MutationCtx, type QueryCtx } from "./_generated/server";
import { requirePermission } from "./lib/access";
import { utcDay } from "./lib/aiBudgets";
import { authenticateToken, isLastUseStale } from "./lib/apiTokens";
import { mutation, query } from "./lib/functions";
import { limitBucket } from "./lib/rateLimits";
import { liveRefusal } from "./lib/tokenIp";
import { type ApiKind, apiKindV } from "./lib/usageSchema";
import { usernamesOf } from "./lib/users";
import { findScimToken } from "./scim";

/**
 * The usage dashboard (OPS-03, AI-08, docs/USAGE.md): daily counters of Content API requests,
 * asset bandwidth and storage, next to the AI rollups of convex/aiUsage.ts.
 *
 * Request and bandwidth counters are split over SHARDS rows per (project, day, metric, dimension),
 * one picked at random per write, so concurrent requests rarely touch the same row and conflict.
 * `compactCounters` folds past days into shard 0 every day.
 */
const SHARDS = 8;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Adds `amount` to a counter, in a random shard. */
async function bumpCounter(
  ctx: MutationCtx,
  projectId: Id<"projects">,
  metric: string,
  dimension: string,
  amount: number,
) {
  const day = utcDay(Date.now());
  const shard = Math.floor(Math.random() * SHARDS);
  const row = await ctx.db
    .query("usageCounters")
    .withIndex("by_key", (q) =>
      q
        .eq("projectId", projectId)
        .eq("day", day)
        .eq("metric", metric)
        .eq("dimension", dimension)
        .eq("shard", shard),
    )
    .unique();
  if (row) await ctx.db.patch(row._id, { value: row.value + amount });
  else {
    await ctx.db.insert("usageCounters", {
      projectId,
      day,
      metric,
      dimension,
      shard,
      value: amount,
    });
  }
}

/**
 * One Content or Management API request (lib/rateLimits.ts `limitContentRequest`,
 * `managementLimited`): takes it from the rate limiter's bucket and, when admitted, counts it
 * for its token (or "public" for a project's public reads). The token is checked before the
 * limiter is charged: a known one is keyed by its id, an unknown or invalid one is charged to
 * the client's address (`bad-token:<ip>`) and not counted. With `touch`, the token's
 * `lastUsedAt` is refreshed here too (at most once a minute, like `apiTokens.touch`), so the
 * Management API needs no extra write.
 */
export const admitRequest = internalMutation({
  args: {
    /** Absent: rate limited only, not counted. */
    kind: v.optional(apiKindV),
    /** The bucket of a known token. */
    bucket: v.union(v.literal("contentApiToken"), v.literal("managementApi")),
    /** Requests per minute per known token; 0 turns that limit off. */
    perMinute: v.number(),
    /** Requests per minute per client IP without a valid token; 0 turns that limit off. */
    publicPerMinute: v.number(),
    ip: v.string(),
    token: v.optional(v.string()),
    /** `token` is a SCIM token (convex/scim.ts). */
    scim: v.optional(v.boolean()),
    /** A public read's project slug. */
    project: v.optional(v.string()),
    touch: v.optional(v.boolean()),
    /** How many requests it stands for (an MCP batch's messages); 1 when absent. */
    count: v.optional(v.number()),
  },
  returns: v.union(v.null(), v.object({ retryAfterMs: v.number() })),
  handler: async (ctx, args) => {
    if (args.token) {
      if (args.scim) {
        const scimToken = await findScimToken(ctx, args.token);
        return scimToken
          ? await limitOn(ctx, args.bucket, `scim:${scimToken._id}`, args.perMinute)
          : await limitOn(ctx, "contentApiPublic", `bad-token:${args.ip}`, args.publicPerMinute);
      }
      // MCP OAuth tokens count at the MCP server only (lib/apiTokens.ts audiences).
      const token = await authenticateToken(ctx, args.token, args.kind === "mcp" ? "mcp" : "api");
      if (!token) {
        return await limitOn(ctx, "contentApiPublic", `bad-token:${args.ip}`, args.publicPerMinute);
      }
      const limited = await limitOn(ctx, args.bucket, token._id, args.perMinute, args.count);
      if (limited) return limited;
      if (args.kind) {
        await bumpCounter(ctx, token.projectId, `api.${args.kind}`, token._id, args.count ?? 1);
      }
      if (args.touch && isLastUseStale(token)) {
        await ctx.db.patch(token._id, { lastUsedAt: Date.now() });
      }
      return null;
    }
    const limited = await limitOn(ctx, "contentApiPublic", args.ip, args.publicPerMinute);
    if (limited) return limited;
    if (args.kind && args.project) {
      const slug = args.project;
      const project = await ctx.db
        .query("projects")
        .withIndex("by_slug", (q) => q.eq("slug", slug))
        .unique();
      if (project) await bumpCounter(ctx, project._id, `api.${args.kind}`, "public", 1);
    }
    return null;
  },
});

/** `limitBucket`, unless the limit is off (0 per minute). */
async function limitOn(
  ctx: MutationCtx,
  bucket: "contentApiToken" | "contentApiPublic" | "managementApi",
  key: string,
  perMinute: number,
  count?: number,
) {
  return perMinute > 0 ? await limitBucket(ctx, bucket, key, perMinute, count) : null;
}

/**
 * Live SDK reads (`@zelto/client` `subscribe` and `request`) run as Convex queries, which
 * can't write; the SDK reports each one here. Tokens that can't read live are ignored.
 */
export const countLive = mutation({
  args: { token: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const token = await authenticateToken(ctx, args.token);
    if (token && !liveRefusal(token)) {
      await bumpCounter(ctx, token.projectId, "api.live", token._id, 1);
    }
    return null;
  },
});

/**
 * One asset file served (lib/assetsHttp.ts): `exact` when the bytes were streamed by the route,
 * else an estimate at the file's size (a redirect to storage the client follows).
 */
export const recordBandwidth = internalMutation({
  args: {
    projectId: v.id("projects"),
    bytes: v.number(),
    exact: v.boolean(),
    /**
     * The client's address: the request is first taken from its asset bucket (per-IP limit,
     * `ZELTO_RATE_LIMIT_ASSETS`), in this same mutation, so the limit adds no transaction.
     */
    ip: v.string(),
    perMinute: v.number(),
  },
  returns: v.union(v.null(), v.object({ retryAfterMs: v.number() })),
  handler: async (ctx, { projectId, bytes, exact, ip, perMinute }) => {
    const limited = await limitOn(ctx, "contentApiPublic", `assets:${ip}`, perMinute);
    if (limited) return limited;
    await bumpCounter(
      ctx,
      projectId,
      exact ? "bandwidth.bytes" : "bandwidth.estimatedBytes",
      "",
      bytes,
    );
    await bumpCounter(ctx, projectId, "bandwidth.requests", "", 1);
    return null;
  },
});

/** Folds past days' counter shards into shard 0 (crons.ts), a batch at a time. */
export const compactCounters = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const today = utcDay(Date.now());
    let more = false;
    for (let shard = 1; shard < SHARDS; shard++) {
      const rows = await ctx.db
        .query("usageCounters")
        .withIndex("by_shard_day", (q) => q.eq("shard", shard).lt("day", today))
        .take(100);
      more ||= rows.length === 100;
      for (const row of rows) {
        const base = await ctx.db
          .query("usageCounters")
          .withIndex("by_key", (q) =>
            q
              .eq("projectId", row.projectId)
              .eq("day", row.day)
              .eq("metric", row.metric)
              .eq("dimension", row.dimension)
              .eq("shard", 0),
          )
          .unique();
        if (base) {
          await ctx.db.patch(base._id, { value: base.value + row.value });
          await ctx.db.delete(row._id);
        } else await ctx.db.patch(row._id, { shard: 0 });
      }
    }
    if (more) await ctx.scheduler.runAfter(0, internal.usage.compactCounters, {});
    return null;
  },
});

const storageTotalsV = v.object({
  assets: v.number(),
  assetBytes: v.number(),
  entries: v.number(),
  documents: v.number(),
});

const STORAGE_PHASES = ["assets", "entries", "entryDocuments"] as const;

/**
 * Today's storage snapshot per project (crons.ts): assets and their bytes (current and kept
 * previous files), entries and stored entry documents. Pages through each table and carries
 * the running totals in its arguments, then writes the `storage.*` counters.
 */
export const snapshotStorage = internalMutation({
  args: {
    phase: v.union(...STORAGE_PHASES.map((phase) => v.literal(phase))),
    cursor: v.union(v.string(), v.null()),
    totals: v.record(v.string(), storageTotalsV),
  },
  returns: v.null(),
  handler: async (ctx, { phase, cursor, totals }) => {
    const next = { ...totals };
    const add = (projectId: string, change: Partial<typeof storageTotalsV.type>) => {
      const current = next[projectId] ?? { assets: 0, assetBytes: 0, entries: 0, documents: 0 };
      next[projectId] = {
        assets: current.assets + (change.assets ?? 0),
        assetBytes: current.assetBytes + (change.assetBytes ?? 0),
        entries: current.entries + (change.entries ?? 0),
        documents: current.documents + (change.documents ?? 0),
      };
    };
    // Entry documents can be large: a page stops at 4 MB read.
    const pageOpts = { numItems: 500, cursor, maximumBytesRead: 4_000_000 };
    let page: { isDone: boolean; continueCursor: string };
    if (phase === "assets") {
      const result = await ctx.db.query("assets").paginate(pageOpts);
      for (const asset of result.page) {
        const previous = (asset.previousFiles ?? []).reduce((sum, file) => sum + file.size, 0);
        add(asset.projectId, { assets: 1, assetBytes: asset.size + previous });
      }
      page = result;
    } else if (phase === "entries") {
      const result = await ctx.db.query("entries").paginate(pageOpts);
      for (const entry of result.page) add(entry.projectId, { entries: 1 });
      page = result;
    } else {
      const result = await ctx.db.query("entryDocuments").paginate(pageOpts);
      for (const doc of result.page) add(doc.projectId, { documents: 1 });
      page = result;
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.usage.snapshotStorage, {
        phase,
        cursor: page.continueCursor,
        totals: next,
      });
      return null;
    }
    const following = STORAGE_PHASES[STORAGE_PHASES.indexOf(phase) + 1];
    if (following) {
      await ctx.scheduler.runAfter(0, internal.usage.snapshotStorage, {
        phase: following,
        cursor: null,
        totals: next,
      });
      return null;
    }
    const day = utcDay(Date.now());
    for (const project of await ctx.db.query("projects").collect()) {
      const counts = next[project._id] ?? { assets: 0, assetBytes: 0, entries: 0, documents: 0 };
      for (const [name, value] of Object.entries(counts)) {
        const metric = `storage.${name}`;
        const row = await ctx.db
          .query("usageCounters")
          .withIndex("by_key", (q) =>
            q
              .eq("projectId", project._id)
              .eq("day", day)
              .eq("metric", metric)
              .eq("dimension", "")
              .eq("shard", 0),
          )
          .unique();
        if (row) await ctx.db.patch(row._id, { value });
        else {
          await ctx.db.insert("usageCounters", {
            projectId: project._id,
            day,
            metric,
            dimension: "",
            shard: 0,
            value,
          });
        }
      }
    }
    return null;
  },
});

/** The days a dashboard covers, oldest first, ending today (UTC). */
function daysEndingToday(count: number): string[] {
  const now = Date.now();
  return Array.from({ length: count }, (_, index) => utcDay(now - (count - 1 - index) * DAY_MS));
}

/** The rollups of the last `days` days: counters and AI usage, with names for tokens and people. */
async function loadRollups(ctx: QueryCtx, projectId: Id<"projects">, count: number) {
  const days = daysEndingToday(Math.min(90, Math.max(1, Math.floor(count))));
  const from = days[0] ?? utcDay(Date.now());
  const [counters, ai] = await Promise.all([
    ctx.db
      .query("usageCounters")
      .withIndex("by_key", (q) => q.eq("projectId", projectId).gte("day", from))
      .collect(),
    ctx.db
      .query("aiUsageDaily")
      .withIndex("by_key", (q) => q.eq("projectId", projectId).gte("day", from))
      .collect(),
  ]);
  const tokenIds = new Set(
    counters
      .filter((row) => row.metric.startsWith("api.") && row.dimension !== "public")
      .map((row) => row.dimension),
  );
  const tokenNames = new Map<string, string>();
  for (const id of tokenIds) {
    const tokenId = ctx.db.normalizeId("apiTokens", id);
    const token = tokenId ? await ctx.db.get(tokenId) : null;
    tokenNames.set(id, token?.name ?? "Deleted token");
  }
  const users = await usernamesOf(
    ctx,
    ai.flatMap((row) => (row.userId ? [row.userId] : [])),
  );
  const tokenLabel = (dimension: string) =>
    dimension === "public" ? "Public (no token)" : (tokenNames.get(dimension) ?? "Deleted token");
  const userLabel = (userId: string) => (userId ? (users.get(userId) ?? "Unknown") : "Automation");
  return { days, counters, ai, tokenLabel, userLabel };
}

const API_KINDS: ApiKind[] = ["graphql", "rest", "mcp", "live", "management"];

/** Sums `amount` into a per-key series over `days`. */
function seriesBy<T>(
  rows: T[],
  days: string[],
  keyOf: (row: T) => string | null,
  dayOf: (row: T) => string,
  amount: (row: T) => number,
) {
  const index = new Map(days.map((day, position) => [day, position]));
  const series = new Map<string, number[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const position = index.get(dayOf(row));
    if (key === null || position === undefined) continue;
    const values = series.get(key) ?? days.map(() => 0);
    values[position] = (values[position] ?? 0) + amount(row);
    series.set(key, values);
  }
  return [...series]
    .map(([key, values]) => ({ key, values, total: values.reduce((sum, value) => sum + value, 0) }))
    .sort((a, b) => b.total - a.total);
}

/** The usage dashboard's daily series for the last `days` days (default 30, at most 90). */
export const overview = query({
  args: { projectId: v.id("projects"), days: v.optional(v.number()) },
  handler: async (ctx, { projectId, days: count }) => {
    await requirePermission(ctx, projectId, "settings:read");
    const { days, counters, ai, tokenLabel, userLabel } = await loadRollups(
      ctx,
      projectId,
      count ?? 30,
    );
    const counterSeries = (prefix: string, keyOf: (row: Doc<"usageCounters">) => string) =>
      seriesBy(
        counters,
        days,
        (row) => (row.metric.startsWith(prefix) ? keyOf(row) : null),
        (row) => row.day,
        (row) => row.value,
      );
    const byKind = new Map(
      counterSeries("api.", (row) => row.metric.slice(4)).map((item) => [item.key, item.values]),
    );
    const metric = (name: string) =>
      counterSeries(name, () => name)[0]?.values ?? days.map(() => 0);
    // Storage is a daily snapshot: a day without one has no value.
    const snapshot = (name: string) => {
      const values: (number | null)[] = days.map(() => null);
      for (const row of counters) {
        const position = days.indexOf(row.day);
        if (row.metric === `storage.${name}` && position >= 0) values[position] = row.value;
      }
      return values;
    };
    const tokensOf = (row: Doc<"aiUsageDaily">) => row.inputTokens + row.outputTokens;
    const aiSeries = (keyOf: (row: Doc<"aiUsageDaily">) => string) =>
      seriesBy(ai, days, keyOf, (row) => row.day, tokensOf);
    return {
      days,
      api: {
        kinds: API_KINDS.map((kind) => ({
          kind,
          values: byKind.get(kind) ?? days.map(() => 0),
        })),
        tokens: counterSeries("api.", (row) => row.dimension).map((item) => ({
          ...item,
          label: tokenLabel(item.key),
        })),
      },
      ai: {
        features: aiSeries((row) => row.feature),
        users: aiSeries((row) => row.userId).map((item) => ({
          ...item,
          label: userLabel(item.key),
        })),
        inputTokens: ai.reduce((sum, row) => sum + row.inputTokens, 0),
        outputTokens: ai.reduce((sum, row) => sum + row.outputTokens, 0),
        calls: ai.reduce((sum, row) => sum + row.calls, 0),
        errors: ai.reduce((sum, row) => sum + row.errors, 0),
      },
      bandwidth: {
        bytes: metric("bandwidth.bytes"),
        estimatedBytes: metric("bandwidth.estimatedBytes"),
        requests: metric("bandwidth.requests"),
      },
      storage: {
        assetBytes: snapshot("assetBytes"),
        assets: snapshot("assets"),
        entries: snapshot("entries"),
        documents: snapshot("documents"),
      },
    };
  },
});

/**
 * The daily rollups as CSV, one value per row: `day,category,metric,dimension,value`.
 * - api: metric graphql | rest | mcp | live, dimension the token's name ("Public (no token)");
 * - bandwidth: bytes | estimated_bytes | requests;
 * - storage: asset_bytes | assets | entries | documents;
 * - ai: input_tokens | output_tokens | calls | errors, dimension `feature/person/model`.
 */
export const exportCsv = query({
  args: { projectId: v.id("projects"), days: v.optional(v.number()) },
  returns: v.string(),
  handler: async (ctx, { projectId, days: count }) => {
    await requirePermission(ctx, projectId, "settings:read");
    const { counters, ai, tokenLabel, userLabel } = await loadRollups(ctx, projectId, count ?? 30);
    const CATEGORY_NAMES: Record<string, string> = {
      "bandwidth.bytes": "bytes",
      "bandwidth.estimatedBytes": "estimated_bytes",
      "bandwidth.requests": "requests",
      "storage.assetBytes": "asset_bytes",
      "storage.assets": "assets",
      "storage.entries": "entries",
      "storage.documents": "documents",
    };
    // Shards of one day add up to one row.
    const merged = new Map<string, (string | number)[]>();
    for (const row of counters) {
      const [category = "", ...rest] = row.metric.split(".");
      const name = category === "api" ? rest.join(".") : (CATEGORY_NAMES[row.metric] ?? row.metric);
      const dimension = category === "api" ? tokenLabel(row.dimension) : row.dimension;
      const key = [row.day, category, name, row.dimension].join("\u0000");
      const line = merged.get(key);
      if (line) line[4] = Number(line[4]) + row.value;
      else merged.set(key, [row.day, category, name, dimension, row.value]);
    }
    const lines = [...merged.values()];
    for (const row of ai) {
      const dimension = `${row.feature}/${userLabel(row.userId)}/${row.model}`;
      lines.push(
        [row.day, "ai", "input_tokens", dimension, row.inputTokens],
        [row.day, "ai", "output_tokens", dimension, row.outputTokens],
        [row.day, "ai", "calls", dimension, row.calls],
        [row.day, "ai", "errors", dimension, row.errors],
      );
    }
    lines.sort(
      (a, b) =>
        String(a[0]).localeCompare(String(b[0])) || String(a[1]).localeCompare(String(b[1])),
    );
    return [
      "day,category,metric,dimension,value",
      ...lines.map((line) => line.map(csvCell).join(",")),
    ].join("\n");
  },
});

/**
 * Deletes rate-limiter rows created over a day ago (crons.ts). Buckets are keyed by token id
 * and client IP, so the table stays bounded; this keeps one-off keys from piling up. An active
 * key dropped here only starts again with a full bucket, at most once a day.
 */
export const clearStaleRateLimits = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    await ctx.runMutation(components.rateLimiter.lib.clearAll, {
      before: Date.now() - 24 * 60 * 60 * 1000,
    });
    return null;
  },
});
