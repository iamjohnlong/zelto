import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalAction, internalMutation, type QueryCtx } from "./_generated/server";
import { requirePermission } from "./lib/access";
import { audit } from "./lib/audit";
import {
  CLOUDFLARE_TOKEN_PURPOSE,
  cacheTag,
  configOf,
  DELIVERY_DEFAULTS,
  deliverySettings,
  EDGE_SECRET_PURPOSE,
  enqueuePurge,
  MAX_PURGE_ATTEMPTS,
  MAX_S_MAXAGE,
  MAX_STALE,
  PURGE_RETRY_DELAYS_MS,
  type PurgeJob,
  sendPurge,
} from "./lib/delivery";
import { purgeResultV, purgeStatusV } from "./lib/deliverySchema";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { logEvent } from "./lib/log";
import { canSealSecrets, checkKeptSecret, sealSecret } from "./lib/secrets";

/**
 * Delivery settings (Settings → Delivery, docs/CACHING.md): how long shared caches keep Content
 * API reads, and where purges go when content changes. Purges are sent by `send`, retried with
 * growing delays, and logged in `cdnPurges`.
 */

const settingsV = v.object({
  enabled: v.boolean(),
  sMaxAge: v.number(),
  staleWhileRevalidate: v.number(),
  staleIfError: v.number(),
  cacheTokenReads: v.boolean(),
  edgePurgeUrl: v.union(v.string(), v.null()),
  hasEdgePurgeSecret: v.boolean(),
  cloudflareZoneId: v.union(v.string(), v.null()),
  hasCloudflareApiToken: v.boolean(),
  /** Whether secrets can be stored (ZELTO_ENCRYPTION_KEY is set). */
  canSealSecrets: v.boolean(),
  updatedAt: v.union(v.number(), v.null()),
});

async function environmentOf(ctx: QueryCtx, environmentId: Id<"environments">) {
  const environment = await ctx.db.get(environmentId);
  if (!environment) fail("NOT_FOUND", "Environment not found");
  return environment;
}

export const get = query({
  args: { environmentId: v.id("environments") },
  returns: settingsV,
  handler: async (ctx, { environmentId }) => {
    const environment = await environmentOf(ctx, environmentId);
    await requirePermission(ctx, environment.projectId, "settings:read");
    const row = await deliverySettings(ctx, environmentId);
    return {
      ...configOf(row),
      edgePurgeUrl: row?.edgePurgeUrl ?? null,
      hasEdgePurgeSecret: Boolean(row?.edgePurgeSecret),
      cloudflareZoneId: row?.cloudflareZoneId ?? null,
      hasCloudflareApiToken: Boolean(row?.cloudflareApiToken),
      canSealSecrets: canSealSecrets(),
      updatedAt: row?.updatedAt ?? null,
    };
  },
});

/** A secret to change: a new value, `null` to clear it, or absent to keep it. */
const secretArg = v.optional(v.union(v.string(), v.null()));

