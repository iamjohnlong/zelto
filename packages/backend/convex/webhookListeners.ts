import { WEBHOOK_EVENTS } from "@zelto/core";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { internalMutation, type QueryCtx } from "./_generated/server";
import { authenticateToken } from "./lib/apiTokens";
import { readsEverything } from "./lib/contentRules";
import { tokenEnvironment } from "./lib/environments";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { loadSnapshot } from "./lib/snapshot";
import { TOKEN_ACTOR } from "./lib/webhooks";
import { createWebhook, removeWebhook } from "./webhooks";

/**
 * `zelto listen` (DX-04): local development without a public tunnel. The CLI starts a session
 * with an API token; the session is a webhook whose deliveries aren't sent by the deployment but
 * fetched by the CLI over a Convex subscription (`pending`), forwarded, signed, to a local URL,
 * and reported back (`report`), so they show in the delivery log like any other. The session
 * ends when the CLI stops it or stops sending heartbeats. Deliveries hold entry data, so the token
 * must be one that reads all of the project's content, for as long as the session lasts.
 */

/** A session ends this long after its last heartbeat; the CLI beats every 30 seconds. */
export const LISTENER_TTL_MS = 90_000;
const MAX_PENDING = 20;
const MAX_RESPONSE_TEXT = 2048;

/** Starts a session for the token's environment; called by the management API. */
export const start = internalMutation({
  args: {
    token: v.string(),
    forward: v.string(),
    events: v.optional(v.array(v.string())),
    models: v.optional(v.array(v.string())),
    /** Copies an existing webhook's filters and template, to try them locally. */
    webhook: v.optional(v.string()),
  },
  returns: v.object({
    webhookId: v.id("webhooks"),
    secret: v.string(),
    convexUrl: v.union(v.string(), v.null()),
    environment: v.string(),
    events: v.array(v.string()),
    expiresAt: v.number(),
  }),
  handler: async (ctx, args) => {
    const token = await authenticateToken(ctx, args.token);
    if (!token) fail("UNAUTHENTICATED", "Invalid or expired API token");
    if (!["settings:write", "content:read"].every((need) => token.permissions.includes(need))) {
      fail("FORBIDDEN", "zelto listen needs a token with settings:write and content:read");
    }
    if (!(await readsEverything(ctx, token.projectId, `${TOKEN_ACTOR}${token._id}`))) {
      fail(
        "FORBIDDEN",
        "zelto listen needs a token that reads every stage and doesn't follow a role limited to some content",
      );
    }
    const environment = await tokenEnvironment(ctx, token);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    let from: Doc<"webhooks"> | undefined;
    if (args.webhook !== undefined) {
      const webhooks = await ctx.db
        .query("webhooks")
        .withIndex("by_env", (q) => q.eq("environmentId", environment._id))
        .take(100);
      from = webhooks.find((webhook) => !webhook.listener && webhook.name === args.webhook);
      if (!from) fail("NOT_FOUND", `No webhook named "${args.webhook}"`);
    }
    let modelIds = from?.modelIds ?? [];
    if (args.models) {
      const snapshot = await loadSnapshot(ctx, environment._id);
      modelIds = args.models.map((apiId) => {
        const model = snapshot.models.find(
          (candidate) => candidate.apiId === apiId && candidate.kind !== "component",
        );
        if (!model) fail("VALIDATION_FAILED", `No model "${apiId}"`, { field: "models" });
        return model.id;
      });
    }
    const events = args.events ?? from?.events ?? [...WEBHOOK_EVENTS];
    const webhookId = await createWebhook(
      ctx,
      environment,
      `${TOKEN_ACTOR}${token._id}`,
      {
        name: `zelto listen · ${token.name}`.slice(0, 100),
        url: args.forward,
        enabled: true,
        events,
        modelIds,
        stages: from?.stages ?? [],
        includePayload: from?.includePayload ?? true,
        sources: from?.sources ?? [],
        template: from?.template ?? null,
        preset: from?.preset ?? null,
      },
      undefined,
      true,
    );
    const expiresAt = Date.now() + LISTENER_TTL_MS;
    await ctx.db.patch(webhookId, { listener: { tokenId: token._id, expiresAt } });
    await ctx.scheduler.runAt(expiresAt, internal.webhookListeners.expire, { webhookId });
    const webhook = await ctx.db.get(webhookId);
    return {
      webhookId,
      secret: webhook?.secret ?? "",
      // Where the CLI subscribes; Convex sets it for every deployment.
      convexUrl: process.env.CONVEX_CLOUD_URL ?? null,
      environment: environment.apiId,
      events,
      expiresAt,
    };
  },
});

