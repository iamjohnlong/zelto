import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import {
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { requirePermission } from "./lib/access";
import { authenticateToken, generateSecret, requireStage } from "./lib/apiTokens";
import { audit } from "./lib/audit";
import { actorGuard, assertReadsEverything } from "./lib/contentRules";
import { tokenEnvironment } from "./lib/environments";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { builtInConnectors } from "./lib/machineTranslation";
import { checkRemoteUrl, RemoteFetchError } from "./lib/remoteFetch";
import { loadSnapshot } from "./lib/snapshot";
import {
  applyTranslations,
  exportTranslations,
  previewTranslations,
} from "./lib/translationExchange";
import { memoryMatches, rememberSegments, seesMemory, segmentPairs } from "./lib/translationMemory";
import { translationFormatV, translationSelectionV } from "./lib/translationSchema";
import { TOKEN_ACTOR } from "./lib/webhooks";

/**
 * Translation files, the translation memory and translation connectors (L10N-08,
 * docs/TRANSLATION-FILES.md). Exporting reads content (content:read); importing writes drafts
 * (content:update) through the write path; connectors and clearing the memory are settings
 * (settings:write). The management API routes (lib/translationsHttp.ts) call the token
 * versions below for `zelto translations`.
 */

async function loadEnvironment(ctx: QueryCtx | MutationCtx, environmentId: Id<"environments">) {
  const environment = await ctx.db.get(environmentId);
  if (!environment) fail("NOT_FOUND", "Environment not found");
  return environment;
}

const exportArgs = {
  selection: translationSelectionV,
  sourceLocale: v.string(),
  targetLocale: v.string(),
  format: translationFormatV,
  /** Leave out texts the target locale already has. */
  onlyMissing: v.optional(v.boolean()),
  /** Fill targets from exact translation memory matches (default true). */
  useMemory: v.optional(v.boolean()),
};

const exportResultV = v.object({
  filename: v.string(),
  content: v.string(),
  format: translationFormatV,
  entries: v.number(),
  units: v.number(),
  segments: v.number(),
  prefilled: v.number(),
  truncated: v.boolean(),
});

const unitStatusV = v.union(
  v.literal("ready"),
  v.literal("unchanged"),
  v.literal("outdated"),
  v.literal("untranslated"),
  v.literal("invalid"),
  v.literal("missing"),
);

const unitReportV = v.object({
  entryId: v.string(),
  entryTitle: v.union(v.string(), v.null()),
  modelApiId: v.union(v.string(), v.null()),
  unitId: v.string(),
  location: v.string(),
  status: unitStatusV,
  problem: v.union(v.string(), v.null()),
  source: v.union(v.string(), v.null()),
  before: v.union(v.string(), v.null()),
  after: v.union(v.string(), v.null()),
  written: v.optional(v.boolean()),
});

const countsV = v.object({
  ready: v.number(),
  unchanged: v.number(),
  outdated: v.number(),
  untranslated: v.number(),
  invalid: v.number(),
  missing: v.number(),
});

const previewV = v.object({
  sourceLocale: v.string(),
  targetLocale: v.string(),
  format: translationFormatV,
  units: v.array(unitReportV),
  counts: countsV,
});

const importResultV = v.object({
  ...previewV.fields,
  written: v.number(),
  entries: v.number(),
  remembered: v.number(),
});

const importArgs = {
  content: v.string(),
  /** Also write translations whose source changed since the export. */
  applyOutdated: v.optional(v.boolean()),
  /** Only these units (`entryId/unitId`), as chosen in the preview. */
  unitIds: v.optional(v.array(v.string())),
};

/** A translation file of the selected entries; see lib/translationExchange.ts. */
export const exportFile = mutation({
  args: { environmentId: v.id("environments"), ...exportArgs },
  returns: exportResultV,
  handler: async (ctx, { environmentId, ...args }) => {
    const environment = await loadEnvironment(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    return await exportTranslations(ctx, {
      ...args,
      environment,
      actorId: userId,
      onlyMissing: args.onlyMissing ?? false,
      useMemory: args.useMemory ?? true,
    });
  },
});

/** What importing a translation file would do, unit by unit. Nothing is written. */
export const previewImport = query({
  args: { environmentId: v.id("environments"), content: v.string() },
  returns: previewV,
  handler: async (ctx, { environmentId, content }) => {
    const environment = await loadEnvironment(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:update");
    return await previewTranslations(ctx, { environment, actorId: userId, content });
  },
});

/** Imports a translation file's translations into the target locale's drafts. */
export const applyImport = mutation({
  args: { environmentId: v.id("environments"), ...importArgs },
  returns: importResultV,
  handler: async (ctx, { environmentId, ...args }) => {
    const environment = await loadEnvironment(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:update");
    return await applyTranslations(ctx, {
      environment,
      actorId: userId,
      content: args.content,
      applyOutdated: args.applyOutdated ?? false,
      unitIds: args.unitIds,
    });
  },
});

// ---------------------------------------------------------------------------------------------
// Translation memory

/** Rows read to count the memory per pair of locales. */
const MAX_COUNTED = 5000;

/** How big the project's translation memory is, per pair of locales. */
export const memoryStats = query({
  args: { environmentId: v.id("environments") },
  returns: v.object({
    pairs: v.array(
      v.object({ sourceLocale: v.string(), targetLocale: v.string(), count: v.number() }),
    ),
    /** More rows than were counted. */
    truncated: v.boolean(),
  }),
  handler: async (ctx, { environmentId }) => {
    const environment = await loadEnvironment(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    const guard = await actorGuard(ctx, environment, userId);
    const rows = await ctx.db
      .query("translationMemory")
      .withIndex("by_project", (q) => q.eq("projectId", environment.projectId))
      .take(MAX_COUNTED + 1);
    const counts = new Map<string, number>();
    for (const row of rows.slice(0, MAX_COUNTED)) {
      if (!seesMemory(guard, row)) continue;
      const key = `${row.sourceLocale}\n${row.targetLocale}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return {
      pairs: [...counts].map(([key, count]) => {
        const [sourceLocale = "", targetLocale = ""] = key.split("\n");
        return { sourceLocale, targetLocale, count };
      }),
      truncated: rows.length > MAX_COUNTED,
    };
  },
});

/** The memory's segment pairs, most recently updated first. */
export const memory = query({
  args: { environmentId: v.id("environments"), paginationOpts: paginationOptsValidator },
  handler: async (ctx, { environmentId, paginationOpts }) => {
    const environment = await loadEnvironment(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    const guard = await actorGuard(ctx, environment, userId);
    const page = await ctx.db
      .query("translationMemory")
      .withIndex("by_project", (q) => q.eq("projectId", environment.projectId))
      .order("desc")
      .paginate({ ...paginationOpts, numItems: Math.min(paginationOpts.numItems, 100) });
    return {
      ...page,
      // A restricted role's page can come back short; the cursor still moves on.
      page: page.page
        .filter((row) => seesMemory(guard, row))
        .map((row) => ({
          _id: row._id,
          sourceLocale: row.sourceLocale,
          targetLocale: row.targetLocale,
          source: row.source,
          target: row.target,
          origin: row.origin,
          updatedAt: row.updatedAt,
        })),
    };
  },
});

/** Rows one clearing call deletes; the Studio calls again while `done` is false. */
const CLEAR_BATCH = 2000;

/** Deletes remembered segments: one pair of locales, or all of them. */
export const clearMemory = mutation({
  args: {
    environmentId: v.id("environments"),
    sourceLocale: v.optional(v.string()),
    targetLocale: v.optional(v.string()),
  },
  returns: v.object({ deleted: v.number(), done: v.boolean() }),
  handler: async (ctx, args) => {
    const environment = await loadEnvironment(ctx, args.environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "settings:write");
    const rows = await ctx.db
      .query("translationMemory")
      .withIndex("by_project", (q) => q.eq("projectId", environment.projectId))
      .take(CLEAR_BATCH * 2);
    const matching = rows.filter(
      (row) =>
        (args.sourceLocale === undefined || row.sourceLocale === args.sourceLocale) &&
        (args.targetLocale === undefined || row.targetLocale === args.targetLocale),
    );
    const deleting = matching.slice(0, CLEAR_BATCH);
    for (const row of deleting) await ctx.db.delete(row._id);
    await audit(ctx, {
      projectId: environment.projectId,
      environmentId: environment._id,
      actorId: userId,
      action: "translationMemory.clear",
      targetType: "project",
      targetId: environment.projectId,
      details: {
        sourceLocale: args.sourceLocale ?? null,
        targetLocale: args.targetLocale ?? null,
        deleted: deleting.length,
      },
    });
    return {
      deleted: deleting.length,
      done: rows.length < CLEAR_BATCH * 2 && matching.length <= CLEAR_BATCH,
    };
  },
});

/** Deletes one remembered segment pair. */
export const deleteMemoryRow = mutation({
  args: { rowId: v.id("translationMemory") },
  returns: v.null(),
  handler: async (ctx, { rowId }) => {
    const row = await ctx.db.get(rowId);
    if (!row) return null;
    await requirePermission(ctx, row.projectId, "settings:write");
    await ctx.db.delete(rowId);
    return null;
  },
});

const textPairV = v.object({
  type: v.string(),
  source: v.any(),
  target: v.any(),
  /** The entry's top-level field (apiId) the text belongs to. */
  field: v.optional(v.string()),
});

/**
 * Remembers translations a person accepted (translate-from-locale's review): each text's
 * segments, when the translation kept the source's blocks.
 */
export const rememberApproved = mutation({
  args: {
    environmentId: v.id("environments"),
    sourceLocale: v.string(),
    targetLocale: v.string(),
    texts: v.array(textPairV),
    /** The entry translated; recorded with each segment so content limits apply to it. */
    entryId: v.optional(v.id("entries")),
  },
  returns: v.number(),
  handler: async (ctx, args) => {
    const environment = await loadEnvironment(ctx, args.environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:update");
    const known = (code: string) => environment.locales.some((locale) => locale.code === code);
    if (!known(args.sourceLocale) || !known(args.targetLocale)) {
      fail("VALIDATION_FAILED", "Use locales of this environment");
    }
    if (args.texts.length > 200) fail("VALIDATION_FAILED", "Remember at most 200 texts at once");
    const entry = args.entryId ? await ctx.db.get(args.entryId) : null;
    if (args.entryId && entry?.environmentId !== environment._id) {
      fail("NOT_FOUND", "Entry not found");
    }
    const model = entry
      ? (await loadSnapshot(ctx, environment._id)).models.find((m) => m.id === entry.modelId)
      : undefined;
    const fromOf = (apiId: string | undefined) => {
      const field = model?.fields.find((candidate) => candidate.apiId === apiId);
      return model && field && entry
        ? { modelId: model.id, fieldId: field.id, entryId: entry._id }
        : undefined;
    };
    return await rememberSegments(
      ctx,
      {
        projectId: environment.projectId,
        sourceLocale: args.sourceLocale,
        targetLocale: args.targetLocale,
        userId,
        origin: "approved",
      },
      args.texts.flatMap((text) => {
        const from = fromOf(text.field);
        return segmentPairs(text.type, text.source, text.target).map((pair) => ({ ...pair, from }));
      }),
    );
  },
});

const tokenV = v.union(
  v.object({ text: v.string() }),
  v.object({ open: v.string() }),
  v.object({ close: v.string() }),
  v.object({ ph: v.string() }),
);

/**
 * Exact memory matches for segments that `userId` may see, for translate-from-locale
 * (convex/translate.ts).
 */
export const memoryLookup = internalQuery({
  args: {
    environmentId: v.id("environments"),
    userId: v.string(),
    sourceLocale: v.string(),
    targetLocale: v.string(),
    segments: v.array(v.object({ id: v.string(), source: v.array(tokenV) })),
  },
  returns: v.array(v.object({ id: v.string(), target: v.array(tokenV) })),
  handler: async (ctx, { environmentId, userId, segments, ...locales }) => {
    const environment = await loadEnvironment(ctx, environmentId);
    const guard = await actorGuard(ctx, environment, userId);
    const memory = { projectId: environment.projectId, ...locales };
    const found = await memoryMatches(ctx, guard, memory, segments);
    return [...found].map(([id, target]) => ({ id, target }));
  },
});

// ---------------------------------------------------------------------------------------------
// Connectors

const connectorV = v.object({
  _id: v.id("translationConnectors"),
  name: v.string(),
  url: v.string(),
  /** Only for those who may change settings. */
  secret: v.union(v.string(), v.null()),
});

/**
 * The translation providers translate-from-locale can use here: the AI model, DeepL and Google
 * when the deployment has their keys, and the project's webhook connectors.
 */
export const providers = query({
  args: { environmentId: v.id("environments") },
  returns: v.object({
    deepl: v.boolean(),
    google: v.boolean(),
    connectors: v.array(connectorV),
  }),
  handler: async (ctx, { environmentId }) => {
    const environment = await loadEnvironment(ctx, environmentId);
    const { permissions } = await requirePermission(ctx, environment.projectId, "content:read");
    const rows = await ctx.db
      .query("translationConnectors")
      .withIndex("by_project", (q) => q.eq("projectId", environment.projectId))
      .collect();
    const admin = permissions.includes("settings:write");
    return {
      ...builtInConnectors(),
      connectors: rows.map((row) => ({
        _id: row._id,
        name: row.name,
        // As for webhooks: the path may hold a key.
        url: admin ? row.url : new URL(row.url).origin,
        secret: admin ? row.secret : null,
      })),
    };
  },
});

/** The URL of a connector, once it's an http(s) URL Zelto may call. */
function checkedUrl(url: string): string {
  try {
    return checkRemoteUrl(url.trim()).toString();
  } catch (error) {
    if (error instanceof RemoteFetchError) fail("VALIDATION_FAILED", error.message);
    throw error;
  }
}

/**
 * Adds a webhook connector with a new signing secret. It receives the texts others translate, so
 * it takes someone who may read all of the project's content.
 */
export const createConnector = mutation({
  args: { environmentId: v.id("environments"), name: v.string(), url: v.string() },
  returns: v.id("translationConnectors"),
  handler: async (ctx, args) => {
    const environment = await loadEnvironment(ctx, args.environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "settings:write");
    await assertReadsEverything(
      ctx,
      environment.projectId,
      userId,
      "add a connector that receives texts to translate",
    );
    const name = args.name.trim();
    if (name.length === 0 || name.length > 60)
      fail("VALIDATION_FAILED", "Give it a name of 1–60 characters");
    const url = checkedUrl(args.url);
    const connectorId = await ctx.db.insert("translationConnectors", {
      projectId: environment.projectId,
      name,
      url,
      secret: generateSecret("zsec_"),
      createdBy: userId,
    });
    await audit(ctx, {
      projectId: environment.projectId,
      actorId: userId,
      action: "translationConnector.create",
      targetType: "translationConnector",
      targetId: connectorId,
      details: { name, url: new URL(url).origin },
    });
    return connectorId;
  },
});

export const deleteConnector = mutation({
  args: { connectorId: v.id("translationConnectors") },
  returns: v.null(),
  handler: async (ctx, { connectorId }) => {
    const row = await ctx.db.get(connectorId);
    if (!row) return null;
    const { userId } = await requirePermission(ctx, row.projectId, "settings:write");
    await ctx.db.delete(connectorId);
    await audit(ctx, {
      projectId: row.projectId,
      actorId: userId,
      action: "translationConnector.delete",
      targetType: "translationConnector",
      targetId: connectorId,
      details: { name: row.name },
    });
    return null;
  },
});

/** A webhook connector of the project, for translate-from-locale. */
export const connectorFor = internalQuery({
  args: { projectId: v.id("projects"), connectorId: v.id("translationConnectors") },
  returns: v.object({ name: v.string(), url: v.string(), secret: v.string() }),
  handler: async (ctx, { projectId, connectorId }) => {
    const row = await ctx.db.get(connectorId);
    if (!row || row.projectId !== projectId) fail("NOT_FOUND", "Translation connector not found");
    return { name: row.name, url: checkedUrl(row.url), secret: row.secret };
  },
});

// ---------------------------------------------------------------------------------------------
// The management API (`zelto translations`)

/** A token's environment, once it holds `permissions` and reads drafts, which every file holds. */
async function tokenAccess(
  ctx: QueryCtx,
  secret: string,
  ...permissions: string[]
): Promise<{ environment: Doc<"environments">; actorId: string }> {
  const token = await authenticateToken(ctx, secret);
  if (!token) fail("UNAUTHENTICATED", "Invalid or expired API token");
  const environment = await tokenEnvironment(ctx, token);
  if (!environment) fail("NOT_FOUND", "Environment not found");
  const missing = permissions.filter((permission) => !token.permissions.includes(permission));
  if (missing.length > 0) {
    fail("FORBIDDEN", `This token can't do this: give it ${missing.join(", ")}`);
  }
  requireStage(token, "DRAFT");
  return { environment, actorId: `${TOKEN_ACTOR}${token._id}` };
}

export const tokenExport = internalMutation({
  args: { token: v.string(), ...exportArgs },
  returns: exportResultV,
  handler: async (ctx, { token, ...args }) => {
    const access = await tokenAccess(ctx, token, "content:read");
    return await exportTranslations(ctx, {
      ...args,
      ...access,
      onlyMissing: args.onlyMissing ?? false,
      useMemory: args.useMemory ?? true,
    });
  },
});

export const tokenPreview = internalQuery({
  args: { token: v.string(), content: v.string() },
  returns: previewV,
  handler: async (ctx, { token, content }) => {
    const access = await tokenAccess(ctx, token, "content:read", "content:update");
    return await previewTranslations(ctx, { ...access, content });
  },
});

export const tokenImport = internalMutation({
  args: { token: v.string(), ...importArgs },
  returns: importResultV,
  handler: async (ctx, { token, ...args }) => {
    const access = await tokenAccess(ctx, token, "content:read", "content:update");
    return await applyTranslations(ctx, {
      ...access,
      content: args.content,
      applyOutdated: args.applyOutdated ?? false,
      unitIds: args.unitIds,
    });
  },
});
