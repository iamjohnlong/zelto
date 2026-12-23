import {
  type FieldDef,
  hasLocalizedInner,
  innerValueKey,
  isDeepEqual,
  localeDocumentValues,
  localizedInnerValues,
  mapLocalizedInner,
  mergeLocalized,
  toApi,
} from "@zelto/core";
import { v } from "convex/values";
import { requirePermission } from "./lib/access";
import { audit } from "./lib/audit";
import { actorGuard, allowedLocales } from "./lib/contentRules";
import { getDocument, NEUTRAL_LOCALE } from "./lib/entryStore";
import { describeEntry, localeChain } from "./lib/entryView";
import { DRAFT, modelById, PUBLISHED, updateDraft } from "./lib/entryWrites";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { EMPTY_GLOSSARY, type Glossary, glossaryV } from "./lib/glossary";
import { loadSnapshot } from "./lib/snapshot";

/**
 * Localization support: an entry's publish status per locale, copying values from the default
 * locale into the others, and the environment's glossary that AI translation follows (edited in
 * Settings → Locales). The voice it writes in is the brand kit's (convex/brandKit.ts).
 */

const MAX_TERMS = 1000;

/** A stored value that counts as no value: absent, null, "" or an empty list. */
const isEmptyValue = (value: unknown) =>
  value === undefined ||
  value === null ||
  value === "" ||
  (Array.isArray(value) && value.length === 0);

export const localeStatusV = v.union(
  v.literal("published"),
  v.literal("changed"),
  v.literal("draft"),
  v.literal("missing"),
);

/**
 * Each configured locale's status for an entry: `missing` when the draft has no content in it,
 * `draft` when it was never published, `changed` when the draft differs from what's published
 * (its own values or the shared ones, which every publish carries), else `published`.
 * `translated` lists the localized fields (by apiId) the locale's draft has a value of its own
 * for; the others show a fallback locale's value. `translatedInner` does the same for the
 * localized inner fields of shared component fields' items: per such field (apiId), the
 * values' `innerValueKey`s (item id and inner field apiId), at any depth.
 */
export const localeStatus = query({
  args: { entryId: v.id("entries") },
  returns: v.array(
    v.object({
      locale: v.string(),
      status: localeStatusV,
      publishedAt: v.union(v.number(), v.null()),
      translated: v.array(v.string()),
      translatedInner: v.array(v.object({ field: v.string(), keys: v.array(v.string()) })),
    }),
  ),
  handler: async (ctx, { entryId }) => {
    const entry = await ctx.db.get(entryId);
    if (!entry) return [];
    const environment = await ctx.db.get(entry.environmentId);
    if (!environment) return [];
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    const snapshot = await loadSnapshot(ctx, environment._id);
    const model = snapshot.models.find((candidate) => candidate.id === entry.modelId);
    // Content permissions: only locales the caller can read, and no hidden fields.
    const guard = await actorGuard(ctx, environment, userId, snapshot);
    const readable = await allowedLocales(ctx, guard, { entry, action: "read", stage: DRAFT });
    if (readable?.length === 0) return [];
    const hidden = (field: FieldDef) => guard.fields(entry.modelId)[field.apiId] === "hidden";
    const fields = model?.fields.filter((field) => field.localized && !hidden(field));
    const sharedFields =
      model?.fields.filter((field) => hasLocalizedInner(snapshot, field) && !hidden(field)) ?? [];
    const docs = await ctx.db
      .query("entryDocuments")
      .withIndex("by_entry_stage_locale", (q) => q.eq("entryId", entryId))
      .collect();
    const docOf = (stage: string, locale: string) =>
      docs.find((doc) => doc.stage === stage && doc.locale === locale);
    const liveShared = docOf(PUBLISHED, NEUTRAL_LOCALE);
    // A change in a hidden field isn't told: the values are compared without those.
    const hiddenIds = new Set(model?.fields.filter(hidden).map((field) => field.id));
    const seen = (data: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(data).filter(([fieldId]) => !hiddenIds.has(fieldId)));
    const sharedChanged =
      liveShared !== undefined &&
      !isDeepEqual(seen(docOf(DRAFT, NEUTRAL_LOCALE)?.data ?? {}), seen(liveShared.data));
    const shown = environment.locales.filter(
      ({ code }) => !readable || readable.includes(code) || !docOf(DRAFT, code),
    );
    return shown.map(({ code }) => {
      const draft = docOf(DRAFT, code);
      const live = liveShared ? docOf(PUBLISHED, code) : undefined;
      const translated = (fields ?? [])
        .filter((field) => !isEmptyValue(draft?.data[field.id]))
        .map((field) => field.apiId);
      // The locale document's own inner values: what it holds, without fallbacks.
      const own =
        model && draft && sharedFields.length > 0
          ? toApi(
              model,
              snapshot,
              localeDocumentValues(
                model,
                snapshot,
                docOf(DRAFT, NEUTRAL_LOCALE)?.data ?? {},
                draft.data,
              ),
            )
          : {};
      const translatedInner = sharedFields.map((field) => ({
        field: field.apiId,
        keys: Object.entries(localizedInnerValues(snapshot, field, own[field.apiId]))
          .filter(([, value]) => !isEmptyValue(value))
          .map(([key]) => key),
      }));
      const base = {
        locale: code,
        publishedAt: live?.publishedAt ?? null,
        translated,
        translatedInner,
      };
      if (!draft) return { ...base, status: "missing" as const };
      if (!live) return { ...base, status: "draft" as const };
      const changed = sharedChanged || !isDeepEqual(seen(draft.data), seen(live.data));
      return { ...base, status: changed ? ("changed" as const) : ("published" as const) };
    });
  },
});

