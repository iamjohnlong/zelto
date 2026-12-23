import { describeOp, diffSchemas, isDeepEqual, isDestructiveOp, type SchemaOp } from "@zelto/core";
import { v } from "convex/values";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { audit } from "./audit";
import { proposeChangeset } from "./changesets";
import { assertUnrestricted } from "./contentRules";
import { fail } from "./errors";
import { loadSnapshot } from "./snapshot";
import { emitWebhookEvent } from "./webhooks";

/**
 * Environments and their aliases (ENV-01, ENV-02; docs/ENVIRONMENTS.md). API clients name an
 * environment by its apiId or by an alias that points at one (`production` → `main`); both live
 * in one namespace per project, so a name always means one environment.
 */

/** Environment apiIds and alias names: lowercase letters, digits and dashes, up to 32. */
export const ENVIRONMENT_NAME_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

const LOCALE_CODE_PATTERN = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

export const localeV = v.object({
  code: v.string(),
  displayName: v.string(),
  fallbacks: v.array(v.string()),
});

/** An alias of the project by name, or null. */
export async function findAlias(
  ctx: QueryCtx | MutationCtx,
  projectId: Id<"projects">,
  name: string,
): Promise<Doc<"environmentAliases"> | null> {
  return await ctx.db
    .query("environmentAliases")
    .withIndex("by_project_name", (q) => q.eq("projectId", projectId).eq("name", name))
    .unique();
}

/** The environment `nameOrAlias` names in the project (an apiId or an alias), or null. */
export async function findEnvironment(
  ctx: QueryCtx | MutationCtx,
  projectId: Id<"projects">,
  nameOrAlias: string,
): Promise<Doc<"environments"> | null> {
  const environment = await ctx.db
    .query("environments")
    .withIndex("by_project_apiId", (q) => q.eq("projectId", projectId).eq("apiId", nameOrAlias))
    .unique();
  if (environment) return environment;
  const alias = await findAlias(ctx, projectId, nameOrAlias);
  return alias ? await ctx.db.get(alias.environmentId) : null;
}

/**
 * The environment an API request means: an environment apiId, or an alias (e.g. "production").
 * Every API entry point that names an environment resolves it here. Fails NOT_FOUND.
 */
export async function resolveEnvironment(
  ctx: QueryCtx | MutationCtx,
  projectId: Id<"projects">,
  nameOrAlias: string,
): Promise<Doc<"environments">> {
  const environment = await findEnvironment(ctx, projectId, nameOrAlias);
  if (!environment) fail("NOT_FOUND", `Environment "${nameOrAlias}" not found`);
  return environment;
}

/**
 * The environment an API token reads: its alias's environment when it's alias-scoped (so it
 * follows promotions), else the environment it was made for. Null when that's gone.
 */
export async function tokenEnvironment(
  ctx: QueryCtx | MutationCtx,
  token: Doc<"apiTokens">,
): Promise<Doc<"environments"> | null> {
  return token.alias !== undefined
    ? await findEnvironment(ctx, token.projectId, token.alias)
    : await ctx.db.get(token.environmentId);
}

/** Fails unless `name` is a valid environment or alias name that nothing in the project uses. */
export async function assertNameFree(
  ctx: QueryCtx | MutationCtx,
  projectId: Id<"projects">,
  name: string,
): Promise<void> {
  if (!ENVIRONMENT_NAME_PATTERN.test(name)) {
    fail(
      "VALIDATION_FAILED",
      "Use 1-32 lowercase letters, digits or dashes, not starting or ending with a dash",
    );
  }
  if (await findEnvironment(ctx, projectId, name)) {
    fail("CONFLICT", `"${name}" is already an environment or alias of this project`);
  }
}

/**
 * Sets an environment's locales and default locale, as `actorId`. Codes must be valid and
 * unique, fallbacks must name other listed locales without cycles, and a locale that still has
 * content can't be removed. Reading a locale reads its fallbacks too, so a role limited to some
 * content can't change any.
 */
