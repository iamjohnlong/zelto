import {
  type ApiData,
  contentHash,
  type FieldDef,
  hasText,
  type InlineToken,
  isMissingValue,
  type ModelDef,
  matchesFilter,
  type ParsedTranslationFile,
  type ParsedUnit,
  parseRichText,
  parseTranslationFile,
  richTextToPlainText,
  type SchemaSnapshot,
  type SegmentedValue,
  segmentValue,
  TranslationFileError,
  type TranslationFileUnit,
  type TranslationFormat,
  translateValue,
  writeTranslationFile,
} from "@zelto/core";
import { ConvexError } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { audit } from "./audit";
import { actorGuard, assertFieldsVisible, type ContentGuard } from "./contentRules";
import { describeEntry, type EntryView } from "./entryView";
import { DRAFT, updateDraft } from "./entryWrites";
import { fail } from "./errors";
import { itemsOf, locateInner, withInnerValues } from "./itemPaths";
import { loadSnapshot } from "./snapshot";
import { describeError } from "./transfer";
import { memoryMatches, rememberSegments } from "./translationMemory";
import { hasTranslatableText, isTranslatedText, translationParts } from "./translationParts";
import type { TranslationSelection } from "./translationSchema";

/**
 * Translation files for vendors (L10N-08, docs/TRANSLATION-FILES.md): exporting entries' texts
 * in a source locale as XLIFF or CSV, and importing the translations into a target locale.
 *
 * A unit is one text value: a localized text field (`<fieldId>`), or a text inside a component
 * item (`<fieldId>.<itemId>.<innerFieldId>`): a shared component's localized inner field, or any
 * text of a localized component field (docs/LOCALIZATION.md, "Components"). Rich text keeps its
 * structure: formatting and embeds travel as inline codes. Each unit carries its source's hash,
 * so an import knows when the source changed since the export (`outdated`).
 *
 * Imports write the target locale's own values through `updateDraft`, one save per entry, so
 * validation, freezes, workflow locks and content permissions apply as to any edit; units that
 * can't be written are reported, the others go on.
 */

/** Most entries one export or import reads (one transaction). */
export const MAX_TRANSLATION_ENTRIES = 200;
/** The largest file an import reads. */
export const MAX_TRANSLATION_FILE_CHARACTERS = 4_000_000;
/** Previews show this much of each value. */
const PREVIEW_CHARACTERS = 400;

/** A text value of an entry that translation covers. */
interface UnitRef {
  id: string;
  field: FieldDef;
  /** Inside a component: the item and the inner field. */
  item?: { id: string; inner: FieldDef } | undefined;
  location: string;
  type: string;
  maxLength?: number | undefined;
  value: unknown;
}

/** An entry's units in `data` (the source locale's own values, API data). */
export function unitsOf(
  model: ModelDef,
  snapshot: SchemaSnapshot,
  data: ApiData,
  hidden: Readonly<Record<string, string>>,
): UnitRef[] {
  const units: UnitRef[] = [];
  for (const field of model.fields) {
    if (field.visibility === "hidden" || hidden[field.apiId] === "hidden") continue;
    if (field.type === "component") {
      if (!hasTranslatableText(field, snapshot)) continue;
      for (const part of translationParts(model, snapshot, data, field)) {
        units.push({
          id: `${field.id}.${part.itemId}.${part.fieldId}`,
          field,
          item: { id: part.itemId, inner: part.inner },
          location: part.labels.join(" › "),
          type: part.inner.type,
          maxLength: part.inner.validations?.maxLength,
          value: part.value,
        });
      }
      continue;
    }
    const value = data[field.apiId];
    if (!field.localized || !isTranslatedText(field) || isMissingValue(value)) continue;
    units.push({
      id: field.id,
      field,
      location: field.displayName,
      type: field.type,
      maxLength: field.validations?.maxLength,
      value,
    });
  }
  return units;
}

/** A value's text for people, shortened: rich text as plain text. */
function preview(type: string, value: unknown): string | null {
  if (isMissingValue(value)) return null;
  const parsed = type === "richText" ? parseRichText(value) : null;
  const text = parsed
    ? "document" in parsed
      ? richTextToPlainText(parsed.document)
      : ""
    : typeof value === "string"
      ? value
      : JSON.stringify(value);
  return text.length > PREVIEW_CHARACTERS ? `${text.slice(0, PREVIEW_CHARACTERS)}…` : text;
}

