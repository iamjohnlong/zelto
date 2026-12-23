import {
  renderWebhookTemplate,
  WEBHOOK_BODY_MAX_LENGTH,
  type WebhookEvent,
  type WebhookSource,
  WebhookTemplateError,
} from "@zelto/core";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { cacheTag, enqueuePurge, staleTags } from "./delivery";

/** The actor id prefix of changes made with an API token. */
export const TOKEN_ACTOR = "token:";
/** The actor id of anonymous requests (public API access), for the `public` source. */
export const PUBLIC_ACTOR = "public";

export interface WebhookEventInput {
  environment: Doc<"environments">;
  event: WebhookEvent;
  actorId: string;
  entry?: {
    id: Id<"entries">;
    modelId: string;
    modelApiId: string;
    /** The stage the event happened in; null for deletes, which affect every stage. */
    stage: string | null;
    locales?: string[];
  };
  /**
   * Other entries whose reads this change makes stale (e.g. the targets of a two-way
   * reference, whose inverse field now shows something else): their keys join `cacheTags`.
   */
  affectedEntryIds?: Id<"entries">[];
  /**
   * `variant.*` (lib/variants.ts): the variant, with the segments it targets by apiId. Its name,
   * a move's comment, a task's title and file names are text people write: only webhooks with
   * entry data get them.
   */
  variant?: { id: Id<"entryVariants">; name: string | null; segments: string[] };
  asset?: {
    id: Id<"assets">;
    fileName: string;
    mimeType: string;
    /** `asset.replace`: the new and the previous file's SHA-256 (hex) and the previous name. */
    sha256?: string;
    previousSha256?: string;
    previousFileName?: string;
  };
  /** `environment.promote` (convex/environments.ts): the alias and where it pointed before. */
  alias?: { name: string; from: string | null; to: string; rollback: boolean };
  /** `entry.transition` (lib/workflows.ts): the workflow and the steps the entry moved between. */
  transition?: {
    workflow: { id: Id<"workflows">; name: string };
    from: { apiId: string; name: string };
    to: { apiId: string; name: string };
    comment: string | null;
    publishedTo: string[];
    /** Per-locale workflows (L10N-07): the locale that moved. */
    locale?: string;
  };
  /** `task.create`, `task.complete` (convex/tasks.ts): the task, and the entry it's about. */
  task?: {
    id: Id<"tasks">;
    title: string;
    status: "open" | "done";
    dueAt: string | null;
    assignees: string[];
    entry: { id: Id<"entries">; model: string } | null;
  };
  /** The entry's data in the event's stage, loaded only when a webhook wants it. */
  loadData?: () => Promise<unknown>;
}

/**
 * Who caused a change: an API token (`app` when the token belongs to an installed app), an
 * anonymous request, or a member of the project.
 */
export async function webhookSource(ctx: QueryCtx, actorId: string): Promise<WebhookSource> {
  if (actorId === PUBLIC_ACTOR) return "public";
  if (!actorId.startsWith(TOKEN_ACTOR)) return "member";
  const tokenId = ctx.db.normalizeId("apiTokens", actorId.slice(TOKEN_ACTOR.length));
  const token = tokenId ? await ctx.db.get(tokenId) : null;
  // App tokens carry their installation (apps.ts); read it untyped so this stays optional.
  return token && Object.hasOwn(token, "appInstallationId") ? "app" : "token";
}

/** Whether a webhook wants this event. */
function matches(
  webhook: Doc<"webhooks">,
  input: WebhookEventInput,
  source: WebhookSource,
): boolean {
  if (!webhook.enabled || !webhook.events.includes(input.event)) return false;
  // An ended `zelto listen` session waits for its clean-up; it gets nothing more.
  if (webhook.listener && webhook.listener.expiresAt <= Date.now()) return false;
  if (webhook.sources && webhook.sources.length > 0 && !webhook.sources.includes(source)) {
    return false;
  }
  const { entry } = input;
  if (!entry) return true;
  if (webhook.modelIds.length > 0 && !webhook.modelIds.includes(entry.modelId)) return false;
  return (
    webhook.stages.length === 0 || entry.stage === null || webhook.stages.includes(entry.stage)
  );
}

/**
 * Links templates can use (`links.studio`): where the event's entry or asset opens in the
 * Studio.
 */
