import { csvCell } from "@zelto/core";
import { type PaginationResult, paginationOptsValidator } from "convex/server";
import { type Infer, v } from "convex/values";
import { api } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, type QueryCtx } from "./_generated/server";
import { requirePermission } from "./lib/access";
import { query } from "./lib/functions";
import { usernamesOf } from "./lib/users";
import { TOKEN_ACTOR } from "./lib/webhooks";

/**
 * The audit log (SEC-08): every privileged action in a project, newest first, filtered by
 * action, actor, target type and time, and exported as CSV or JSON Lines. Reading it needs
 * `audit:read`. Writes go through `lib/audit.ts`.
 */

const filtersV = {
  action: v.optional(v.string()),
  actorId: v.optional(v.string()),
  targetType: v.optional(v.string()),
  /** Inclusive bounds, in ms since the epoch. */
  from: v.optional(v.number()),
  to: v.optional(v.number()),
};
const filtersObjectV = v.object(filtersV);
type Filters = Infer<typeof filtersObjectV>;

const actorV = v.object({
  id: v.string(),
  kind: v.union(v.literal("user"), v.literal("token"), v.literal("system")),
  /** A username, a token's name, or a description of who it was. */
  name: v.string(),
});

const auditEntryV = v.object({
  _id: v.id("auditLog"),
  _creationTime: v.number(),
  environmentId: v.optional(v.id("environments")),
  actor: actorV,
  action: v.string(),
  targetType: v.string(),
  targetId: v.string(),
  details: v.optional(v.any()),
});
type AuditEntry = Infer<typeof auditEntryV>;

/** The log of `projectId` through the index that narrows `filters` most, newest first. */
function filtered(ctx: QueryCtx, projectId: Id<"projects">, filters: Filters) {
  const from = filters.from ?? 0;
  const to = filters.to ?? Number.MAX_SAFE_INTEGER;
  const { action, actorId, targetType } = filters;
  const rows = action
    ? ctx.db
        .query("auditLog")
        .withIndex("by_project_action", (q) =>
          q
            .eq("projectId", projectId)
            .eq("action", action)
            .gte("_creationTime", from)
            .lte("_creationTime", to),
        )
    : actorId
      ? ctx.db
          .query("auditLog")
          .withIndex("by_project_actor", (q) =>
            q
              .eq("projectId", projectId)
              .eq("actorId", actorId)
              .gte("_creationTime", from)
              .lte("_creationTime", to),
          )
      : targetType
        ? ctx.db
            .query("auditLog")
            .withIndex("by_project_target", (q) =>
              q
                .eq("projectId", projectId)
                .eq("targetType", targetType)
                .gte("_creationTime", from)
                .lte("_creationTime", to),
            )
        : ctx.db
            .query("auditLog")
            .withIndex("by_project", (q) =>
              q.eq("projectId", projectId).gte("_creationTime", from).lte("_creationTime", to),
            );
  // The index covers one filter; the others are checked row by row.
  return rows
    .order("desc")
    .filter((q) =>
      q.and(
        actorId === undefined ? true : q.eq(q.field("actorId"), actorId),
        targetType === undefined ? true : q.eq(q.field("targetType"), targetType),
      ),
    );
}

/** Who each actor id is: members by username, tokens by name. */
async function actorsOf(ctx: QueryCtx, rows: Doc<"auditLog">[]) {
  const userIds = rows.map((row) => row.actorId).filter((id) => !id.startsWith(TOKEN_ACTOR));
  const usernames = await usernamesOf(ctx, userIds);
  const tokenNames = new Map<string, string | null>();
  for (const row of rows) {
    if (!row.actorId.startsWith(TOKEN_ACTOR) || tokenNames.has(row.actorId)) continue;
    const tokenId = ctx.db.normalizeId("apiTokens", row.actorId.slice(TOKEN_ACTOR.length));
    const token = tokenId ? await ctx.db.get(tokenId) : null;
    tokenNames.set(row.actorId, token?.name ?? null);
  }
  return (actorId: string): Infer<typeof actorV> => {
    if (actorId.startsWith(TOKEN_ACTOR)) {
      return { id: actorId, kind: "token", name: tokenNames.get(actorId) ?? "Revoked API token" };
    }
    const username = usernames.get(actorId);
    return username
      ? { id: actorId, kind: "user", name: username }
      : { id: actorId, kind: "system", name: "Deleted user" };
  };
}

/** Actions whose `details.url` is a receiver's address: its path may hold a key. */
const ADDRESS_ACTIONS = ["webhook.create", "webhook.update", "translationConnector.create"];