/** The value of a unit in other data of the entry (the target's own, say); undefined if gone. */
function unitValue(
  model: ModelDef,
  snapshot: SchemaSnapshot,
  data: ApiData,
  unit: Pick<UnitRef, "field" | "item">,
): unknown {
  if (!unit.item) return data[unit.field.apiId];
  const at = locateInner(model, snapshot, data, "api", {
    id: unit.item.id,
    fieldId: unit.item.inner.id,
  });
  return at ? at.item.data[at.inner.apiId] : undefined;
}

/** A locale of the environment, or VALIDATION_FAILED. */
function assertLocales(environment: Doc<"environments">, source: string, target: string) {
  for (const code of [source, target]) {
    if (!environment.locales.some((locale) => locale.code === code)) {
      fail("VALIDATION_FAILED", `"${code}" isn't a locale of this environment`);
    }
  }
  if (source === target) fail("VALIDATION_FAILED", "Choose a target locale other than the source");
}

/** The entries a selection names, in order, at most MAX_TRANSLATION_ENTRIES (and whether more). */
async function selectedEntries(
  ctx: QueryCtx | MutationCtx,
  args: {
    environment: Doc<"environments">;
    snapshot: SchemaSnapshot;
    selection: TranslationSelection;
    sourceLocale: string;
    /** Who exports, and what they may read: a view's filters see only that. */
    actorId: string;
    guard: ContentGuard;
  },
): Promise<{ entries: Doc<"entries">[]; truncated: boolean }> {
  const { environment, snapshot, selection, sourceLocale, guard } = args;
  const live = (entry: Doc<"entries"> | null): entry is Doc<"entries"> =>
    entry !== null && entry.environmentId === environment._id && entry.deletedAt === undefined;
  if (selection.kind === "entries") {
    if (selection.entryIds.length > MAX_TRANSLATION_ENTRIES) {
      fail("VALIDATION_FAILED", `Export at most ${MAX_TRANSLATION_ENTRIES} entries at once`);
    }
    const entries = await Promise.all([...new Set(selection.entryIds)].map((id) => ctx.db.get(id)));
    return { entries: entries.filter(live), truncated: false };
  }
  if (selection.kind === "release") {
    const release = await ctx.db.get(selection.releaseId);
    if (!release || release.environmentId !== environment._id)
      fail("NOT_FOUND", "Release not found");
    const items = await ctx.db
      .query("releaseItems")
      .withIndex("by_release", (q) => q.eq("releaseId", release._id))
      .take(MAX_TRANSLATION_ENTRIES + 1);
    const entries = await Promise.all(
      [...new Set(items.map((item) => item.entryId))].map((id) => ctx.db.get(id)),
    );
    const found = entries.filter(live);
    return {
      entries: found.slice(0, MAX_TRANSLATION_ENTRIES),
      truncated: found.length > MAX_TRANSLATION_ENTRIES,
    };
  }
  const model = snapshot.models.find((candidate) => candidate.apiId === selection.modelApiId);
  if (!model || model.kind === "component") fail("NOT_FOUND", `No model "${selection.modelApiId}"`);
  const view = selection.viewId ? await ctx.db.get(selection.viewId) : null;
  if (
    selection.viewId &&
    (!view ||
      view.environmentId !== environment._id ||
      view.modelId !== model.id ||
      (!view.shared && view.ownerId !== args.actorId))
  ) {
    fail("NOT_FOUND", "Saved view not found");
  }
  if (view) {
    assertFieldsVisible(
      guard,
      model,
      view.config.filters.map((filter) => filter.field),
    );
  }
  // A view's filters are checked on each entry's draft in the source locale; reading stops at a
  // bounded number of entries, so a narrow view over a big model may report `truncated`.
  const scan = view ? MAX_TRANSLATION_ENTRIES * 4 : MAX_TRANSLATION_ENTRIES + 1;
  const rows = await ctx.db
    .query("entries")
    .withIndex("by_env_model", (q) =>
      q.eq("environmentId", environment._id).eq("modelId", model.id),
    )
    .order("desc")
    .take(scan);
  const entries: Doc<"entries">[] = [];
  for (const entry of rows.filter(live)) {
    if (view && view.config.filters.length > 0) {
      const row = await ownView(ctx, guard, entry, snapshot, sourceLocale);
      if (!row || !view.config.filters.every((filter) => matchesFilter(model, row, filter)))
        continue;
    }
    entries.push(entry);
  }
  return {
    entries: entries.slice(0, MAX_TRANSLATION_ENTRIES),
    truncated: entries.length > MAX_TRANSLATION_ENTRIES || rows.length === scan,
  };
}

