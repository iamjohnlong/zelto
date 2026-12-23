import { isComponentValue, isDeepEqual, type ModelDef, type SchemaSnapshot } from "@zelto/core";
import { markdownToRichText, Warnings } from "@zelto/importers";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { permissionsOf } from "./access";
import { actorGuard } from "./contentRules";
import { readableData } from "./copilotRead";
import { describeEntry, type EntryView, localeChain } from "./entryView";
import { createEntry, DRAFT, PUBLISHED, updateDraft } from "./entryWrites";
import { loadSnapshot } from "./snapshot";

/**
 * The Copilot's `updateEntry` and `createEntry` (convex/copilot.ts): drafts it writes as the
 * member it works for, through the editor's write path (validation, content rules, freezes,
 * workflow locks, audit, webhooks). Rich text comes as Markdown. An update is recorded as an
 * agent's change, so the Studio can undo it (lib/agentChanges.ts). Neither publishes. The write
 * path's errors are thrown, so a refused write leaves nothing; the tool reports them.
 */

/** Longest value the Copilot and the Studio get back per field, in characters. */
const MAX_SHOWN = 400;

interface WriteArgs {
  environmentId: Id<"environments">;
  userId: string;
  /** Field values by apiId; rich text as Markdown. */
  fields: Record<string, unknown>;
  locale?: string;
}

