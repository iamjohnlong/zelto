import { schemaSnapshotV } from "@zelto/core";
import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, internalQuery, type QueryCtx } from "./_generated/server";
import { requirePermission } from "./lib/access";
import { authenticateToken, requireStage } from "./lib/apiTokens";
import { CONVEX_MAX_ASSET_BYTES } from "./lib/assetStorage";
import { contentGuard } from "./lib/contentRules";
import { tokenEnvironment } from "./lib/environments";
import { fail } from "./lib/errors";
import { query } from "./lib/functions";
import { loadSnapshot } from "./lib/snapshot";
import {
  bundleEnvironment,
  bundleSegmentV,
  commitAsset,
  environmentSettingsV,
  exportAssets,
  exportEntries,
  exportTerms,
  importAssetV,
  importEntries,
  importSegments,
  importTerms,
  lookupAssets,
} from "./lib/transfer";
import { bundleEntryV, bundleTermV } from "./lib/transferSchema";
import { TOKEN_ACTOR } from "./lib/webhooks";

/**
 * Export and import of whole environments as Zelto bundles; see `lib/transfer.ts`. Members
 * export from the Studio with the public queries; the CLI exports and imports with an API token
 * through the management API (`lib/transferHttp.ts`), which calls the internal functions.
 */

const headerV = v.object({
  project: v.union(v.string(), v.null()),
  environment: v.string(),
  schemaVersion: v.number(),
  snapshot: schemaSnapshotV,
  settings: environmentSettingsV,
  /** The stages this caller exports. */
  stages: v.array(v.string()),
});

async function header(ctx: QueryCtx, environment: Doc<"environments">, stages: string[]) {
  const project = await ctx.db.get(environment.projectId);
  return {
    project: project?.slug ?? null,
    environment: environment.apiId,
    schemaVersion: environment.schemaVersion,
    snapshot: await loadSnapshot(ctx, environment._id),
    settings: await bundleEnvironment(ctx, environment),
    stages,
  };
}

async function memberEnvironment(ctx: QueryCtx, environmentId: Doc<"environments">["_id"]) {
  const environment = await ctx.db.get(environmentId);
  if (!environment) fail("NOT_FOUND", "Environment not found");
  await requirePermission(ctx, environment.projectId, "content:read");
  return environment;
}

/** The environment's schema and settings, for a bundle's schema.json and environment.json. */
export const exportHeader = query({
  args: { environmentId: v.id("environments") },
  returns: headerV,
  handler: async (ctx, { environmentId }) => {
    const environment = await memberEnvironment(ctx, environmentId);
    return await header(
      ctx,
      environment,
      environment.stages.map((stage) => stage.apiId),
    );
  },
});

const pageV = { cursor: v.union(v.string(), v.null()), numItems: v.number() };

