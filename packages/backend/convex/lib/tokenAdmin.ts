import {
  allowlistWithin,
  DRAFT_STAGE,
  MAX_IP_ALLOWLIST,
  normalizeIpAllowlist,
  PERMISSIONS,
  type Permission,
} from "@zelto/core";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { generateSecret, hashToken, TOKEN_LOOKUP_LENGTH, TOKEN_PREFIX } from "./apiTokens";
import { onAppTokenRevoked } from "./apps";
import { audit } from "./audit";
import { assertNotBroader, roleRestrictions } from "./contentRules";
import { cacheTag, enqueuePurge } from "./delivery";
import { fail } from "./errors";
import {
  narrowerStages,
  publishableStages,
  publishLimitOf,
  rolePublishStages,
  tokenPublishStages,
} from "./stages";
import { usernamesOf } from "./users";
import { TOKEN_ACTOR } from "./webhooks";

/**
 * Creating, revoking and restricting API tokens, for the Studio (convex/apiTokens.ts, as a
 * member) and the management API (convex/managementTokens.ts, as a token with settings:write).
 * Nobody hands out more than they hold: a member's role bounds the tokens they create; a token
 * bounds the tokens it creates by its own permissions, stages, expiry, IP allowlist and content
 * rules, and it manages only tokens of its environment that it could have created itself. The
 * stages the creator may publish to bound the token too (`publishStages`).
 */

/**
 * Tokens act on content and, for the CLI and the management API, on the schema, settings
 * (config as code, tokens) and custom roles (members:manage); members themselves, the audit log
 * and the project need a signed-in member.
 */
export const TOKEN_PERMISSIONS: Partial<Record<string, Permission>> = Object.fromEntries(
  PERMISSIONS.filter(
    (permission) =>
      permission.startsWith("content:") ||
      permission.startsWith("settings:") ||
      permission === "schema:write" ||
      permission === "environments:manage" ||
      permission === "members:manage",
  ).map((p) => [p, p]),
);

/** Who manages tokens: a signed-in member with their role's permissions, or an API token. */
export type TokenAdmin =
  | { kind: "user"; userId: string; permissions: readonly string[] }
  | { kind: "token"; token: Doc<"apiTokens"> };

const actorIdOf = (admin: TokenAdmin) =>
  admin.kind === "user" ? admin.userId : `${TOKEN_ACTOR}${admin.token._id}`;

/** The allowlist normalized; fails VALIDATION_FAILED on entries that aren't addresses or ranges. */
function checkedAllowlist(entries: readonly string[], admin: TokenAdmin): string[] {
  const normalized = normalizeIpAllowlist(entries);
  if (!normalized.ok) {
    fail("VALIDATION_FAILED", `Not an IP address or CIDR range: ${normalized.invalid.join(", ")}`, {
      field: "ipAllowlist",
      invalid: normalized.invalid,
    });
  }
  if (normalized.list.length > MAX_IP_ALLOWLIST) {
    fail("VALIDATION_FAILED", `An allowlist holds at most ${MAX_IP_ALLOWLIST} entries`, {
      field: "ipAllowlist",
    });
  }
  const own = admin.kind === "token" ? (admin.token.ipAllowlist ?? []) : [];
  if (own.length > 0 && (normalized.list.length === 0 || !allowlistWithin(normalized.list, own))) {
    fail(
      "FORBIDDEN",
      "This token is limited to some IP addresses, so the tokens it manages must be limited to addresses within them",
      { field: "ipAllowlist", allowed: own },
    );
  }
  return normalized.list;
}

export interface NewToken {
  name: string;
  permissions: string[];
  stages: string[];
  expiresAt?: number | undefined;
  roleId?: Id<"roles"> | undefined;
  ipAllowlist?: string[] | undefined;
  /** For a temporary token: whose, under which membership (lib/access.ts `actingFor`). */
  actsFor?: Doc<"apiTokens">["actsFor"];
}

