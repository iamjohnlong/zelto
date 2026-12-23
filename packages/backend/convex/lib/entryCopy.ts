import {
  type ApiData,
  type FieldDef,
  isComponentValue,
  isMissingValue,
  isSharedComponentField,
  type ModelDef,
  mergeLocalized,
  type SchemaSnapshot,
  type StoredData,
  slugify,
  toApi,
  validateEntryData,
} from "@zelto/core";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { audit } from "./audit";
import { actorGuard, writableData } from "./contentRules";
import { mergeLocales, NEUTRAL_LOCALE } from "./entryStore";
import { localeChain } from "./entryView";
import { createEntry, DRAFT, type EntryAction, modelById, updateDraft } from "./entryWrites";
import { fail } from "./errors";
import { loadSnapshot } from "./snapshot";
import { assertNotTrashed } from "./trash";

/**
 * Duplicating an entry, copying it to another environment or project, and starting one from a
 * template. All of them create the new entry with `createEntry`/`updateDraft`, so it's
 * validated, audited and announced like any other; they only decide what data it starts with.
 */

/**
 * An entry's DRAFT as `userId` may copy it: the neutral document's data and each locale they may
 * read, failing as if the entry didn't exist when that's none. Copy data only through `visible`,
 * which leaves out the fields hidden from them. `notes` says what their role leaves out.
 */
async function loadDraft(
  ctx: MutationCtx,
  args: EntryAction & { model: ModelDef; snapshot: SchemaSnapshot },
) {
  const { entry, environment, model, snapshot } = args;
  const docs = await ctx.db
    .query("entryDocuments")
    .withIndex("by_entry_stage_locale", (q) => q.eq("entryId", entry._id).eq("stage", DRAFT))
    .collect();
  const neutral = docs.find((doc) => doc.locale === NEUTRAL_LOCALE);
  if (!neutral) fail("NOT_FOUND", "The entry has no draft");
  const localeDocs = docs.filter((doc) => doc.locale !== NEUTRAL_LOCALE);
  // Content permissions: judged like a read, with the locale's fallbacks (lib/contentRules.ts).
  const guard = await actorGuard(ctx, environment, args.userId, snapshot);
  const locales = guard.limitsRead
    ? localeDocs.filter(({ locale }) => {
        const chain = localeChain(environment, locale);
        const data = toApi(model, snapshot, mergeLocales(model, snapshot, docs, chain));
        return guard.allows("read", { modelId: model.id, locale, stage: DRAFT, data });
      })
    : localeDocs;
  if (guard.limitsRead && locales.length === 0) fail("NOT_FOUND", "Entry not found");
  const notes: string[] = [];
  if (locales.length < localeDocs.length) {
    notes.push("Left out the locales your role can't read");
  }
  if (Object.values(guard.fields(model.id)).includes("hidden")) {
    notes.push("Left out the fields hidden from your role");
  }
  return {
    neutral: neutral.data,
    locales,
    visible: (data: ApiData) => guard.strip(model.id, data),
    notes,
  };
}

/** Whether some entry of the model already holds `value` for `field`, in any stage. */
async function isTaken(
  ctx: MutationCtx,
  environment: Doc<"environments">,
  model: ModelDef,
  field: FieldDef,
  locale: string,
  value: string,
): Promise<boolean> {
  for (const stage of environment.stages) {
    const row = await ctx.db
      .query("fieldIndex")
      .withIndex("by_value", (q) =>
        q
          .eq("environmentId", environment._id)
          .eq("modelId", model.id)
          .eq("stage", stage.apiId)
          .eq("locale", field.localized ? locale : NEUTRAL_LOCALE)
          .eq("fieldId", field.id)
          .eq("value", value),
      )
      .first();
    if (row) return true;
  }
  return false;
}

