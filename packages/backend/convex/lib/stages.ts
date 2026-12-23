import { canPublishToStage, DRAFT_STAGE, STAGE_API_ID_PATTERN } from "@zelto/core";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { getInstanceRole } from "./access";
import { fail } from "./errors";
import { TOKEN_ACTOR } from "./webhooks";

/**
 * Per-stage publish permissions. A custom role can be limited to some stages (`publishStages`)
 * for publishing and unpublishing; system roles, instance owners and admins publish everywhere.
 * An API token publishes only when it reads DRAFT, which publishing copies, and then to the other
 * stages it reads, within the limit its creator had (`apiTokens.publishStages`), the current
 * limit of the role it follows and, for an MCP connection, of the person who approved it.
 */

/** The stages `role` may publish into; undefined: every stage. */
export function rolePublishStages(role: Doc<"roles">): string[] | undefined {
  return role.system ? undefined : role.publishStages;
}

/** Where a token that reads `stages` can publish at all: nowhere unless it reads the draft. */
export const tokenPublishStages = (stages: readonly string[]): string[] =>
  stages.includes(DRAFT_STAGE) ? stages.filter((stage) => stage !== DRAFT_STAGE) : [];

/** The stages within both limits; undefined is no limit. */
export function narrowerStages(
  a: string[] | undefined,
  b: string[] | undefined,
): string[] | undefined {
  return a && b ? a.filter((stage) => b.includes(stage)) : (a ?? b);
}

/** The token behind a `token:<id>` actor, while it exists in the project. */
async function tokenOf(ctx: QueryCtx | MutationCtx, projectId: Id<"projects">, actorId: string) {
  const tokenId = ctx.db.normalizeId("apiTokens", actorId.slice(TOKEN_ACTOR.length));
  const token = tokenId ? await ctx.db.get(tokenId) : null;
  return token?.projectId === projectId ? token : null;
}

/**
 * The publish-stage limit `userId` passes on to the tokens they make; undefined: none. For a
 * token it leaves out the stages it reads, which its own tokens are checked against separately.
 */
export async function publishLimitOf(
  ctx: QueryCtx | MutationCtx,
  projectId: Id<"projects">,
  userId: string,
): Promise<string[] | undefined> {
  if (userId.startsWith(TOKEN_ACTOR)) {
    const token = await tokenOf(ctx, projectId, userId);
    if (!token) return [];
    let limit = token.publishStages;
    if (token.roleId) {
      const role = await ctx.db.get(token.roleId);
      limit = narrowerStages(limit, role?.projectId === projectId ? rolePublishStages(role) : []);
    }
    return token.oauth
      ? narrowerStages(limit, await publishLimitOf(ctx, projectId, token.oauth.userId))
      : limit;
  }
  const instanceRole = await getInstanceRole(ctx, userId);
  if (instanceRole === "owner" || instanceRole === "admin") return undefined;
  const member = await ctx.db
    .query("projectMembers")
    .withIndex("by_project_user", (q) => q.eq("projectId", projectId).eq("userId", userId))
    .unique();
  const role = member ? await ctx.db.get(member.roleId) : null;
  return role ? rolePublishStages(role) : [];
}

/** The stages `userId` may publish into in `projectId`; undefined: every stage. */
export async function publishStagesOf(
  ctx: QueryCtx | MutationCtx,
  projectId: Id<"projects">,
  userId: string,
): Promise<string[] | undefined> {
  const limit = await publishLimitOf(ctx, projectId, userId);
  if (!userId.startsWith(TOKEN_ACTOR)) return limit;
  const token = await tokenOf(ctx, projectId, userId);
  return narrowerStages(tokenPublishStages(token?.stages ?? []), limit);
}

/** Fails when `actorId` (e.g. an existing token) publishes to a stage `userId` can't. */
export async function assertPublishesWithin(
  ctx: QueryCtx | MutationCtx,
  args: { projectId: Id<"projects">; userId: string; actorId: string; what: string },
): Promise<void> {
  const own = await publishStagesOf(ctx, args.projectId, args.userId);
  if (!own) return;
  const beyond = (await publishStagesOf(ctx, args.projectId, args.actorId))?.filter(
    (stage) => !own.includes(stage),
  );
  if (!beyond || beyond.length > 0) {
    fail(
      "FORBIDDEN",
      `You can't ${args.what}: it publishes to ${beyond?.join(", ") ?? "every stage"}, which you can't`,
    );
  }
}

/**
 * Fails with FORBIDDEN when `userId`'s role may not publish into (or unpublish from) `stage`.
 * The caller has already checked `content:publish`; this only narrows it.
 */
export async function assertCanPublishToStage(
  ctx: QueryCtx | MutationCtx,
  args: { projectId: Id<"projects">; userId: string; stage: string },
): Promise<void> {
  const allowed = await publishStagesOf(ctx, args.projectId, args.userId);
  if (!canPublishToStage(allowed, args.stage)) {
    const who = args.userId.startsWith(TOKEN_ACTOR) ? "This token" : "Your role";
    fail("FORBIDDEN", `${who} can't publish to the ${args.stage} stage`, {
      stage: args.stage,
    });
  }
}

/** The stages of `environment` (other than DRAFT) `userId` may publish into, in order. */
export async function publishableStages(
  ctx: QueryCtx,
  environment: Doc<"environments">,
  userId: string,
): Promise<string[]> {
  const allowed = await publishStagesOf(ctx, environment.projectId, userId);
  return environment.stages
    .map((stage) => stage.apiId)
    .filter((stage) => stage !== DRAFT_STAGE && canPublishToStage(allowed, stage));
}

/**
 * A custom role's stage limit, checked: upper-case stage apiIds other than DRAFT, without
 * duplicates; dropped when the role can't publish. Nobody gives a role stages they can't publish
 * to themselves.
 */
export async function checkPublishStages(
  ctx: QueryCtx,
  args: {
    projectId: Id<"projects">;
    userId: string;
    permissions: readonly string[];
    publishStages: string[] | undefined;
  },
): Promise<string[] | undefined> {
  if (!args.permissions.includes("content:publish")) return undefined;
  const own = await publishStagesOf(ctx, args.projectId, args.userId);
  const { publishStages } = args;
  if (publishStages === undefined) {
    if (own !== undefined) {
      fail("FORBIDDEN", "This role publishes to every stage, and you can publish only to some");
    }
    return undefined;
  }
  if (publishStages.length === 0) {
    fail("VALIDATION_FAILED", "Choose at least one stage to publish to", {
      field: "publishStages",
    });
  }
  const invalid = publishStages.filter(
    (stage) => stage === DRAFT_STAGE || !STAGE_API_ID_PATTERN.test(stage),
  );
  if (invalid.length > 0) {
    fail("VALIDATION_FAILED", `Can't publish to: ${invalid.join(", ")}`, {
      field: "publishStages",
    });
  }
  const beyond = own ? publishStages.filter((stage) => !own.includes(stage)) : [];
  if (beyond.length > 0) {
    fail("FORBIDDEN", `This role publishes to ${beyond.join(", ")}, and you can't`);
  }
  return [...new Set(publishStages)];
}
