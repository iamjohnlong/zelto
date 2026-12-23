import { newId } from "@zelto/core";
import { v } from "convex/values";
import type { Doc, Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { requirePermission } from "./lib/access";
import { audit } from "./lib/audit";
import { assertUnrestricted } from "./lib/contentRules";
import { fieldsUsing, getValidator, loadValidators, MAX_VALIDATORS } from "./lib/customValidators";
import { validatorRunOnV } from "./lib/customValidatorsSchema";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { compileValidator, Sandbox } from "./lib/sandbox";
import { loadSnapshot } from "./lib/snapshot";
import { outcomeIssues, type ValidatorContext } from "./lib/validatorRuns";

/**
 * Custom validators (FS-07, docs/CUSTOM-VALIDATORS.md), per environment like the schema that
 * names them: Settings → Validators edits them with `schema:write`, and everyone who reads
 * content can see them. Each save is a new version, and an earlier one can be restored.
 */

const MAX_NAME_LENGTH = 80;
const MAX_DESCRIPTION_LENGTH = 500;

const validatorV = v.object({
  validatorId: v.string(),
  name: v.string(),
  description: v.optional(v.string()),
  source: v.string(),
  runOn: validatorRunOnV,
  revision: v.number(),
  updatedAt: v.number(),
  updatedBy: v.string(),
  /** The fields (`Model.field`) whose validations name it. */
  usedBy: v.array(v.string()),
});

async function environmentOf(ctx: QueryCtx | MutationCtx, id: Id<"environments">) {
  const environment = await ctx.db.get(id);
  if (!environment) fail("NOT_FOUND", "Environment not found");
  return environment;
}

/** The environment's validators, by name. */
export const list = query({
  args: { environmentId: v.id("environments") },
  returns: v.array(validatorV),
  handler: async (ctx, { environmentId }) => {
    const environment = await environmentOf(ctx, environmentId);
    await requirePermission(ctx, environment.projectId, "content:read");
    const [rows, snapshot] = await Promise.all([
      loadValidators(ctx, environmentId),
      loadSnapshot(ctx, environmentId),
    ]);
    return rows
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((row) => ({
        validatorId: row.validatorId,
        name: row.name,
        ...(row.description ? { description: row.description } : {}),
        source: row.source,
        runOn: row.runOn,
        revision: row.revision,
        updatedAt: row.updatedAt,
        updatedBy: row.updatedBy,
        usedBy: fieldsUsing(snapshot, row.validatorId),
      }));
  },
});

/** A validator's saved versions, newest first. */
export const versions = query({
  args: { environmentId: v.id("environments"), validatorId: v.string() },
  returns: v.array(
    v.object({
      revision: v.number(),
      name: v.string(),
      description: v.optional(v.string()),
      source: v.string(),
      runOn: validatorRunOnV,
      createdBy: v.string(),
      createdAt: v.number(),
    }),
  ),
  handler: async (ctx, { environmentId, validatorId }) => {
    const environment = await environmentOf(ctx, environmentId);
    await requirePermission(ctx, environment.projectId, "content:read");
    const rows = await ctx.db
      .query("customValidatorVersions")
      .withIndex("by_env_validator", (q) =>
        q.eq("environmentId", environmentId).eq("validatorId", validatorId),
      )
      .order("desc")
      .take(100);
    return rows.map((row) => ({
      revision: row.revision,
      name: row.name,
      ...(row.description ? { description: row.description } : {}),
      source: row.source,
      runOn: row.runOn,
      createdBy: row.createdBy,
      createdAt: row._creationTime,
    }));
  },
});

export interface ValidatorInput {
  name: string;
  description?: string | undefined;
  source: string;
  runOn: { draft: boolean; publish: boolean };
}

/**
 * Compiles `source` and loads it in the sandbox (without calling it), failing with
 * VALIDATION_FAILED (path `source`) when it doesn't compile or has no `validate`.
 */
async function compileOrFail(source: string): Promise<string> {
  const compiled = compileValidator(source);
  let error = compiled.ok ? null : compiled.error;
  if (compiled.ok) {
    const sandbox = await Sandbox.create();
    try {
      const loaded = sandbox.run(compiled.code, { value: null, context: null }, false);
      if (!loaded.ok) error = loaded.message;
    } finally {
      sandbox.dispose();
    }
  }
  if (!compiled.ok || error !== null) {
    const message = error ?? "The source doesn't compile";
    fail("VALIDATION_FAILED", message, {
      errors: [{ path: "source", code: "custom", message }],
    });
  }
  return compiled.code;
}

/** Fails for a role limited to some content: validators run on whole entries, whoever saves them. */
const assertMayChange = (ctx: MutationCtx, environment: Doc<"environments">, actorId: string) =>
  assertUnrestricted(ctx, environment.projectId, actorId, "change custom validators");

/**
 * Creates a validator (`validatorId` absent) or saves a new version of one. Shared by the
 * Studio's mutation and settings as code (lib/configSettings.ts).
 */
export async function saveValidator(
  ctx: MutationCtx,
  environment: Doc<"environments">,
  actorId: string,
  input: ValidatorInput & {
    /** The validator to save a new version of; absent: create one. */
    validatorId?: string | undefined;
    /** Settings as code: the id a new validator gets (the CLI makes it, so a plan can use it). */
    newValidatorId?: string | undefined;
  },
): Promise<string> {
  await assertMayChange(ctx, environment, actorId);
  const name = input.name.trim();
  const description = input.description?.trim() || undefined;
  if (!name || name.length > MAX_NAME_LENGTH) {
    fail("VALIDATION_FAILED", `Give the validator a name of up to ${MAX_NAME_LENGTH} characters`);
  }
  if (description && description.length > MAX_DESCRIPTION_LENGTH) {
    fail("VALIDATION_FAILED", `Keep the description under ${MAX_DESCRIPTION_LENGTH} characters`);
  }
  if (!input.runOn.draft && !input.runOn.publish) {
    fail("VALIDATION_FAILED", "Run the validator on save, on publish, or both");
  }
  const existing = await loadValidators(ctx, environment._id);
  const current = input.validatorId
    ? existing.find((row) => row.validatorId === input.validatorId)
    : undefined;
  if (input.validatorId && !current) fail("NOT_FOUND", "Validator not found");
  if (
    existing.some(
      (row) =>
        row.validatorId !== input.validatorId && row.name.toLowerCase() === name.toLowerCase(),
    )
  ) {
    fail("CONFLICT", `There's already a validator named “${name}”`);
  }
  if (!current && existing.length >= MAX_VALIDATORS) {
    fail("VALIDATION_FAILED", `An environment has at most ${MAX_VALIDATORS} validators`);
  }
  if (input.newValidatorId !== undefined) {
    if (!/^cvl_[a-z0-9]{12}$/.test(input.newValidatorId)) {
      fail(
        "VALIDATION_FAILED",
        `“${input.newValidatorId}” isn't a validator id (cvl_ and 12 of a-z0-9)`,
      );
    }
    if (existing.some((row) => row.validatorId === input.newValidatorId)) {
      fail("CONFLICT", `Validator ${input.newValidatorId} exists already`);
    }
  }
  const code = await compileOrFail(input.source);
  const now = Date.now();
  const fields = { name, description, source: input.source, runOn: input.runOn };
  const validatorId = current?.validatorId ?? input.newValidatorId ?? newId("cvl");
  const revision = (current?.revision ?? 0) + 1;
  if (current) {
    await ctx.db.patch(current._id, {
      ...fields,
      code,
      revision,
      updatedBy: actorId,
      updatedAt: now,
    });
  } else {
    await ctx.db.insert("customValidators", {
      projectId: environment.projectId,
      environmentId: environment._id,
      validatorId,
      ...fields,
      code,
      revision,
      updatedBy: actorId,
      updatedAt: now,
    });
  }
  await ctx.db.insert("customValidatorVersions", {
    projectId: environment.projectId,
    environmentId: environment._id,
    validatorId,
    ...fields,
    revision,
    createdBy: actorId,
  });
  await audit(ctx, {
    projectId: environment.projectId,
    environmentId: environment._id,
    actorId,
    action: current ? "validator.update" : "validator.create",
    targetType: "validator",
    targetId: validatorId,
    details: { name, revision },
  });
  return validatorId;
}

/** Deletes a validator and its versions; CONFLICT while a field still names it. */
export async function removeValidator(
  ctx: MutationCtx,
  environment: Doc<"environments">,
  actorId: string,
  validatorId: string,
): Promise<void> {
  await assertMayChange(ctx, environment, actorId);
  const row = await getValidator(ctx, environment._id, validatorId);
  if (!row) fail("NOT_FOUND", "Validator not found");
  const usedBy = fieldsUsing(await loadSnapshot(ctx, environment._id), validatorId);
  if (usedBy.length > 0) {
    fail("CONFLICT", `“${row.name}” is used by ${usedBy.join(", ")}: remove it there first`, {
      usedBy,
    });
  }
  const versions = await ctx.db
    .query("customValidatorVersions")
    .withIndex("by_env_validator", (q) =>
      q.eq("environmentId", environment._id).eq("validatorId", validatorId),
    )
    .collect();
  for (const version of versions) await ctx.db.delete(version._id);
  await ctx.db.delete(row._id);
  await audit(ctx, {
    projectId: environment.projectId,
    environmentId: environment._id,
    actorId,
    action: "validator.delete",
    targetType: "validator",
    targetId: validatorId,
    details: { name: row.name },
  });
}

export const save = mutation({
  args: {
    environmentId: v.id("environments"),
    validatorId: v.optional(v.string()),
    name: v.string(),
    description: v.optional(v.string()),
    source: v.string(),
    runOn: validatorRunOnV,
  },
  returns: v.string(),
  handler: async (ctx, { environmentId, ...input }) => {
    const environment = await environmentOf(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "schema:write");
    return await saveValidator(ctx, environment, userId, input);
  },
});

export const remove = mutation({
  args: { environmentId: v.id("environments"), validatorId: v.string() },
  returns: v.null(),
  handler: async (ctx, { environmentId, validatorId }) => {
    const environment = await environmentOf(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "schema:write");
    await removeValidator(ctx, environment, userId, validatorId);
    return null;
  },
});

/** Saves an earlier version again, as the newest one. */
export const restore = mutation({
  args: { environmentId: v.id("environments"), validatorId: v.string(), revision: v.number() },
  returns: v.number(),
  handler: async (ctx, { environmentId, validatorId, revision }) => {
    const environment = await environmentOf(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "schema:write");
    const version = await ctx.db
      .query("customValidatorVersions")
      .withIndex("by_env_validator", (q) =>
        q
          .eq("environmentId", environmentId)
          .eq("validatorId", validatorId)
          .eq("revision", revision),
      )
      .unique();
    if (!version) fail("NOT_FOUND", `Version ${revision} not found`);
    const { name, description, source, runOn } = version;
    await saveValidator(ctx, environment, userId, {
      validatorId,
      name,
      description,
      source,
      runOn,
    });
    return revision;
  },
});

/**
 * Runs `source` on a sample value as a save or publish would, without saving anything: the
 * Validators settings' test runner. Reports the problems it finds and how long it took.
 */
export const test = mutation({
  args: {
    environmentId: v.id("environments"),
    source: v.string(),
    name: v.optional(v.string()),
    value: v.any(),
    context: v.optional(
      v.object({
        entry: v.optional(v.any()),
        field: v.optional(v.string()),
        locale: v.optional(v.string()),
        mode: v.optional(v.union(v.literal("draft"), v.literal("publish"))),
      }),
    ),
  },
  returns: v.object({
    passed: v.boolean(),
    issues: v.array(v.object({ path: v.string(), message: v.string() })),
    durationMs: v.number(),
  }),
  handler: async (ctx, args) => {
    const environment = await environmentOf(ctx, args.environmentId);
    await requirePermission(ctx, environment.projectId, "schema:write");
    const compiled = compileValidator(args.source);
    if (!compiled.ok) {
      return {
        passed: false,
        issues: [{ path: "source", message: compiled.error }],
        durationMs: 0,
      };
    }
    const apiId = args.context?.field ?? "value";
    const context: ValidatorContext = {
      entry: args.context?.entry ?? {},
      field: { apiId, displayName: apiId, type: "string", list: false, path: apiId },
      model: "Sample",
      locale: args.context?.locale ?? environment.defaultLocale,
      mode: args.context?.mode ?? "publish",
    };
    // Time runs on inside a transaction for `performance`, unlike `Date`.
    const started = performance.now();
    const sandbox = await Sandbox.create();
    try {
      const outcome = sandbox.run(compiled.code, { value: args.value, context });
      const issues = outcomeIssues(outcome, apiId, { name: args.name?.trim() || "This validator" });
      return {
        passed: issues.length === 0,
        issues: issues.map(({ path, message }) => ({ path, message })),
        durationMs: Math.round((performance.now() - started) * 10) / 10,
      };
    } finally {
      sandbox.dispose();
    }
  },
});
