import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation, internalQuery, type QueryCtx } from "./_generated/server";
import { authenticateToken, isLastUseStale } from "./lib/apiTokens";
import { ChangeFeedError, changesRetentionMs, listChanges } from "./lib/changes";
import { contentGuard } from "./lib/contentRules";
import { tokenEnvironment } from "./lib/environments";
import { query } from "./lib/functions";
import { liveRefusal } from "./lib/tokenIp";

/**
 * The change feed's entry points (lib/changes.ts): `read` serves `GET /rest/v1/changes`, and
 * `feed` is the same read as a Convex query for `@zelto/client`'s `changes()`. Both answer
 * `{ data, cursor, hasMore }`, or `{ error: { code, message } }` with the HTTP status.
 */

const STATUS: Record<string, number> = {
  BAD_REQUEST: 400,
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
  IP_NOT_ALLOWED: 403,
  NOT_FOUND: 404,
  CURSOR_EXPIRED: 410,
};

const failure = (code: string, message: string) => ({
  status: STATUS[code] ?? 400,
  body: JSON.stringify({ error: { code, message } }),
  touchTokenId: null,
});

const feedArgs = {
  token: v.string(),
  since: v.optional(v.string()),
  limit: v.optional(v.number()),
};

/** The token's view of its environment's feed; `live` when a client reads it as a query. */
async function readFeed(
  ctx: QueryCtx,
  args: { token: string; since?: string | undefined; limit?: number | undefined },
  live: boolean,
) {
  const token = await authenticateToken(ctx, args.token);
  if (!token) return failure("UNAUTHENTICATED", "Invalid or expired API token");
  const refused = live ? liveRefusal(token) : null;
  if (refused) return failure(refused.code, refused.message);
  if (!token.permissions.includes("content:read")) {
    return failure("FORBIDDEN", "This token can't read content");
  }
  const environment = await tokenEnvironment(ctx, token);
  if (!environment) return failure("NOT_FOUND", "Environment not found");
  const guard = await contentGuard(ctx, {
    environment,
    principal: { kind: "token", tokenId: token._id },
  });
  try {
    const page = await listChanges(ctx, {
      environment,
      stages: token.stages,
      guard,
      since: args.since,
      limit: args.limit,
    });
    return {
      status: 200,
      body: JSON.stringify({ data: page.changes, cursor: page.cursor, hasMore: page.hasMore }),
      touchTokenId: isLastUseStale(token) ? token._id : null,
    };
  } catch (error) {
    if (error instanceof ChangeFeedError) return failure(error.code, error.message);
    throw error;
  }
}

/** One `GET /rest/v1/changes` request; reports whether the token's `lastUsedAt` is due. */
export const read = internalQuery({
  args: feedArgs,
  returns: v.object({
    status: v.number(),
    body: v.string(),
    touchTokenId: v.union(v.id("apiTokens"), v.null()),
  }),
  handler: (ctx, args) => readFeed(ctx, args, false),
});

/** The same read as a reactive query: subscribers get a new page when changes arrive. */
export const feed = query({
  args: feedArgs,
  returns: v.string(),
  handler: async (ctx, args) => (await readFeed(ctx, args, true)).body,
});

/** Changes kept per run of the purge; more reschedules it. */
const PURGE_BATCH = 1000;

/**
 * Deletes changes older than the retention period (`ZELTO_CHANGES_RETENTION_DAYS`), oldest
 * first per environment, so what's left is always an unbroken run of numbers.
 */
export const purgeExpired = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx): Promise<null> => {
    const cutoff = Date.now() - changesRetentionMs();
    let budget = PURGE_BATCH;
    for (const feed of await ctx.db.query("changeFeeds").take(1000)) {
      const rows = ctx.db
        .query("contentChanges")
        .withIndex("by_env_sequence", (q) => q.eq("environmentId", feed.environmentId));
      for await (const row of rows) {
        if (row._creationTime >= cutoff || budget === 0) break;
        await ctx.db.delete(row._id);
        budget--;
      }
      if (budget === 0) break;
    }
    if (budget === 0) await ctx.scheduler.runAfter(0, internal.changes.purgeExpired, {});
    return null;
  },
});
