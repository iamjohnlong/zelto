import {
  blockedHostReason,
  checkWebhookTemplate,
  SIGNATURE_HEADER,
  signWebhook,
  WEBHOOK_BODY_MAX_LENGTH,
  WEBHOOK_EVENTS,
  WEBHOOK_PRESETS,
  WEBHOOK_SOURCES,
} from "@zelto/core";
import { paginationOptsValidator, paginationResultValidator } from "convex/server";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  internalAction,
  internalMutation,
  internalQuery,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { requirePermission } from "./lib/access";
import { audit } from "./lib/audit";
import { assertReadsEverything, readsEverything } from "./lib/contentRules";
import { describeEntry, localeChain } from "./lib/entryView";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { logEvent } from "./lib/log";
import {
  allowPrivateTargets,
  RESERVED_HEADERS,
  RemoteFetchError,
  refused,
  safeFetch,
} from "./lib/remoteFetch";
import { canSealSecrets, checkKeptSecret, openSecret, sealSecret } from "./lib/secrets";
import { loadSnapshot } from "./lib/snapshot";
import {
  eventCacheTags,
  eventLinks,
  logTemplateFailure,
  queueDelivery,
  webhookBody,
} from "./lib/webhooks";

/**
 * Webhooks: an environment's subscriptions to content events, and their deliveries. Each
 * delivery is a signed POST; failures (no 2xx answer within the timeout) are retried with
 * growing delays, and every attempt is logged so admins can inspect and redeliver it.
 */

/** Waits before the 2nd, 3rd… attempt; the last failure marks the delivery failed. */
const RETRY_DELAYS_MS = [30_000, 2 * 60_000, 10 * 60_000, 60 * 60_000, 6 * 60 * 60_000];
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;
const TIMEOUT_MS = 10_000;
const MAX_RESPONSE_TEXT = 2048;
/** Deliveries are kept this long. */
const RETENTION_MS = 30 * 24 * 60 * 60_000;
const PURGE_BATCH = 200;

const webhookArgs = {
  name: v.string(),
  url: v.string(),
  enabled: v.boolean(),
  events: v.array(v.string()),
  modelIds: v.array(v.string()),
  stages: v.array(v.string()),
  includePayload: v.boolean(),
  /** Absent: unchanged (config as code doesn't manage them); empty: every source. */
  sources: v.optional(v.array(v.string())),
  /** Absent: unchanged; null: the standard payload. */
  template: v.optional(v.union(v.string(), v.null())),
  preset: v.optional(v.union(v.string(), v.null())),
  /** Absent: unchanged. A header without a value keeps its stored value. */
  headers: v.optional(v.array(v.object({ name: v.string(), value: v.optional(v.string()) }))),
};

const webhookV = v.object({
  _id: v.id("webhooks"),
  _creationTime: v.number(),
  name: v.string(),
  /** Only the origin for callers without settings:write: a receiver's path may hold a key. */
  url: v.string(),
  enabled: v.boolean(),
  events: v.array(v.string()),
  modelIds: v.array(v.string()),
  stages: v.array(v.string()),
  includePayload: v.boolean(),
  sources: v.array(v.string()),
  template: v.union(v.string(), v.null()),
  preset: v.union(v.string(), v.null()),
  /** Header names only: values are sealed and never read back. */
  headers: v.array(v.object({ name: v.string() })),
  /** Set for `zelto listen` sessions, which the CLI forwards (webhookListeners.ts). */
  listener: v.union(v.object({ expiresAt: v.number() }), v.null()),
  secret: v.string(),
  lastDelivery: v.union(
    v.object({
      status: v.string(),
      responseStatus: v.optional(v.number()),
      at: v.number(),
    }),
    v.null(),
  ),
});

/** Sealing purpose of custom header values (lib/secrets.ts). */
const HEADER_PURPOSE = "webhook-header";
const MAX_HEADERS = 10;
const MAX_HEADER_VALUE = 2048;

const deliveryV = v.object({
  _id: v.id("webhookDeliveries"),
  _creationTime: v.number(),
  event: v.string(),
  /** The body and answer: only for callers who may read all of the project's content. */
  body: v.optional(v.string()),
  status: v.string(),
  attempts: v.number(),
  nextAttemptAt: v.optional(v.number()),
  lastAttemptAt: v.optional(v.number()),
  responseStatus: v.optional(v.number()),
  responseText: v.optional(v.string()),
  durationMs: v.optional(v.number()),
});

/** `whsec_` and 32 random bytes, base64url. */
function newSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return `whsec_${btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "")}`;
}