/** Each entry's title (the title field in the source locale), for translators' context. */
function titleOf(model: ModelDef, view: EntryView): string | null {
  const field = model.fields.find((candidate) => candidate.id === model.titleFieldId);
  const value = field ? view.data[field.apiId] : undefined;
  return typeof value === "string" && value ? value : null;
}

/** The own (no fallback) draft view of an entry in a locale, as the caller may read it. */
const ownView = (
  ctx: QueryCtx | MutationCtx,
  guard: ContentGuard,
  entry: Doc<"entries">,
  snapshot: SchemaSnapshot,
  locale: string,
): Promise<EntryView | null> =>
  describeEntry(ctx, { entry, snapshot, stage: DRAFT, chain: [locale], guard });

export interface ExportResult {
  filename: string;
  content: string;
  format: TranslationFormat;
  entries: number;
  units: number;
  segments: number;
  /** Segments filled from the translation memory. */
  prefilled: number;
  /** The selection had more entries than one export takes. */
  truncated: boolean;
}

/**
 * A translation file of the selected entries' texts in `sourceLocale` for `targetLocale`, as
 * `actorId` may read them; `onlyMissing` leaves out texts the target already has, `useMemory`
 * fills targets from exact translation memory matches. Audited.
 */
export async function exportTranslations(
  ctx: MutationCtx,
  args: {
    environment: Doc<"environments">;
    actorId: string;
    selection: TranslationSelection;
    sourceLocale: string;
    targetLocale: string;
    format: TranslationFormat;
    onlyMissing: boolean;
    useMemory: boolean;
  },
): Promise<ExportResult> {
  const { environment, sourceLocale, targetLocale } = args;
  assertLocales(environment, sourceLocale, targetLocale);
  const snapshot = await loadSnapshot(ctx, environment._id);
  const guard = await actorGuard(ctx, environment, args.actorId, snapshot);
  const { entries, truncated } = await selectedEntries(ctx, {
    environment,
    snapshot,
    selection: args.selection,
    sourceLocale,
    actorId: args.actorId,
    guard,
  });
  const memory = { projectId: environment.projectId, sourceLocale, targetLocale };
  const units: TranslationFileUnit[] = [];
  const titles: Record<string, string> = {};
  let prefilled = 0;
  for (const entry of entries) {
    const model = snapshot.models.find((candidate) => candidate.id === entry.modelId);
    const source = model && (await ownView(ctx, guard, entry, snapshot, sourceLocale));
    if (!model || !source) continue;
    const target = args.onlyMissing
      ? await ownView(ctx, guard, entry, snapshot, targetLocale)
      : null;
    const title = titleOf(model, source);
    if (title) titles[entry._id] = title;
    for (const unit of unitsOf(model, snapshot, source.data, guard.fields(model.id))) {
      if (target && !isMissingValue(unitValue(model, snapshot, target.data, unit))) continue;
      const segmented = segmentValue(unit.type, unit.value);
      if (segmented.segments.length === 0) continue;
      const matches = args.useMemory
        ? await memoryMatches(ctx, guard, memory, segmented.segments)
        : new Map<string, InlineToken[]>();
      prefilled += matches.size;
      units.push({
        entryId: entry._id,
        id: unit.id,
        hash: contentHash(unit.value),
        model: model.apiId,
        location: unit.location,
        type: unit.type,
        maxLength: unit.maxLength,
        codes: segmented.codes,
        segments: segmented.segments.map((segment) => ({
          ...segment,
          target: matches.get(segment.id) ?? null,
        })),
      });
    }
  }
  const content = writeTranslationFile(args.format, { sourceLocale, targetLocale, units, titles });
  const extension = args.format === "csv" ? "csv" : "xlf";
  const project = await ctx.db.get(environment.projectId);
  await audit(ctx, {
    projectId: environment.projectId,
    environmentId: environment._id,
    actorId: args.actorId,
    action: "translations.export",
    targetType: "environment",
    targetId: environment._id,
    details: {
      format: args.format,
      sourceLocale,
      targetLocale,
      entries: entries.length,
      units: units.length,
    },
  });
  return {
    filename: `${project?.slug ?? "zelto"}-${environment.apiId}-${sourceLocale}-${targetLocale}.${extension}`,
    content,
    format: args.format,
    entries: new Set(units.map((unit) => unit.entryId)).size,
    units: units.length,
    segments: units.reduce((sum, unit) => sum + unit.segments.length, 0),
    prefilled,
    truncated,
  };
}

