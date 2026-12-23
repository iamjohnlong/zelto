import {
  type ExternalReferenceValue,
  isExternalReferenceValue,
  newId,
  pickPath,
  remoteRequestV,
  renderTemplate,
  requestProblems,
  type SchemaSnapshot,
} from "@zelto/core";
import { type Infer, v } from "convex/values";
import { getIntrospectionQuery, type IntrospectionQuery } from "graphql";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  type ActionCtx,
  action,
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { requireAll, requirePermission } from "./lib/access";
import { audit } from "./lib/audit";
import { actorGuard, assertReadsEverything, readsEverything } from "./lib/contentRules";
import { describeEntry, localeChain } from "./lib/entryView";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { errorMessage } from "./lib/log";
import {
  callKey,
  type RemoteCall,
  type RemoteOutcome,
  remoteCallV,
  renderCall,
} from "./lib/remoteCalls";
import { allowPrivateTargets, checkRemoteUrl, RESERVED_HEADERS } from "./lib/remoteFetch";
import { takenTypeNames } from "./lib/remoteGraphql";
import { REMOTE_PRESETS } from "./lib/remotePresets";
import { resolveCalls, secretPurpose } from "./lib/remoteResolve";
import {
  type RemoteExternalType,
  type RemoteSourceKind,
  remoteExternalTypeV,
  remoteSourceSettingsV,
} from "./lib/remoteSchema";
import {
  introspectionToSdl,
  objectTypeNames,
  parseSdl,
  TYPE_PREFIX_PATTERN,
} from "./lib/remoteSdl";
import { canSealSecrets, checkKeptSecret, sealSecret } from "./lib/secrets";
import { loadSnapshot } from "./lib/snapshot";

/**
 * Remote sources (FED-01..03, FT-18, FT-21; docs/REMOTE-CONTENT.md): REST or GraphQL APIs an
 * environment reads remote fields, external references and top-level remote fields from. Their
 * settings need `settings:write`, and someone who may read all of the project's content: requests
 * carry the entry values they name. Their secrets are sealed and never leave the deployment.
 * Content readers see a summary (types, external types) for the schema builder and editor.
 */

const settingsV = v.object(remoteSourceSettingsV);
type Settings = Infer<typeof settingsV>;

const SET_UP = "set up a remote source";
const MAX_DEBUG_LOGS = 50;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const SECRET_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const GRAPHQL_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** Cached responses older than this past their TTL are pruned (the longest stale window). */
const MAX_STALE_SECONDS = 7 * 86_400;
const MAX_RESULT_CHARS = 20_000;

/** A secret as a source stores it: sealed, with a hint that tells it from others. */
const storedSecret = async (sourceId: string, name: string, value: string) => ({
  name,
  sealed: await sealSecret(value, secretPurpose(sourceId)),
  hint: value.length >= 12 ? `••••${value.slice(-4)}` : "••••",
});

async function sourceRow(ctx: QueryCtx | MutationCtx, id: Id<"remoteSources">) {
  const source = await ctx.db.get(id);
  if (!source) fail("NOT_FOUND", "Remote source not found");
  return source;
}

async function environmentOf(ctx: QueryCtx | MutationCtx, id: Id<"environments">) {
  const environment = await ctx.db.get(id);
  if (!environment) fail("NOT_FOUND", "Environment not found");
  return environment;
}

/** What's wrong with a source's settings, given the schema and the environment's other sources. */
function settingsProblems(
  settings: Settings,
  snapshot: SchemaSnapshot,
  others: readonly Doc<"remoteSources">[],
  secretNames: readonly string[],
): string[] {
  const problems: string[] = [];
  if (!settings.name.trim()) problems.push("Give the source a name");
  for (const url of [settings.url, settings.auth?.tokenUrl]) {
    if (url === undefined) continue;
    try {
      checkRemoteUrl(url);
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
    }
  }
  for (const header of settings.headers) {
    if (!HEADER_NAME.test(header.name)) problems.push(`"${header.name}" isn't a header name`);
    else if (RESERVED_HEADERS.includes(header.name.toLowerCase())) {
      problems.push(`Zelto sets ${header.name} itself: remove that header`);
    }
  }
  if (settings.auth && !secretNames.includes(settings.auth.clientSecret)) {
    problems.push(`Set the secret "${settings.auth.clientSecret}" that holds the client secret`);
  }
  if (!TYPE_PREFIX_PATTERN.test(settings.typePrefix)) {
    problems.push("The type prefix must be a GraphQL name like Shopify (letters and digits)");
  }
  const parsed = parseSdl(settings.sdl);
  if ("problems" in parsed) {
    problems.push(...parsed.problems.map((problem) => `SDL: ${problem}`));
    return problems;
  }
  const objects = objectTypeNames(parsed.types);
  const taken = takenTypeNames(snapshot);
  for (const other of others) {
    const types = parseSdl(other.sdl);
    if (!("types" in types)) continue;
    for (const name of types.types.keys()) {
      taken.add(`${other.typePrefix}${name}`);
      taken.add(`${other.typePrefix}${name}Reference`);
    }
  }
  for (const name of parsed.types.keys()) {
    const prefixed = `${settings.typePrefix}${name}`;
    if (taken.has(prefixed) || taken.has(`${prefixed}Reference`)) {
      problems.push(`The type ${prefixed} would clash with an existing type; change the prefix`);
    }
  }
  const rootNames = new Set<string>();
  const otherRoots = new Set(others.flatMap((other) => other.rootFields.map((root) => root.name)));
  for (const root of settings.rootFields) {
    const where = `Top-level field ${root.name}`;
    if (!GRAPHQL_NAME.test(root.name)) problems.push(`${where}: not a GraphQL name`);
    if (rootNames.has(root.name) || otherRoots.has(root.name)) {
      problems.push(`${where}: the name is taken`);
    }
    rootNames.add(root.name);
    if (!objects.includes(root.returnType)) {
      problems.push(`${where}: "${root.returnType}" isn't an object type of the SDL`);
    }
    for (const arg of root.args) {
      if (!GRAPHQL_NAME.test(arg.name)) problems.push(`${where}: "${arg.name}" isn't a name`);
    }
    problems.push(
      ...requestProblems(root.request, ["args", "locale"]).map((p) => `${where}: ${p}`),
    );
  }
  for (const external of settings.externalTypes) {
    const where = `External type ${external.type}`;
    if (!objects.includes(external.type)) {
      problems.push(`${where}: not an object type of the SDL`);
    }
    problems.push(
      ...requestProblems(external.search, ["query", "locale"]).map((p) => `${where} search: ${p}`),
      ...requestProblems(external.lookup, ["id", "locale"]).map((p) => `${where} lookup: ${p}`),
    );
  }
  const ranges: [string, number, number, number][] = [
    ["The timeout", settings.timeoutMs, 500, 30_000],
    ["The cache TTL", settings.cacheTtlSeconds, 0, MAX_STALE_SECONDS],
    ["The stale-if-error window", settings.staleIfErrorSeconds, 0, MAX_STALE_SECONDS],
    ["The rate limit", settings.rateLimitPerMinute, 0, 100_000],
  ];
  for (const [label, value, min, max] of ranges) {
    if (!Number.isInteger(value) || value < min || value > max) {
      problems.push(`${label} must be a whole number from ${min} to ${max}`);
    }
  }
  return problems;
}