async function environmentOf(ctx: QueryCtx, environmentId: Id<"environments">) {
  const environment = await ctx.db.get(environmentId);
  if (!environment) fail("NOT_FOUND", "Environment not found");
  return environment;
}

/** The webhook, once the caller is allowed to manage the project's settings. */
async function managedWebhook(ctx: QueryCtx, webhookId: Id<"webhooks">) {
  const webhook = await ctx.db.get(webhookId);
  if (!webhook) fail("NOT_FOUND", "Webhook not found");
  const { userId } = await requirePermission(ctx, webhook.projectId, "settings:write");
  return { webhook, userId };
}

/** Checks a webhook's settings against the environment; fails on the field at fault. */
async function checkSettings(
  ctx: QueryCtx,
  environment: Doc<"environments">,
  args: {
    name: string;
    url: string;
    events: string[];
    modelIds: string[];
    stages: string[];
    sources?: string[];
    template?: string | null;
    preset?: string | null;
  },
  /** A `zelto listen` webhook: the CLI forwards its deliveries, so a local URL is fine. */
  forwardsLocally = false,
) {
  const name = args.name.trim();
  if (!name || name.length > 100) {
    fail("VALIDATION_FAILED", "Give the webhook a name (up to 100 characters)", { field: "name" });
  }
  let url: URL | undefined;
  try {
    url = new URL(args.url.trim());
  } catch {
    url = undefined;
  }
  if (!url || (url.protocol !== "https:" && url.protocol !== "http:")) {
    fail("VALIDATION_FAILED", "Enter an http(s) URL", { field: "url" });
  }
  // The guarded outbound path's rules for what can be told without DNS: literal private
  // addresses and local names. Names that resolve to one are refused at delivery.
  const blocked =
    forwardsLocally || allowPrivateTargets() ? undefined : blockedHostReason(url.hostname);
  if (blocked) fail("VALIDATION_FAILED", refused(blocked).message, { field: "url" });
  if (args.events.length === 0) {
    fail("VALIDATION_FAILED", "Choose at least one event", { field: "events" });
  }
  for (const event of args.events) {
    if (!WEBHOOK_EVENTS.some((known) => known === event)) {
      fail("VALIDATION_FAILED", `"${event}" isn't an event`, { field: "events" });
    }
  }
  const models = await ctx.db
    .query("models")
    .withIndex("by_env_modelId", (q) => q.eq("environmentId", environment._id))
    .collect();
  for (const modelId of args.modelIds) {
    if (!models.some((model) => model.modelId === modelId && model.kind !== "component")) {
      fail("VALIDATION_FAILED", "A chosen model doesn't exist", { field: "modelIds" });
    }
  }
  for (const stage of args.stages) {
    if (!environment.stages.some((candidate) => candidate.apiId === stage)) {
      fail("VALIDATION_FAILED", `Stage "${stage}" doesn't exist`, { field: "stages" });
    }
  }
  for (const source of args.sources ?? []) {
    if (!WEBHOOK_SOURCES.some((known) => known === source)) {
      fail("VALIDATION_FAILED", `"${source}" isn't a source`, { field: "sources" });
    }
  }
  if (typeof args.template === "string") {
    const problem = checkWebhookTemplate(args.template);
    if (problem) fail("VALIDATION_FAILED", problem, { field: "template" });
  }
  if (typeof args.preset === "string" && !Object.hasOwn(WEBHOOK_PRESETS, args.preset)) {
    fail("VALIDATION_FAILED", `"${args.preset}" isn't a preset`, { field: "preset" });
  }
  return { name, url: url.toString() };
}

/**
 * Checks custom headers and seals their values. A header given without a value keeps the
 * value stored under its name in `existing`.
 */