export function eventLinks(
  projectSlug: string | null,
  environmentApiId: string,
  entry?: { id: string; modelApiId: string },
): { studio: string | null } {
  if (!projectSlug) return { studio: null };
  // The Studio's URL: the same `SITE_URL` sign-in uses (convex/auth.ts).
  const site = process.env.SITE_URL ?? "http://localhost:3000";
  const base = `${site}/projects/${encodeURIComponent(projectSlug)}`;
  const env = `?env=${encodeURIComponent(environmentApiId)}`;
  return {
    studio: entry
      ? `${base}/content/${encodeURIComponent(entry.modelApiId)}/${entry.id}${env}`
      : `${base}/assets${env}`,
  };
}

/**
 * The request body for a webhook: its template rendered against the event, or the event. A
 * template that can't be rendered gives an error instead, logged as a failed delivery.
 */
export function webhookBody(
  webhook: Pick<Doc<"webhooks">, "template">,
  event: Record<string, unknown>,
  links: { studio: string | null },
): { body: string } | { error: string } {
  if (webhook.template === undefined) return { body: JSON.stringify(event) };
  try {
    return { body: renderWebhookTemplate(webhook.template, { ...event, links }) };
  } catch (error) {
    if (error instanceof WebhookTemplateError) return { error: error.message };
    throw error;
  }
}

/**
 * Queues a delivery of `body` to a webhook and schedules its first attempt. `entryData`: whether
 * the body was made with entry data. `zelto listen` sessions fetch theirs (webhookListeners.ts)
 * instead of being sent them.
 */
export async function queueDelivery(
  ctx: MutationCtx,
  webhook: Doc<"webhooks">,
  event: string,
  body: string,
  entryData = webhook.includePayload,
): Promise<Id<"webhookDeliveries">> {
  const deliveryId = await ctx.db.insert("webhookDeliveries", {
    projectId: webhook.projectId,
    environmentId: webhook.environmentId,
    webhookId: webhook._id,
    event,
    body,
    entryData,
    status: "pending",
    attempts: 0,
  });
  if (!webhook.listener) {
    await ctx.scheduler.runAfter(0, internal.webhooks.deliver, { deliveryId });
  }
  return deliveryId;
}

/** Logs a delivery whose template couldn't be rendered: failed, with the reason, never sent. */
export async function logTemplateFailure(
  ctx: MutationCtx,
  webhook: Doc<"webhooks">,
  event: string,
  error: string,
): Promise<Id<"webhookDeliveries">> {
  return await ctx.db.insert("webhookDeliveries", {
    projectId: webhook.projectId,
    environmentId: webhook.environmentId,
    webhookId: webhook._id,
    event,
    body: "",
    entryData: false,
    status: "failed",
    attempts: 0,
    lastAttemptAt: Date.now(),
    responseText: `The payload template couldn't be rendered: ${error}`,
  });
}

/**
 * An entry, variant or asset event's `cacheTags`: the surrogate keys of the cached reads it
 * makes stale, exactly as `purgeForChange` purges them. Draft-stage events list none.
 */
export function eventCacheTags(input: {
  environment: Doc<"environments">;
  event: string;
  entry?: { id: string; modelId: string; stage: string | null } | undefined;
  asset?: { id: string } | undefined;
  affectedEntryIds?: readonly string[] | undefined;
}): string[] {
  const environmentId = input.environment._id;
  if (input.asset) {
    return staleTags({
      environmentId,
      type: "asset",
      action: input.event === "asset.create" ? "create" : "update",
      targetId: input.asset.id,
      stages: null,
    });
  }
  if (!input.entry) return [];
  const { id, modelId, stage } = input.entry;
  const tags = staleTags({
    environmentId,
    type: "entry",
    action: input.event,
    targetId: id,
    modelId,
    stages: stage === null ? null : [stage],
  });
  if (tags.length === 0) return tags;
  for (const affected of input.affectedEntryIds ?? []) {
    const tag = cacheTag.entry(affected);
    if (!tags.includes(tag)) tags.push(tag);
  }
  return tags;
}

/**
 * Sends an event to the environment's webhooks that listen for it. Deliveries are queued in
 * the same transaction as the change, so an event goes out exactly when the change commits.
 */