/** Fields of the environment's schema that read a source, as `Model.field`. */
function fieldsUsing(snapshot: SchemaSnapshot, sourceId: string): string[] {
  return snapshot.models.flatMap((model) =>
    model.fields
      .filter((field) => field.config?.remoteSourceId === sourceId)
      .map((field) => `${model.apiId}.${field.apiId}`),
  );
}

const summaryV = v.object({
  _id: v.id("remoteSources"),
  sourceId: v.string(),
  name: v.string(),
  kind: v.union(v.literal("rest"), v.literal("graphql")),
  preset: v.union(v.string(), v.null()),
  /** Only the origin for callers without settings:write: the rest may hold a key. */
  url: v.string(),
  typePrefix: v.string(),
  /** Object types of the SDL (what remote fields return and references point at). */
  types: v.array(v.string()),
  /** Types the Studio's picker can search. */
  externalTypes: v.array(v.string()),
  rootFields: v.array(v.string()),
  cacheTtlSeconds: v.number(),
  debug: v.boolean(),
  updatedAt: v.number(),
});

/** The environment's sources, for the schema builder, the editor and the settings list. */
export const list = query({
  args: { environmentId: v.id("environments") },
  returns: v.array(summaryV),
  handler: async (ctx, { environmentId }) => {
    const environment = await environmentOf(ctx, environmentId);
    const { permissions } = await requirePermission(ctx, environment.projectId, "content:read");
    const canWrite = permissions.includes("settings:write");
    const rows = await ctx.db
      .query("remoteSources")
      .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
      .collect();
    return rows.map((row) => {
      const parsed = parseSdl(row.sdl);
      return {
        _id: row._id,
        sourceId: row.sourceId,
        name: row.name,
        kind: row.kind,
        preset: row.preset ?? null,
        url: canWrite ? row.url : new URL(row.url).origin,
        typePrefix: row.typePrefix,
        types: "types" in parsed ? objectTypeNames(parsed.types) : [],
        externalTypes: row.externalTypes.map((type) => type.type),
        rootFields: row.rootFields.map((root) => root.name),
        cacheTtlSeconds: row.cacheTtlSeconds,
        debug: row.debug,
        updatedAt: row.updatedAt,
      };
    });
  },
});

/** One source's settings for its edit drawer; secrets only as names and hints. */
export const get = query({
  args: { id: v.id("remoteSources") },
  returns: v.object({
    _id: v.id("remoteSources"),
    sourceId: v.string(),
    preset: v.union(v.string(), v.null()),
    settings: settingsV,
    secrets: v.array(v.object({ name: v.string(), hint: v.string() })),
    usedBy: v.array(v.string()),
    canSealSecrets: v.boolean(),
    allowPrivate: v.boolean(),
  }),
  handler: async (ctx, { id }) => {
    const source = await sourceRow(ctx, id);
    await requirePermission(ctx, source.projectId, "settings:write");
    const {
      _id,
      _creationTime,
      projectId: _projectId,
      environmentId,
      sourceId,
      preset,
      secrets,
      accessToken: _accessToken,
      updatedAt: _updatedAt,
      updatedBy: _updatedBy,
      ...settings
    } = source;
    return {
      _id,
      sourceId,
      preset: preset ?? null,
      settings,
      secrets: secrets.map((secret) => ({ name: secret.name, hint: secret.hint })),
      usedBy: fieldsUsing(await loadSnapshot(ctx, environmentId), sourceId),
      canSealSecrets: canSealSecrets(),
      allowPrivate: allowPrivateTargets(),
    };
  },
});

/** The commerce presets a source can start from (lib/remotePresets.ts). */
export const presets = query({
  args: {},
  returns: v.array(
    v.object({
      id: v.string(),
      name: v.string(),
      description: v.string(),
      kind: v.union(v.literal("rest"), v.literal("graphql")),
      inputs: v.array(
        v.object({
          name: v.string(),
          label: v.string(),
          placeholder: v.string(),
          secret: v.boolean(),
        }),
      ),
    }),
  ),
  handler: async () =>
    REMOTE_PRESETS.map((preset) => ({
      id: preset.id,
      name: preset.name,
      description: preset.description,
      kind: preset.settings.kind,
      inputs: preset.inputs,
    })),
});