async function sealHeaders(
  input: { name: string; value?: string }[],
  existing: { name: string; value: string }[] | undefined,
): Promise<{ name: string; value: string }[]> {
  if (input.length > MAX_HEADERS) {
    fail("VALIDATION_FAILED", `Add at most ${MAX_HEADERS} headers`, { field: "headers" });
  }
  const sealed: { name: string; value: string }[] = [];
  for (const header of input) {
    const name = header.name.trim();
    const lower = name.toLowerCase();
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,64}$/.test(name)) {
      fail("VALIDATION_FAILED", `"${name}" isn't a header name`, { field: "headers" });
    }
    if (RESERVED_HEADERS.includes(lower) || lower.startsWith("zelto-")) {
      fail("VALIDATION_FAILED", `Zelto sets ${name} itself`, { field: "headers" });
    }
    if (sealed.some((other) => other.name.toLowerCase() === lower)) {
      fail("VALIDATION_FAILED", `${name} is there twice`, { field: "headers" });
    }
    if (header.value === undefined) {
      const kept = existing?.find((other) => other.name.toLowerCase() === lower);
      if (!kept) fail("VALIDATION_FAILED", `Enter a value for ${name}`, { field: "headers" });
      sealed.push({ name, value: kept.value });
      continue;
    }
    if (header.value.length > MAX_HEADER_VALUE || /[\r\n]/.test(header.value)) {
      fail(
        "VALIDATION_FAILED",
        `${name}'s value must be one line of up to ${MAX_HEADER_VALUE} characters`,
        { field: "headers" },
      );
    }
    if (!canSealSecrets()) {
      fail(
        "VALIDATION_FAILED",
        "Header values are stored encrypted: set the ZELTO_ENCRYPTION_KEY deployment variable first",
        { field: "headers" },
      );
    }
    sealed.push({ name, value: await sealSecret(header.value, HEADER_PURPOSE) });
  }
  return sealed;
}

/**
 * The new fields' stored values from settings: only those given, so callers that don't manage
 * them (config as code) leave them alone.
 */
async function extraFields(args: WebhookSettings, existing?: Doc<"webhooks">) {
  return {
    ...(args.sources === undefined ? {} : { sources: [...new Set(args.sources)] }),
    ...(args.template === undefined ? {} : { template: args.template ?? undefined }),
    ...(args.preset === undefined ? {} : { preset: args.preset ?? undefined }),
    ...(args.headers === undefined
      ? {}
      : { headers: await sealHeaders(args.headers, existing?.headers) }),
  };
}

export const list = query({
  args: { environmentId: v.id("environments") },
  returns: v.array(webhookV),
  handler: async (ctx, { environmentId }) => {
    const environment = await environmentOf(ctx, environmentId);
    const { permissions } = await requirePermission(ctx, environment.projectId, "settings:read");
    // Only those who may change webhooks see their full URLs and signing secrets.
    const canWrite = permissions.includes("settings:write");
    const webhooks = await ctx.db
      .query("webhooks")
      .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
      .take(100);
    return await Promise.all(
      webhooks.map(async (webhook) => {
        const last = await ctx.db
          .query("webhookDeliveries")
          .withIndex("by_webhook", (q) => q.eq("webhookId", webhook._id))
          .order("desc")
          .first();
        return {
          _id: webhook._id,
          _creationTime: webhook._creationTime,
          name: webhook.name,
          url: canWrite ? webhook.url : new URL(webhook.url).origin,
          enabled: webhook.enabled,
          events: webhook.events,
          modelIds: webhook.modelIds,
          stages: webhook.stages,
          includePayload: webhook.includePayload,
          sources: webhook.sources ?? [],
          template: webhook.template ?? null,
          preset: webhook.preset ?? null,
          headers: (webhook.headers ?? []).map(({ name }) => ({ name })),
          listener: webhook.listener ? { expiresAt: webhook.listener.expiresAt } : null,
          secret: canWrite ? webhook.secret : "",
          lastDelivery: last
            ? {
                status: last.status,
                ...(last.responseStatus !== undefined
                  ? { responseStatus: last.responseStatus }
                  : {}),
                at: last.lastAttemptAt ?? last._creationTime,
              }
            : null,
        };
      }),
    );
  },
});

export interface WebhookSettings {
  name: string;
  url: string;
  enabled: boolean;
  events: string[];
  modelIds: string[];
  stages: string[];
  includePayload: boolean;
  sources?: string[];
  template?: string | null;
  preset?: string | null;
  headers?: { name: string; value?: string }[];
}

/** A signing secret given by its owner (config as code reads it from an env var), checked. */
function checkSecret(secret: string): string {
  if (secret.length < 16 || secret.length > 256 || /\s/.test(secret)) {
    fail("VALIDATION_FAILED", "A webhook secret is 16–256 characters without spaces", {
      field: "secret",
    });
  }
  return secret;
}

const SEND_ENTRY_DATA = "set up a webhook that sends entry data";

/** Whether two lists hold the same items, in any order. */
const sameItems = (a: readonly string[], b: readonly string[]) =>
  a.every((item) => b.includes(item)) && b.every((item) => a.includes(item));