/**
 * Copies the default locale's draft values of localized fields into other locales' drafts:
 * every other locale, or `locales`. A shared component field copies its items' localized inner
 * values, item by item (by id). `fill` writes only where a locale has no value of its own;
 * `overwrite` replaces what's there. Fields without a default-locale value are skipped. The
 * caller must be able to read the fields in the default locale. Each locale is written through
 * the regular draft update, so it's validated, indexed and recorded in its history. Returns the
 * fields (by apiId) written per locale.
 */
export const copyToLocales = mutation({
  args: {
    entryId: v.id("entries"),
    fieldApiIds: v.array(v.string()),
    mode: v.union(v.literal("fill"), v.literal("overwrite")),
    locales: v.optional(v.array(v.string())),
  },
  returns: v.array(v.object({ locale: v.string(), fields: v.array(v.string()) })),
  handler: async (ctx, args) => {
    const entry = await ctx.db.get(args.entryId);
    if (!entry) fail("NOT_FOUND", "Entry not found");
    const environment = await ctx.db.get(entry.environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    const { userId } = await requirePermission(ctx, environment.projectId, "content:update");
    const snapshot = await loadSnapshot(ctx, environment._id);
    const model = modelById(snapshot, entry.modelId);
    const source = environment.defaultLocale;
    // Content permissions: copying a locale's values reads them (lib/contentRules.ts).
    const guard = await actorGuard(ctx, environment, userId, snapshot);
    const read = { entry, snapshot, stage: DRAFT, chain: localeChain(environment, source), guard };
    if (guard.limitsRead && !(await describeEntry(ctx, read))) fail("NOT_FOUND", "Entry not found");
    const limited = guard.fields(model.id);
    const fields = args.fieldApiIds.map((apiId) => {
      const field = model.fields.find((candidate) => candidate.apiId === apiId);
      if (!field || limited[apiId] === "hidden")
        fail("NOT_FOUND", `${model.displayName} has no field "${apiId}"`);
      if (!field.localized && !hasLocalizedInner(snapshot, field)) {
        fail(
          "VALIDATION_FAILED",
          `${field.displayName} isn't localized: it's shared by every locale`,
        );
      }
      return field;
    });
    const targets =
      args.locales ??
      environment.locales.map((locale) => locale.code).filter((code) => code !== source);
    for (const code of targets) {
      if (code === source) fail("VALIDATION_FAILED", "Copy into locales other than the default");
      if (!environment.locales.some((locale) => locale.code === code)) {
        fail("VALIDATION_FAILED", `"${code}" isn't a locale here`);
      }
    }
    const neutral = (await getDocument(ctx, entry._id, DRAFT, NEUTRAL_LOCALE))?.data ?? {};
    /** A locale's own view of the draft (API data): shared values and its own, no fallbacks. */
    const ownView = (locale: string, data: Record<string, unknown> | undefined) =>
      toApi(
        model,
        snapshot,
        mergeLocalized(model, snapshot, neutral, data ? [{ locale, data }] : []),
      );
    const sourceData = (await getDocument(ctx, entry._id, DRAFT, source))?.data;
    const values = ownView(source, sourceData);
    const copied = fields.filter((field) =>
      field.localized
        ? !isEmptyValue(sourceData?.[field.id])
        : Object.values(localizedInnerValues(snapshot, field, values[field.apiId])).some(
            (value) => !isEmptyValue(value),
          ),
    );

    const written: { locale: string; fields: string[] }[] = [];
    for (const locale of targets) {
      const own = (await getDocument(ctx, entry._id, DRAFT, locale))?.data;
      const view = ownView(locale, own);
      const data: Record<string, unknown> = {};
      for (const field of copied) {
        if (field.localized) {
          if (args.mode === "overwrite" || isEmptyValue(own?.[field.id])) {
            data[field.apiId] = values[field.apiId];
          }
          continue;
        }
        // Shared items: each localized inner value of the default locale, by item id.
        const sourceInner = localizedInnerValues(snapshot, field, values[field.apiId]);
        let changed = false;
        const next = mapLocalizedInner(
          snapshot,
          field,
          view[field.apiId],
          (itemId, inner, value) => {
            const copy = sourceInner[innerValueKey(itemId, inner.apiId)];
            if (isEmptyValue(copy) || isDeepEqual(copy, value)) return value;
            if (args.mode === "fill" && !isEmptyValue(value)) return value;
            changed = true;
            return copy;
          },
        );
        if (changed) data[field.apiId] = next;
      }
      if (Object.keys(data).length > 0) {
        await updateDraft(ctx, { entry, environment, userId, locale, data });
      }
      written.push({ locale, fields: Object.keys(data) });
    }
    return written;
  },
});

/** The environment's translation glossary; empty until someone saves one. */
export const glossary = query({
  args: { environmentId: v.id("environments") },
  returns: glossaryV,
  handler: async (ctx, { environmentId }): Promise<Glossary> => {
    const environment = await ctx.db.get(environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    await requirePermission(ctx, environment.projectId, "content:read");
    const row = await ctx.db
      .query("glossaries")
      .withIndex("by_environment", (q) => q.eq("environmentId", environmentId))
      .unique();
    if (!row) return EMPTY_GLOSSARY;
    return { terms: row.terms, doNotTranslate: row.doNotTranslate };
  },
});

/**
 * Replaces the glossary. Terms are trimmed and must be unique (ignoring case); translations
 * are for configured locales, and empty ones are dropped.
 */
export const saveGlossary = mutation({
  args: { environmentId: v.id("environments"), glossary: glossaryV },
  returns: v.null(),
  handler: async (ctx, args) => {
    const environment = await ctx.db.get(args.environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    const { userId } = await requirePermission(ctx, environment.projectId, "settings:write");
    const locales: Partial<Record<string, true>> = Object.fromEntries(
      environment.locales.map((locale) => [locale.code, true]),
    );
    const seen: Partial<Record<string, true>> = {};
    const terms = args.glossary.terms.map(({ term, translations }) => {
      const trimmed = term.trim();
      if (!trimmed) fail("VALIDATION_FAILED", "A glossary term can't be empty");
      const key = trimmed.toLowerCase();
      if (seen[key]) fail("VALIDATION_FAILED", `"${trimmed}" is in the glossary twice`);
      seen[key] = true;
      const kept: Record<string, string> = {};
      for (const [locale, text] of Object.entries(translations)) {
        if (!locales[locale]) fail("VALIDATION_FAILED", `"${locale}" isn't a locale here`);
        if (text.trim()) kept[locale] = text.trim();
      }
      return { term: trimmed, translations: kept };
    });
    if (terms.length > MAX_TERMS) {
      fail("VALIDATION_FAILED", `A glossary holds up to ${MAX_TERMS} terms`);
    }
    // Each term once, as first written.
    const listed: Partial<Record<string, true>> = {};
    const doNotTranslate = args.glossary.doNotTranslate
      .map((term) => term.trim())
      .filter((term) => {
        const key = term.toLowerCase();
        if (!term || listed[key]) return false;
        listed[key] = true;
        return true;
      });
    if (doNotTranslate.length > MAX_TERMS) {
      fail("VALIDATION_FAILED", `Keep up to ${MAX_TERMS} terms as written`);
    }
    const row = await ctx.db
      .query("glossaries")
      .withIndex("by_environment", (q) => q.eq("environmentId", environment._id))
      .unique();
    const value = { terms, doNotTranslate, updatedBy: userId };
    if (row) await ctx.db.patch(row._id, value);
    else {
      await ctx.db.insert("glossaries", {
        projectId: environment.projectId,
        environmentId: environment._id,
        ...value,
      });
    }
    await audit(ctx, {
      projectId: environment.projectId,
      environmentId: environment._id,
      actorId: userId,
      action: "glossary.update",
      targetType: "environment",
      targetId: environment._id,
      details: { terms: terms.length, doNotTranslate: doNotTranslate.length },
    });
    return null;
  },
});