export async function setLocales(
  ctx: MutationCtx,
  environment: Doc<"environments">,
  actorId: string,
  args: { defaultLocale: string; locales: Doc<"environments">["locales"] },
): Promise<void> {
  const { defaultLocale, locales } = args;
  const codes = new Set<string>();
  for (const locale of locales) {
    if (!LOCALE_CODE_PATTERN.test(locale.code)) {
      fail("VALIDATION_FAILED", `"${locale.code}" is not a valid locale code`);
    }
    if (codes.has(locale.code))
      fail("VALIDATION_FAILED", `Locale "${locale.code}" is listed twice`);
    codes.add(locale.code);
  }
  if (!codes.has(defaultLocale)) {
    fail("VALIDATION_FAILED", `The default locale "${defaultLocale}" must be in the list`);
  }
  const fallbacksOf = new Map(locales.map((locale) => [locale.code, locale.fallbacks]));
  const before = new Map(environment.locales.map((locale) => [locale.code, locale.fallbacks]));
  const changed = [...new Set([...before.keys(), ...codes])].some(
    (code) => !isDeepEqual(before.get(code) ?? [], fallbacksOf.get(code) ?? []),
  );
  if (changed) {
    await assertUnrestricted(ctx, environment.projectId, actorId, "change locales' fallbacks");
  }
  for (const locale of locales) {
    for (const fallback of locale.fallbacks) {
      if (fallback === locale.code || !codes.has(fallback)) {
        fail("VALIDATION_FAILED", `Locale "${locale.code}" has an invalid fallback "${fallback}"`);
      }
    }
    // Walk the fallback graph from this locale; reaching it again is a cycle.
    const stack = [...locale.fallbacks];
    const seen = new Set<string>();
    while (stack.length > 0) {
      const code = stack.pop() as string;
      if (code === locale.code) {
        fail("VALIDATION_FAILED", `The fallbacks of "${locale.code}" form a cycle`);
      }
      if (seen.has(code)) continue;
      seen.add(code);
      stack.push(...(fallbacksOf.get(code) ?? []));
    }
  }

  for (const removed of environment.locales.filter((locale) => !codes.has(locale.code))) {
    const inUse = await ctx.db
      .query("entryDocuments")
      .withIndex("by_env_locale", (q) =>
        q.eq("environmentId", environment._id).eq("locale", removed.code),
      )
      .first();
    if (inUse) {
      fail("LOCALE_IN_USE", `Locale "${removed.code}" still has content; delete it first`, {
        locale: removed.code,
      });
    }
  }

  await ctx.db.patch(environment._id, { defaultLocale, locales });
  await audit(ctx, {
    projectId: environment.projectId,
    environmentId: environment._id,
    actorId,
    action: "locales.update",
    targetType: "environment",
    targetId: environment._id,
    details: { defaultLocale, locales: [...codes] },
  });
}

/** An alias as clients see it: its name, and the apiIds it points at and pointed at before. */
export interface AliasView {
  id: Id<"environmentAliases">;
  name: string;
  environment: string;
  environmentId: Id<"environments">;
  previousEnvironment: string | null;
  previousEnvironmentId: Id<"environments"> | null;
  updatedAt: number;
}

/** The project's aliases, by name. */
export async function listAliases(
  ctx: QueryCtx | MutationCtx,
  projectId: Id<"projects">,
): Promise<AliasView[]> {
  const aliases = await ctx.db
    .query("environmentAliases")
    .withIndex("by_project_name", (q) => q.eq("projectId", projectId))
    .take(100);
  return await Promise.all(aliases.map((alias) => aliasView(ctx, alias)));
}

export async function aliasView(
  ctx: QueryCtx | MutationCtx,
  alias: Doc<"environmentAliases">,
): Promise<AliasView> {
  const [current, previous] = await Promise.all([
    ctx.db.get(alias.environmentId),
    alias.previousEnvironmentId ? ctx.db.get(alias.previousEnvironmentId) : null,
  ]);
  return {
    id: alias._id,
    name: alias.name,
    environment: current?.apiId ?? "",
    environmentId: alias.environmentId,
    previousEnvironment: previous?.apiId ?? null,
    previousEnvironmentId: previous?._id ?? null,
    updatedAt: alias.updatedAt,
  };
}

/**
 * Points the alias `name` at `environment`, creating it when the project has no such alias, in
 * one transaction: the alias, the tokens that follow it, its history, the audit log and the
 * `environment.promote` webhooks of both environments. Pointing it where it already points is a
 * no-op. `rollback` marks a return to the previous environment.
 */