/** Whether an edit changes where a webhook sends, or what: more than its name, or turning it off. */
function changesWhatItSends(
  webhook: Doc<"webhooks">,
  args: WebhookSettings,
  checked: { url: string },
): boolean {
  return (
    checked.url !== webhook.url ||
    args.includePayload !== webhook.includePayload ||
    (args.enabled && !webhook.enabled) ||
    !sameItems(args.events, webhook.events) ||
    !sameItems(args.modelIds, webhook.modelIds) ||
    !sameItems(args.stages, webhook.stages) ||
    (args.sources !== undefined && !sameItems(args.sources, webhook.sources ?? [])) ||
    (args.template !== undefined && (args.template ?? undefined) !== webhook.template) ||
    (args.headers !== undefined && changesHeaders(webhook, args.headers))
  );
}

/** Whether headers get a value, or one goes: they can say whose account a receiver uses. */
function changesHeaders(
  webhook: Doc<"webhooks">,
  headers: NonNullable<WebhookSettings["headers"]>,
): boolean {
  const names = (list: readonly { name: string }[]) =>
    list.map((header) => header.name.trim().toLowerCase());
  return (
    headers.some((header) => header.value !== undefined) ||
    !sameItems(names(headers), names(webhook.headers ?? []))
  );
}

/** Whether a webhook's log holds deliveries made with entry data, which can be sent again. */
async function loggedEntryData(ctx: QueryCtx, webhookId: Id<"webhooks">): Promise<boolean> {
  // Deliveries without the mark count too.
  for (const entryData of [true, undefined]) {
    const found = await ctx.db
      .query("webhookDeliveries")
      .withIndex("by_webhook_entryData", (q) =>
        q.eq("webhookId", webhookId).eq("entryData", entryData),
      )
      .first();
    if (found) return true;
  }
  return false;
}

/**
 * Adds a webhook as `actorId`, who may change settings; one that sends entry data takes someone
 * who may read all of it. Its secret is new, unless one is given (config as code).
 */
export async function createWebhook(
  ctx: MutationCtx,
  environment: Doc<"environments">,
  actorId: string,
  args: WebhookSettings,
  secret?: string,
  forwardsLocally = false,
): Promise<Id<"webhooks">> {
  if (args.includePayload) {
    await assertReadsEverything(ctx, environment.projectId, actorId, SEND_ENTRY_DATA);
  }
  const checked = await checkSettings(ctx, environment, args, forwardsLocally);
  const { sources: _s, template: _t, preset: _p, headers: _h, ...plain } = args;
  const webhookId = await ctx.db.insert("webhooks", {
    projectId: environment.projectId,
    environmentId: environment._id,
    ...plain,
    ...checked,
    ...(await extraFields(args)),
    events: [...new Set(args.events)],
    secret: secret === undefined ? newSecret() : checkSecret(secret),
    createdBy: actorId,
  });
  await audit(ctx, {
    projectId: environment.projectId,
    environmentId: environment._id,
    actorId,
    action: "webhook.create",
    targetType: "webhook",
    targetId: webhookId,
    details: { name: checked.name, url: new URL(checked.url).origin, events: args.events },
  });
  return webhookId;
}

export const create = mutation({
  args: { environmentId: v.id("environments"), ...webhookArgs },
  returns: v.id("webhooks"),
  handler: async (ctx, { environmentId, ...args }) => {
    const environment = await environmentOf(ctx, environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "settings:write");
    return await createWebhook(ctx, environment, userId, args);
  },
});

/**
 * Replaces a webhook's settings as `actorId`; `secret`, when given, replaces its secret too.
 * Changing where a webhook with entry data sends, or what, takes someone who may read all of it;
 * its logged deliveries count as entry data too, since they can be sent again.
 */
export async function updateWebhook(
  ctx: MutationCtx,
  webhook: Doc<"webhooks">,
  actorId: string,
  args: WebhookSettings,
  secret?: string,
): Promise<void> {
  const environment = await environmentOf(ctx, webhook.environmentId);
  const checked = await checkSettings(ctx, environment, args, webhook.listener !== undefined);
  // Config as code sends no headers, so it keeps them all.
  const keptHeader = args.headers
    ? args.headers.find((header) => header.value === undefined)
    : webhook.headers?.[0];
  checkKeptSecret({
    kept: keptHeader !== undefined,
    from: [webhook.url],
    to: [checked.url],
    field: "headers",
    label: `The value of the ${keptHeader?.name} header`,
  });
  if (
    changesWhatItSends(webhook, args, checked) &&
    (webhook.includePayload || args.includePayload || (await loggedEntryData(ctx, webhook._id)))
  ) {
    await assertReadsEverything(ctx, webhook.projectId, actorId, SEND_ENTRY_DATA);
  }
  const { sources: _s, template: _t, preset: _p, headers: _h, ...plain } = args;
  await ctx.db.patch(webhook._id, {
    ...plain,
    ...checked,
    ...(await extraFields(args, webhook)),
    events: [...new Set(args.events)],
    ...(secret === undefined ? {} : { secret: checkSecret(secret) }),
  });
  await audit(ctx, {
    projectId: webhook.projectId,
    environmentId: webhook.environmentId,
    actorId,
    action: "webhook.update",
    targetType: "webhook",
    targetId: webhook._id,
    details: {
      name: checked.name,
      url: new URL(checked.url).origin,
      events: args.events,
      enabled: args.enabled,
      ...(secret === undefined ? {} : { replacedSecret: true }),
    },
  });
}