const BLANK: Record<"rest" | "graphql", Settings> = {
  rest: {
    name: "REST source",
    kind: "rest",
    url: "https://api.example.com",
    headers: [],
    typePrefix: "Remote",
    sdl: "type Item {\n  id: ID\n  title: String\n}\n",
    rootFields: [],
    externalTypes: [],
    debug: false,
    timeoutMs: 8000,
    cacheTtlSeconds: 300,
    staleIfErrorSeconds: 86_400,
    rateLimitPerMinute: 120,
  },
  graphql: {
    name: "GraphQL source",
    kind: "graphql",
    url: "https://api.example.com/graphql",
    headers: [],
    typePrefix: "Remote",
    sdl: "type Item {\n  id: ID\n  title: String\n}\n",
    rootFields: [],
    externalTypes: [],
    debug: false,
    timeoutMs: 8000,
    cacheTtlSeconds: 300,
    staleIfErrorSeconds: 86_400,
    rateLimitPerMinute: 120,
  },
};

/** Fills `{{inputs.<name>}}` in every string of a preset's settings. */
function fillInputs<T>(value: T, inputs: Record<string, string>): T {
  return JSON.parse(
    JSON.stringify(value, (_key, item: unknown) =>
      typeof item === "string" && item.includes("{{inputs.")
        ? renderTemplate(item, { inputs })
        : item,
    ),
  );
}

/**
 * Creates a source: blank of a kind, or from a preset with its inputs (secret inputs are
 * sealed as secrets of the same name). Its settings are validated like any update.
 */
export const create = mutation({
  args: {
    environmentId: v.id("environments"),
    kind: v.union(v.literal("rest"), v.literal("graphql")),
    preset: v.optional(v.string()),
    inputs: v.optional(v.record(v.string(), v.string())),
    name: v.optional(v.string()),
  },
  returns: v.id("remoteSources"),
  handler: async (ctx, args) => {
    const environment = await environmentOf(ctx, args.environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "settings:write");
    await assertReadsEverything(ctx, environment.projectId, userId, SET_UP);
    const preset = args.preset ? REMOTE_PRESETS.find((p) => p.id === args.preset) : undefined;
    if (args.preset && !preset) fail("NOT_FOUND", `No preset "${args.preset}"`);
    const inputs = args.inputs ?? {};
    const sourceId = newId("rsc");
    const secrets: Doc<"remoteSources">["secrets"] = [];
    for (const input of preset?.inputs ?? []) {
      const value = inputs[input.name]?.trim() ?? "";
      if (!value) fail("VALIDATION_FAILED", `Fill in ${input.label}`);
      if (input.secret) secrets.push(await storedSecret(sourceId, input.name, value));
    }
    const plain = Object.fromEntries(
      (preset?.inputs ?? []).filter((i) => !i.secret).map((i) => [i.name, inputs[i.name] ?? ""]),
    );
    const settings: Settings = {
      ...(preset ? fillInputs(preset.settings, plain) : BLANK[args.kind]),
      ...(args.name?.trim() ? { name: args.name.trim() } : {}),
    };
    const others = await ctx.db
      .query("remoteSources")
      .withIndex("by_env", (q) => q.eq("environmentId", environment._id))
      .collect();
    // A second source from the same preset keeps working: its names get a numbered prefix.
    if (others.some((other) => other.typePrefix === settings.typePrefix)) {
      const suffix = others.length + 1;
      settings.typePrefix = `${settings.typePrefix}${suffix}`;
      settings.rootFields = settings.rootFields.map((root) => ({
        ...root,
        name: `${root.name}${suffix}`,
      }));
    }
    const problems = settingsProblems(
      settings,
      await loadSnapshot(ctx, environment._id),
      others,
      secrets.map((secret) => secret.name),
    );
    if (problems.length > 0) {
      fail("VALIDATION_FAILED", problems[0] ?? "Invalid source", { issues: problems });
    }
    const id = await ctx.db.insert("remoteSources", {
      projectId: environment.projectId,
      environmentId: environment._id,
      sourceId,
      ...(preset ? { preset: preset.id } : {}),
      ...settings,
      secrets,
      updatedAt: Date.now(),
      updatedBy: userId,
    });
    await audit(ctx, {
      projectId: environment.projectId,
      environmentId: environment._id,
      actorId: userId,
      action: "remoteSource.create",
      targetType: "remoteSource",
      targetId: id,
      details: { name: settings.name, ...(preset ? { preset: preset.id } : {}) },
    });
    return id;
  },
});

/**
 * Saves a source's settings. Its secrets stay as they are, but go only to the origins they were
 * saved for: when the URL or the token URL moves to another one, `secrets` gives every secret's
 * value again.
 */