export async function emitWebhookEvent(ctx: MutationCtx, input: WebhookEventInput): Promise<void> {
  // CDN purges (lib/delivery.ts): cached reads through the alias now mean another environment.
  if (input.event === "environment.promote") {
    const environmentId = input.environment._id;
    await enqueuePurge(ctx, environmentId, [cacheTag.environment(environmentId)], input.event);
  }
  const candidates = await ctx.db
    .query("webhooks")
    .withIndex("by_env", (q) => q.eq("environmentId", input.environment._id))
    .take(100);
  if (!candidates.some((webhook) => webhook.enabled && webhook.events.includes(input.event))) {
    return;
  }
  const source = await webhookSource(ctx, input.actorId);
  const webhooks = candidates.filter((webhook) => matches(webhook, input, source));
  if (webhooks.length === 0) return;

  const project = await ctx.db.get(input.environment.projectId);
  const projectSlug = project?.slug ?? null;
  const base = {
    id: `evt_${crypto.randomUUID().replace(/-/g, "")}`,
    type: input.event,
    createdAt: new Date().toISOString(),
    project: { id: input.environment.projectId, slug: projectSlug },
    environment: input.environment.apiId,
    // API tokens act as `token:<id>` (apps' tokens too); everyone else is a member.
    actor: {
      type: source,
      id: input.actorId.startsWith(TOKEN_ACTOR)
        ? input.actorId.slice(TOKEN_ACTOR.length)
        : input.actorId,
    },
    ...(input.entry
      ? {
          entry: {
            id: input.entry.id,
            model: input.entry.modelApiId,
            stage: input.entry.stage,
            ...(input.entry.locales ? { locales: input.entry.locales } : {}),
          },
        }
      : {}),
    ...(input.alias ? { alias: input.alias } : {}),
    // The surrogate keys the change makes stale (docs/CACHING.md), for frontends that cache by
    // tag: the same keys the CDN purge sends (lib/delivery.ts).
    ...(input.entry || input.asset ? { cacheTags: eventCacheTags(input) } : {}),
  };
  /** What the event is about, without the text people wrote unless `withText`. */
  const describe = (withText: boolean): Record<string, unknown> => {
    const { asset, variant, transition, task } = input;
    if (withText) {
      return {
        ...base,
        ...(asset ? { asset } : {}),
        ...(variant ? { variant } : {}),
        ...(transition ? { transition } : {}),
        ...(task ? { task } : {}),
      };
    }
    const { fileName: _fileName, previousFileName: _previous, ...assetRest } = asset ?? {};
    const { name: _name, ...variantRest } = variant ?? {};
    const { comment: _comment, ...transitionRest } = transition ?? {};
    const { title: _title, ...taskRest } = task ?? {};
    return {
      ...base,
      ...(asset ? { asset: assetRest } : {}),
      ...(variant ? { variant: variantRest } : {}),
      ...(transition ? { transition: transitionRest } : {}),
      ...(task ? { task: taskRest } : {}),
    };
  };
  const links = eventLinks(
    projectSlug,
    input.environment.apiId,
    input.entry ? { id: input.entry.id, modelApiId: input.entry.modelApiId } : undefined,
  );
  /** What every webhook with (or without) entry data gets, and its standard body. */
  const prepare = async (entryData: boolean) => {
    const event = describe(entryData);
    if (entryData && input.loadData) {
      const withData = { ...event, data: (await input.loadData()) ?? null };
      const json = JSON.stringify(withData);
      if (json.length <= WEBHOOK_BODY_MAX_LENGTH) return { event: withData, json };
      event.dataTruncated = true;
    }
    return { event, json: JSON.stringify(event) };
  };
  const prepared = new Map<boolean, { event: Record<string, unknown>; json: string }>();
  for (const webhook of webhooks) {
    const { includePayload } = webhook;
    const { event, json } = prepared.get(includePayload) ?? (await prepare(includePayload));
    prepared.set(includePayload, { event, json });
    if (webhook.template !== undefined) {
      const result = webhookBody(webhook, event, links);
      if ("error" in result) await logTemplateFailure(ctx, webhook, input.event, result.error);
      else await queueDelivery(ctx, webhook, input.event, result.body);
      continue;
    }
    await queueDelivery(ctx, webhook, input.event, json);
  }
}