export const update = mutation({
  args: { webhookId: v.id("webhooks"), ...webhookArgs },
  returns: v.null(),
  handler: async (ctx, { webhookId, ...args }) => {
    const { webhook, userId } = await managedWebhook(ctx, webhookId);
    await updateWebhook(ctx, webhook, userId, args);
    return null;
  },
});

/** Replaces the signing secret; receivers need the new one from now on. */
export const rotateSecret = mutation({
  args: { webhookId: v.id("webhooks") },
  returns: v.string(),
  handler: async (ctx, { webhookId }) => {
    const { webhook, userId } = await managedWebhook(ctx, webhookId);
    const secret = newSecret();
    await ctx.db.patch(webhookId, { secret });
    await audit(ctx, {
      projectId: webhook.projectId,
      environmentId: webhook.environmentId,
      actorId: userId,
      action: "webhook.update",
      targetType: "webhook",
      targetId: webhookId,
      details: { rotatedSecret: true },
    });
    return secret;
  },
});

/** Deletes a webhook as `actorId`; its delivery log goes in the background. */
export async function removeWebhook(
  ctx: MutationCtx,
  webhook: Doc<"webhooks">,
  actorId: string,
): Promise<void> {
  await ctx.db.delete(webhook._id);
  await ctx.scheduler.runAfter(0, internal.webhooks.purgeDeliveries, { webhookId: webhook._id });
  await audit(ctx, {
    projectId: webhook.projectId,
    environmentId: webhook.environmentId,
    actorId,
    action: "webhook.delete",
    targetType: "webhook",
    targetId: webhook._id,
    details: { name: webhook.name },
  });
}

export const remove = mutation({
  args: { webhookId: v.id("webhooks") },
  returns: v.null(),
  handler: async (ctx, { webhookId }) => {
    const { webhook, userId } = await managedWebhook(ctx, webhookId);
    await removeWebhook(ctx, webhook, userId);
    return null;
  },
});

/**
 * A sample of `event` in the environment, for previews and test sends: its most recent entry
 * of the webhook's first model (with its draft data when the webhook includes data), or
 * placeholders where there's nothing to show.
 */