export const update = mutation({
  args: {
    id: v.id("remoteSources"),
    settings: settingsV,
    /** New values of stored secrets, by name. */
    secrets: v.optional(v.record(v.string(), v.string())),
  },
  returns: v.null(),
  handler: async (ctx, { id, settings, secrets: values = {} }) => {
    const source = await sourceRow(ctx, id);
    const { userId } = await requirePermission(ctx, source.projectId, "settings:write");
    await assertReadsEverything(ctx, source.projectId, userId, SET_UP);
    const others = (
      await ctx.db
        .query("remoteSources")
        .withIndex("by_env", (q) => q.eq("environmentId", source.environmentId))
        .collect()
    ).filter((other) => other._id !== id);
    const snapshot = await loadSnapshot(ctx, source.environmentId);
    const problems = settingsProblems(
      settings,
      snapshot,
      others,
      source.secrets.map((secret) => secret.name),
    );
    // Fields that read this source keep working: their types stay (and stay searchable).
    const parsed = parseSdl(settings.sdl);
    const objects = "types" in parsed ? objectTypeNames(parsed.types) : [];
    for (const model of snapshot.models) {
      for (const field of model.fields) {
        const type = field.config?.remoteType ?? "";
        if (field.config?.remoteSourceId !== source.sourceId) continue;
        if (!objects.includes(type)) {
          problems.push(`${model.apiId}.${field.apiId} reads the type ${type}; keep it in the SDL`);
        } else if (
          field.type === "externalReference" &&
          !settings.externalTypes.some((external) => external.type === type)
        ) {
          problems.push(`${model.apiId}.${field.apiId} picks ${type} records; keep its search`);
        }
      }
    }
    if (problems.length > 0) {
      fail("VALIDATION_FAILED", problems[0] ?? "Invalid source", { issues: problems });
    }
    for (const [name, value] of Object.entries(values)) {
      if (!source.secrets.some((secret) => secret.name === name)) {
        fail("VALIDATION_FAILED", `This source has no secret "${name}"`, { field: "secrets" });
      }
      if (!value) fail("VALIDATION_FAILED", `Enter the value of ${name}`, { field: "secrets" });
    }
    const secrets = await Promise.all(
      source.secrets.map((secret) => {
        const value = Object.hasOwn(values, secret.name) ? values[secret.name] : undefined;
        checkKeptSecret({
          kept: value === undefined,
          from: [source.url, source.auth?.tokenUrl],
          to: [settings.url, settings.auth?.tokenUrl],
          field: "secrets",
          label: `The secret "${secret.name}"`,
        });
        return value === undefined ? secret : storedSecret(source.sourceId, secret.name, value);
      }),
    );
    const replaced = Object.keys(values);
    // The access token belongs to these settings: any change of them needs a new one.
    const tokenChanged =
      settings.url !== source.url ||
      JSON.stringify(settings.auth) !== JSON.stringify(source.auth) ||
      replaced.length > 0;
    await ctx.db.patch(id, {
      ...settings,
      secrets,
      // `auth` absent from the new settings removes it.
      auth: settings.auth,
      ...(tokenChanged ? { accessToken: undefined } : {}),
      updatedAt: Date.now(),
      updatedBy: userId,
    });
    await audit(ctx, {
      projectId: source.projectId,
      environmentId: source.environmentId,
      actorId: userId,
      action: "remoteSource.update",
      targetType: "remoteSource",
      targetId: id,
      details: {
        name: settings.name,
        ...(replaced.length > 0 ? { replacedSecrets: replaced } : {}),
      },
    });
    return null;
  },
});

/** Sets (or replaces) a secret; `{{secrets.<name>}}` in a header reads it. */
export const setSecret = mutation({
  args: { id: v.id("remoteSources"), name: v.string(), value: v.string() },
  returns: v.null(),
  handler: async (ctx, { id, name, value }) => {
    const source = await sourceRow(ctx, id);
    const { userId } = await requirePermission(ctx, source.projectId, "settings:write");
    await assertReadsEverything(ctx, source.projectId, userId, SET_UP);
    if (!SECRET_NAME.test(name)) fail("VALIDATION_FAILED", "A secret's name must be like apiKey");
    if (!value) fail("VALIDATION_FAILED", "Enter the secret's value");
    const secrets = [
      ...source.secrets.filter((secret) => secret.name !== name),
      await storedSecret(source.sourceId, name, value),
    ];
    await ctx.db.patch(id, {
      secrets,
      accessToken: undefined,
      updatedAt: Date.now(),
      updatedBy: userId,
    });
    await audit(ctx, {
      projectId: source.projectId,
      environmentId: source.environmentId,
      actorId: userId,
      action: "remoteSource.secret",
      targetType: "remoteSource",
      targetId: id,
      details: { secret: name, change: "set" },
    });
    return null;
  },
});

export const removeSecret = mutation({
  args: { id: v.id("remoteSources"), name: v.string() },
  returns: v.null(),
  handler: async (ctx, { id, name }) => {
    const source = await sourceRow(ctx, id);
    const { userId } = await requirePermission(ctx, source.projectId, "settings:write");
    await assertReadsEverything(ctx, source.projectId, userId, SET_UP);
    if (source.auth?.clientSecret === name) {
      fail("CONFLICT", `The OAuth settings use "${name}"; change them first`);
    }
    await ctx.db.patch(id, {
      secrets: source.secrets.filter((secret) => secret.name !== name),
      updatedAt: Date.now(),
      updatedBy: userId,
    });
    await audit(ctx, {
      projectId: source.projectId,
      environmentId: source.environmentId,
      actorId: userId,
      action: "remoteSource.secret",
      targetType: "remoteSource",
      targetId: id,
      details: { secret: name, change: "remove" },
    });
    return null;
  },
});

/** Deletes up to a batch of a source's cached responses; more batches are scheduled. */
async function deleteCache(ctx: MutationCtx, sourceRowId: Id<"remoteSources">) {
  const rows = await ctx.db
    .query("remoteCache")
    .withIndex("by_source_key", (q) => q.eq("sourceRowId", sourceRowId))
    .take(500);
  for (const row of rows) await ctx.db.delete(row._id);
  if (rows.length === 500) {
    await ctx.scheduler.runAfter(0, internal.remoteSources.purgeSource, { sourceRowId });
  }
  return rows.length;
}

