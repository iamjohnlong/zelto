import {
  isComponentValue,
  type ModelDef,
  type RichTextNode,
  richTextToMarkdown,
  type SchemaSnapshot,
} from "@zelto/core";
import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { permissionsOf } from "./access";
import {
  ContentQueryError,
  findEntries,
  loadView,
  type QueryScope,
  type Where,
  whereKeys,
} from "./contentQuery";
import { actorGuard } from "./contentRules";
import { type EntryView, localeChain } from "./entryView";
import { loadSnapshot } from "./snapshot";

/** Entries the Copilot reads per call at most: they all go into its context. */
export const MAX_READ = 25;
const DEFAULT_READ = 10;

export interface ReadArgs {
  environmentId: Id<"environments">;
  userId: string;
  /** The model's apiId. */
  model: string;
  id?: string;
  where?: Where;
  orderBy?: string;
  first?: number;
  skip?: number;
  stage?: string;
  locale?: string;
}

/**
 * The Copilot's `readEntries` (convex/copilot.ts): a singleton's entry, one entry by id, or a
 * page of a model's entries, as the member it works for reads them in the Studio (content
 * permissions leave out entries and hide fields). Reads the entries themselves, so it works
 * without semantic search. Rich text comes as Markdown, the rest as the content APIs return it.
 * `more` is true when the model has further entries past the page; entries the member can't
 * read are left out of a page, so a page may hold fewer entries than asked for.
 */
export async function readEntriesFor(ctx: QueryCtx, args: ReadArgs) {
  const environment = await ctx.db.get(args.environmentId);
  if (!environment) return { error: "Environment not found" };
  const permissions = await permissionsOf(ctx, environment.projectId, args.userId);
  if (!permissions?.includes("content:read")) {
    return { error: "The person you work for can't read this project's content." };
  }
  const snapshot = await loadSnapshot(ctx, environment._id);
  const model = snapshot.models.find(
    (candidate) => candidate.apiId === args.model && candidate.kind !== "component",
  );
  if (!model) {
    return { error: `There's no model "${args.model}"; getSchema lists the models' apiIds.` };
  }
  const stage = args.stage ?? "DRAFT";
  if (!environment.stages.some((candidate) => candidate.apiId === stage)) {
    const stages = environment.stages.map((candidate) => candidate.apiId).join(", ");
    return { error: `There's no stage "${stage}"; the stages are ${stages}.` };
  }
  const locale = args.locale ?? environment.defaultLocale;
  if (!environment.locales.some((candidate) => candidate.code === locale)) {
    const locales = environment.locales.map((candidate) => candidate.code).join(", ");
    return { error: `There's no locale "${locale}"; the locales are ${locales}.` };
  }
  const scope: QueryScope = {
    ctx,
    snapshot,
    environment,
    stage,
    chain: localeChain(environment, locale),
    views: new Map(),
    guard: await actorGuard(ctx, environment, args.userId, snapshot),
  };
  const entry = (view: EntryView) => readable(view, model, snapshot);

  if (args.id) {
    const view = await loadView(scope, args.id);
    if (!view || view.modelApiId !== model.apiId) {
      return { error: `There's no ${model.apiId} entry "${args.id}" in ${stage}.` };
    }
    return { entries: [entry(view)], more: false };
  }
  const first = Math.min(Math.max(Math.trunc(args.first ?? DEFAULT_READ), 1), MAX_READ);
  try {
    const views = await findEntries(scope, model, whereKeys(model, snapshot), {
      where: args.where ?? null,
      orderBy: args.orderBy ?? null,
      first: first + 1,
      skip: Math.max(Math.trunc(args.skip ?? 0), 0),
    });
    return { entries: views.slice(0, first).map(entry), more: views.length > first };
  } catch (error) {
    // A filter or order the model can't take: the Copilot corrects it and asks again.
    if (error instanceof ContentQueryError) return { error: error.message };
    throw error;
  }
}

/** An entry as the Copilot reads it: its fields by apiId, rich text as Markdown. */
function readable(view: EntryView, model: ModelDef, snapshot: SchemaSnapshot) {
  const titleField = model.fields.find((field) => field.id === model.titleFieldId);
  const title = titleField ? view.data[titleField.apiId] : undefined;
  return {
    id: view.id,
    model: view.modelApiId,
    title: typeof title === "string" && title.length > 0 ? title : null,
    stage: view.stage,
    locale: view.locale,
    published: view.documentInStages.includes("PUBLISHED"),
    updatedAt: new Date(view.updatedAt).toISOString(),
    fields: readableData(model, snapshot, view.data),
  };
}

/** `data` of `model` with every rich text value, in components too, as Markdown. */
export function readableData(
  model: ModelDef,
  snapshot: SchemaSnapshot,
  data: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [apiId, value] of Object.entries(data)) {
    const field = model.fields.find((candidate) => candidate.apiId === apiId);
    const item = (one: unknown): unknown => {
      if (field?.type === "richText" && typeof one === "object" && one !== null) {
        return richTextToMarkdown(one as RichTextNode);
      }
      if (field?.type === "component" && isComponentValue(one)) {
        const component = snapshot.models.find(
          (candidate) => candidate.kind === "component" && candidate.apiId === one.component,
        );
        return component ? { ...one, data: readableData(component, snapshot, one.data) } : one;
      }
      return one;
    };
    out[apiId] = Array.isArray(value) ? value.map(item) : item(value);
  }
  return out;
}