export const update = mutation({
  args: {
    environmentId: v.id("environments"),
    enabled: v.boolean(),
    sMaxAge: v.number(),
    staleWhileRevalidate: v.number(),
    staleIfError: v.number(),
    cacheTokenReads: v.boolean(),
    edgePurgeUrl: v.union(v.string(), v.null()),
    edgePurgeSecret: secretArg,
    cloudflareZoneId: v.union(v.string(), v.null()),
    cloudflareApiToken: secretArg,
  },
  returns: v.null(),
  handler: async (ctx, { environmentId, edgePurgeSecret, cloudflareApiToken, ...args }) => {
    const environment = await environmentOf(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "settings:write");
    for (const [name, value, max] of [
      ["s-maxage", args.sMaxAge, MAX_S_MAXAGE],
      ["stale-while-revalidate", args.staleWhileRevalidate, MAX_STALE],
      ["stale-if-error", args.staleIfError, MAX_STALE],
    ] as const) {
      if (!Number.isInteger(value) || value < 0 || value > max) {
        fail("VALIDATION_FAILED", `${name} must be a whole number of seconds from 0 to ${max}`, {
          field: name,
        });
      }
    }
    const edgePurgeUrl = args.edgePurgeUrl?.trim() || undefined;
    if (edgePurgeUrl) {
      let url: URL | undefined;
      try {
        url = new URL(edgePurgeUrl);
      } catch {
        url = undefined;
      }
      if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) {
        fail("VALIDATION_FAILED", "The edge purge URL must be an http(s) URL", {
          field: "edgePurgeUrl",
        });
      }
    }
    const cloudflareZoneId = args.cloudflareZoneId?.trim() || undefined;
    if (cloudflareZoneId && !/^[0-9a-f]{32}$/.test(cloudflareZoneId)) {
      fail("VALIDATION_FAILED", "A Cloudflare zone ID is 32 hex characters", {
        field: "cloudflareZoneId",
      });
    }

    const row = await deliverySettings(ctx, environmentId);
    // (The Cloudflare token always goes to Cloudflare's API.)
    checkKeptSecret({
      kept: edgePurgeSecret === undefined && row?.edgePurgeSecret !== undefined,
      from: [row?.edgePurgeUrl],
      to: [edgePurgeUrl],
      field: "edgePurgeSecret",
      label: "The purge secret",
    });
    const seal = async (
      value: string | null | undefined,
      current: string | undefined,
      purpose: string,
    ) => {
      if (value === undefined) return current;
      const trimmed = value?.trim();
      return trimmed ? await sealSecret(trimmed, purpose) : undefined;
    };
    const fields = {
      enabled: args.enabled,
      sMaxAge: args.sMaxAge,
      staleWhileRevalidate: args.staleWhileRevalidate,
      staleIfError: args.staleIfError,
      cacheTokenReads: args.cacheTokenReads,
      edgePurgeUrl,
      edgePurgeSecret: await seal(edgePurgeSecret, row?.edgePurgeSecret, EDGE_SECRET_PURPOSE),
      cloudflareZoneId,
      cloudflareApiToken: await seal(
        cloudflareApiToken,
        row?.cloudflareApiToken,
        CLOUDFLARE_TOKEN_PURPOSE,
      ),
      updatedBy: userId,
      updatedAt: Date.now(),
    };
    // Back to the defaults with no purge target: the environment is as if never configured.
    const isDefault =
      !fields.edgePurgeUrl &&
      !fields.edgePurgeSecret &&
      !fields.cloudflareZoneId &&
      !fields.cloudflareApiToken &&
      (
        ["enabled", "sMaxAge", "staleWhileRevalidate", "staleIfError", "cacheTokenReads"] as const
      ).every((key) => fields[key] === DELIVERY_DEFAULTS[key]);
    if (isDefault) {
      if (row) await ctx.db.delete(row._id);
    } else if (row) {
      await ctx.db.replace(row._id, { ...fields, projectId: row.projectId, environmentId });
    } else {
      await ctx.db.insert("deliverySettings", {
        ...fields,
        projectId: environment.projectId,
        environmentId,
      });
    }
    const before = configOf(row);
    // Caches keep what they hold when caching stops or token reads stop being cached: drop it.
    if ((before.enabled && !args.enabled) || (before.cacheTokenReads && !args.cacheTokenReads)) {
      await enqueuePurge(
        ctx,
        environmentId,
        [cacheTag.environment(environmentId)],
        "delivery.update",
        {
          force: true,
        },
      );
    }
    await audit(ctx, {
      projectId: environment.projectId,
      environmentId,
      actorId: userId,
      action: "delivery.update",
      targetType: "environment",
      targetId: environmentId,
      details: {
        enabled: args.enabled,
        sMaxAge: args.sMaxAge,
        staleWhileRevalidate: args.staleWhileRevalidate,
        staleIfError: args.staleIfError,
        cacheTokenReads: args.cacheTokenReads,
        edgePurge: Boolean(edgePurgeUrl && fields.edgePurgeSecret),
        cloudflare: Boolean(cloudflareZoneId && fields.cloudflareApiToken),
      },
    });
    return null;
  },
});

/**
 * Sends a purge now: `test` sends a tag nothing carries, to check the targets answer; `all`
 * purges every cached read of the environment.
 */
export const purgeNow = mutation({
  args: {
    environmentId: v.id("environments"),
    kind: v.union(v.literal("test"), v.literal("all")),
  },
  returns: v.id("cdnPurges"),
  handler: async (ctx, { environmentId, kind }) => {
    const environment = await environmentOf(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "settings:write");
    const purgeId = await enqueuePurge(
      ctx,
      environmentId,
      [kind === "test" ? cacheTag.test(environmentId) : cacheTag.environment(environmentId)],
      kind === "test" ? "test" : "manual",
      { force: true },
    );
    if (!purgeId) {
      fail(
        "VALIDATION_FAILED",
        "Configure an edge purge URL and secret, or a Cloudflare zone and API token, first",
      );
    }
    if (kind === "all") {
      await audit(ctx, {
        projectId: environment.projectId,
        environmentId,
        actorId: userId,
        action: "delivery.purge",
        targetType: "environment",
        targetId: environmentId,
      });
    }
    return purgeId;
  },
});

const purgeV = v.object({
  _id: v.id("cdnPurges"),
  _creationTime: v.number(),
  tags: v.array(v.string()),
  reasons: v.array(v.string()),
  status: purgeStatusV,
  attempts: v.number(),
  results: v.optional(v.array(purgeResultV)),
  lastError: v.optional(v.string()),
  completedAt: v.optional(v.number()),
});