/** The "Clear cache" button: the next requests fetch fresh data. */
export const clearCache = mutation({
  args: { id: v.id("remoteSources") },
  returns: v.number(),
  handler: async (ctx, { id }) => {
    const source = await sourceRow(ctx, id);
    const { userId } = await requirePermission(ctx, source.projectId, "settings:write");
    const deleted = await deleteCache(ctx, id);
    await audit(ctx, {
      projectId: source.projectId,
      environmentId: source.environmentId,
      actorId: userId,
      action: "remoteSource.clearCache",
      targetType: "remoteSource",
      targetId: id,
      details: { name: source.name },
    });
    return deleted;
  },
});

/** Deletes a source with its cache and log; refused while fields still read it. */
export const remove = mutation({
  args: { id: v.id("remoteSources") },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const source = await sourceRow(ctx, id);
    const { userId } = await requirePermission(ctx, source.projectId, "settings:write");
    const usedBy = fieldsUsing(await loadSnapshot(ctx, source.environmentId), source.sourceId);
    if (usedBy.length > 0) {
      fail("CONFLICT", `Fields still read this source: ${usedBy.join(", ")}`, { usedBy });
    }
    await ctx.db.delete(id);
    await deleteCache(ctx, id);
    for (const log of await ctx.db
      .query("remoteDebugLogs")
      .withIndex("by_source", (q) => q.eq("sourceRowId", id))
      .collect()) {
      await ctx.db.delete(log._id);
    }
    await audit(ctx, {
      projectId: source.projectId,
      environmentId: source.environmentId,
      actorId: userId,
      action: "remoteSource.delete",
      targetType: "remoteSource",
      targetId: id,
      details: { name: source.name },
    });
    return null;
  },
});

const debugLogV = v.object({
  _id: v.id("remoteDebugLogs"),
  _creationTime: v.number(),
  origin: v.string(),
  method: v.string(),
  /** What was asked and answered: only for callers who may read all of the project's content. */
  url: v.optional(v.string()),
  requestHeaders: v.optional(v.array(v.object({ name: v.string(), value: v.string() }))),
  requestBody: v.optional(v.string()),
  outcome: v.string(),
  status: v.optional(v.number()),
  responseBody: v.optional(v.string()),
  error: v.optional(v.string()),
  durationMs: v.number(),
});

/**
 * The debug log of a source in debug mode, newest first (secrets redacted). Requests carry entry
 * values and answers can repeat them, so only the outcome goes to callers who can't read all of
 * the project's content.
 */
export const debugLogs = query({
  args: { id: v.id("remoteSources") },
  returns: v.array(debugLogV),
  handler: async (ctx, { id }) => {
    const source = await sourceRow(ctx, id);
    const { userId } = await requirePermission(ctx, source.projectId, "settings:write");
    const showContent = await readsEverything(ctx, source.projectId, userId);
    const logs = await ctx.db
      .query("remoteDebugLogs")
      .withIndex("by_source", (q) => q.eq("sourceRowId", id))
      .order("desc")
      .take(MAX_DEBUG_LOGS);
    return logs.map(
      ({
        sourceRowId: _sourceRowId,
        url,
        requestHeaders,
        requestBody,
        responseBody,
        error,
        ...log
      }) => ({
        ...log,
        ...(showContent ? { url, requestHeaders, requestBody, responseBody, error } : {}),
      }),
    );
  },
});

export const clearDebugLogs = mutation({
  args: { id: v.id("remoteSources") },
  returns: v.null(),
  handler: async (ctx, { id }) => {
    const source = await sourceRow(ctx, id);
    await requirePermission(ctx, source.projectId, "settings:write");
    for (const log of await ctx.db
      .query("remoteDebugLogs")
      .withIndex("by_source", (q) => q.eq("sourceRowId", id))
      .collect()) {
      await ctx.db.delete(log._id);
    }
    return null;
  },
});

// ---------------------------------------------------------------------------------------------
// Actions: the Studio's test request, introspection, picker search and remote field preview.

/** What `authorizedSource` returns, spelled out: actions in this file call it. */
interface AuthorizedSource {
  environmentId: Id<"environments">;
  defaultLocale: string;
  source: {
    _id: Id<"remoteSources">;
    sourceId: string;
    name: string;
    kind: RemoteSourceKind;
    externalTypes: RemoteExternalType[];
  };
}

/** For actions: the source, once the caller holds `permission` in its project. */
export const authorizedSource = internalQuery({
  args: {
    environmentId: v.optional(v.id("environments")),
    id: v.optional(v.id("remoteSources")),
    sourceId: v.optional(v.string()),
    permission: v.union(v.literal("settings:write"), v.literal("content:read")),
  },
  returns: v.object({
    environmentId: v.id("environments"),
    defaultLocale: v.string(),
    source: v.object({
      _id: v.id("remoteSources"),
      sourceId: v.string(),
      name: v.string(),
      kind: v.union(v.literal("rest"), v.literal("graphql")),
      externalTypes: v.array(remoteExternalTypeV),
    }),
  }),
  handler: async (ctx, args) => {
    let source: Doc<"remoteSources"> | null = null;
    if (args.id) source = await ctx.db.get(args.id);
    else if (args.environmentId && args.sourceId) {
      const environmentId = args.environmentId;
      const sourceId = args.sourceId;
      source = await ctx.db
        .query("remoteSources")
        .withIndex("by_env_sourceId", (q) =>
          q.eq("environmentId", environmentId).eq("sourceId", sourceId),
        )
        .unique();
    }
    if (!source) fail("NOT_FOUND", "Remote source not found");
    await requirePermission(ctx, source.projectId, args.permission);
    const environment = await environmentOf(ctx, source.environmentId);
    return {
      environmentId: environment._id,
      defaultLocale: environment.defaultLocale,
      source: {
        _id: source._id,
        sourceId: source.sourceId,
        name: source.name,
        kind: source.kind,
        externalTypes: source.externalTypes,
      },
    };
  },
});