/** What importing one unit does, or why it doesn't. */
export type UnitStatus =
  /** Writes a new value. */
  | "ready"
  /** The target already has this value. */
  | "unchanged"
  /** The source changed since the export: written only when asked to. */
  | "outdated"
  /** The file has no translation for it. */
  | "untranslated"
  /** The translation can't be used (codes, segments). */
  | "invalid"
  /** The entry, field or block is gone, or the caller can't read it. */
  | "missing";

export interface UnitReport {
  entryId: string;
  entryTitle: string | null;
  modelApiId: string | null;
  unitId: string;
  location: string;
  status: UnitStatus;
  problem: string | null;
  source: string | null;
  before: string | null;
  after: string | null;
  /** After `applyTranslations`: whether it was written, or why not. */
  written?: boolean;
}

/** A unit of the file, resolved against the entry as it is now. */
interface Resolved {
  report: UnitReport;
  ref?: UnitRef;
  segmented?: SegmentedValue;
  targets?: Map<string, InlineToken[]>;
  value?: unknown;
}

/** One entry's units of the file, resolved. */
interface EntryPlan {
  entry: Doc<"entries"> | null;
  model: ModelDef | null;
  source: EntryView | null;
  target: EntryView | null;
  /** The source's units now. */
  current: UnitRef[];
  units: Resolved[];
}

/** Reads a translation file, or VALIDATION_FAILED with why. */
export function readTranslationFile(content: string): ParsedTranslationFile {
  if (content.length > MAX_TRANSLATION_FILE_CHARACTERS) {
    fail("VALIDATION_FAILED", "The file is too big: split the export into smaller ones");
  }
  try {
    return parseTranslationFile(content);
  } catch (error) {
    if (error instanceof TranslationFileError) fail("VALIDATION_FAILED", error.message);
    throw error;
  }
}

/** Resolves the file's units against the environment's entries, grouped by entry. */
async function planImport(
  ctx: QueryCtx | MutationCtx,
  environment: Doc<"environments">,
  actorId: string,
  file: ParsedTranslationFile,
): Promise<{ snapshot: SchemaSnapshot; plans: EntryPlan[] }> {
  assertLocales(environment, file.sourceLocale, file.targetLocale);
  const snapshot = await loadSnapshot(ctx, environment._id);
  const guard = await actorGuard(ctx, environment, actorId, snapshot);
  const byEntry = new Map<string, ParsedUnit[]>();
  for (const unit of file.units)
    byEntry.set(unit.entryId, [...(byEntry.get(unit.entryId) ?? []), unit]);
  if (byEntry.size > MAX_TRANSLATION_ENTRIES) {
    fail("VALIDATION_FAILED", `Import at most ${MAX_TRANSLATION_ENTRIES} entries at once`);
  }
  const plans: EntryPlan[] = [];
  for (const [entryKey, parsed] of byEntry) {
    const entryId = ctx.db.normalizeId("entries", entryKey);
    const entry = entryId ? await ctx.db.get(entryId) : null;
    const usable =
      entry && entry.environmentId === environment._id && entry.deletedAt === undefined;
    const model = usable
      ? (snapshot.models.find((candidate) => candidate.id === entry.modelId) ?? null)
      : null;
    const source =
      usable && model ? await ownView(ctx, guard, entry, snapshot, file.sourceLocale) : null;
    const target =
      usable && model ? await ownView(ctx, guard, entry, snapshot, file.targetLocale) : null;
    const title = model && source ? titleOf(model, source) : null;
    const current =
      model && source ? unitsOf(model, snapshot, source.data, guard.fields(model.id)) : [];
    const base = { entryId: entryKey, entryTitle: title, modelApiId: model?.apiId ?? null };
    const units = parsed.map((unit): Resolved => {
      const report = (
        status: UnitStatus,
        problem: string | null,
        extra: Partial<UnitReport> = {},
      ): UnitReport => ({
        ...base,
        unitId: unit.id,
        location: extra.location ?? unit.id,
        status,
        problem,
        source: null,
        before: null,
        after: null,
        ...extra,
      });
      if (!model || !source || !target) {
        return { report: report("missing", "The entry is gone, or you can't read it here") };
      }
      const ref = current.find((candidate) => candidate.id === unit.id);
      if (!ref) {
        return {
          report: report(
            "missing",
            "This text no longer exists in the source (a field or block was removed, or it's empty)",
          ),
        };
      }
      const known = { location: ref.location, source: preview(ref.type, ref.value) };
      const before = unitValue(model, snapshot, target.data, ref);
      const shown = { ...known, before: preview(ref.type, before) };
      if (!unit.segments.some((segment) => hasText(segment.target))) {
        return { report: report("untranslated", null, shown) };
      }
      const segmented = segmentValue(ref.type, ref.value);
      const targets = new Map(
        unit.segments.flatMap((segment) => (segment.target ? [[segment.id, segment.target]] : [])),
      );
      const outdated = unit.hash !== contentHash(ref.value);
      // An outdated unit's segments may not match the source's any more: it's read as far as it
      // still fits.
      const result = translateValue(ref.type, ref.value, segmented, targets);
      if (!result.ok) {
        return {
          report: report(
            outdated ? "outdated" : "invalid",
            outdated
              ? `The source changed since the export, and ${lower(result.problem)}`
              : result.problem,
            shown,
          ),
        };
      }
      const after = { ...shown, after: preview(ref.type, result.value) };
      if (outdated) {
        return {
          report: report("outdated", "The source changed since the export", after),
          ref,
          segmented,
          targets,
          value: result.value,
        };
      }
      const status: UnitStatus =
        contentHash(before ?? null) === contentHash(result.value) ? "unchanged" : "ready";
      return { report: report(status, null, after), ref, segmented, targets, value: result.value };
    });
    plans.push({ entry: usable ? entry : null, model, source, target, current, units });
  }
  return { snapshot, plans };
}