async function sampleEvent(
  ctx: QueryCtx,
  environment: Doc<"environments">,
  args: { event: string; modelIds: string[]; includePayload: boolean; actorId: string },
) {
  const project = await ctx.db.get(environment.projectId);
  const slug = project?.slug ?? null;
  const base = {
    id: `evt_${crypto.randomUUID().replace(/-/g, "")}`,
    type: args.event,
    createdAt: new Date().toISOString(),
    project: { id: environment.projectId, slug },
    environment: environment.apiId,
    actor: { type: "member", id: args.actorId },
  };
  // As real events (lib/webhooks.ts `emitWebhookEvent`): the text people write needs entry data.
  const withText = <T>(text: T) => (args.includePayload ? text : {});
  if (args.event.startsWith("asset.")) {
    const asset = {
      id: "sample-asset",
      ...withText({ fileName: "sample.jpg" }),
      mimeType: "image/jpeg",
    };
    const cacheTags = eventCacheTags({ environment, event: args.event, asset });
    return { event: { ...base, asset, cacheTags }, links: eventLinks(slug, environment.apiId) };
  }
  if (args.event === "environment.promote") {
    const alias = { name: "production", from: null, to: environment.apiId, rollback: false };
    return { event: { ...base, alias }, links: eventLinks(slug, environment.apiId) };
  }
  if (args.event.startsWith("task.")) {
    const task = {
      id: "sample-task",
      ...withText({ title: "Check the translation" }),
      status: args.event === "task.complete" ? "done" : "open",
      dueAt: null,
      assignees: [],
      entry: null,
    };
    return { event: { ...base, task }, links: eventLinks(slug, environment.apiId) };
  }
  const snapshot = await loadSnapshot(ctx, environment._id);
  const model =
    snapshot.models.find((candidate) => candidate.id === args.modelIds[0]) ??
    snapshot.models.find((candidate) => candidate.kind !== "component");
  const entry = model
    ? await ctx.db
        .query("entries")
        .withIndex("by_env_model", (q) =>
          q.eq("environmentId", environment._id).eq("modelId", model.id),
        )
        .order("desc")
        .first()
    : null;
  const stage = ["entry.delete", "variant.delete", "entry.transition"].includes(args.event)
    ? null
    : args.event === "entry.create" || args.event === "entry.update"
      ? "DRAFT"
      : "PUBLISHED";
  const entryInfo = {
    id: entry?._id ?? "sample-entry",
    model: model?.apiId ?? "Post",
    stage,
    locales: [environment.defaultLocale],
  };
  const links = eventLinks(slug, environment.apiId, {
    id: entryInfo.id,
    modelApiId: entryInfo.model,
  });
  // `cacheTags` as the real event lists them (lib/webhooks.ts), so templates preview with them.
  const entryBase = {
    ...base,
    entry: entryInfo,
    cacheTags: eventCacheTags({
      environment,
      event: args.event,
      entry: { id: entryInfo.id, modelId: model?.id ?? "sample-model", stage },
    }),
    ...(args.event.startsWith("variant.")
      ? {
          variant: {
            id: "sample-variant",
            ...withText({ name: "Sample variant" }),
            segments: ["sample-segment"],
          },
        }
      : {}),
    ...(args.event === "entry.transition"
      ? {
          transition: {
            workflow: { id: "sample-workflow", name: "Editorial" },
            from: { apiId: "DRAFT", name: "Draft" },
            to: { apiId: "REVIEW", name: "Review" },
            ...withText({ comment: "Ready for a look" }),
            publishedTo: [],
          },
        }
      : {}),
  };
  const carriesData = ["entry.create", "entry.update", "entry.publish", "entry.transition"];
  if (!args.includePayload || !carriesData.includes(args.event)) {
    return { event: entryBase, links };
  }
  const view = entry
    ? await describeEntry(ctx, {
        entry,
        snapshot,
        stage: "DRAFT",
        chain: localeChain(environment, environment.defaultLocale),
        guard: null,
      })
    : null;
  const withData = { ...entryBase, data: view?.data ?? null };
  return {
    event:
      JSON.stringify(withData).length <= WEBHOOK_BODY_MAX_LENGTH
        ? withData
        : { ...entryBase, dataTruncated: true },
    links,
  };
}

/**
 * Renders a template (or the standard payload, for null) against a sample event, for the
 * Studio's preview before saving. Templates that can't be rendered give their error; callers who
 * can't read all of the project's content are told the preview is hidden.
 */
export const preview = query({
  args: {
    environmentId: v.id("environments"),
    event: v.string(),
    template: v.union(v.string(), v.null()),
    modelIds: v.array(v.string()),
    includePayload: v.boolean(),
  },
  returns: v.union(
    v.object({ body: v.string() }),
    v.object({ error: v.string() }),
    v.object({ hidden: v.literal(true) }),
  ),
  handler: async (ctx, args) => {
    const environment = await environmentOf(ctx, args.environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "settings:write");
    if (!(await readsEverything(ctx, environment.projectId, userId))) {
      return { hidden: true as const };
    }
    if (!WEBHOOK_EVENTS.some((known) => known === args.event)) {
      return { error: `"${args.event}" isn't an event` };
    }
    const sample = await sampleEvent(ctx, environment, { ...args, actorId: userId });
    const result = webhookBody(
      { template: args.template ?? undefined },
      sample.event,
      sample.links,
    );
    return "error" in result ? result : { body: JSON.stringify(JSON.parse(result.body), null, 2) };
  },
});

/**
 * Sends a `webhook.test` event: a sample of the webhook's first event, rendered with its
 * template, to check that the receiver answers and verifies it.
 */
export const sendTest = mutation({
  args: { webhookId: v.id("webhooks") },
  returns: v.id("webhookDeliveries"),
  handler: async (ctx, { webhookId }) => {
    const { webhook, userId } = await managedWebhook(ctx, webhookId);
    const environment = await environmentOf(ctx, webhook.environmentId);
    const sample = await sampleEvent(ctx, environment, {
      event: webhook.events[0] ?? "entry.publish",
      modelIds: webhook.modelIds,
      includePayload: webhook.includePayload,
      actorId: userId,
    });
    const result = webhookBody(
      webhook,
      { ...sample.event, type: "webhook.test", test: true },
      sample.links,
    );
    return "error" in result
      ? await logTemplateFailure(ctx, webhook, "webhook.test", result.error)
      : await queueDelivery(ctx, webhook, "webhook.test", result.body);
  },
});

