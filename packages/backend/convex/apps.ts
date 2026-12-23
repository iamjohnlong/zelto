import {
  type AppManifest,
  findLocation,
  parseConfig,
  parseManifest,
} from "@zelto/app-sdk/manifest";
import { FIELD_TYPES } from "@zelto/core";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  action,
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { requireAll, requirePermission } from "./lib/access";
import {
  APP_SESSION_TTL_MS,
  deleteAppTokens,
  endAppSessions,
  grantedScopes,
  insertAppToken,
  installationToken,
  tokenPermissions,
} from "./lib/apps";
import { appConfigValueV, appManifestV, appScopeV } from "./lib/appsSchema";
import { audit } from "./lib/audit";
import { assertNotBroader, assertUnrestricted, restrictionsOf } from "./lib/contentRules";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { type Outbound, RemoteFetchError, safeFetch } from "./lib/remoteFetch";
import { loadSnapshot } from "./lib/snapshot";
import { assertPublishesWithin } from "./lib/stages";
import { endOldestSessions } from "./lib/tokenAdmin";
import { TOKEN_ACTOR } from "./lib/webhooks";

/**
 * The App Framework (EXT-01, docs/APPS.md): installing apps from a manifest URL, their config,
 * the fields their field location edits, and their API tokens. Manifests are fetched through
 * the SSRF guard (lib/remoteFetch.ts); apps run in the Studio, never here.
 */

const MANIFEST_MAX_BYTES = 200_000;
const PURGE_BATCH = 200;

const configV = v.record(v.string(), appConfigValueV);

const installationV = v.object({
  _id: v.id("appInstallations"),
  _creationTime: v.number(),
  manifestUrl: v.string(),
  manifest: appManifestV,
  config: configV,
  scopes: v.array(appScopeV),
  environmentIds: v.array(v.id("environments")),
  /** The installation's own API token: its prefix, or null once revoked. */
  tokenPrefix: v.union(v.string(), v.null()),
  installedBy: v.string(),
  updatedAt: v.number(),
  /** How many fields its field location edits. */
  fieldCount: v.number(),
});

async function installationOf(ctx: QueryCtx, installationId: Id<"appInstallations">) {
  const installation = await ctx.db.get(installationId);
  if (!installation) fail("NOT_FOUND", "App not found");
  return installation;
}

/** Fetches and checks a manifest; fails with every problem found in `details.errors`. */
async function fetchManifest(
  ctx: Outbound,
  url: string,
): Promise<{ manifestUrl: string; manifest: AppManifest }> {
  let response: { status: number; text: string; url: string };
  try {
    response = await safeFetch(
      ctx,
      url,
      { method: "GET", headers: { Accept: "application/json" } },
      { timeoutMs: 10_000, maxBytes: MANIFEST_MAX_BYTES },
    );
  } catch (error) {
    if (error instanceof RemoteFetchError) fail("VALIDATION_FAILED", error.message);
    throw error;
  }
  if (response.status !== 200) {
    fail("VALIDATION_FAILED", `The manifest URL answered ${response.status}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(response.text);
  } catch {
    fail("VALIDATION_FAILED", "The manifest isn't JSON");
  }
  const parsed = parseManifest(data, response.url);
  const errors = parsed.ok ? [] : [...parsed.errors];
  if (parsed.ok) {
    for (const type of findLocation(parsed.value, "field")?.fieldTypes ?? []) {
      if (!FIELD_TYPES.some((known) => known === type)) {
        errors.push(`"${type}" isn't a field type (${FIELD_TYPES.join(", ")})`);
      }
    }
  }
  if (!parsed.ok || errors.length > 0) {
    fail("VALIDATION_FAILED", errors[0] ?? "The manifest is invalid", { errors });
  }
  return { manifestUrl: response.url, manifest: parsed.value };
}

/** Fails unless the caller may manage the project's apps. */
export const assertCanManage = internalQuery({
  args: { projectId: v.id("projects") },
  returns: v.null(),
  handler: async (ctx, { projectId }) => {
    await requirePermission(ctx, projectId, "settings:write");
    return null;
  },
});

/** A manifest, fetched and checked, for the install screen to show before anything is saved. */
export const previewManifest = action({
  args: { projectId: v.id("projects"), url: v.string() },
  returns: v.object({ manifestUrl: v.string(), manifest: appManifestV }),
  handler: async (
    ctx,
    { projectId, url },
  ): Promise<{ manifestUrl: string; manifest: AppManifest }> => {
    await ctx.runQuery(internal.apps.assertCanManage, { projectId });
    return await fetchManifest(ctx, url.trim());
  },
});