const outcomeV = v.object({
  ok: v.boolean(),
  /** JSON text of the data (truncated), when it worked. */
  data: v.optional(v.string()),
  code: v.optional(v.string()),
  message: v.optional(v.string()),
  cache: v.optional(v.string()),
});
type OutcomeView = Infer<typeof outcomeV>;
const testResultV = v.object({ outcome: outcomeV, durationMs: v.number() });

const outcomeView = (outcome: RemoteOutcome | undefined): OutcomeView => {
  if (!outcome) return { ok: false, code: "REMOTE_ERROR", message: "No answer" };
  if (!outcome.ok) return { ok: false, code: outcome.code, message: outcome.message };
  const text = JSON.stringify(outcome.data ?? null, null, 2);
  return {
    ok: true,
    data: text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}\n…` : text,
    ...(outcome.cache ? { cache: outcome.cache } : {}),
  };
};

/** Makes one call and returns its outcome. */
async function callOnce(
  ctx: ActionCtx,
  environmentId: Id<"environments">,
  call: RemoteCall,
  origin: string,
  fresh: boolean,
): Promise<RemoteOutcome | undefined> {
  const results = await resolveCalls(ctx, environmentId, [call], origin, { fresh });
  return results[callKey(call)];
}

/**
 * The settings drawer's "Test request": renders a request with sample variables and makes it,
 * bypassing the cache. Save the source first: the saved settings are used.
 */
export const testRequest = action({
  args: {
    id: v.id("remoteSources"),
    request: remoteRequestV,
    /** JSON text of the template variables, e.g. `{ "doc": { "slug": "shirt" } }`. */
    vars: v.optional(v.string()),
  },
  returns: testResultV,
  handler: async (ctx, { id, request, vars }): Promise<Infer<typeof testResultV>> => {
    const { environmentId, source }: AuthorizedSource = await ctx.runQuery(
      internal.remoteSources.authorizedSource,
      { id, permission: "settings:write" },
    );
    let variables: Record<string, unknown> = {};
    if (vars?.trim()) {
      try {
        variables = JSON.parse(vars);
      } catch {
        fail("VALIDATION_FAILED", "The sample variables must be a JSON object");
      }
    }
    let call: RemoteCall;
    try {
      call = renderCall(source, request, variables);
    } catch (error) {
      fail("VALIDATION_FAILED", errorMessage(error));
    }
    const started = Date.now();
    const outcome = await callOnce(ctx, environmentId, call, "test", true);
    return { outcome: outcomeView(outcome), durationMs: Date.now() - started };
  },
});

/**
 * Imports types from a GraphQL source's introspection: `roots` (e.g. Product) and the types
 * they reach within `depth` steps, as SDL for the editor (the source's SDL isn't changed).
 */
export const introspect = action({
  args: { id: v.id("remoteSources"), roots: v.array(v.string()), depth: v.optional(v.number()) },
  returns: v.object({
    sdl: v.string(),
    missing: v.array(v.string()),
    error: v.optional(v.string()),
  }),
  handler: async (ctx, { id, roots, depth }) => {
    const { environmentId, source } = await ctx.runQuery(internal.remoteSources.authorizedSource, {
      id,
      permission: "settings:write",
    });
    if (source.kind !== "graphql") fail("VALIDATION_FAILED", "Only GraphQL sources introspect");
    const call: RemoteCall = {
      sourceId: source.sourceId,
      method: "POST",
      path: "",
      body: JSON.stringify({ query: getIntrospectionQuery({ descriptions: false }) }),
    };
    const outcome = await callOnce(ctx, environmentId, call, "introspect", true);
    if (!outcome?.ok) {
      return { sdl: "", missing: [], error: outcome?.message ?? "No answer" };
    }
    try {
      const { sdl, missing } = introspectionToSdl(
        outcome.data as IntrospectionQuery,
        roots,
        Math.min(Math.max(depth ?? 2, 0), 4),
      );
      return { sdl, missing };
    } catch (error) {
      return {
        sdl: "",
        missing: [],
        error: `The introspection result isn't usable: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  },
});

const pickedV = v.object({
  id: v.string(),
  title: v.string(),
  image: v.optional(v.string()),
});
const searchResultV = v.object({ results: v.array(pickedV), error: v.optional(v.string()) });
const previewResultV = v.object({ sourceName: v.string(), outcome: outcomeV });
const lookupResultV = v.object({
  record: v.union(pickedV, v.null()),
  error: v.optional(v.string()),
});
const previewCallV = v.union(
  v.object({
    environmentId: v.id("environments"),
    call: remoteCallV,
    sourceName: v.string(),
    list: v.boolean(),
  }),
  v.object({ error: v.string() }),
);

/** The external reference picker's search: records of a source's type matching `text`. */
export const search = action({
  args: {
    environmentId: v.id("environments"),
    sourceId: v.string(),
    type: v.string(),
    text: v.string(),
    locale: v.optional(v.string()),
  },
  returns: searchResultV,
  handler: async (ctx, args): Promise<Infer<typeof searchResultV>> => {
    const { environmentId, defaultLocale, source }: AuthorizedSource = await ctx.runQuery(
      internal.remoteSources.authorizedSource,
      { environmentId: args.environmentId, sourceId: args.sourceId, permission: "content:read" },
    );
    const external = source.externalTypes.find((type) => type.type === args.type);
    if (!external) {
      return { results: [], error: `${source.name} has no search for ${args.type} records` };
    }
    let call: RemoteCall;
    try {
      call = renderCall(source, external.search, {
        query: args.text,
        locale: args.locale ?? defaultLocale,
      });
    } catch (error) {
      return { results: [], error: errorMessage(error) };
    }
    const outcome = await callOnce(ctx, environmentId, call, "search", false);
    if (!outcome?.ok) return { results: [], error: outcome?.message ?? "No answer" };
    const records = Array.isArray(outcome.data) ? outcome.data : [];
    return {
      results: records.slice(0, 50).flatMap((record) => {
        const id = pickPath(record, external.idPath);
        if (typeof id !== "string" && typeof id !== "number") return [];
        const title = pickPath(record, external.titlePath);
        const image = external.imagePath ? pickPath(record, external.imagePath) : null;
        return [
          {
            id: String(id),
            title: typeof title === "string" && title ? title : String(id),
            ...(typeof image === "string" && image ? { image } : {}),
          },
        ];
      }),
    };
  },
});