/** A page of entries with their documents in every stage, as bundle entries. */
export const exportEntriesPage = query({
  args: { environmentId: v.id("environments"), paginationOpts: paginationOptsValidator },
  handler: async (ctx, { environmentId, paginationOpts }) => {
    const environment = await memberEnvironment(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    return await exportEntries(ctx, {
      environment,
      stages: environment.stages.map((stage) => stage.apiId),
      // Content permissions: what the member can't read stays out (lib/contentRules.ts).
      guard: await contentGuard(ctx, { environment, principal: { kind: "user", userId } }),
      cursor: paginationOpts.cursor,
      numItems: paginationOpts.numItems,
    });
  },
});

/** A page of assets with a URL to download each file. */
export const exportAssetsPage = query({
  args: { environmentId: v.id("environments"), paginationOpts: paginationOptsValidator },
  handler: async (ctx, { environmentId, paginationOpts }) => {
    const environment = await memberEnvironment(ctx, environmentId);
    return await exportAssets(ctx, {
      environment,
      cursor: paginationOpts.cursor,
      numItems: paginationOpts.numItems,
    });
  },
});

/** A page of taxonomy terms, for a bundle's terms.jsonl. */
export const exportTermsPage = query({
  args: { environmentId: v.id("environments"), paginationOpts: paginationOptsValidator },
  handler: async (ctx, { environmentId, paginationOpts }) => {
    const environment = await memberEnvironment(ctx, environmentId);
    return await exportTerms(ctx, {
      environment,
      cursor: paginationOpts.cursor,
      numItems: paginationOpts.numItems,
    });
  },
});

/** The token's row and environment, when the token has every permission in `needs`. */
async function tokenAccess(ctx: QueryCtx, secret: string, needs: readonly string[]) {
  const token = await authenticateToken(ctx, secret);
  if (!token) fail("UNAUTHENTICATED", "Invalid or expired API token");
  const environment = await tokenEnvironment(ctx, token);
  if (!environment) fail("NOT_FOUND", "Environment not found");
  const missing = needs.filter((permission) => !token.permissions.includes(permission));
  if (missing.length > 0) {
    fail("FORBIDDEN", `This token can't do this: give it ${missing.join(", ")}`);
  }
  return { token, environment, userId: `${TOKEN_ACTOR}${token._id}` };
}

export const tokenExportHeader = internalQuery({
  args: { token: v.string() },
  returns: headerV,
  handler: async (ctx, args) => {
    const { token, environment } = await tokenAccess(ctx, args.token, ["content:read"]);
    return await header(ctx, environment, token.stages);
  },
});

export const tokenExportEntries = internalQuery({
  args: { token: v.string(), ...pageV },
  handler: async (ctx, args) => {
    const { token, environment } = await tokenAccess(ctx, args.token, ["content:read"]);
    const guard = await contentGuard(ctx, {
      environment,
      principal: { kind: "token", tokenId: token._id },
    });
    return await exportEntries(ctx, { environment, stages: token.stages, guard, ...args });
  },
});

export const tokenExportAssets = internalQuery({
  args: { token: v.string(), ...pageV },
  handler: async (ctx, args) => {
    const { environment } = await tokenAccess(ctx, args.token, ["content:read"]);
    return await exportAssets(ctx, { environment, ...args });
  },
});

export const tokenExportTerms = internalQuery({
  args: { token: v.string(), ...pageV },
  handler: async (ctx, args) => {
    const { environment } = await tokenAccess(ctx, args.token, ["content:read"]);
    return await exportTerms(ctx, { environment, ...args });
  },
});

/**
 * Imports a batch of bundle entries in one pass: `create` needs content:create and
 * content:update, `link` content:update and, to publish, content:publish; both write drafts, so
 * the token must read DRAFT.
 */
export const tokenImportEntries = internalMutation({
  args: {
    token: v.string(),
    source: v.string(),
    pass: v.union(v.literal("create"), v.literal("link")),
    entries: v.array(bundleEntryV),
    locales: v.record(v.string(), v.string()),
  },
  handler: async (ctx, args) => {
    const publishes = args.entries.some((entry) =>
      [entry, ...(entry.variants ?? [])].some(({ documents }) =>
        Object.keys(documents).some((stage) => stage !== "DRAFT"),
      ),
    );
    const needs =
      args.pass === "create"
        ? ["content:create", "content:update"]
        : ["content:update", ...(publishes ? ["content:publish"] : [])];
    const { token, environment, userId } = await tokenAccess(ctx, args.token, needs);
    requireStage(token, "DRAFT");
    return await importEntries(ctx, {
      environment,
      userId,
      source: args.source,
      pass: args.pass,
      entries: args.entries,
      locales: args.locales,
    });
  },
});

/**
 * Imports a batch of taxonomy terms, parents first; terms are edited by people who may change
 * the schema, so this needs schema:write.
 */
export const tokenImportTerms = internalMutation({
  args: { token: v.string(), source: v.string(), terms: v.array(bundleTermV) },
  handler: async (ctx, args) => {
    const { environment, userId } = await tokenAccess(ctx, args.token, ["schema:write"]);
    return await importTerms(ctx, {
      environment,
      userId,
      source: args.source,
      terms: args.terms,
    });
  },
});

/**
 * Adds a bundle's segments (and variant limit) before its entries, whose variants target them;
 * segments are settings, so this needs settings:write.
 */
export const tokenImportSegments = internalMutation({
  args: {
    token: v.string(),
    segments: v.array(bundleSegmentV),
    maxVariantsPerEntry: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const { environment, userId } = await tokenAccess(ctx, args.token, ["settings:write"]);
    return await importSegments(ctx, {
      environment,
      userId,
      segments: args.segments,
      maxVariantsPerEntry: args.maxVariantsPerEntry,
    });
  },
});

/** Which assets the environment already has (by bundle id or SHA-256); the rest need uploads. */
export const tokenLookupAssets = internalMutation({
  args: {
    token: v.string(),
    source: v.string(),
    assets: v.array(v.object({ id: v.string(), sha256: v.optional(v.string()) })),
  },
  returns: v.record(v.string(), v.string()),
  handler: async (ctx, args) => {
    const { environment } = await tokenAccess(ctx, args.token, ["content:create"]);
    if (args.assets.length > 500) fail("VALIDATION_FAILED", "Look up at most 500 assets at once");
    return await lookupAssets(ctx, { environment, source: args.source, assets: args.assets });
  },
});

export const tokenUploadUrl = internalMutation({
  args: { token: v.string() },
  returns: v.string(),
  handler: async (ctx, args) => {
    await tokenAccess(ctx, args.token, ["content:create"]);
    return await ctx.storage.generateUploadUrl();
  },
});

export const tokenCommitAsset = internalMutation({
  args: {
    token: v.string(),
    source: v.string(),
    asset: importAssetV,
    storageId: v.id("_storage"),
  },
  returns: v.object({ assetId: v.id("assets"), duplicate: v.boolean() }),
  handler: async (ctx, args) => {
    const { environment, userId } = await tokenAccess(ctx, args.token, ["content:create"]);
    return await commitAsset(ctx, {
      environment,
      userId,
      source: args.source,
      asset: args.asset,
      storageId: args.storageId,
      maxBytes: CONVEX_MAX_ASSET_BYTES,
    });
  },
});