const deliveryStatusV = v.union(
  v.literal("pending"),
  v.literal("retrying"),
  v.literal("succeeded"),
  v.literal("failed"),
);

/**
 * A webhook's deliveries, newest first, optionally of one status and one event. What was sent
 * and answered goes only to callers who may read all of the project's content.
 */
export const deliveries = query({
  args: {
    webhookId: v.id("webhooks"),
    status: v.optional(deliveryStatusV),
    event: v.optional(v.string()),
    paginationOpts: paginationOptsValidator,
  },
  returns: paginationResultValidator(deliveryV),
  handler: async (ctx, { webhookId, status, event, paginationOpts }) => {
    const webhook = await ctx.db.get(webhookId);
    if (!webhook) fail("NOT_FOUND", "Webhook not found");
    const { userId } = await requirePermission(ctx, webhook.projectId, "settings:read");
    const showContent = await readsEverything(ctx, webhook.projectId, userId);
    const indexed = status
      ? ctx.db
          .query("webhookDeliveries")
          .withIndex("by_webhook_status", (q) => q.eq("webhookId", webhookId).eq("status", status))
      : ctx.db
          .query("webhookDeliveries")
          .withIndex("by_webhook", (q) => q.eq("webhookId", webhookId));
    const result = await (event ? indexed.filter((q) => q.eq(q.field("event"), event)) : indexed)
      .order("desc")
      .paginate({ ...paginationOpts, numItems: Math.min(paginationOpts.numItems, 50) });
    return {
      ...result,
      page: result.page.map(
        ({
          projectId: _p,
          environmentId: _e,
          webhookId: _w,
          entryData: _d,
          body,
          responseText,
          ...delivery
        }) => ({
          ...delivery,
          ...(showContent ? { body, ...(responseText === undefined ? {} : { responseText }) } : {}),
        }),
      ),
    };
  },
});

/** Sends a delivery's event again, as a new delivery with the same body. */
export const redeliver = mutation({
  args: { deliveryId: v.id("webhookDeliveries") },
  returns: v.id("webhookDeliveries"),
  handler: async (ctx: MutationCtx, { deliveryId }) => {
    const delivery = await ctx.db.get(deliveryId);
    if (!delivery) fail("NOT_FOUND", "Delivery not found");
    const { webhook } = await managedWebhook(ctx, delivery.webhookId);
    const entryData = delivery.entryData ?? true;
    return await queueDelivery(ctx, webhook, delivery.event, delivery.body, entryData);
  },
});

export const forSending = internalQuery({
  args: { deliveryId: v.id("webhookDeliveries") },
  returns: v.union(
    v.object({
      body: v.string(),
      event: v.string(),
      attempts: v.number(),
      url: v.string(),
      secret: v.string(),
      enabled: v.boolean(),
      /** Values sealed; `deliver` opens them. */
      headers: v.array(v.object({ name: v.string(), value: v.string() })),
    }),
    v.null(),
  ),
  handler: async (ctx, { deliveryId }) => {
    const delivery = await ctx.db.get(deliveryId);
    const webhook = delivery ? await ctx.db.get(delivery.webhookId) : null;
    // `zelto listen` sessions forward their deliveries themselves.
    if (!delivery || !webhook || webhook.listener) return null;
    return {
      body: delivery.body,
      event: delivery.event,
      attempts: delivery.attempts,
      url: webhook.url,
      secret: webhook.secret,
      enabled: webhook.enabled,
      headers: webhook.headers ?? [],
    };
  },
});

/** Logs an attempt; failures are retried after a growing delay until attempts run out. */
export const recordAttempt = internalMutation({
  args: {
    deliveryId: v.id("webhookDeliveries"),
    ok: v.boolean(),
    retry: v.boolean(),
    responseStatus: v.optional(v.number()),
    responseText: v.optional(v.string()),
    durationMs: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, { deliveryId, ok, retry, ...result }) => {
    const delivery = await ctx.db.get(deliveryId);
    if (!delivery) return null;
    const attempts = delivery.attempts + 1;
    const delay = RETRY_DELAYS_MS[attempts - 1];
    const now = Date.now();
    const retrying = !ok && retry && delay !== undefined;
    await ctx.db.patch(deliveryId, {
      ...result,
      attempts,
      lastAttemptAt: now,
      status: ok ? "succeeded" : retrying ? "retrying" : "failed",
      nextAttemptAt: retrying ? now + delay : undefined,
    });
    // One structured line per attempt, for log streams (docs/OBSERVABILITY.md).
    logEvent(ok ? "info" : retrying ? "warn" : "error", "webhook.delivery", {
      delivery: deliveryId,
      webhook: delivery.webhookId,
      event: delivery.event,
      attempt: attempts,
      status: result.responseStatus,
      durationMs: result.durationMs,
      outcome: ok ? "succeeded" : retrying ? "retrying" : "failed",
    });
    if (retrying) await ctx.scheduler.runAfter(delay, internal.webhooks.deliver, { deliveryId });
    return null;
  },
});