/** The token's live session, or null when the token or the session is gone. */
async function sessionOf(ctx: QueryCtx, secret: string, webhookId: Id<"webhooks">) {
  const [token, webhook] = await Promise.all([
    authenticateToken(ctx, secret),
    ctx.db.get(webhookId),
  ]);
  if (!token || !webhook?.listener || webhook.listener.tokenId !== token._id) return null;
  return { token, webhook, listener: webhook.listener };
}

/**
 * The session's deliveries waiting to be forwarded, oldest first; null once it has ended, or the
 * token may no longer read all of the project's content.
 */
export const pending = query({
  args: { token: v.string(), webhookId: v.id("webhooks") },
  returns: v.union(
    v.object({
      expiresAt: v.number(),
      deliveries: v.array(
        v.object({ _id: v.id("webhookDeliveries"), event: v.string(), body: v.string() }),
      ),
    }),
    v.null(),
  ),
  handler: async (ctx, { token, webhookId }) => {
    const session = await sessionOf(ctx, token, webhookId);
    if (!session) return null;
    const actorId = `${TOKEN_ACTOR}${session.token._id}`;
    if (!(await readsEverything(ctx, session.token.projectId, actorId))) return null;
    const rows = await ctx.db
      .query("webhookDeliveries")
      .withIndex("by_webhook_status", (q) => q.eq("webhookId", webhookId).eq("status", "pending"))
      .take(MAX_PENDING);
    return {
      expiresAt: session.listener.expiresAt,
      deliveries: rows.map(({ _id, event, body }) => ({ _id, event, body })),
    };
  },
});

/** Logs how forwarding a delivery went. Sessions don't retry; redeliver from the Studio. */
export const report = mutation({
  args: {
    token: v.string(),
    webhookId: v.id("webhooks"),
    deliveryId: v.id("webhookDeliveries"),
    ok: v.boolean(),
    responseStatus: v.optional(v.number()),
    responseText: v.optional(v.string()),
    durationMs: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, { token, webhookId, deliveryId, ok, responseText, ...result }) => {
    const session = await sessionOf(ctx, token, webhookId);
    if (!session) fail("NOT_FOUND", "The listen session has ended");
    const delivery = await ctx.db.get(deliveryId);
    if (!delivery || delivery.webhookId !== webhookId || delivery.status !== "pending") {
      return null;
    }
    await ctx.db.patch(deliveryId, {
      ...result,
      ...(responseText === undefined
        ? {}
        : { responseText: responseText.slice(0, MAX_RESPONSE_TEXT) }),
      attempts: delivery.attempts + 1,
      lastAttemptAt: Date.now(),
      status: ok ? "succeeded" : "failed",
    });
    return null;
  },
});

/** Keeps the session alive; answers its new end, or null when it has already ended. */
export const heartbeat = mutation({
  args: { token: v.string(), webhookId: v.id("webhooks") },
  returns: v.union(v.number(), v.null()),
  handler: async (ctx, { token, webhookId }) => {
    const session = await sessionOf(ctx, token, webhookId);
    if (!session || session.listener.expiresAt <= Date.now()) return null;
    const expiresAt = Date.now() + LISTENER_TTL_MS;
    await ctx.db.patch(webhookId, { listener: { ...session.listener, expiresAt } });
    return expiresAt;
  },
});

/** Ends the session now: the webhook and its deliveries go. */
export const stop = mutation({
  args: { token: v.string(), webhookId: v.id("webhooks") },
  returns: v.null(),
  handler: async (ctx, { token, webhookId }) => {
    const session = await sessionOf(ctx, token, webhookId);
    if (session) await removeWebhook(ctx, session.webhook, `${TOKEN_ACTOR}${session.token._id}`);
    return null;
  },
});

/** Ends a session whose heartbeats stopped; otherwise checks again at its new end. */
export const expire = internalMutation({
  args: { webhookId: v.id("webhooks") },
  returns: v.null(),
  handler: async (ctx, { webhookId }) => {
    const webhook = await ctx.db.get(webhookId);
    if (!webhook?.listener) return null;
    if (webhook.listener.expiresAt > Date.now()) {
      await ctx.scheduler.runAt(webhook.listener.expiresAt, internal.webhookListeners.expire, {
        webhookId,
      });
      return null;
    }
    await removeWebhook(ctx, webhook, `${TOKEN_ACTOR}${webhook.listener.tokenId}`);
    return null;
  },
});