/** `make(1)`, or `make(2)`, `make(3)`… while another entry holds it. */
async function freeValue(
  ctx: MutationCtx,
  scope: { environment: Doc<"environments">; model: ModelDef; field: FieldDef; locale: string },
  make: (attempt: number) => string,
): Promise<string> {
  for (let attempt = 1; attempt < 50; attempt++) {
    const candidate = make(attempt);
    if (
      !(await isTaken(ctx, scope.environment, scope.model, scope.field, scope.locale, candidate))
    ) {
      return candidate;
    }
  }
  return make(Date.now());
}

/**
 * A duplicate's values: the title gets " (copy)", slugs are made again from it (or get
 * "-copy"), other unique text gets " (copy)" and other unique values are cleared; each made
 * unique against every stage.
 */
async function forDuplicate(
  ctx: MutationCtx,
  scope: { environment: Doc<"environments">; model: ModelDef; locale: string },
  data: ApiData,
): Promise<ApiData> {
  const { model } = scope;
  const result: ApiData = { ...data };
  const titleField = model.fields.find((field) => field.id === model.titleFieldId);
  const title = titleField ? result[titleField.apiId] : undefined;
  if (titleField && typeof title === "string" && title !== "") {
    result[titleField.apiId] = `${title} (copy)`;
  }
  for (const field of model.fields) {
    const value = result[field.apiId];
    if (!(field.apiId in result) || value === null || field.list) continue;
    const fieldScope = { ...scope, field };
    if (field.type === "slug") {
      const source = model.fields.find((f) => f.id === field.config?.slugSourceFieldId);
      const sourceValue = source ? result[source.apiId] : undefined;
      const base =
        typeof sourceValue === "string" && slugify(sourceValue)
          ? slugify(sourceValue)
          : typeof value === "string" && value
            ? `${value}-copy`
            : "";
      if (!base) continue;
      result[field.apiId] = await freeValue(ctx, fieldScope, (n) =>
        n === 1 ? base : `${base}-${n}`,
      );
    } else if (field.unique && field.type === "string" && typeof value === "string") {
      result[field.apiId] =
        field.id === titleField?.id
          ? await freeValue(ctx, fieldScope, (n) =>
              n === 1 ? value : `${value.replace(/ \(copy\)$/, "")} (copy ${n})`,
            )
          : await freeValue(ctx, fieldScope, (n) =>
              n === 1 ? `${value} (copy)` : `${value} (copy ${n})`,
            );
    } else if (field.unique) {
      result[field.apiId] = null;
    }
  }
  return result;
}

/**
 * Duplicates an entry's draft (every locale the user may read, without the fields hidden from
 * them) as a new draft entry; returns the new id.
 */
export async function duplicateEntry(ctx: MutationCtx, args: EntryAction): Promise<Id<"entries">> {
  const { entry, environment, userId } = args;
  assertNotTrashed(entry);
  const snapshot = await loadSnapshot(ctx, environment._id);
  const model = modelById(snapshot, entry.modelId);
  const draft = await loadDraft(ctx, { ...args, model, snapshot });
  if (model.kind === "singleton") {
    fail("SINGLETON_EXISTS", `"${model.apiId}" is a singleton; it has one entry`);
  }
  const configured = draft.locales.filter((doc) =>
    environment.locales.some((locale) => locale.code === doc.locale),
  );
  const primary =
    configured.find((doc) => doc.locale === environment.defaultLocale) ?? configured[0];
  const primaryLocale = primary?.locale ?? environment.defaultLocale;
  const scope = { environment, model };
  // Content permissions: hidden and read-only fields start at their initial values.
  const writable = (data: ApiData) => writableData(ctx, { environment, userId, model, data });
  // Every locale's values are worked out before anything is written.
  const others = await Promise.all(
    configured
      .filter((doc) => doc !== primary)
      .map(async (doc) => ({
        locale: doc.locale,
        data: await writable(
          await forDuplicate(
            ctx,
            { ...scope, locale: doc.locale },
            draft.visible(
              toApi(model, snapshot, localeValues(model, snapshot, draft.neutral, doc)),
            ),
          ),
        ),
      })),
  );
  const newId = await createEntry(ctx, {
    environment,
    userId,
    modelApiId: model.apiId,
    locale: primaryLocale,
    data: await writable(
      await forDuplicate(
        ctx,
        { ...scope, locale: primaryLocale },
        draft.visible(
          toApi(
            model,
            snapshot,
            mergeLocalized(model, snapshot, draft.neutral, primary ? [primary] : []),
          ),
        ),
      ),
    ),
  });
  await addLocales(ctx, { environment, userId, entryId: newId, locales: others });
  await audit(ctx, {
    projectId: entry.projectId,
    environmentId: entry.environmentId,
    actorId: userId,
    action: "entry.duplicate",
    targetType: "entry",
    targetId: newId,
    details: { from: entry._id },
  });
  return newId;
}