/** A row's details as readers get them: receivers' addresses as their origin only. */
function detailsOf({ action, details }: Doc<"auditLog">): unknown {
  if (!ADDRESS_ACTIONS.includes(action) || typeof details?.url !== "string") return details;
  return { ...details, url: URL.canParse(details.url) ? new URL(details.url).origin : "" };
}

export const list = query({
  args: { projectId: v.id("projects"), paginationOpts: paginationOptsValidator, ...filtersV },
  handler: async (
    ctx,
    { projectId, paginationOpts, ...filters },
  ): Promise<PaginationResult<AuditEntry>> => {
    await requirePermission(ctx, projectId, "audit:read");
    const page = await filtered(ctx, projectId, filters).paginate({
      ...paginationOpts,
      numItems: Math.min(paginationOpts.numItems, 200),
    });
    const actorOf = await actorsOf(ctx, page.page);
    return {
      ...page,
      page: page.page.map((row) => ({
        _id: row._id,
        _creationTime: row._creationTime,
        ...(row.environmentId ? { environmentId: row.environmentId } : {}),
        actor: actorOf(row.actorId),
        action: row.action,
        targetType: row.targetType,
        targetId: row.targetId,
        ...(row.details === undefined ? {} : { details: detailsOf(row) }),
      })),
    };
  },
});

/** The members and tokens that may appear as actors, for the Studio's actor filter. */
export const actors = query({
  args: { projectId: v.id("projects") },
  returns: v.array(actorV),
  handler: async (ctx, { projectId }) => {
    await requirePermission(ctx, projectId, "audit:read");
    const [members, tokens] = await Promise.all([
      ctx.db
        .query("projectMembers")
        .withIndex("by_project_user", (q) => q.eq("projectId", projectId))
        .take(1000),
      ctx.db
        .query("apiTokens")
        .withIndex("by_project", (q) => q.eq("projectId", projectId))
        .take(1000),
    ]);
    const usernames = await usernamesOf(
      ctx,
      members.map((member) => member.userId),
    );
    return [
      ...members.map((member) => ({
        id: member.userId,
        kind: "user" as const,
        name: usernames.get(member.userId) ?? "Unknown user",
      })),
      ...tokens
        .filter((token) => token.kind === undefined)
        .map((token) => ({
          id: `${TOKEN_ACTOR}${token._id}`,
          kind: "token" as const,
          name: token.name,
        })),
    ];
  },
});

/** The most rows one export holds; narrow the filters for more. */
const EXPORT_LIMIT = 20_000;

/**
 * The filtered log as a file: CSV (one row per entry, details as JSON) or JSON Lines. Pages
 * through `list` as the caller, so it sees exactly what they may read.
 */
export const exportLog = action({
  args: {
    projectId: v.id("projects"),
    format: v.union(v.literal("csv"), v.literal("jsonl")),
    ...filtersV,
  },
  returns: v.object({
    filename: v.string(),
    content: v.string(),
    rows: v.number(),
    truncated: v.boolean(),
  }),
  handler: async (
    ctx,
    { projectId, format, ...filters },
  ): Promise<{ filename: string; content: string; rows: number; truncated: boolean }> => {
    const entries: AuditEntry[] = [];
    let cursor: string | null = null;
    let truncated = false;
    for (;;) {
      const page: PaginationResult<AuditEntry> = await ctx.runQuery(api.audit.list, {
        projectId,
        ...filters,
        paginationOpts: { numItems: 200, cursor },
      });
      entries.push(...page.page);
      if (entries.length >= EXPORT_LIMIT) {
        truncated = !page.isDone || entries.length > EXPORT_LIMIT;
        entries.length = Math.min(entries.length, EXPORT_LIMIT);
        break;
      }
      if (page.isDone) break;
      cursor = page.continueCursor;
    }
    const lines =
      format === "jsonl"
        ? entries.map((entry) =>
            JSON.stringify({
              time: new Date(entry._creationTime).toISOString(),
              actor: entry.actor,
              action: entry.action,
              targetType: entry.targetType,
              targetId: entry.targetId,
              environmentId: entry.environmentId ?? null,
              details: entry.details ?? null,
            }),
          )
        : [
            "time,actor,actorId,actorKind,action,targetType,targetId,environmentId,details",
            ...entries.map((entry) =>
              [
                new Date(entry._creationTime).toISOString(),
                entry.actor.name,
                entry.actor.id,
                entry.actor.kind,
                entry.action,
                entry.targetType,
                entry.targetId,
                entry.environmentId ?? "",
                entry.details === undefined ? "" : JSON.stringify(entry.details),
              ]
                .map(csvCell)
                .join(","),
            ),
          ];
    const date = new Date().toISOString().slice(0, 10);
    return {
      filename: `audit-log-${date}.${format}`,
      content: `${lines.join("\n")}\n`,
      rows: entries.length,
      truncated,
    };
  },
});