/** The environment's most recent purges, newest first. */
export const purges = query({
  args: { environmentId: v.id("environments") },
  returns: v.array(purgeV),
  handler: async (ctx, { environmentId }) => {
    const environment = await environmentOf(ctx, environmentId);
    await requirePermission(ctx, environment.projectId, "settings:read");
    const rows = await ctx.db
      .query("cdnPurges")
      .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
      .order("desc")
      .take(20);
    return rows.map(({ projectId: _p, environmentId: _e, ...purge }) => purge);
  },
});

/** Starts an attempt: marks the purge as sending and returns where it goes, or null when done. */
export const claim = internalMutation({
  args: { purgeId: v.id("cdnPurges") },
  returns: v.union(
    v.object({
      tags: v.array(v.string()),
      edgePurgeUrl: v.optional(v.string()),
      edgePurgeSecret: v.optional(v.string()),
      cloudflareZoneId: v.optional(v.string()),
      cloudflareApiToken: v.optional(v.string()),
    }),
    v.null(),
  ),
  handler: async (ctx, { purgeId }) => {
    const purge = await ctx.db.get(purgeId);
    if (purge?.status !== "queued") return null;
    await ctx.db.patch(purgeId, { status: "sending" });
    const row = await deliverySettings(ctx, purge.environmentId);
    return {
      tags: purge.tags,
      ...(row?.edgePurgeUrl ? { edgePurgeUrl: row.edgePurgeUrl } : {}),
      ...(row?.edgePurgeSecret ? { edgePurgeSecret: row.edgePurgeSecret } : {}),
      ...(row?.cloudflareZoneId ? { cloudflareZoneId: row.cloudflareZoneId } : {}),
      ...(row?.cloudflareApiToken ? { cloudflareApiToken: row.cloudflareApiToken } : {}),
    };
  },
});

/** Logs an attempt; a failed one is retried after a growing delay until attempts run out. */
export const finish = internalMutation({
  args: { purgeId: v.id("cdnPurges"), results: v.array(purgeResultV) },
  returns: v.null(),
  handler: async (ctx, { purgeId, results }) => {
    const purge = await ctx.db.get(purgeId);
    if (!purge) return null;
    const attempts = purge.attempts + 1;
    const failed = results.filter((result) => !result.ok);
    const lastError =
      results.length === 0
        ? "No purge target is configured"
        : failed.map((result) => `${result.target}: ${result.error ?? result.status}`).join("; ");
    const ok = results.length > 0 && failed.length === 0;
    const retrying = !ok && attempts < MAX_PURGE_ATTEMPTS && results.length > 0;
    const patch: Partial<Doc<"cdnPurges">> = {
      attempts,
      results,
      status: ok ? "done" : retrying ? "queued" : "failed",
      ...(ok ? { completedAt: Date.now() } : { lastError }),
    };
    await ctx.db.patch(purgeId, patch);
    // One structured line per attempt, for log streams (docs/OBSERVABILITY.md).
    logEvent(ok ? "info" : retrying ? "warn" : "error", "cdn.purge", {
      purge: purgeId,
      environment: purge.environmentId,
      tags: purge.tags.length,
      attempt: attempts,
      outcome: ok ? "done" : retrying ? "retrying" : "failed",
      error: ok ? undefined : lastError,
    });
    if (retrying) {
      await ctx.scheduler.runAfter(
        PURGE_RETRY_DELAYS_MS[attempts - 1] ?? 0,
        internal.delivery.send,
        {
          purgeId,
        },
      );
    }
    return null;
  },
});

/** One attempt of a purge, to every target the environment configured. */
export const send = internalAction({
  args: { purgeId: v.id("cdnPurges") },
  returns: v.null(),
  handler: async (ctx, { purgeId }): Promise<null> => {
    const job: PurgeJob | null = await ctx.runMutation(internal.delivery.claim, { purgeId });
    if (!job) return null;
    const results = await sendPurge(ctx, job);
    await ctx.runMutation(internal.delivery.finish, { purgeId, results });
    return null;
  },
});

const LOG_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** Drops purge log rows older than a week, in batches (crons.ts). */
export const pruneLog = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const cutoff = Date.now() - LOG_RETENTION_MS;
    const old = await ctx.db
      .query("cdnPurges")
      .withIndex("by_creation_time", (q) => q.lt("_creationTime", cutoff))
      .take(200);
    for (const purge of old) await ctx.db.delete(purge._id);
    if (old.length === 200) await ctx.scheduler.runAfter(0, internal.delivery.pruneLog, {});
    return null;
  },
});
