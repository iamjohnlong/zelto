import {
  type ApiData,
  type FieldDef,
  isMissingValue,
  type ModelDef,
  renderSlugTemplate,
  type SchemaSnapshot,
  type SlugTemplatePiece,
  slugTemplatePieces,
} from "@zelto/core";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { actorGuard, type ContentGuard } from "./contentRules";
import { describeEntry, localeChain } from "./entryView";

/**
 * Slug templates (FT-04, core slugTemplate.ts), resolved on the server on create and update: a
 * templated slug is filled while it's empty, and kept in step with its fields while it still
 * equals the template's last output, which is stored with the entry's draft (so a slug someone
 * typed is never overwritten). Placeholders through references read the referenced entry's draft
 * in the locale being saved (with its fallbacks); a trashed or missing entry leaves the slug
 * unmade. So does an entry the writer can't read or a field hidden from them, here or there:
 * the slug would show them its value. Saving a referenced entry never rewrites its referrers'
 * slugs (URLs stay stable): a referrer picks the change up on its own next save, if its slug
 * still follows the template.
 */

const DRAFT = "DRAFT";

/** Renders `pieces` against `data`, reading referenced entries' drafts as needed. */
async function render(
  ctx: MutationCtx,
  args: {
    environment: Doc<"environments">;
    snapshot: SchemaSnapshot;
    chain: readonly string[];
    pieces: readonly SlugTemplatePiece[];
    /** The entry's own values, without the ones hidden from the writer. */
    data: ApiData;
    /** The writer's. */
    guard: ContentGuard;
  },
): Promise<string | null> {
  const { environment, snapshot, chain, guard } = args;
  // Each path's value, read before rendering (the renderer is synchronous).
  const values = new Map<readonly FieldDef[], unknown>();
  for (const piece of args.pieces) {
    if (typeof piece === "string") continue;
    let data: ApiData | null = args.data;
    for (const [index, field] of piece.entries()) {
      const value: unknown = data?.[field.apiId];
      if (index === piece.length - 1) {
        values.set(piece, value);
        break;
      }
      const entryId = typeof value === "string" ? ctx.db.normalizeId("entries", value) : null;
      const entry = entryId ? await ctx.db.get(entryId) : null;
      data =
        entry && entry.deletedAt === undefined && entry.environmentId === environment._id
          ? ((await describeEntry(ctx, { entry, snapshot, stage: DRAFT, chain, guard }))?.data ??
            null)
          : null;
    }
  }
  return renderSlugTemplate(args.pieces, (chain) => values.get(chain));
}

/** The last slug each templated field's template made, by field id (`entryDocuments.slugOutputs`). */
export type SlugOutputs = Record<string, string>;

/**
 * Fills `data`'s templated slugs in place. `outputs` holds what each template last made for the
 * entry (shared slugs: the "*" draft's; localized ones: the locale draft's); a slug follows its
 * template while it's empty or still equals that. Returns the outputs to store with the save: a
 * slug someone typed loses its entry, so it's never overwritten later.
 */
export async function fillTemplatedSlugs(
  ctx: MutationCtx,
  args: {
    environment: Doc<"environments">;
    /** The writer. */
    userId: string;
    snapshot: SchemaSnapshot;
    model: ModelDef;
    locale: string;
    outputs: { neutral: SlugOutputs; localized: SlugOutputs };
    data: ApiData;
  },
): Promise<{ neutral: SlugOutputs; localized: SlugOutputs }> {
  const { environment, snapshot, model, data } = args;
  const chain = localeChain(environment, args.locale);
  const guard = await actorGuard(ctx, environment, args.userId, snapshot);
  const next = { neutral: { ...args.outputs.neutral }, localized: { ...args.outputs.localized } };
  for (const field of model.fields) {
    const template = field.config?.slugTemplate;
    if (field.type !== "slug" || field.list || template === undefined) continue;
    const pieces = slugTemplatePieces(model, snapshot, template);
    if ("problem" in pieces) continue;
    const outputs = field.localized ? next.localized : next.neutral;
    const current = data[field.apiId];
    if (!isMissingValue(current) && outputs[field.id] !== current) {
      delete outputs[field.id];
      continue;
    }
    const slug = await render(ctx, {
      environment,
      snapshot,
      chain,
      pieces,
      data: guard.strip(model.id, data),
      guard,
    });
    if (slug === null) continue;
    data[field.apiId] = slug;
    outputs[field.id] = slug;
  }
  return next;
}