/**
 * What an editor preview reads: the entry's draft data and the field's call. With `draft`, the
 * schema builder previews a field's unsaved request (which needs `schema:write`, since it can
 * send any request to the source).
 */
export const previewCall = internalQuery({
  args: {
    entryId: v.string(),
    fieldApiId: v.string(),
    locale: v.string(),
    stage: v.string(),
    draft: v.optional(
      v.object({ sourceId: v.string(), request: remoteRequestV, list: v.boolean() }),
    ),
  },
  returns: previewCallV,
  handler: async (ctx, args) => {
    const entryId = ctx.db.normalizeId("entries", args.entryId);
    const entry = entryId ? await ctx.db.get(entryId) : null;
    if (!entry) fail("NOT_FOUND", "Entry not found");
    const access = await requirePermission(ctx, entry.projectId, "content:read");
    if (args.draft) requireAll(access, ["schema:write"], "preview a request that isn't saved");
    const environment = await environmentOf(ctx, entry.environmentId);
    const snapshot = await loadSnapshot(ctx, environment._id);
    const model = snapshot.models.find((candidate) => candidate.id === entry.modelId);
    const field = model?.fields.find((candidate) => candidate.apiId === args.fieldApiId);
    // Content permissions: the entry as the caller may read it, and no hidden field's data.
    const guard = await actorGuard(ctx, environment, access.userId, snapshot);
    const hidden = field && guard.fields(entry.modelId)[field.apiId] === "hidden";
    if (hidden || (!args.draft && field?.type !== "remote")) {
      fail("NOT_FOUND", "Remote field not found");
    }
    const view = await describeEntry(ctx, {
      entry,
      snapshot,
      stage: args.stage,
      chain: localeChain(environment, args.locale),
      guard,
    });
    if (!view) return { error: `The entry isn't in ${args.stage} yet: save it first` };
    const source = await ctx.db
      .query("remoteSources")
      .withIndex("by_env_sourceId", (q) =>
        q
          .eq("environmentId", environment._id)
          .eq("sourceId", args.draft?.sourceId ?? field?.config?.remoteSourceId ?? ""),
      )
      .unique();
    const request = args.draft?.request ?? field?.config?.remoteRequest;
    if (!source || !request) return { error: "The field's remote source doesn't exist" };
    try {
      return {
        environmentId: environment._id,
        call: renderCall(source, request, {
          doc: { ...view.data, id: view.id },
          locale: args.locale,
        }),
        sourceName: source.name,
        list: args.draft?.list ?? field?.list ?? false,
      };
    } catch (error) {
      return { error: errorMessage(error) };
    }
  },
});

/** The editor's read-only preview of a remote field for the entry's saved draft. */
export const previewField = action({
  args: {
    entryId: v.string(),
    fieldApiId: v.string(),
    locale: v.string(),
    stage: v.optional(v.string()),
    /** Bypass the cache ("Refresh"). */
    fresh: v.optional(v.boolean()),
    /** The schema builder's unsaved request (see `previewCall`). */
    draft: v.optional(
      v.object({ sourceId: v.string(), request: remoteRequestV, list: v.boolean() }),
    ),
  },
  returns: previewResultV,
  handler: async (ctx, args): Promise<Infer<typeof previewResultV>> => {
    const prepared: Infer<typeof previewCallV> = await ctx.runQuery(
      internal.remoteSources.previewCall,
      {
        entryId: args.entryId,
        fieldApiId: args.fieldApiId,
        locale: args.locale,
        stage: args.stage ?? "DRAFT",
        ...(args.draft ? { draft: args.draft } : {}),
      },
    );
    if ("error" in prepared) {
      return {
        sourceName: "",
        outcome: { ok: false, code: "REMOTE_PREVIEW", message: prepared.error },
      };
    }
    const outcome = await callOnce(
      ctx,
      prepared.environmentId,
      prepared.call,
      "preview",
      args.fresh ?? false,
    );
    return { sourceName: prepared.sourceName, outcome: outcomeView(outcome) };
  },
});

/** The editor's view of a picked external record: fetched by id (cached). */
export const lookup = action({
  args: {
    environmentId: v.id("environments"),
    reference: v.object({
      source: v.string(),
      type: v.string(),
      id: v.string(),
      label: v.optional(v.string()),
    }),
    locale: v.optional(v.string()),
  },
  returns: lookupResultV,
  handler: async (ctx, args): Promise<Infer<typeof lookupResultV>> => {
    const reference: ExternalReferenceValue = args.reference;
    if (!isExternalReferenceValue(reference)) return { record: null, error: "Not a reference" };
    const { environmentId, defaultLocale, source }: AuthorizedSource = await ctx.runQuery(
      internal.remoteSources.authorizedSource,
      { environmentId: args.environmentId, sourceId: reference.source, permission: "content:read" },
    );
    const external = source.externalTypes.find((type) => type.type === reference.type);
    if (!external) return { record: null, error: `No lookup for ${reference.type} records` };
    let call: RemoteCall;
    try {
      call = renderCall(source, external.lookup, {
        id: reference.id,
        locale: args.locale ?? defaultLocale,
      });
    } catch (error) {
      return { record: null, error: errorMessage(error) };
    }
    const outcome = await callOnce(ctx, environmentId, call, "preview", false);
    if (!outcome?.ok) return { record: null, error: outcome?.message ?? "No answer" };
    const title = pickPath(outcome.data, external.titlePath);
    const image = external.imagePath ? pickPath(outcome.data, external.imagePath) : null;
    return {
      record: {
        id: reference.id,
        title: typeof title === "string" && title ? title : (reference.label ?? reference.id),
        ...(typeof image === "string" && image ? { image } : {}),
      },
    };
  },
});