/**
 * Installs the app at `manifestUrl`, fetched again so what's stored is what its URL serves.
 * `scopes` are the permissions the installer consented to: when the manifest asks for others
 * now, nothing is installed. Returns the installation's API token, shown once.
 */
export const install = action({
  args: {
    projectId: v.id("projects"),
    manifestUrl: v.string(),
    scopes: v.array(appScopeV),
    environmentIds: v.array(v.id("environments")),
    config: v.record(v.string(), v.any()),
  },
  returns: v.object({ installationId: v.id("appInstallations"), token: v.string() }),
  handler: async (
    ctx,
    args,
  ): Promise<{ installationId: Id<"appInstallations">; token: string }> => {
    await ctx.runQuery(internal.apps.assertCanManage, { projectId: args.projectId });
    const { manifestUrl, manifest } = await fetchManifest(ctx, args.manifestUrl);
    const asked = [...manifest.permissions].sort();
    const consented = [...new Set(args.scopes)].sort();
    if (asked.join() !== consented.join()) {
      fail("CONFLICT", "The app asks for different permissions now; review them again");
    }
    return await ctx.runMutation(internal.apps.insertInstallation, {
      projectId: args.projectId,
      manifestUrl,
      manifest,
      environmentIds: args.environmentIds,
      config: args.config,
    });
  },
});

async function checkEnvironments(
  ctx: QueryCtx,
  projectId: Id<"projects">,
  environmentIds: readonly Id<"environments">[],
): Promise<Doc<"environments">[]> {
  const unique = [...new Set(environmentIds)];
  if (unique.length === 0) fail("VALIDATION_FAILED", "Choose at least one environment");
  const environments: Doc<"environments">[] = [];
  for (const id of unique) {
    const environment = await ctx.db.get(id);
    if (!environment || environment.projectId !== projectId) {
      fail("NOT_FOUND", "Environment not found");
    }
    environments.push(environment);
  }
  return environments;
}

function checkConfig(manifest: AppManifest, values: Record<string, unknown>) {
  const parsed = parseConfig(manifest.config ?? [], values);
  if (!parsed.ok) {
    fail("VALIDATION_FAILED", parsed.errors[0] ?? "Invalid settings", { errors: parsed.errors });
  }
  return parsed.value;
}

export const insertInstallation = internalMutation({
  args: {
    projectId: v.id("projects"),
    manifestUrl: v.string(),
    manifest: appManifestV,
    environmentIds: v.array(v.id("environments")),
    config: v.record(v.string(), v.any()),
  },
  returns: v.object({ installationId: v.id("appInstallations"), token: v.string() }),
  handler: async (ctx, args) => {
    const access = await requirePermission(ctx, args.projectId, "settings:write");
    // Everyone who uses the app lets it act with their own access.
    await assertUnrestricted(ctx, args.projectId, access.userId, "install apps");
    const existing = await ctx.db
      .query("appInstallations")
      .withIndex("by_project_app", (q) =>
        q.eq("projectId", args.projectId).eq("manifest.id", args.manifest.id),
      )
      .first();
    if (existing) fail("CONFLICT", `${args.manifest.name} is already installed`);
    const environments = await checkEnvironments(ctx, args.projectId, args.environmentIds);
    const config = checkConfig(args.manifest, args.config);
    // The app gets what it asked for that the installer holds: nobody grants more than they have.
    const scopes = grantedScopes(args.manifest.permissions, access.permissions);
    const installationId = await ctx.db.insert("appInstallations", {
      projectId: args.projectId,
      manifestUrl: args.manifestUrl,
      manifest: args.manifest,
      config,
      scopes,
      environmentIds: environments.map((environment) => environment._id),
      installedBy: access.userId,
      updatedAt: Date.now(),
    });
    const installation = await installationOf(ctx, installationId);
    const token = await mintInstallationToken(ctx, installation, environments[0], access.userId);
    await audit(ctx, {
      projectId: args.projectId,
      actorId: access.userId,
      action: "app.install",
      targetType: "appInstallation",
      targetId: installationId,
      details: {
        app: args.manifest.id,
        name: args.manifest.name,
        manifestUrl: args.manifestUrl,
        scopes,
      },
    });
    return { installationId, token };
  },
});