/** Creates a token on `environment` (following `alias` when set) and returns its secret once. */
export async function createApiToken(
  ctx: MutationCtx,
  admin: TokenAdmin,
  environment: Doc<"environments">,
  alias: string | null,
  input: NewToken,
): Promise<{ tokenId: Id<"apiTokens">; token: string }> {
  const actorId = actorIdOf(admin);
  const own = admin.kind === "user" ? admin.permissions : admin.token.permissions;
  const name = input.name.trim();
  if (!name || name.length > 100)
    fail("VALIDATION_FAILED", "Give the token a name (up to 100 characters)");
  if (input.permissions.length === 0) fail("VALIDATION_FAILED", "Choose at least one permission");
  for (const permission of input.permissions) {
    const known = TOKEN_PERMISSIONS[permission];
    if (!known) fail("VALIDATION_FAILED", `"${permission}" can't be granted to a token`);
    // Nobody can mint a token stronger than themselves.
    if (!own.includes(known)) {
      fail(
        "FORBIDDEN",
        admin.kind === "user"
          ? `Your role doesn't allow ${permission}, so a token can't have it`
          : `This token doesn't have ${permission}, so the tokens it creates can't either`,
      );
    }
  }
  if (input.stages.length === 0) fail("VALIDATION_FAILED", "Choose at least one stage");
  for (const stage of input.stages) {
    if (!environment.stages.some((candidate) => candidate.apiId === stage)) {
      fail("VALIDATION_FAILED", `Stage "${stage}" doesn't exist`);
    }
    if (admin.kind === "token" && !admin.token.stages.includes(stage)) {
      fail("FORBIDDEN", `This token can't read ${stage}, so the tokens it creates can't either`);
    }
  }
  // A token's tokens expire no later than it does.
  const ceiling = admin.kind === "token" ? admin.token.expiresAt : undefined;
  const expiresAt = input.expiresAt ?? ceiling;
  if (expiresAt !== undefined && expiresAt <= Date.now()) {
    fail("VALIDATION_FAILED", "The expiry must be in the future");
  }
  if (ceiling !== undefined && expiresAt !== undefined && expiresAt > ceiling) {
    fail("FORBIDDEN", "A token's tokens can't outlive it", { expiresAt: ceiling });
  }
  const ipAllowlist = checkedAllowlist(
    input.ipAllowlist ?? (admin.kind === "token" ? (admin.token.ipAllowlist ?? []) : []),
    admin,
  );
  // Content permissions (lib/contentRules.ts): a token can follow a custom role's rules and
  // field access; it can't have permissions that role lacks, nor go beyond its creator's.
  const role = input.roleId ? await ctx.db.get(input.roleId) : null;
  if (input.roleId && (!role || role.projectId !== environment.projectId)) {
    fail("NOT_FOUND", "Role not found");
  }
  if (role) {
    if (role.system) fail("VALIDATION_FAILED", "A token can follow a custom role only");
    const beyond = input.permissions.filter((permission) => !role.permissions.includes(permission));
    if (beyond.length > 0) {
      fail("VALIDATION_FAILED", `${role.name} doesn't allow ${beyond.join(", ")}`);
    }
  }
  await assertNotBroader(ctx, {
    projectId: environment.projectId,
    userId: actorId,
    permissions: input.permissions,
    restrictions: role ? roleRestrictions(role) : null,
    what: role ? "create this token" : "create a token without a role",
  });
  const publishStages = input.permissions.includes("content:publish")
    ? await publishLimitOf(ctx, environment.projectId, actorId)
    : undefined;
  if (input.permissions.includes("content:publish")) {
    const limit = narrowerStages(publishStages, role ? rolePublishStages(role) : undefined);
    if (narrowerStages(tokenPublishStages(input.stages), limit)?.length === 0) {
      fail(
        "VALIDATION_FAILED",
        input.stages.includes(DRAFT_STAGE)
          ? `This token couldn't publish to any of its stages: ${limit ? `it may publish to ${limit.join(", ") || "none"}, so ` : ""}give it another stage, or leave out content:publish`
          : "A token publishes what the draft holds: give it the DRAFT stage too, or leave out content:publish",
        { field: "stages" },
      );
    }
  }

  // A token's tokens act for the same person it does.
  const actsFor = input.actsFor ?? (admin.kind === "token" ? admin.token.actsFor : undefined);
  const token = generateSecret(TOKEN_PREFIX);
  const tokenId = await ctx.db.insert("apiTokens", {
    projectId: environment.projectId,
    environmentId: environment._id,
    name,
    prefix: token.slice(0, TOKEN_LOOKUP_LENGTH),
    hash: await hashToken(token),
    permissions: [...new Set(input.permissions)],
    stages: [...new Set(input.stages)],
    ...(publishStages ? { publishStages } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(role ? { roleId: role._id } : {}),
    ...(alias ? { alias } : {}),
    ...(ipAllowlist.length > 0 ? { ipAllowlist } : {}),
    ...(actsFor ? { actsFor } : {}),
    createdBy: actorId,
  });
  await audit(ctx, {
    projectId: environment.projectId,
    environmentId: environment._id,
    actorId,
    action: "token.create",
    targetType: "apiToken",
    targetId: tokenId,
    details: {
      name,
      permissions: input.permissions,
      stages: input.stages,
      ...(publishStages ? { publishStages } : {}),
      ...(role ? { role: role.name } : {}),
      ...(alias ? { alias } : {}),
      ...(ipAllowlist.length > 0 ? { ipAllowlist } : {}),
    },
  });
  return { tokenId, token };
}

/** What lists of tokens add to each: where it may publish now, and who made it. */
export interface TokenOrigin {
  /** The stages it may publish to; empty when it can't publish. */
  publishStages: string[];
  /** The member, or the token it was made with; `name` is null once they're gone. */
  createdBy: { kind: "user" | "token"; id: string; name: string | null };
}

export async function tokenOrigin(ctx: QueryCtx, token: Doc<"apiTokens">): Promise<TokenOrigin> {
  const environment = token.permissions.includes("content:publish")
    ? await ctx.db.get(token.environmentId)
    : null;
  const publishStages = environment
    ? await publishableStages(ctx, environment, `${TOKEN_ACTOR}${token._id}`)
    : [];
  if (!token.createdBy.startsWith(TOKEN_ACTOR)) {
    const names = await usernamesOf(ctx, [token.createdBy]);
    const name = names.get(token.createdBy) ?? null;
    return { publishStages, createdBy: { kind: "user", id: token.createdBy, name } };
  }
  const id = token.createdBy.slice(TOKEN_ACTOR.length);
  const parentId = ctx.db.normalizeId("apiTokens", id);
  const parent = parentId ? await ctx.db.get(parentId) : null;
  return { publishStages, createdBy: { kind: "token", id, name: parent?.name ?? null } };
}

/**
 * The API token `tokenId` names, when `admin` may manage it: for a token, one of its own
 * environment's API tokens with no permission it lacks (itself included).
 */
export async function managedToken(
  ctx: MutationCtx,
  admin: TokenAdmin,
  tokenId: Id<"apiTokens">,
): Promise<Doc<"apiTokens">> {
  const target = await ctx.db.get(tokenId);
  if (!target || target.kind !== undefined) fail("NOT_FOUND", "Token not found");
  if (admin.kind === "token") {
    if (target.environmentId !== admin.token.environmentId) fail("NOT_FOUND", "Token not found");
    const beyond = target.permissions.filter(
      (permission) => !admin.token.permissions.includes(permission),
    );
    if (beyond.length > 0) {
      fail("FORBIDDEN", `That token has ${beyond.join(", ")}, which this token lacks`);
    }
  }
  return target;
}

export async function revokeApiToken(
  ctx: MutationCtx,
  admin: TokenAdmin,
  token: Doc<"apiTokens">,
  reason?: string,
): Promise<void> {
  await ctx.db.delete(token._id);
  await audit(ctx, {
    projectId: token.projectId,
    environmentId: token.environmentId,
    actorId: actorIdOf(admin),
    action: "token.revoke",
    targetType: "apiToken",
    targetId: token._id,
    details: reason === undefined ? { name: token.name } : { name: token.name, reason },
  });
  // CDN purges (lib/delivery.ts): the edge mustn't keep answering the revoked token.
  await enqueuePurge(ctx, token.environmentId, [cacheTag.token(token._id)], "token.revoke");
  // Apps (lib/apps.ts): an app's token takes its users' session tokens with it.
  await onAppTokenRevoked(ctx, token);
}

/** Tokens of one kind a person may have at once in a project. */
export const MAX_SESSION_TOKENS = 50;

/**
 * Makes room for one more of a person's session tokens of `kind` in a project: past
 * `MAX_SESSION_TOKENS`, the oldest end. A link's end is audited, since it was shared.
 */
export async function endOldestSessions(
  ctx: MutationCtx,
  args: {
    projectId: Id<"projects">;
    userId: string;
    kind: NonNullable<Doc<"apiTokens">["kind"]>;
  },
): Promise<void> {
  const { projectId, userId, kind } = args;
  const held = await ctx.db
    .query("apiTokens")
    .withIndex("by_project_creator", (q) =>
      q.eq("projectId", projectId).eq("createdBy", userId).eq("kind", kind),
    )
    .take(MAX_SESSION_TOKENS * 2);
  const excess = held.length - MAX_SESSION_TOKENS + 1;
  if (excess <= 0) return;
  // Expired ones go first; they only wait for the hourly purge.
  const now = Date.now();
  const expired = (token: Doc<"apiTokens">) => (token.expiresAt ?? now) <= now;
  const oldest = [...held.filter(expired), ...held.filter((token) => !expired(token))];
  for (const token of oldest.slice(0, excess)) {
    if (kind === "previewLink" && !expired(token)) {
      await revokeApiToken(ctx, { kind: "user", userId, permissions: [] }, token, "limit");
      continue;
    }
    await ctx.db.delete(token._id);
    await enqueuePurge(ctx, token.environmentId, [cacheTag.token(token._id)], "token.revoke");
  }
}

/** Replaces a token's IP allowlist (empty: usable from anywhere); returns it normalized. */
export async function setTokenIpAllowlist(
  ctx: MutationCtx,
  admin: TokenAdmin,
  token: Doc<"apiTokens">,
  entries: readonly string[],
): Promise<string[]> {
  const ipAllowlist = checkedAllowlist(entries, admin);
  await ctx.db.patch(token._id, { ipAllowlist: ipAllowlist.length > 0 ? ipAllowlist : undefined });
  await audit(ctx, {
    projectId: token.projectId,
    environmentId: token.environmentId,
    actorId: actorIdOf(admin),
    action: "token.update",
    targetType: "apiToken",
    targetId: token._id,
    details: { name: token.name, ipAllowlist },
  });
  // Copies the edge kept for this token were served without an address check.
  await enqueuePurge(ctx, token.environmentId, [cacheTag.token(token._id)], "token.update");
  return ipAllowlist;
}
