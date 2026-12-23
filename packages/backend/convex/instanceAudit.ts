import { csvCell } from "@zelto/core";
import { type PaginationResult, paginationOptsValidator } from "convex/server";
import { type Infer, v } from "convex/values";
import { api } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { action, type QueryCtx } from "./_generated/server";
import { COMMAND_LINE_ACTOR, requireInstanceAdmin, SCIM_ACTOR } from "./lib/directory";
import { query } from "./lib/functions";
import { usernamesOf } from "./lib/users";

/**
 * The instance's activity (docs/SSO.md#audit): SSO settings and sign-ins, SCIM provisioning,
 * deactivation. Newest first, filtered by action, actor and time, exported as CSV or JSON Lines.
 * Instance owners and admins only; project events stay in each project's audit log (audit.ts).
 */

const filtersV = {
  action: v.optional(v.string()),
  actorId: v.optional(v.string()),
  /** Inclusive bounds, in ms since the epoch. */
  from: v.optional(v.number()),
  to: v.optional(v.number()),
};
const filtersObjectV = v.object(filtersV);
type Filters = Infer<typeof filtersObjectV>;

const actorV = v.object({
  id: v.string(),
  kind: v.union(v.literal("user"), v.literal("token"), v.literal("system")),
  /** A username, a SCIM token's name, or a description of who it was. */
  name: v.string(),
});

const activityEntryV = v.object({
  _id: v.id("instanceAuditLog"),
  _creationTime: v.number(),
  actor: actorV,
  action: v.string(),
  targetType: v.string(),
  targetId: v.string(),
  /** The target user's username, when the target is a user who has one. */
  targetName: v.optional(v.string()),
  details: v.optional(v.any()),
});
type ActivityEntry = Infer<typeof activityEntryV>;

/** The log through the index that narrows `filters` most, newest first. */
function filtered(ctx: QueryCtx, filters: Filters) {
  const from = filters.from ?? 0;
  const to = filters.to ?? Number.MAX_SAFE_INTEGER;
  const { action, actorId } = filters;
  const rows = action
    ? ctx.db
        .query("instanceAuditLog")
        .withIndex("by_action", (q) =>
          q.eq("action", action).gte("_creationTime", from).lte("_creationTime", to),
        )
    : actorId
      ? ctx.db
          .query("instanceAuditLog")
          .withIndex("by_actor", (q) =>
            q.eq("actorId", actorId).gte("_creationTime", from).lte("_creationTime", to),
          )
      : ctx.db
          .query("instanceAuditLog")
          .withIndex("by_creation_time", (q) =>
            q.gte("_creationTime", from).lte("_creationTime", to),
          );
  // The index covers one filter; the actor is checked row by row when both are set.
  return rows
    .order("desc")
    .filter((q) => (actorId === undefined ? true : q.eq(q.field("actorId"), actorId)));
}

/** Who each actor is (users by username, SCIM tokens by name), and each target user's name. */
async function namesOf(ctx: QueryCtx, rows: Doc<"instanceAuditLog">[]) {
  const userIds = [
    ...rows.map((row) => row.actorId).filter((id) => !id.startsWith(SCIM_ACTOR)),
    ...rows.filter((row) => row.targetType === "user").map((row) => row.targetId),
  ];
  const usernames = await usernamesOf(ctx, userIds);
  const tokenNames = new Map<string, string | null>();
  for (const row of rows) {
    if (!row.actorId.startsWith(SCIM_ACTOR) || tokenNames.has(row.actorId)) continue;
    const tokenId = ctx.db.normalizeId("scimTokens", row.actorId.slice(SCIM_ACTOR.length));
    const token = tokenId ? await ctx.db.get(tokenId) : null;
    tokenNames.set(row.actorId, token?.name ?? null);
  }
  return {
    actor: (actorId: string): Infer<typeof actorV> => {
      if (actorId.startsWith(SCIM_ACTOR)) {
        return {
          id: actorId,
          kind: "token",
          name: tokenNames.get(actorId) ?? "Revoked SCIM token",
        };
      }
      if (actorId === COMMAND_LINE_ACTOR) {
        return { id: actorId, kind: "system", name: "Command line" };
      }
      const username = usernames.get(actorId);
      return username
        ? { id: actorId, kind: "user", name: username }
        : { id: actorId, kind: "system", name: "Deleted user" };
    },
    username: (userId: string) => usernames.get(userId) ?? undefined,
  };
}

