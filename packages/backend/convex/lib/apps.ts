import { APP_SCOPE_INFO, type AppScope } from "@zelto/app-sdk/manifest";
import type { Permission } from "@zelto/core";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { actingFor } from "./access";
import { generateSecret, hashToken, TOKEN_LOOKUP_LENGTH, TOKEN_PREFIX } from "./apiTokens";
import { restrictingRoleId } from "./contentRules";
import { cacheTag, enqueuePurge } from "./delivery";
import { narrowerStages, publishLimitOf } from "./stages";
import { TOKEN_ACTOR } from "./webhooks";

/**
 * Apps (EXT-01, convex/apps.ts, docs/APPS.md): what an installation's tokens may do. An app gets
 * the scopes it asked for that the installer holds; each person using it gets the scopes they
 * hold too, so an app never does more than both its installation and its user may.
 */

/** How long a session token (an app's API access while someone uses it) lasts. */
export const APP_SESSION_TTL_MS = 60 * 60 * 1000;

/**
 * The Content API permission each scope gives a token. `assets:read` covers the Studio's asset
 * picker and gives none: over the API, assets come with content:read. The schema endpoint takes
 * any token, so `schema:read` adds nothing.
 */
const TOKEN_PERMISSION: Record<AppScope, Permission | null> = {
  "content:read": "content:read",
  "content:create": "content:create",
  "content:update": "content:update",
  "content:delete": "content:delete",
  "content:publish": "content:publish",
  "assets:read": null,
  "schema:read": null,
};

/** The scopes of `scopes` that someone holding `held` may grant (or use). */
export const grantedScopes = (scopes: readonly AppScope[], held: readonly string[]): AppScope[] =>
  scopes.filter((scope) => held.includes(APP_SCOPE_INFO[scope].permission));

/** The token permissions `scopes` give. */
export const tokenPermissions = (scopes: readonly AppScope[]): Permission[] => [
  ...new Set(scopes.flatMap((scope) => TOKEN_PERMISSION[scope] ?? [])),
];

/**
 * Inserts a token of an installation: its own, or a session's (expiring). It publishes only to
 * stages `userId` may publish to, and a session's only to those of the installation's `own` token.
 */
export async function insertAppToken(
  ctx: MutationCtx,
  fields: {
    installation: Doc<"appInstallations">;
    environment: Doc<"environments">;
    name: string;
    permissions: readonly string[];
    userId: string;
    session?: { expiresAt: number; own: Doc<"apiTokens"> };
  },
): Promise<{ tokenId: Id<"apiTokens">; token: string }> {
  const { installation, environment } = fields;
  const token = generateSecret(TOKEN_PREFIX);
  // Content permissions: a restricted member's app reads what they can (lib/contentRules.ts).
  const roleId = await restrictingRoleId(ctx, environment.projectId, fields.userId);
  let publishStages: string[] | undefined;
  if (fields.permissions.includes("content:publish")) {
    publishStages = await publishLimitOf(ctx, environment.projectId, fields.userId);
    if (fields.session) {
      const own = `${TOKEN_ACTOR}${fields.session.own._id}`;
      publishStages = narrowerStages(
        publishStages,
        await publishLimitOf(ctx, environment.projectId, own),
      );
    }
  }
  const tokenId = await ctx.db.insert("apiTokens", {
    projectId: environment.projectId,
    environmentId: environment._id,
    name: fields.name,
    prefix: token.slice(0, TOKEN_LOOKUP_LENGTH),
    hash: await hashToken(token),
    permissions: [...fields.permissions],
    stages: environment.stages.map((stage) => stage.apiId),
    ...(publishStages ? { publishStages } : {}),
    createdBy: fields.userId,
    appInstallationId: installation._id,
    ...(fields.session
      ? {
          kind: "appSession" as const,
          expiresAt: fields.session.expiresAt,
          actsFor: await actingFor(ctx, environment.projectId, fields.userId),
        }
      : {}),
    ...(roleId ? { roleId } : {}),
  });
  return { tokenId, token };
}

/** Session tokens deleted per run. */
const SESSION_BATCH = 200;

/**
 * Deletes an installation's own token and its session tokens: the first now, the rest in
 * `apps.endSessions`. None works once the installation's token is gone (lib/apiTokens.ts).
 * Returns how many went now.
 */
export async function deleteAppTokens(
  ctx: MutationCtx,
  installationId: Id<"appInstallations">,
  reason: string,
): Promise<number> {
  const own = await ctx.db
    .query("apiTokens")
    .withIndex("by_app_installation", (q) =>
      q.eq("appInstallationId", installationId).eq("kind", undefined),
    )
    .collect();
  await deleteTokens(ctx, own, reason);
  return own.length + (await endAppSessions(ctx, { installationId, reason, before: Date.now() }));
}

/**
 * Deletes session tokens an installation had at `before`, a batch now and the rest scheduled. The
 * edge mustn't keep answering them (lib/delivery.ts).
 */
export async function endAppSessions(
  ctx: MutationCtx,
  args: { installationId: Id<"appInstallations">; reason: string; before: number },
): Promise<number> {
  const sessions = await ctx.db
    .query("apiTokens")
    .withIndex("by_app_installation", (q) =>
      q
        .eq("appInstallationId", args.installationId)
        .eq("kind", "appSession")
        .lte("_creationTime", args.before),
    )
    .take(SESSION_BATCH);
  await deleteTokens(ctx, sessions, args.reason);
  if (sessions.length === SESSION_BATCH) {
    await ctx.scheduler.runAfter(0, internal.apps.endSessions, args);
  }
  return sessions.length;
}

async function deleteTokens(ctx: MutationCtx, tokens: Doc<"apiTokens">[], reason: string) {
  const tags = new Map<Id<"environments">, string[]>();
  for (const { _id, environmentId } of tokens) {
    await ctx.db.delete(_id);
    tags.set(environmentId, [...(tags.get(environmentId) ?? []), cacheTag.token(_id)]);
  }
  for (const [environmentId, list] of tags) await enqueuePurge(ctx, environmentId, list, reason);
}

/** The installation's own token, or null once revoked. */
export async function installationToken(
  ctx: QueryCtx,
  installation: Doc<"appInstallations">,
): Promise<Doc<"apiTokens"> | null> {
  const token = installation.tokenId ? await ctx.db.get(installation.tokenId) : null;
  return token?.appInstallationId === installation._id ? token : null;
}

/**
 * Called when an installation's own token is revoked from the API tokens list: its sessions go
 * with it, and the installation forgets it (Settings → Apps offers a new one).
 */
export async function onAppTokenRevoked(ctx: MutationCtx, token: Doc<"apiTokens">): Promise<void> {
  if (!token.appInstallationId || token.kind !== undefined) return;
  await ctx.scheduler.runAfter(0, internal.apps.endSessions, {
    installationId: token.appInstallationId,
    reason: "token.revoke",
    before: Date.now(),
  });
  const installation = await ctx.db.get(token.appInstallationId);
  if (installation?.tokenId === token._id) {
    await ctx.db.patch(installation._id, { tokenId: undefined, updatedAt: Date.now() });
  }
}