const lower = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

export interface ImportPreview {
  sourceLocale: string;
  targetLocale: string;
  format: TranslationFormat;
  units: UnitReport[];
  counts: Record<UnitStatus, number>;
}

const countsOf = (units: readonly UnitReport[]): Record<UnitStatus, number> => {
  const counts: Record<UnitStatus, number> = {
    ready: 0,
    unchanged: 0,
    outdated: 0,
    untranslated: 0,
    invalid: 0,
    missing: 0,
  };
  for (const unit of units) counts[unit.status] += 1;
  return counts;
};

/** What importing the file would do, unit by unit; nothing is written. */
export async function previewTranslations(
  ctx: QueryCtx | MutationCtx,
  args: { environment: Doc<"environments">; actorId: string; content: string },
): Promise<ImportPreview> {
  const file = readTranslationFile(args.content);
  const { plans } = await planImport(ctx, args.environment, args.actorId, file);
  const units = plans.flatMap((plan) => plan.units.map((unit) => unit.report));
  return {
    sourceLocale: file.sourceLocale,
    targetLocale: file.targetLocale,
    format: file.format,
    units,
    counts: countsOf(units),
  };
}

export interface ImportResult extends ImportPreview {
  written: number;
  entries: number;
  remembered: number;
}

/**
 * Imports the file's translations into the target locale's drafts, one save per entry: `ready`
 * units, and `outdated` ones too with `applyOutdated` (they aren't remembered). `unitIds`
 * (`entryId/unitId`) limits it to the units chosen in a preview. Translations written from
 * up-to-date units go into the translation memory. Audited.
 */
