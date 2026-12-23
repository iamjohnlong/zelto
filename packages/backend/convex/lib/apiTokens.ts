import type { Doc } from "../_generated/dataModel";
import type { DatabaseReader, MutationCtx, QueryCtx } from "../_generated/server";
import { isFirstMembership, membershipKey, permissionsOf } from "./access";
import { fail } from "./errors";
import { rlsOf } from "./rls";

/** Tokens look like `zlt_` + 43 base64url characters (256 random bits). */
export const TOKEN_PREFIX = "zlt_";
/** The prefix of tokens issued before the rename to Zelto; they keep working until revoked. */
const EARLIER_TOKEN_PREFIX = "tsr_";

/** Whether `token` has the shape of an API token, new or issued before the rename. */
export const isTokenShaped = (token: string) =>
  token.startsWith(TOKEN_PREFIX) || token.startsWith(EARLIER_TOKEN_PREFIX);
/** The first characters of a token, stored in clear to find its row and shown in the Studio. */
export const TOKEN_LOOKUP_LENGTH = 12;

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/** A random secret: `prefix` + 43 base64url characters (256 random bits). */
export function generateSecret(prefix: string): string {
  // 64 symbols, so each random byte maps to one without bias.
  const bytes = crypto.getRandomValues(new Uint8Array(43));
  return prefix + Array.from(bytes, (byte) => ALPHABET[byte % 64]).join("");
}

export async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Why `token` can't use content of `stage`, or null when it reads that stage. */
export const stageRefusal = (token: Doc<"apiTokens">, stage: string): string | null =>
  token.stages.includes(stage) ? null : `This token can't read the ${stage} stage`;

/**
 * Fails FORBIDDEN unless `token` reads `stage`. Everything that shows or changes a stage's content
 * takes it, on top of the permission: DRAFT for whatever works on drafts.
 */
export function requireStage(token: Doc<"apiTokens">, stage: string): void {
  const refusal = stageRefusal(token, stage);
  if (refusal) fail("FORBIDDEN", refusal);
}

/** `lastUsedAt` is kept to the minute, so most requests read a token without writing it. */
export const isLastUseStale = (token: Doc<"apiTokens">, now = Date.now()) =>
  (token.lastUsedAt ?? 0) < now - 60_000;

/**
 * Where a token is presented. Tokens an MCP client got through OAuth (`apiTokens.oauth`,
 * lib/oauth.ts) are for the MCP server only (RFC 8707 audience): every other API refuses them.
 */
export type TokenAudience = "api" | "mcp";

/**
 * What `token` may do now; null when nothing is left. A token that follows a role has only the
 * permissions the role still has. An MCP connection acts for the person who approved it, so it
 * has only the ones they still hold.
 */
export async function currentPermissions(
  ctx: QueryCtx | MutationCtx,
  token: Doc<"apiTokens">,
): Promise<string[] | null> {
  let { permissions } = token;
  if (token.roleId) {
    const role = await ctx.db.get(token.roleId);
    const allowed = role?.projectId === token.projectId ? role.permissions : [];
    permissions = permissions.filter((permission) => allowed.includes(permission));
  }
  if (token.oauth) {
    const held = await permissionsOf(ctx, token.projectId, token.oauth.userId);
    permissions = permissions.filter((permission) => held?.some((own) => own === permission));
  }
  // An app's token may hold none to begin with (docs/APPS.md).
  return permissions.length > 0 || token.permissions.length === 0 ? permissions : null;
}

/**
 * The token when the secret matches, it hasn't expired, its project still exists and it may be
 * used at `audience`, with its `currentPermissions` (null when none are left). In a wrapped
 * function (lib/functions.ts) a valid token also lets the call reach its project's rows.
 */
export async function authenticateToken(
  ctx: QueryCtx,
  token: string,
  audience: TokenAudience = "api",
): Promise<Doc<"apiTokens"> | null> {
  const row = await ((audience === "api" ? rlsOf(ctx)?.authenticateToken(token) : undefined) ??
    findToken(ctx.db, token, audience));
  if (!row?.oauth && !row?.roleId) return row;
  const permissions = await currentPermissions(ctx, row);
  return permissions && { ...row, permissions };
}

/**
 * Whether a session-type token was made under `membership` (`membershipKey`; null: no access).
 * Tokens made before memberships were recorded belong to the first one.
 */
export const isMadeUnder = (token: Doc<"apiTokens">, membership: string | null): boolean =>
  membership !== null &&
  (token.actsFor ? token.actsFor.membership === membership : isFirstMembership(membership));

/**
 * Whether the people behind `token` still stand behind it. A session-type token works only under
 * the membership it was made in, and an app session only while the app has the token it was made
 * beside. A deactivated person's tokens don't work. What no longer stands is also deleted, by jobs
 * (convex/members.ts); access never waits for them.
 */
async function stands(db: DatabaseReader, token: Doc<"apiTokens">): Promise<boolean> {
  if (token.actsFor || token.kind) {
    const userId = token.actsFor?.userId ?? token.createdBy;
    if (!isMadeUnder(token, await membershipKey(db, token.projectId, userId))) return false;
    if (token.kind !== "appSession") return true;
    const app = token.appInstallationId ? await db.get(token.appInstallationId) : null;
    const own = app?.tokenId ? await db.get(app.tokenId) : null;
    return own !== null && own._creationTime <= token._creationTime;
  }
  if (token.oauth) return true;
  const creator = await db
    .query("instanceMembers")
    .withIndex("by_user", (q) => q.eq("userId", token.createdBy))
    .unique();
  return creator?.deactivatedAt === undefined;
}

/**
 * `authenticateToken`'s lookup, on any database reader: the row as it's stored, when the token
 * still `stands`.
 */
export async function findToken(
  db: DatabaseReader,
  token: string,
  audience: TokenAudience = "api",
): Promise<Doc<"apiTokens"> | null> {
  if (!isTokenShaped(token) || token.length <= TOKEN_LOOKUP_LENGTH) return null;
  const candidates = await db
    .query("apiTokens")
    .withIndex("by_prefix", (q) => q.eq("prefix", token.slice(0, TOKEN_LOOKUP_LENGTH)))
    .take(10);
  if (candidates.length === 0) return null;
  const hash = await hashToken(token);
  const row = candidates.find((candidate) => candidate.hash === hash);
  if (!row) return null;
  if (row.oauth && audience !== "mcp") return null;
  if (row.expiresAt !== undefined && row.expiresAt <= Date.now()) return null;
  if (!(await db.get(row.projectId))) return null;
  return (await stands(db, row)) ? row : null;
}