// ---------------------------------------------------------------------------------------------
// Internal: the resolver's reads and writes (lib/remoteResolve.ts) and cache pruning.

/** Sources with their sealed secrets, for actions that make calls; never public. */
export const forFetch = internalQuery({
  args: { environmentId: v.id("environments"), sourceIds: v.array(v.string()) },
  handler: async (ctx, { environmentId, sourceIds }): Promise<Doc<"remoteSources">[]> => {
    const rows = await Promise.all(
      sourceIds.map((sourceId) =>
        ctx.db
          .query("remoteSources")
          .withIndex("by_env_sourceId", (q) =>
            q.eq("environmentId", environmentId).eq("sourceId", sourceId),
          )
          .unique(),
      ),
    );
    return rows.filter((row) => row !== null);
  },
});

export const cacheGet = internalQuery({
  args: { lookups: v.array(v.object({ sourceRowId: v.id("remoteSources"), key: v.string() })) },
  handler: async (ctx, { lookups }): Promise<Doc<"remoteCache">[]> => {
    const rows = await Promise.all(
      lookups.map(({ sourceRowId, key }) =>
        ctx.db
          .query("remoteCache")
          .withIndex("by_source_key", (q) => q.eq("sourceRowId", sourceRowId).eq("key", key))
          .first(),
      ),
    );
    return rows.filter((row) => row !== null);
  },
});

/** Stores fresh responses and debug log lines in one transaction. */
export const record = internalMutation({
  args: {
    puts: v.array(
      v.object({
        sourceRowId: v.id("remoteSources"),
        key: v.string(),
        body: v.string(),
        ttl: v.number(),
      }),
    ),
    logs: v.array(v.any()),
  },
  returns: v.null(),
  handler: async (ctx, { puts, logs }) => {
    const now = Date.now();
    for (const put of puts) {
      // The source may have been deleted while the call ran.
      if (!(await ctx.db.get(put.sourceRowId))) continue;
      const existing = await ctx.db
        .query("remoteCache")
        .withIndex("by_source_key", (q) => q.eq("sourceRowId", put.sourceRowId).eq("key", put.key))
        .first();
      const row = { body: put.body, fetchedAt: now, expiresAt: now + put.ttl * 1000 };
      if (existing) await ctx.db.patch(existing._id, row);
      else
        await ctx.db.insert("remoteCache", { sourceRowId: put.sourceRowId, key: put.key, ...row });
    }
    const touched = new Set<Id<"remoteSources">>();
    for (const log of logs as Omit<Doc<"remoteDebugLogs">, "_id" | "_creationTime">[]) {
      if (!(await ctx.db.get(log.sourceRowId))) continue;
      await ctx.db.insert("remoteDebugLogs", log);
      touched.add(log.sourceRowId);
    }
    for (const sourceRowId of touched) {
      const old = await ctx.db
        .query("remoteDebugLogs")
        .withIndex("by_source", (q) => q.eq("sourceRowId", sourceRowId))
        .order("desc")
        .collect();
      for (const log of old.slice(MAX_DEBUG_LOGS)) await ctx.db.delete(log._id);
    }
    return null;
  },
});

/** Keeps a fetched access token, unless the source was edited since it was read. */
export const storeAccessToken = internalMutation({
  args: {
    sourceRowId: v.id("remoteSources"),
    sourceUpdatedAt: v.number(),
    sealed: v.string(),
    expiresAt: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, { sourceRowId, sourceUpdatedAt, sealed, expiresAt }) => {
    if ((await ctx.db.get(sourceRowId))?.updatedAt === sourceUpdatedAt) {
      await ctx.db.patch(sourceRowId, { accessToken: { sealed, expiresAt } });
    }
    return null;
  },
});

/** Continues clearing a deleted or cleared source's cache. */
export const purgeSource = internalMutation({
  args: { sourceRowId: v.id("remoteSources") },
  returns: v.null(),
  handler: async (ctx, { sourceRowId }) => {
    await deleteCache(ctx, sourceRowId);
    // A deleted source's debug log too (at most MAX_DEBUG_LOGS rows).
    if (!(await ctx.db.get(sourceRowId))) {
      for (const log of await ctx.db
        .query("remoteDebugLogs")
        .withIndex("by_source", (q) => q.eq("sourceRowId", sourceRowId))
        .take(MAX_DEBUG_LOGS * 2)) {
        await ctx.db.delete(log._id);
      }
    }
    return null;
  },
});

/** Hourly (crons.ts): drops cached responses past the longest stale-if-error window. */
export const pruneCache = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const cutoff = Date.now() - MAX_STALE_SECONDS * 1000;
    const rows = await ctx.db
      .query("remoteCache")
      .withIndex("by_expiresAt", (q) => q.lt("expiresAt", cutoff))
      .take(500);
    for (const row of rows) await ctx.db.delete(row._id);
    if (rows.length === 500) await ctx.scheduler.runAfter(0, internal.remoteSources.pruneCache, {});
    return null;
  },
});