export async function applyTranslations(
  ctx: MutationCtx,
  args: {
    environment: Doc<"environments">;
    actorId: string;
    content: string;
    applyOutdated: boolean;
    unitIds?: string[] | undefined;
  },
): Promise<ImportResult> {
  const { environment, actorId } = args;
  const file = readTranslationFile(args.content);
  const { snapshot, plans } = await planImport(ctx, environment, actorId, file);
  const chosen = args.unitIds && new Set(args.unitIds);
  let written = 0;
  let entries = 0;
  let remembered = 0;
  for (const plan of plans) {
    const { entry, model, source, target } = plan;
    const writing = plan.units.filter(
      (unit) =>
        unit.ref &&
        (unit.report.status === "ready" ||
          (unit.report.status === "outdated" && args.applyOutdated)) &&
        (!chosen || chosen.has(`${unit.report.entryId}/${unit.report.unitId}`)),
    );
    if (!entry || !model || !source || !target || writing.length === 0) continue;
    const data = buildTargetData(model, snapshot, {
      source: source.data,
      target: target.data,
      current: plan.current,
      units: writing,
    });
    if ("problem" in data) {
      for (const unit of writing) {
        unit.report.written = false;
        unit.report.problem = data.problem;
      }
      continue;
    }
    try {
      await updateDraft(ctx, {
        entry,
        environment,
        userId: actorId,
        locale: file.targetLocale,
        data: data.values,
      });
    } catch (error) {
      if (!(error instanceof ConvexError)) throw error;
      for (const unit of writing) {
        unit.report.written = false;
        unit.report.problem = describeError(error);
      }
      continue;
    }
    entries += 1;
    for (const unit of writing) {
      unit.report.written = true;
      written += 1;
      if (unit.report.status !== "ready" || !unit.segmented || !unit.targets) continue;
      remembered += await rememberSegments(
        ctx,
        {
          projectId: environment.projectId,
          sourceLocale: file.sourceLocale,
          targetLocale: file.targetLocale,
          userId: actorId,
          origin: "import",
        },
        unit.segmented.segments.flatMap((segment) => {
          const translated = unit.targets?.get(segment.id);
          if (!translated || !unit.ref) return [];
          const from = { modelId: model.id, fieldId: unit.ref.field.id, entryId: entry._id };
          return [{ source: segment.source, target: translated, from }];
        }),
      );
    }
  }
  const units = plans.flatMap((plan) => plan.units.map((unit) => unit.report));
  await audit(ctx, {
    projectId: environment.projectId,
    environmentId: environment._id,
    actorId,
    action: "translations.import",
    targetType: "environment",
    targetId: environment._id,
    details: {
      format: file.format,
      sourceLocale: file.sourceLocale,
      targetLocale: file.targetLocale,
      entries,
      written,
    },
  });
  return {
    sourceLocale: file.sourceLocale,
    targetLocale: file.targetLocale,
    format: file.format,
    units,
    counts: countsOf(units),
    written,
    entries,
    remembered,
  };
}

/**
 * The values to save in the target locale for the units: a field's translated value, or a
 * component field's value with the translated inner values put in by item id. A shared
 * component field takes the target's own view of it (the shared items with its own values); a
 * localized one takes the target's own items, or, when it has none yet, the source's items with
 * every text translated.
 */
function buildTargetData(
  model: ModelDef,
  snapshot: SchemaSnapshot,
  args: {
    source: ApiData;
    target: ApiData;
    current: readonly UnitRef[];
    units: readonly Resolved[];
  },
): { values: Record<string, unknown> } | { problem: string } {
  const values: Record<string, unknown> = {};
  const inner = new Map<FieldDef, Map<string, Record<string, unknown>>>();
  const translated = new Set<string>();
  for (const unit of args.units) {
    const ref = unit.ref;
    if (!ref) continue;
    translated.add(ref.id);
    if (!ref.item) {
      values[ref.field.apiId] = unit.value;
      continue;
    }
    const changes = inner.get(ref.field) ?? new Map<string, Record<string, unknown>>();
    changes.set(ref.item.id, { ...changes.get(ref.item.id), [ref.item.inner.id]: unit.value });
    inner.set(ref.field, changes);
  }
  for (const [field, changes] of inner) {
    const own = args.target[field.apiId];
    const ownItems = itemsOf(
      { ...model, fields: [field] },
      snapshot,
      { [field.apiId]: own },
      "api",
    );
    const hasItems = [...changes.keys()].every((id) => ownItems.some((item) => item.id === id));
    if (!field.localized || (!isMissingValue(own) && hasItems)) {
      values[field.apiId] = withInnerValues(snapshot, "api", field, own, changes);
      continue;
    }
    if (!isMissingValue(own)) {
      return {
        problem: `${field.displayName} in this locale has other blocks than the source now: export it again`,
      };
    }
    const all = args.current.filter((unit) => unit.field.id === field.id);
    if (!all.every((unit) => translated.has(unit.id))) {
      return {
        problem: `${field.displayName} has no blocks of its own in this locale yet: import every text of it at once`,
      };
    }
    values[field.apiId] = withInnerValues(
      snapshot,
      "api",
      field,
      args.source[field.apiId],
      changes,
    );
  }
  return { values };
}