/** Mints the installation's own token (in its first environment), audited like any token. */
async function mintInstallationToken(
  ctx: MutationCtx,
  installation: Doc<"appInstallations">,
  environment: Doc<"environments"> | undefined,
  userId: string,
): Promise<string> {
  if (!environment) fail("VALIDATION_FAILED", "Choose at least one environment");
  const name = `App: ${installation.manifest.name}`;
  const permissions = tokenPermissions(installation.scopes);
  const { tokenId, token } = await insertAppToken(ctx, {
    installation,
    environment,
    name,
    permissions,
    userId,
  });
  await ctx.db.patch(installation._id, { tokenId, updatedAt: Date.now() });
  await audit(ctx, {
    projectId: installation.projectId,
    environmentId: environment._id,
    actorId: userId,
    action: "token.create",
    targetType: "apiToken",
    targetId: tokenId,
    details: { name, permissions, app: installation.manifest.id },
  });
  return token;
}

/** The project's installed apps, for Settings → Apps. */
export const list = query({
  args: { projectId: v.id("projects") },
  returns: v.array(installationV),
  handler: async (ctx, { projectId }) => {
    await requirePermission(ctx, projectId, "settings:read");
    const installations = await ctx.db
      .query("appInstallations")
      .withIndex("by_project", (q) => q.eq("projectId", projectId))
      .take(100);
    return await Promise.all(
      installations.map(async (installation) => {
        const [token, fields] = await Promise.all([
          installationToken(ctx, installation),
          ctx.db
            .query("appFieldAssignments")
            .withIndex("by_installation", (q) => q.eq("installationId", installation._id))
            .take(500),
        ]);
        const { projectId: _p, tokenId: _t, ...rest } = installation;
        return { ...rest, tokenPrefix: token?.prefix ?? null, fieldCount: fields.length };
      }),
    );
  },
});

/**
 * The apps available in an environment, with what the Studio needs to show them: their
 * locations, config and scopes, and the fields their field locations edit. Config is readable
 * by everyone who reads content (apps receive it), so it holds no secrets.
 */