/** Writes each locale's values into a new entry's draft. */
async function addLocales(
  ctx: MutationCtx,
  args: {
    environment: Doc<"environments">;
    userId: string;
    entryId: Id<"entries">;
    locales: { locale: string; data: ApiData }[];
  },
) {
  for (const { locale, data } of args.locales) {
    const entry = await ctx.db.get(args.entryId);
    if (!entry) return;
    await updateDraft(ctx, {
      entry,
      environment: args.environment,
      userId: args.userId,
      locale,
      data,
    });
  }
}

/**
 * Maps API data of one model onto another environment's model by field apiId (component data
 * likewise, by component apiId). What doesn't fit is dropped and noted: fields the target
 * doesn't have or types differently, enum values it lacks, references to entries it doesn't
 * have, and assets missing from its library (matched by file hash when the environment
 * differs). Finally, fields the target's validation rejects are dropped too.
 */
export async function mapEntryData(
  ctx: MutationCtx,
  args: {
    /** `environmentId` null: data of unknown origin (a template), checked like another's. */
    source: { snapshot: SchemaSnapshot; environmentId: Id<"environments"> | null; model: ModelDef };
    target: { snapshot: SchemaSnapshot; environment: Doc<"environments">; model: ModelDef };
    data: ApiData;
    notes: Set<string>;
  },
): Promise<ApiData> {
  const { source, target, notes } = args;
  const sameEnvironment = source.environmentId === target.environment._id;

  const liveTarget = async (id: unknown, field: FieldDef): Promise<boolean> => {
    const entryId = typeof id === "string" ? ctx.db.normalizeId("entries", id) : null;
    const entry = entryId ? await ctx.db.get(entryId) : null;
    return (
      entry !== null &&
      entry.deletedAt === undefined &&
      entry.environmentId === target.environment._id &&
      (field.config?.allowedModelIds ?? []).includes(entry.modelId)
    );
  };
  const assetIn = async (id: unknown): Promise<string | null> => {
    const assetId = typeof id === "string" ? ctx.db.normalizeId("assets", id) : null;
    const asset = assetId ? await ctx.db.get(assetId) : null;
    if (!asset) return null;
    if (asset.environmentId === target.environment._id) return asset._id;
    const match = await ctx.db
      .query("assets")
      .withIndex("by_env_sha", (q) =>
        q.eq("environmentId", target.environment._id).eq("sha256", asset.sha256),
      )
      .first();
    return match?._id ?? null;
  };
  /** A rich text node without the embeds of entries the target doesn't have. */
  const stripEmbeds = async (node: unknown, field: FieldDef, path: string): Promise<unknown> => {
    if (typeof node !== "object" || node === null || Array.isArray(node)) return node;
    const record: Record<string, unknown> = { ...node };
    if (!Array.isArray(record.content)) return record;
    const content: unknown[] = [];
    for (const child of record.content) {
      if (
        typeof child === "object" &&
        child !== null &&
        "type" in child &&
        child.type === "embed" &&
        "attrs" in child &&
        typeof child.attrs === "object" &&
        child.attrs !== null &&
        "entryId" in child.attrs &&
        !(await liveTarget(child.attrs.entryId, field))
      ) {
        notes.add(`${path}: dropped embedded entries that aren't in the target`);
        continue;
      }
      content.push(await stripEmbeds(child, field, path));
    }
    record.content = content;
    return record;
  };

  const mapItem = async (
    sourceField: FieldDef,
    targetField: FieldDef,
    item: unknown,
    path: string,
  ): Promise<unknown> => {
    switch (targetField.type) {
      case "enum": {
        const enumeration = target.snapshot.enumerations.find(
          (e) => e.id === targetField.config?.enumerationId,
        );
        if (enumeration?.values.some((value) => value.apiId === item)) return item;
        notes.add(`${path}: the value "${String(item)}" doesn't exist in the target`);
        return undefined;
      }
      case "reference":
        if (sameEnvironment || (await liveTarget(item, targetField))) return item;
        notes.add(`${path}: dropped references to entries that aren't in the target`);
        return undefined;
      case "asset": {
        if (sameEnvironment) return item;
        const assetId = await assetIn(item);
        if (!assetId) notes.add(`${path}: dropped assets that aren't in the target's library`);
        return assetId ?? undefined;
      }
      case "richText":
        return sameEnvironment ? item : await stripEmbeds(item, targetField, path);
      case "component": {
        if (!isComponentValue(item)) return undefined;
        const sourceComponent = source.snapshot.models.find(
          (model) => model.kind === "component" && model.apiId === item.component,
        );
        const targetComponent = target.snapshot.models.find(
          (model) => model.kind === "component" && model.apiId === item.component,
        );
        if (
          !sourceComponent ||
          !targetComponent ||
          !(targetField.config?.allowedComponentIds ?? []).includes(targetComponent.id)
        ) {
          notes.add(`${path}: the target doesn't take "${item.component}" components here`);
          return undefined;
        }
        // The id stays, so the copy's locales line up item by item (docs/LOCALIZATION.md).
        return {
          ...(item.id === undefined ? {} : { id: item.id }),
          component: item.component,
          data: await mapFields(sourceComponent, targetComponent, item.data, `${path}.`),
        };
      }
      default:
        return sourceField.type === targetField.type ? item : undefined;
    }
  };

  const mapFields = async (
    sourceModel: ModelDef,
    targetModel: ModelDef,
    data: ApiData,
    prefix: string,
  ): Promise<ApiData> => {
    const mapped: ApiData = {};
    for (const [apiId, value] of Object.entries(data)) {
      // Empty values have nothing to copy, so they're never reported as left out.
      if (isMissingValue(value)) continue;
      const path = `${prefix}${apiId}`;
      const sourceField = sourceModel.fields.find((field) => field.apiId === apiId);
      const targetField = targetModel.fields.find((field) => field.apiId === apiId);
      if (!sourceField || !targetField) {
        notes.add(`${path}: the target has no such field`);
        continue;
      }
      if (targetField.type !== sourceField.type || targetField.list !== sourceField.list) {
        notes.add(`${path}: the target's field has another type`);
        continue;
      }
      if (targetField.list && Array.isArray(value)) {
        const items: unknown[] = [];
        for (const item of value) {
          const next = await mapItem(sourceField, targetField, item, path);
          if (next !== undefined) items.push(next);
        }
        mapped[apiId] = items;
      } else {
        mapped[apiId] = (await mapItem(sourceField, targetField, value, path)) ?? null;
      }
    }
    return mapped;
  };

  const mapped = await mapFields(source.model, target.model, args.data, "");
  const result = validateEntryData(target.model, target.snapshot, mapped, { mode: "draft" });
  if (!result.ok) {
    for (const error of result.errors) {
      const apiId = error.path.split(/[.[]/)[0] ?? error.path;
      if (!(apiId in mapped)) continue;
      delete mapped[apiId];
      notes.add(`${apiId}: dropped, ${error.message}`);
    }
  }
  return mapped;
}

/**
 * Copies an entry's draft into another environment (of this or another project) as a new draft
 * entry of the model with the same apiId. Locales the target doesn't have are left out; when it
 * has none of them, the default locale's content goes into the target's default locale. What the
 * user can't read here (locales, hidden fields) is left out too. Returns the new entry and notes
 * on what couldn't be copied.
 */
export async function copyEntryTo(
  ctx: MutationCtx,
  args: EntryAction & { target: Doc<"environments"> },
): Promise<{ entryId: Id<"entries">; notes: string[] }> {
  const { entry, environment, target, userId } = args;
  assertNotTrashed(entry);
  if (target._id === environment._id) {
    fail("VALIDATION_FAILED", "Use Duplicate to copy an entry within its environment");
  }
  const sourceSnapshot = await loadSnapshot(ctx, environment._id);
  const sourceModel = modelById(sourceSnapshot, entry.modelId);
  const draft = await loadDraft(ctx, { ...args, model: sourceModel, snapshot: sourceSnapshot });
  const targetSnapshot = await loadSnapshot(ctx, target._id);
  const targetModel = targetSnapshot.models.find(
    (model) => model.apiId === sourceModel.apiId && model.kind !== "component",
  );
  if (!targetModel) {
    fail("NOT_FOUND", `The target has no "${sourceModel.apiId}" model to copy into`);
  }
  const notes = new Set(draft.notes);
  const inTarget = (code: string) => target.locales.some((locale) => locale.code === code);
  const copied = draft.locales.filter((doc) => inTarget(doc.locale));
  for (const doc of draft.locales) {
    if (!inTarget(doc.locale)) notes.add(`The target has no "${doc.locale}" locale`);
  }
  const sourcePrimary =
    draft.locales.find((doc) => doc.locale === environment.defaultLocale) ?? draft.locales[0];
  const primary =
    copied.find((doc) => doc.locale === target.defaultLocale) ?? copied[0] ?? sourcePrimary;
  const primaryLocale = primary && inTarget(primary.locale) ? primary.locale : target.defaultLocale;
  if (primary && primaryLocale !== primary.locale) {
    notes.add(`Copied the "${primary.locale}" content as "${primaryLocale}"`);
  }
  // Content permissions: hidden and read-only fields start at their initial values.
  const map = async (data: ApiData) =>
    writableData(ctx, {
      environment: target,
      userId,
      model: targetModel,
      data: await mapEntryData(ctx, {
        source: { snapshot: sourceSnapshot, environmentId: environment._id, model: sourceModel },
        target: { snapshot: targetSnapshot, environment: target, model: targetModel },
        data: draft.visible(data),
        notes,
      }),
    });

  const entryId = await createEntry(ctx, {
    environment: target,
    userId,
    modelApiId: targetModel.apiId,
    locale: primaryLocale,
    data: await map(
      toApi(
        sourceModel,
        sourceSnapshot,
        mergeLocalized(sourceModel, sourceSnapshot, draft.neutral, primary ? [primary] : []),
      ),
    ),
  });
  const others: { locale: string; data: ApiData }[] = [];
  for (const doc of copied) {
    if (doc === primary) continue;
    others.push({
      locale: doc.locale,
      data: await map(
        toApi(
          sourceModel,
          sourceSnapshot,
          localeValues(sourceModel, sourceSnapshot, draft.neutral, doc),
        ),
      ),
    });
  }
  await addLocales(ctx, { environment: target, userId, entryId, locales: others });
  await audit(ctx, {
    projectId: target.projectId,
    environmentId: target._id,
    actorId: userId,
    action: "entry.copy",
    targetType: "entry",
    targetId: entryId,
    details: { from: entry._id, fromEnvironmentId: environment._id },
  });
  return { entryId, notes: [...notes] };
}

/**
 * What a locale adds to the entry, for writing it after the primary locale: its localized
 * fields, and shared component fields with its own values of their localized inner fields
 * (the structure as the primary has it, docs/LOCALIZATION.md).
 */
function localeValues(
  model: ModelDef,
  snapshot: SchemaSnapshot,
  neutral: StoredData,
  doc: { locale: string; data: StoredData },
): StoredData {
  const view = mergeLocalized(model, snapshot, neutral, [doc]);
  return Object.fromEntries(
    model.fields
      .filter((field) => (field.localized || isSharedComponentField(field)) && field.id in view)
      .map((field) => [field.id, view[field.id]]),
  );
}
