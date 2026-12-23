import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, internalQuery, type QueryCtx } from "./_generated/server";
import { authenticateToken } from "./lib/apiTokens";
import {
  applySettings,
  readSettings,
  type Settings,
  settingsChangeV,
  settingsHashes,
} from "./lib/configSettings";
import { tokenEnvironment } from "./lib/environments";
import { fail } from "./lib/errors";

/**
 * The management API's settings endpoints, for config as code (`zelto pull/plan/apply`):
 * `GET /management/v1/settings` and `POST /management/v1/settings/apply` (lib/configHttp.ts).
 * Errors are thrown as ConvexErrors; the HTTP layer turns them into `{ error }` responses.
 */

/** The API token and the environment it acts on; fails UNAUTHENTICATED or NOT_FOUND. */
export async function tokenCaller(
  ctx: QueryCtx,
  secret: string,
): Promise<{ token: Doc<"apiTokens">; environment: Doc<"environments"> }> {
  const token = await authenticateToken(ctx, secret);
  if (!token) fail("UNAUTHENTICATED", "Invalid or expired API token");
  const environment = await tokenEnvironment(ctx, token);
  if (!environment) fail("NOT_FOUND", "Environment not found");
  return { token, environment };
}

/** Fails FORBIDDEN unless the token holds one of `permissions`. */
export function requireAnyOf(token: Doc<"apiTokens">, permissions: string[], what: string) {
  if (!permissions.some((permission) => token.permissions.includes(permission))) {
    fail("FORBIDDEN", `This token can't ${what}: give it ${permissions.join(" or ")}`);
  }
}

/**
 * The token's environment's settings with a hash per section, plus what the CLI needs to name
 * things: the project's system role keys and the environment's API tokens (workflow steps name
 * tokens). Webhooks' full URLs and secret hashes only go to tokens that may change settings;
 * others get the URL's origin.
 */
export const settings = internalQuery({
  args: { token: v.string() },
  handler: async (ctx, args) => {
    const { token, environment } = await tokenCaller(ctx, args.token);
    requireAnyOf(token, ["settings:read", "settings:write"], "read settings");
    const settings: Settings = await readSettings(ctx, environment);
    const hashes = await settingsHashes(settings);
    const canWrite = token.permissions.includes("settings:write");
    const [project, roles, tokens] = await Promise.all([
      ctx.db.get(environment.projectId),
      ctx.db
        .query("roles")
        .withIndex("by_project_key", (q) => q.eq("projectId", environment.projectId))
        .take(500),
      ctx.db
        .query("apiTokens")
        .withIndex("by_project", (q) => q.eq("projectId", environment.projectId))
        .take(1000),
    ]);
    return {
      project: project?.slug ?? null,
      environment: environment.apiId,
      hashes,
      settings: {
        ...settings,
        webhooks: settings.webhooks.map(({ secretSha256, ...webhook }) =>
          canWrite
            ? { ...webhook, secretSha256 }
            : { ...webhook, url: new URL(webhook.url).origin },
        ),
      },
      systemRoles: roles.filter((role) => role.system).map((role) => role.key),
      tokens: tokens
        .filter((row) => row.environmentId === environment._id && row.kind === undefined)
        .map((row) => ({ id: row._id, name: row.name })),
    };
  },
});

/** Applies a settings plan; see `applySettings` (lib/configSettings.ts). */
export const apply = internalMutation({
  args: {
    token: v.string(),
    base: v.record(v.string(), v.string()),
    changes: v.array(settingsChangeV),
    confirm: v.boolean(),
  },
  handler: async (ctx, args) => {
    const { token, environment } = await tokenCaller(ctx, args.token);
    const hashes = await applySettings(ctx, {
      token,
      environment,
      base: args.base,
      changes: args.changes,
      confirm: args.confirm,
    });
    return { applied: args.changes.length, hashes };
  },
});