export const forEnvironment = query({
  args: { environmentId: v.id("environments") },
  returns: v.object({
    installations: v.array(
      v.object({
        _id: v.id("appInstallations"),
        manifest: appManifestV,
        config: configV,
        scopes: v.array(appScopeV),
      }),
    ),
    assignments: v.array(
      v.object({
        installationId: v.id("appInstallations"),
        modelId: v.string(),
        fieldId: v.string(),
      }),
    ),
  }),
  handler: async (ctx, { environmentId }) => {
    const environment = await ctx.db.get(environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    await requirePermission(ctx, environment.projectId, "content:read");
    const installations = (
      await ctx.db
        .query("appInstallations")
        .withIndex("by_project", (q) => q.eq("projectId", environment.projectId))
        .take(100)
    ).filter((installation) => installation.environmentIds.includes(environmentId));
    const assignments = (
      await Promise.all(
        installations.map((installation) =>
          ctx.db
            .query("appFieldAssignments")
            .withIndex("by_installation", (q) => q.eq("installationId", installation._id))
            .take(500),
        ),
      )
    ).flat();
    return {
      installations: installations.map(({ _id, manifest, config, scopes }) => ({
        _id,
        manifest,
        config,
        scopes,
      })),
      assignments: assignments.map(({ installationId, modelId, fieldId }) => ({
        installationId,
        modelId,
        fieldId,
      })),
    };
  },
});

/** Changes an installation's settings and the environments it's available in. */
export const configure = mutation({
  args: {
    installationId: v.id("appInstallations"),
    config: v.record(v.string(), v.any()),
    environmentIds: v.array(v.id("environments")),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const installation = await installationOf(ctx, args.installationId);
    const { userId } = await requirePermission(ctx, installation.projectId, "settings:write");
    // Its settings can say where the app sends what the people using it let it read.
    await assertUnrestricted(ctx, installation.projectId, userId, "change an app's settings");
    const environments = await checkEnvironments(ctx, installation.projectId, args.environmentIds);
    const config = checkConfig(installation.manifest, args.config);
    await ctx.db.patch(installation._id, {
      config,
      environmentIds: environments.map((environment) => environment._id),
      updatedAt: Date.now(),
    });
    await audit(ctx, {
      projectId: installation.projectId,
      actorId: userId,
      action: "app.configure",
      targetType: "appInstallation",
      targetId: installation._id,
      details: { app: installation.manifest.id, environments: environments.map((e) => e.apiId) },
    });
    return null;
  },
});

/** Uninstalls an app: its field assignments go, and its tokens are revoked. */
export const uninstall = mutation({
  args: { installationId: v.id("appInstallations") },
  returns: v.null(),
  handler: async (ctx, { installationId }) => {
    const installation = await installationOf(ctx, installationId);
    const { userId } = await requirePermission(ctx, installation.projectId, "settings:write");
    const assignments = await ctx.db
      .query("appFieldAssignments")
      .withIndex("by_installation", (q) => q.eq("installationId", installationId))
      .collect();
    for (const assignment of assignments) await ctx.db.delete(assignment._id);
    const token = await installationToken(ctx, installation);
    const revoked = await deleteAppTokens(ctx, installationId, "app.uninstall");
    await ctx.db.delete(installationId);
    await audit(ctx, {
      projectId: installation.projectId,
      actorId: userId,
      action: "app.uninstall",
      targetType: "appInstallation",
      targetId: installationId,
      details: {
        app: installation.manifest.id,
        name: installation.manifest.name,
        fields: assignments.length,
        tokens: revoked,
      },
    });
    if (token) {
      await audit(ctx, {
        projectId: installation.projectId,
        environmentId: token.environmentId,
        actorId: userId,
        action: "token.revoke",
        targetType: "apiToken",
        targetId: token._id,
        details: { name: token.name },
      });
    }
    return null;
  },
});

/**
 * A new token for the installation (after its old one was revoked, or to rotate it): the old
 * one and every session stop working. Returns the secret, shown once. The caller must hold what
 * the app's token may do, as if they installed it.
 */
export const reissueToken = mutation({
  args: { installationId: v.id("appInstallations") },
  returns: v.string(),
  handler: async (ctx, { installationId }) => {
    const installation = await installationOf(ctx, installationId);
    const { projectId } = installation;
    const access = await requirePermission(ctx, projectId, "settings:write");
    const { userId } = access;
    const what = `issue a token for ${installation.manifest.name}`;
    const permissions = tokenPermissions(installation.scopes);
    requireAll(access, permissions, what);
    const old = await installationToken(ctx, installation);
    const restrictions = old
      ? await restrictionsOf(ctx, projectId, { kind: "token", tokenId: old._id })
      : null;
    await assertNotBroader(ctx, { projectId, userId, permissions, restrictions, what });
    if (old && permissions.includes("content:publish")) {
      const actorId = `${TOKEN_ACTOR}${old._id}`;
      await assertPublishesWithin(ctx, { projectId, userId, actorId, what });
    }
    await deleteAppTokens(ctx, installationId, "token.revoke");
    if (old) {
      await audit(ctx, {
        projectId: installation.projectId,
        environmentId: old.environmentId,
        actorId: userId,
        action: "token.revoke",
        targetType: "apiToken",
        targetId: old._id,
        details: { name: old.name },
      });
    }
    // The new token reads where the old one did, else the first environment still there.
    let environment: Doc<"environments"> | null = null;
    for (const id of old
      ? [old.environmentId, ...installation.environmentIds]
      : installation.environmentIds) {
      environment = await ctx.db.get(id);
      if (environment) break;
    }
    return await mintInstallationToken(ctx, installation, environment ?? undefined, userId);
  },
});

/**
 * Makes an installed app edit a field (its "Appearance"), or with `installationId` null gives
 * the field back its built-in editor. The app needs a field location that takes the field's
 * type (and lists, for a list field), and must be available in the environment.
 */
export const assignField = mutation({
  args: {
    environmentId: v.id("environments"),
    modelId: v.string(),
    fieldId: v.string(),
    installationId: v.union(v.id("appInstallations"), v.null()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const environment = await ctx.db.get(args.environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    const { userId } = await requirePermission(ctx, environment.projectId, "schema:write");
    const snapshot = await loadSnapshot(ctx, environment._id);
    const model = snapshot.models.find((candidate) => candidate.id === args.modelId);
    const field = model?.fields.find((candidate) => candidate.id === args.fieldId);
    if (!model || !field) fail("NOT_FOUND", "Field not found");
    const existing = await ctx.db
      .query("appFieldAssignments")
      .withIndex("by_project_field", (q) =>
        q
          .eq("projectId", environment.projectId)
          .eq("modelId", args.modelId)
          .eq("fieldId", args.fieldId),
      )
      .collect();
    let app: string | null = null;
    if (args.installationId) {
      const installation = await installationOf(ctx, args.installationId);
      if (installation.projectId !== environment.projectId) fail("NOT_FOUND", "App not found");
      if (!installation.environmentIds.includes(environment._id)) {
        fail(
          "VALIDATION_FAILED",
          `${installation.manifest.name} isn't available in this environment`,
        );
      }
      const location = findLocation(installation.manifest, "field");
      if (!location) {
        fail("VALIDATION_FAILED", `${installation.manifest.name} doesn't edit fields`);
      }
      if (!location.fieldTypes?.includes(field.type)) {
        fail(
          "VALIDATION_FAILED",
          `${installation.manifest.name} can't edit ${field.type} fields (it takes ${location.fieldTypes?.join(", ")})`,
        );
      }
      if (field.list && !location.lists) {
        fail("VALIDATION_FAILED", `${installation.manifest.name} can't edit list fields`);
      }
      app = installation.manifest.id;
      const [first, ...rest] = existing;
      for (const extra of rest) await ctx.db.delete(extra._id);
      if (first) {
        await ctx.db.patch(first._id, { installationId: installation._id, assignedBy: userId });
      } else {
        await ctx.db.insert("appFieldAssignments", {
          projectId: environment.projectId,
          installationId: installation._id,
          modelId: model.id,
          fieldId: field.id,
          assignedBy: userId,
        });
      }
    } else {
      for (const assignment of existing) await ctx.db.delete(assignment._id);
    }
    await audit(ctx, {
      projectId: environment.projectId,
      environmentId: environment._id,
      actorId: userId,
      action: "app.assignField",
      targetType: "field",
      targetId: `${model.apiId}.${field.apiId}`,
      details: { app },
    });
    return null;
  },
});

/**
 * A short-lived Content API token for using an app in an environment: the app's scopes that
 * the caller holds too, capped by the installation's own token. Fails when that token was
 * revoked.
 */
export const startSession = mutation({
  args: { installationId: v.id("appInstallations"), environmentId: v.id("environments") },
  returns: v.object({ token: v.string(), expiresAt: v.number(), scopes: v.array(appScopeV) }),
  handler: async (ctx, args) => {
    const installation = await installationOf(ctx, args.installationId);
    const environment = await ctx.db.get(args.environmentId);
    if (!environment || environment.projectId !== installation.projectId) {
      fail("NOT_FOUND", "Environment not found");
    }
    const access = await requirePermission(ctx, installation.projectId, "content:read");
    if (!installation.environmentIds.includes(environment._id)) {
      fail("FORBIDDEN", `${installation.manifest.name} isn't available in this environment`);
    }
    const own = await installationToken(ctx, installation);
    if (!own) {
      fail(
        "FORBIDDEN",
        `${installation.manifest.name}'s token was revoked; issue a new one in Settings → Apps`,
      );
    }
    const scopes = grantedScopes(installation.scopes, access.permissions);
    const permissions = tokenPermissions(scopes).filter((p) => own.permissions.includes(p));
    const expiresAt = Date.now() + APP_SESSION_TTL_MS;
    await endOldestSessions(ctx, {
      projectId: installation.projectId,
      userId: access.userId,
      kind: "appSession",
    });
    const { token } = await insertAppToken(ctx, {
      installation,
      environment,
      name: `App session: ${installation.manifest.name}`,
      permissions,
      userId: access.userId,
      session: { expiresAt, own },
    });
    return { token, expiresAt, scopes };
  },
});

/** The rest of an installation's sessions, once its token is gone (lib/apps.ts). */
export const endSessions = internalMutation({
  args: { installationId: v.id("appInstallations"), reason: v.string(), before: v.number() },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    await endAppSessions(ctx, args);
    return null;
  },
});

/** Deletes expired app session tokens; runs from a cron and continues while there are more. */
export const purgeExpiredSessions = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const expired = await ctx.db
      .query("apiTokens")
      .withIndex("by_kind_expiry", (q) => q.eq("kind", "appSession").lte("expiresAt", Date.now()))
      .take(PURGE_BATCH);
    for (const token of expired) await ctx.db.delete(token._id);
    if (expired.length === PURGE_BATCH) {
      await ctx.scheduler.runAfter(0, internal.apps.purgeExpiredSessions, {});
    }
    return null;
  },
});