export async function promoteAlias(
  ctx: MutationCtx,
  args: {
    name: string;
    environment: Doc<"environments">;
    actorId: string;
    rollback?: boolean;
  },
): Promise<AliasView> {
  const { name, environment, actorId } = args;
  const projectId = environment.projectId;
  const now = Date.now();
  const existing = await findAlias(ctx, projectId, name);
  if (!existing) {
    await assertNameFree(ctx, projectId, name);
    const aliasId = await ctx.db.insert("environmentAliases", {
      projectId,
      name,
      environmentId: environment._id,
      updatedBy: actorId,
      updatedAt: now,
    });
    await ctx.db.insert("environmentAliasEvents", {
      projectId,
      alias: name,
      action: "create",
      to: { environmentId: environment._id, apiId: environment.apiId },
      actorId,
    });
    await audit(ctx, {
      projectId,
      environmentId: environment._id,
      actorId,
      action: "alias.create",
      targetType: "environment",
      targetId: environment._id,
      details: { alias: name, environment: environment.apiId },
    });
    const created = await ctx.db.get(aliasId);
    if (!created) fail("NOT_FOUND", "Alias not found");
    return await aliasView(ctx, created);
  }
  if (existing.environmentId === environment._id) return await aliasView(ctx, existing);

  const from = await ctx.db.get(existing.environmentId);
  await ctx.db.patch(existing._id, {
    environmentId: environment._id,
    previousEnvironmentId: existing.environmentId,
    updatedBy: actorId,
    updatedAt: now,
  });
  // Tokens that follow the alias read the new environment from this transaction on.
  const tokens = await ctx.db
    .query("apiTokens")
    .withIndex("by_project_alias", (q) => q.eq("projectId", projectId).eq("alias", name))
    .take(1000);
  for (const token of tokens) await ctx.db.patch(token._id, { environmentId: environment._id });
  await ctx.db.insert("environmentAliasEvents", {
    projectId,
    alias: name,
    action: args.rollback ? "rollback" : "promote",
    ...(from ? { from: { environmentId: from._id, apiId: from.apiId } } : {}),
    to: { environmentId: environment._id, apiId: environment.apiId },
    actorId,
  });
  await audit(ctx, {
    projectId,
    environmentId: environment._id,
    actorId,
    action: args.rollback ? "alias.rollback" : "alias.promote",
    targetType: "environment",
    targetId: environment._id,
    details: { alias: name, from: from?.apiId ?? null, to: environment.apiId },
  });
  const payload = {
    name,
    from: from?.apiId ?? null,
    to: environment.apiId,
    rollback: args.rollback === true,
  };
  for (const target of from ? [environment, from] : [environment]) {
    await emitWebhookEvent(ctx, {
      environment: target,
      event: "environment.promote",
      actorId,
      alias: payload,
    });
  }
  const updated = await ctx.db.get(existing._id);
  if (!updated) fail("NOT_FOUND", "Alias not found");
  return await aliasView(ctx, updated);
}

/** Points an alias back at the environment it pointed at before its last promotion. */
export async function rollbackAlias(
  ctx: MutationCtx,
  alias: Doc<"environmentAliases">,
  actorId: string,
): Promise<AliasView> {
  const previous = alias.previousEnvironmentId
    ? await ctx.db.get(alias.previousEnvironmentId)
    : null;
  if (!previous) fail("CONFLICT", `"${alias.name}" has no previous environment to roll back to`);
  return await promoteAlias(ctx, {
    name: alias.name,
    environment: previous,
    actorId,
    rollback: true,
  });
}

/** What turns `to`'s schema into `from`'s, by stable ids, with one readable line per op. */
export interface SchemaDiff {
  from: string;
  to: string;
  toSchemaVersion: number;
  ops: SchemaOp[];
  changes: string[];
  destructive: boolean;
}

export async function diffEnvironments(
  ctx: QueryCtx | MutationCtx,
  from: Doc<"environments">,
  to: Doc<"environments">,
): Promise<SchemaDiff> {
  const [source, target] = await Promise.all([
    loadSnapshot(ctx, from._id),
    loadSnapshot(ctx, to._id),
  ]);
  const ops = diffSchemas(target, source);
  return {
    from: from.apiId,
    to: to.apiId,
    toSchemaVersion: to.schemaVersion,
    ops,
    changes: ops.map((op) => describeOp(op, target, source)),
    destructive: ops.some((op) => isDestructiveOp(op, target)),
  };
}

/**
 * Proposes `from`'s schema to `to` as a draft changeset (source "environment"), reviewed and
 * applied in `to`'s Schema page like any other. Null when the schemas already match.
 */
export async function proposeFromEnvironment(
  ctx: MutationCtx,
  args: {
    from: Doc<"environments">;
    to: Doc<"environments">;
    userId: string;
    title?: string;
  },
): Promise<{ changesetId: Id<"schemaChangesets"> | null; diff: SchemaDiff }> {
  if (args.from._id === args.to._id) {
    fail("VALIDATION_FAILED", "Choose two different environments");
  }
  const diff = await diffEnvironments(ctx, args.from, args.to);
  if (diff.ops.length === 0) return { changesetId: null, diff };
  const changesetId = await proposeChangeset(ctx, {
    environment: args.to,
    userId: args.userId,
    title: args.title?.trim() || `Schema from ${args.from.apiId}`,
    source: "environment",
    ops: diff.ops,
  });
  return { changesetId, diff };
}
