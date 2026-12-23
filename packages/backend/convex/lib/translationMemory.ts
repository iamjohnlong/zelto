import {
  contentHash,
  fromMemoryForm,
  hasText,
  type InlineToken,
  memoryForm,
  segmentValue,
  toPlaceholders,
} from "@zelto/core";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import type { ContentGuard } from "./contentRules";

/**
 * The project's translation memory (L10N-08, docs/TRANSLATION-FILES.md): approved pairs of
 * segments, keyed by the source's memory form (core `memoryForm`: text with its inline codes
 * numbered in order), per source and target locale. Imports and accepted translations add to it;
 * exports and translate-from-locale pre-fill exact matches from it.
 */

/** Longer segments aren't remembered: they rarely repeat, and rows stay small. */
const MAX_SEGMENT_CHARACTERS = 4000;

export interface MemoryLocales {
  projectId: Id<"projects">;
  sourceLocale: string;
  targetLocale: string;
}

/**
 * Whether the caller behind `guard` may see a memory row: every row without content rules or
 * field access limits; with them, only rows whose model and top-level field they may read here,
 * in both locales. Rows that don't say where they came from (remembered before that was
 * recorded) stay hidden from restricted roles.
 */
export function seesMemory(
  guard: ContentGuard,
  row: Pick<Doc<"translationMemory">, "modelId" | "fieldId" | "sourceLocale" | "targetLocale">,
): boolean {
  if (!guard.restricted) return true;
  const model = guard.snapshot?.models.find((candidate) => candidate.id === row.modelId);
  const field = model?.fields.find((candidate) => candidate.id === row.fieldId);
  return (
    !!model &&
    !!field &&
    guard.fields(model.id)[field.apiId] !== "hidden" &&
    guard.allows("read", { modelId: model.id, locale: row.sourceLocale }) &&
    guard.allows("read", { modelId: model.id, locale: row.targetLocale })
  );
}

/**
 * The remembered translation of each segment that has one the caller behind `guard` may see, as
 * tokens with its own code ids.
 */
export async function memoryMatches(
  ctx: QueryCtx | MutationCtx,
  guard: ContentGuard,
  locales: MemoryLocales,
  segments: readonly { id: string; source: readonly InlineToken[] }[],
): Promise<Map<string, InlineToken[]>> {
  const found = new Map<string, InlineToken[]>();
  const looked = new Map<string, string | null>();
  for (const segment of segments) {
    const form = memoryForm(segment.source);
    const key = contentHash(form.text);
    if (!looked.has(key)) {
      const row = await ctx.db
        .query("translationMemory")
        .withIndex("by_key", (q) =>
          q
            .eq("projectId", locales.projectId)
            .eq("sourceLocale", locales.sourceLocale)
            .eq("targetLocale", locales.targetLocale)
            .eq("sourceKey", key),
        )
        .unique();
      // Exact matches only: a key collision with other text doesn't count.
      const known = row?.source === form.text && seesMemory(guard, row);
      looked.set(key, known ? row.target : null);
    }
    const target = looked.get(key);
    const tokens = target ? fromMemoryForm(target, form.ids) : null;
    if (tokens && hasText(tokens)) found.set(segment.id, tokens);
  }
  return found;
}

/** Where a remembered pair came from (a top-level field of a model, and the entry when known). */
export interface MemorySource {
  modelId: string;
  fieldId: string;
  entryId?: Id<"entries"> | undefined;
}

/**
 * Adds or updates pairs of segments (source tokens → target tokens). Returns how many. A pair
 * without `from` is visible only to roles without content limits (convex/translations.ts).
 */
export async function rememberSegments(
  ctx: MutationCtx,
  locales: MemoryLocales & { userId: string; origin: "import" | "approved" },
  pairs: readonly {
    source: readonly InlineToken[];
    target: readonly InlineToken[];
    from?: MemorySource | undefined;
  }[],
): Promise<number> {
  let count = 0;
  const now = Date.now();
  for (const pair of pairs) {
    if (!hasText(pair.source) || !hasText(pair.target)) continue;
    const source = memoryForm(pair.source);
    // The target's codes numbered as the source's are: a code the source lacks isn't kept.
    const local = new Map(source.ids.map((id, index) => [id, String(index + 1)]));
    const renumbered: InlineToken[] = [];
    let foreign = false;
    for (const token of pair.target) {
      if ("text" in token) {
        renumbered.push(token);
        continue;
      }
      const id = "open" in token ? token.open : "close" in token ? token.close : token.ph;
      const mapped = local.get(id);
      if (mapped === undefined) foreign = true;
      else {
        renumbered.push(
          "open" in token
            ? { open: mapped }
            : "close" in token
              ? { close: mapped }
              : { ph: mapped },
        );
      }
    }
    // The source's numbering, not the target's order: formatting may move in a translation.
    const targetText = toPlaceholders(renumbered);
    if (foreign || source.text === targetText) continue;
    if (Math.max(source.text.length, targetText.length) > MAX_SEGMENT_CHARACTERS) continue;
    const sourceKey = contentHash(source.text);
    const row = await ctx.db
      .query("translationMemory")
      .withIndex("by_key", (q) =>
        q
          .eq("projectId", locales.projectId)
          .eq("sourceLocale", locales.sourceLocale)
          .eq("targetLocale", locales.targetLocale)
          .eq("sourceKey", sourceKey),
      )
      .unique();
    const values = {
      source: source.text,
      target: targetText,
      origin: locales.origin,
      updatedBy: locales.userId,
      updatedAt: now,
      // Replaced (or cleared) with each translation: the row says where its latest came from.
      modelId: pair.from?.modelId,
      fieldId: pair.from?.fieldId,
      entryId: pair.from?.entryId,
    };
    if (row) await ctx.db.patch(row._id, values);
    else {
      await ctx.db.insert("translationMemory", {
        projectId: locales.projectId,
        sourceLocale: locales.sourceLocale,
        targetLocale: locales.targetLocale,
        sourceKey,
        ...values,
      });
    }
    count += 1;
  }
  return count;
}

/**
 * The segment pairs of a text value and its translation, when both split into the same
 * segments (rich text with the same blocks): what an accepted translation teaches the memory.
 */
export function segmentPairs(
  type: string,
  source: unknown,
  target: unknown,
): { source: InlineToken[]; target: InlineToken[] }[] {
  const from = segmentValue(type, source);
  const to = segmentValue(type, target);
  if (from.segments.length !== to.segments.length) return [];
  return from.segments.flatMap((segment, index) => {
    const other = to.segments[index];
    if (!other || other.id !== segment.id) return [];
    // Codes are matched by kind and order: the target's own numbering maps onto the source's.
    const sourceCodes = from.codes;
    const targetIds = to.codes.map((code) => code.id);
    const mapped = new Map<string, string>();
    for (const [position, id] of targetIds.entries()) {
      const counterpart = sourceCodes[position];
      const code = to.codes[position];
      if (counterpart && code && counterpart.label === code.label) mapped.set(id, counterpart.id);
    }
    const target: InlineToken[] = [];
    for (const token of other.source) {
      if ("text" in token) target.push(token);
      else {
        const id = "open" in token ? token.open : "close" in token ? token.close : token.ph;
        const own = mapped.get(id);
        if (own === undefined) return [];
        target.push(
          "open" in token ? { open: own } : "close" in token ? { close: own } : { ph: own },
        );
      }
    }
    return [{ source: segment.source, target }];
  });
}