export const list = query({
  args: { paginationOpts: paginationOptsValidator, ...filtersV },
  handler: async (
    ctx,
    { paginationOpts, ...filters },
  ): Promise<PaginationResult<ActivityEntry>> => {
    await requireInstanceAdmin(ctx, { allowAdmin: true });
    const page = await filtered(ctx, filters).paginate({
      ...paginationOpts,
      numItems: Math.min(paginationOpts.numItems, 200),
    });
    const names = await namesOf(ctx, page.page);
    return {
      ...page,
      page: page.page.map((row) => {
        const targetName = row.targetType === "user" ? names.username(row.targetId) : undefined;
        return {
          _id: row._id,
          _creationTime: row._creationTime,
          actor: names.actor(row.actorId),
          action: row.action,
          targetType: row.targetType,
          targetId: row.targetId,
          ...(targetName ? { targetName } : {}),
          ...(row.details === undefined ? {} : { details: row.details }),
        };
      }),
    };
  },
});

/** The members and SCIM tokens that may appear as actors, for the Studio's actor filter. */
export const actors = query({
  args: {},
  returns: v.array(actorV),
  handler: async (ctx) => {
    await requireInstanceAdmin(ctx, { allowAdmin: true });
    const [members, tokens] = await Promise.all([
      ctx.db.query("instanceMembers").take(1000),
      ctx.db.query("scimTokens").take(100),
    ]);
    const usernames = await usernamesOf(
      ctx,
      members.map((member) => member.userId),
    );
    return [
      ...members.map((member) => ({
        id: member.userId,
        kind: "user" as const,
        name: usernames.get(member.userId) ?? "Unnamed user",
      })),
      ...tokens.map((token) => ({
        id: `${SCIM_ACTOR}${token._id}`,
        kind: "token" as const,
        name: token.name,
      })),
    ];
  },
});

/** The most rows one export holds; narrow the filters for more. */
const EXPORT_LIMIT = 20_000;

/**
 * The filtered activity as a file: CSV (details as JSON) or JSON Lines, in the same columns as
 * the project audit export. Pages through `list` as the caller, so it checks the same access.
 */
export const exportLog = action({
  args: { format: v.union(v.literal("csv"), v.literal("jsonl")), ...filtersV },
  returns: v.object({
    filename: v.string(),
    content: v.string(),
    rows: v.number(),
    truncated: v.boolean(),
  }),
  handler: async (
    ctx,
    { format, ...filters },
  ): Promise<{ filename: string; content: string; rows: number; truncated: boolean }> => {
    const entries: ActivityEntry[] = [];
    let cursor: string | null = null;
    let truncated = false;
    for (;;) {
      const page: PaginationResult<ActivityEntry> = await ctx.runQuery(api.instanceAudit.list, {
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
              targetName: entry.targetName ?? null,
              details: entry.details ?? null,
            }),
          )
        : [
            "time,actor,actorId,actorKind,action,targetType,targetId,targetName,details",
            ...entries.map((entry) =>
              [
                new Date(entry._creationTime).toISOString(),
                entry.actor.name,
                entry.actor.id,
                entry.actor.kind,
                entry.action,
                entry.targetType,
                entry.targetId,
                entry.targetName ?? "",
                entry.details === undefined ? "" : JSON.stringify(entry.details),
              ]
                .map(csvCell)
                .join(","),
            ),
          ];
    const date = new Date().toISOString().slice(0, 10);
    return {
      filename: `instance-activity-${date}.${format}`,
      content: `${lines.join("\n")}\n`,
      rows: entries.length,
      truncated,
    };
  },
});