/** One attempt: a signed POST, answered with 2xx within the timeout to count as delivered. */
export const deliver = internalAction({
  args: { deliveryId: v.id("webhookDeliveries") },
  returns: v.null(),
  handler: async (ctx, { deliveryId }) => {
    const delivery = await ctx.runQuery(internal.webhooks.forSending, { deliveryId });
    if (!delivery) return null;
    if (!delivery.enabled) {
      await ctx.runMutation(internal.webhooks.recordAttempt, {
        deliveryId,
        ok: false,
        retry: false,
        responseText: "The webhook is disabled",
        durationMs: 0,
      });
      return null;
    }
    const timestamp = Math.floor(Date.now() / 1000);
    const started = Date.now();
    try {
      const custom = await Promise.all(
        delivery.headers.map(
          async ({ name, value }) => [name, await openSecret(value, HEADER_PURPOSE)] as const,
        ),
      ).catch(() => {
        throw new Error(
          "a custom header couldn't be decrypted; ZELTO_ENCRYPTION_KEY changed, enter its value again",
        );
      });
      // Through the SSRF guard (lib/remoteFetch.ts): redirects aren't followed, the answer
      // kept is capped.
      const response = await safeFetch(
        ctx,
        delivery.url,
        {
          method: "POST",
          headers: {
            ...Object.fromEntries(custom),
            "Content-Type": "application/json",
            "User-Agent": "Zelto-Webhooks/1",
            "Zelto-Event": delivery.event,
            "Zelto-Delivery": deliveryId,
            [SIGNATURE_HEADER]: await signWebhook(delivery.secret, timestamp, delivery.body),
          },
          body: delivery.body,
        },
        {
          timeoutMs: TIMEOUT_MS,
          maxBytes: MAX_RESPONSE_TEXT,
          followRedirects: false,
          truncate: true,
        },
      );
      const text = response.text.slice(0, MAX_RESPONSE_TEXT);
      await ctx.runMutation(internal.webhooks.recordAttempt, {
        deliveryId,
        ok: response.status >= 200 && response.status < 300,
        retry: true,
        responseStatus: response.status,
        responseText: text,
        durationMs: Date.now() - started,
      });
    } catch (error) {
      const code = error instanceof RemoteFetchError ? error.code : null;
      await ctx.runMutation(internal.webhooks.recordAttempt, {
        deliveryId,
        ok: false,
        // A refused address stays refused.
        retry: code !== "REMOTE_URL_REFUSED",
        responseText:
          code === "REMOTE_TIMEOUT"
            ? `No answer within ${TIMEOUT_MS / 1000} seconds`
            : code === "REMOTE_URL_REFUSED"
              ? (error as Error).message
              : `Couldn't connect: ${error instanceof Error ? error.message : String(error)}`,
        durationMs: Date.now() - started,
      });
    }
    return null;
  },
});

/** Deletes a removed webhook's deliveries, a batch per run. */
export const purgeDeliveries = internalMutation({
  args: { webhookId: v.id("webhooks") },
  returns: v.null(),
  handler: async (ctx, { webhookId }) => {
    const rows = await ctx.db
      .query("webhookDeliveries")
      .withIndex("by_webhook", (q) => q.eq("webhookId", webhookId))
      .take(PURGE_BATCH);
    for (const row of rows) await ctx.db.delete(row._id);
    if (rows.length === PURGE_BATCH) {
      await ctx.scheduler.runAfter(0, internal.webhooks.purgeDeliveries, { webhookId });
    }
    return null;
  },
});

/** Deletes deliveries older than the retention period, oldest first; runs from a cron. */
export const purgeOldDeliveries = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    const cutoff = Date.now() - RETENTION_MS;
    const rows = await ctx.db
      .query("webhookDeliveries")
      .withIndex("by_creation_time", (q) => q.lt("_creationTime", cutoff))
      .take(PURGE_BATCH);
    for (const row of rows) await ctx.db.delete(row._id);
    if (rows.length === PURGE_BATCH) {
      await ctx.scheduler.runAfter(0, internal.webhooks.purgeOldDeliveries, {});
    }
    return null;
  },
});