/** A field's value as a line of text for the change list; null when it's empty. */
function shown(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN - 1)}…` : text;
}

/** `data` of `model` as the write path takes it: rich text in Markdown, in components too, as documents. */
function writableData(
  model: ModelDef,
  snapshot: SchemaSnapshot,
  data: Record<string, unknown>,
  warnings: Warnings,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [apiId, value] of Object.entries(data)) {
    const field = model.fields.find((candidate) => candidate.apiId === apiId);
    const item = (one: unknown): unknown => {
      if (field?.type === "richText" && typeof one === "string") {
        return markdownToRichText(one, warnings) ?? null;
      }
      if (field?.type === "component" && isComponentValue(one)) {
        const component = snapshot.models.find(
          (candidate) => candidate.kind === "component" && candidate.apiId === one.component,
        );
        return component
          ? { ...one, data: writableData(component, snapshot, one.data, warnings) }
          : one;
      }
      return one;
    };
    out[apiId] = Array.isArray(value) ? value.map(item) : item(value);
  }
  return out;
}

/** The apiIds of `data`, in the order of the model's fields. */
const inFieldOrder = (model: ModelDef, data: Record<string, unknown>) =>
  model.fields.flatMap((field) => (field.apiId in data ? [field.apiId] : []));

function titleOf(model: ModelDef, view: EntryView | null): string | null {
  const titleField = model.fields.find((field) => field.id === model.titleFieldId);
  const title = titleField && view ? view.data[titleField.apiId] : undefined;
  return typeof title === "string" && title.length > 0 ? title : null;
}

const noEntry = (id: string) => `There's no entry "${id}"; readEntries gives entries' ids.`;

const warned = (warnings: Warnings) => {
  const list = warnings.list();
  return list.length > 0 ? { warnings: list } : {};
};

/** `updateEntry`: merges `fields` into an entry's draft in `locale` (the default locale if left out). */
export async function updateEntryFor(ctx: MutationCtx, args: WriteArgs & { id: string }) {
  const environment = await ctx.db.get(args.environmentId);
  if (!environment) return { error: "Environment not found" };
  const permissions = await permissionsOf(ctx, environment.projectId, args.userId);
  if (!permissions?.includes("content:update")) {
    return { error: "The person you work for can't edit entries." };
  }
  const entryId = ctx.db.normalizeId("entries", args.id);
  const entry = entryId ? await ctx.db.get(entryId) : null;
  if (!entry || entry.environmentId !== environment._id) return { error: noEntry(args.id) };
  const snapshot = await loadSnapshot(ctx, environment._id);
  const model = snapshot.models.find((candidate) => candidate.id === entry.modelId);
  if (!model) return { error: "The entry's model is gone." };
  if (Object.keys(args.fields).length === 0) {
    return { error: "Give the fields to change, by apiId." };
  }
  const locale = args.locale ?? environment.defaultLocale;
  const warnings = new Warnings();
  const data = writableData(model, snapshot, args.fields, warnings);
  // Content permissions: the Copilot sees what the person it works for may read.
  const guard = await actorGuard(ctx, environment, args.userId, snapshot);
  const read = { entry, snapshot, stage: DRAFT, chain: localeChain(environment, locale), guard };
  const before = await describeEntry(ctx, read);
  if (!before) return { error: noEntry(args.id) };
  await updateDraft(ctx, {
    entry,
    environment,
    userId: args.userId,
    locale,
    data,
    agentFields: Object.keys(data),
  });
  const after = await describeEntry(ctx, read);
  const was = readableData(model, snapshot, before.data);
  const now = readableData(model, snapshot, after?.data ?? {});
  const written = inFieldOrder(model, data);
  const changed = written.filter((apiId) => !isDeepEqual(was[apiId], now[apiId]));
  // The agent row of the draft history this save made or joined: what the Studio undoes.
  const row = await ctx.db
    .query("draftHistory")
    .withIndex("by_entry_author", (q) => q.eq("entryId", entry._id).eq("createdBy", args.userId))
    .order("desc")
    .first();
  const published = after?.documentInStages.includes(PUBLISHED) ?? false;
  return {
    id: entry._id,
    model: model.apiId,
    title: titleOf(model, after),
    locale,
    changes: changed.map((apiId) => ({
      field: apiId,
      before: shown(was[apiId]),
      after: shown(now[apiId]),
    })),
    ...(changed.length < written.length
      ? { unchanged: written.filter((apiId) => !changed.includes(apiId)) }
      : {}),
    ...(row?.source === "agent" && row.undoneAt === undefined ? { changeId: row._id } : {}),
    published,
    ...warned(warnings),
    next: published
      ? "Saved to the draft. What's published stays as it was until the person publishes it (publishEntry)."
      : "Saved to the draft; the entry isn't published.",
  };
}

/** `createEntry`: a new draft entry of `model` (an apiId) with `fields`. */
export async function createEntryFor(ctx: MutationCtx, args: WriteArgs & { model: string }) {
  const environment = await ctx.db.get(args.environmentId);
  if (!environment) return { error: "Environment not found" };
  const permissions = await permissionsOf(ctx, environment.projectId, args.userId);
  if (!permissions?.includes("content:create")) {
    return { error: "The person you work for can't create entries." };
  }
  const snapshot = await loadSnapshot(ctx, environment._id);
  const model = snapshot.models.find(
    (candidate) => candidate.apiId === args.model && candidate.kind !== "component",
  );
  if (!model) {
    return { error: `There's no model "${args.model}"; getSchema lists the models' apiIds.` };
  }
  const locale = args.locale ?? environment.defaultLocale;
  const warnings = new Warnings();
  const data = writableData(model, snapshot, args.fields, warnings);
  const entryId = await createEntry(ctx, {
    environment,
    userId: args.userId,
    modelApiId: model.apiId,
    locale,
    data,
  });
  const entry = await ctx.db.get(entryId);
  const view =
    entry &&
    (await describeEntry(ctx, {
      entry,
      snapshot,
      stage: DRAFT,
      chain: localeChain(environment, locale),
      guard: await actorGuard(ctx, environment, args.userId, snapshot),
    }));
  const now = readableData(model, snapshot, view?.data ?? {});
  return {
    id: entryId,
    model: model.apiId,
    title: titleOf(model, view),
    locale,
    created: true,
    changes: inFieldOrder(model, data).flatMap((apiId) => {
      const after = shown(now[apiId]);
      return after === null ? [] : [{ field: apiId, before: null, after }];
    }),
    published: false,
    ...warned(warnings),
    next: "A new draft; it isn't published.",
  };
}
