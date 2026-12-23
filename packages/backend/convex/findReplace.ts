import {
  canFindIn,
  createMatcher,
  type FindQuery,
  FindQueryError,
  findInValue,
  isSharedComponentField,
  localeDocumentValues,
  type Matcher,
  mergeLocalized,
  replaceInValue,
  type StoredData,
  splitLocalized,
  toApi,
} from "@zelto/core";
import { paginationOptsValidator } from "convex/server";
import { ConvexError, type Infer, v } from "convex/values";
import { requirePermission } from "./lib/access";
import { audit } from "./lib/audit";
import { actorGuard, allowedLocales } from "./lib/contentRules";
import { getDocument, NEUTRAL_LOCALE } from "./lib/entryStore";
import { DRAFT, modelById, updateDraft } from "./lib/entryWrites";
import { fail } from "./lib/errors";
import { blockingFreezes } from "./lib/freezes";
import { mutation, query } from "./lib/functions";
import { pathLabels } from "./lib/itemPaths";
import { getModelByApiId, loadSnapshot } from "./lib/snapshot";

/**
 * Find and replace across entries (ED-12). The Studio scans a model's drafts page by page
 * (`scan`), shows every match, and applies the selected ones in batches (`apply`) as draft
 * edits through `updateDraft`, so validation, freezes, history and webhooks apply as for any
 * save. The matching itself is `@zelto/core`'s findReplace.
 */

/** Entries per scanned page: each reads its documents in the chosen locales. */
const SCAN_PAGE = 25;
/** The most matches one search returns; the Studio stops scanning there. */
export const MAX_MATCHES = 500;
/** Entries (each in one locale) per `apply` call. */
const MAX_APPLY = 25;

const findQueryV = v.object({
  find: v.string(),
  replace: v.string(),
  regex: v.boolean(),
  flags: v.string(),
});

const matchRefV = v.object({
  occurrence: v.number(),
  text: v.string(),
  before: v.string(),
  after: v.string(),
});

const matchV = v.object({
  entryId: v.id("entries"),
  title: v.union(v.string(), v.null()),
  /**
   * The locale of a localized field's value, or of a localized value inside a shared
   * component's item; null for a value shared by every locale.
   */
  locale: v.union(v.string(), v.null()),
  field: v.string(),
  occurrence: v.number(),
  /** Where in the field's value: `title`, `tags[1]`, `seo.metaTitle`, `blocks[2].heading`. */
  path: v.string(),
  /** The same for people, blocks by type and position: ["Blocks", "Hero #3", "Heading"]. */
  labels: v.array(v.string()),
  text: v.string(),
  replacement: v.string(),
  before: v.string(),
  after: v.string(),
  crossesNodes: v.optional(v.literal(true)),
});

/** How replacing went in one entry (and locale); `error` when its edit was refused. */
const applyResultV = v.object({
  entryId: v.id("entries"),
  locale: v.union(v.string(), v.null()),
  replaced: v.number(),
  skipped: v.number(),
  error: v.optional(v.object({ code: v.string(), message: v.string() })),
});

function compile(findQuery: FindQuery): Matcher {
  try {
    return createMatcher(findQuery);
  } catch (error) {
    if (!(error instanceof FindQueryError)) throw error;
    fail("VALIDATION_FAILED", error.message, {
      errors: [{ path: "find", code: "pattern", message: error.message }],
    });
  }
}

/**
 * One page of a model's drafts, searched in `fieldApiIds` (text-like fields) and, for
 * localized fields, in `locales`. At most `limit` matches; `frozen` is set when a freeze
 * blocks the caller from editing the model's drafts.
 */
export const scan = query({
  args: {
    environmentId: v.id("environments"),
    modelApiId: v.string(),
    fieldApiIds: v.array(v.string()),
    locales: v.array(v.string()),
    query: findQueryV,
    paginationOpts: paginationOptsValidator,
    limit: v.number(),
  },
  returns: v.object({
    matches: v.array(matchV),
    scanned: v.number(),
    continueCursor: v.string(),
    isDone: v.boolean(),
    frozen: v.union(
      v.object({
        name: v.string(),
        endsAt: v.union(v.number(), v.null()),
        canOverride: v.boolean(),
      }),
      v.null(),
    ),
  }),
  handler: async (ctx, args) => {
    const environment = await ctx.db.get(args.environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    const matcher = compile(args.query);
    const snapshot = await loadSnapshot(ctx, environment._id);
    const model = getModelByApiId(snapshot, args.modelApiId);
    // Content permissions: hidden fields aren't searched, and only locales the role reads
    // (lib/contentRules.ts).
    const guard = await actorGuard(ctx, environment, userId, snapshot);
    const limited = guard.fields(model.id);
    const fields = model.fields.filter(
      (field) =>
        args.fieldApiIds.includes(field.apiId) &&
        canFindIn(field) &&
        limited[field.apiId] !== "hidden",
    );
    const locales = args.locales.filter((code) =>
      environment.locales.some((locale) => locale.code === code),
    );
    const titleField = model.fields.find((field) => field.id === model.titleFieldId);
    const blocking = await blockingFreezes(ctx, {
      environmentId: environment._id,
      projectId: environment.projectId,
      modelId: model.id,
      action: "edit",
      userId,
    });
    const freeze = blocking.find((candidate) => !candidate.overridden);

    const page = await ctx.db
      .query("entryDocuments")
      .withIndex("by_list", (q) =>
        q
          .eq("environmentId", environment._id)
          .eq("modelId", model.id)
          .eq("stage", DRAFT)
          .eq("locale", NEUTRAL_LOCALE),
      )
      .order("desc")
      .paginate({
        ...args.paginationOpts,
        numItems: Math.min(args.paginationOpts.numItems, SCAN_PAGE),
      });
    const limit = Math.min(args.limit, MAX_MATCHES);
    const matches: Infer<typeof matchV>[] = [];
    for (const neutral of page.page) {
      const entry = guard.restricted ? await ctx.db.get(neutral.entryId) : null;
      const readable = entry
        ? await allowedLocales(ctx, guard, { entry, action: "read", stage: DRAFT })
        : null;
      if (readable?.length === 0) continue;
      const localeDocs = new Map(
        await Promise.all(
          [...new Set([...locales, environment.defaultLocale])].map(
            async (code) => [code, await getDocument(ctx, neutral.entryId, DRAFT, code)] as const,
          ),
        ),
      );
      const readableLocales = locales.filter((code) => !readable || readable.includes(code));
      // The title in the default locale, else in one searched; only from locales the role reads.
      const titleLocales = [environment.defaultLocale, ...locales].filter(
        (code) => !readable || readable.includes(code),
      );
      const titleValue = titleField
        ? (neutral.data[titleField.id] ??
          titleLocales.map((code) => localeDocs.get(code)?.data[titleField.id]).find(Boolean))
        : undefined;
      const title =
        typeof titleValue === "string" &&
        titleValue.length > 0 &&
        !(titleField && limited[titleField.apiId] === "hidden")
          ? titleValue
          : null;
      // A shared component field's localized inner values are each locale's own
      // (docs/LOCALIZATION.md): searched per locale, besides its shared structure.
      const ownValues = new Map<string, StoredData>();
      const ownOf = (code: string) => {
        const doc = localeDocs.get(code);
        if (!doc) return undefined;
        let values = ownValues.get(code);
        if (!values) {
          values = localeDocumentValues(model, snapshot, neutral.data, doc.data);
          ownValues.set(code, values);
        }
        return values;
      };
      for (const field of fields) {
        const sources = field.localized
          ? readableLocales.map((code) => ({ locale: code, data: localeDocs.get(code)?.data }))
          : [
              { locale: null, data: neutral.data },
              ...(isSharedComponentField(field)
                ? readableLocales.map((code) => ({ locale: code, data: ownOf(code) }))
                : []),
            ];
        for (const source of sources) {
          if (matches.length >= limit || !source.data) continue;
          const data = source.data;
          const found = findInValue(field, data[field.id], matcher, {
            snapshot,
            limit: limit - matches.length,
          });
          for (const match of found) {
            matches.push({
              entryId: neutral.entryId,
              title,
              locale: source.locale,
              field: field.apiId,
              ...match,
              labels: pathLabels(model, snapshot, data, "stored", match.path),
            });
          }
        }
      }
    }
    return {
      matches,
      scanned: page.page.length,
      continueCursor: page.continueCursor,
      isDone: page.isDone,
      frozen: freeze
        ? {
            name: freeze.freeze.name,
            endsAt: freeze.freeze.endsAt ?? null,
            canOverride: freeze.exempt,
          }
        : null,
    };
  },
});

/**
 * Replaces the selected matches, entry by entry, as draft edits. A match is replaced only if
 * it's still in the draft unchanged; an entry whose edit fails (a freeze, validation) is left
 * as it was and reported, and the others go ahead.
 */
export const apply = mutation({
  args: {
    environmentId: v.id("environments"),
    query: findQueryV,
    entries: v.array(
      v.object({
        entryId: v.id("entries"),
        locale: v.union(v.string(), v.null()),
        fields: v.array(v.object({ field: v.string(), matches: v.array(matchRefV) })),
      }),
    ),
  },
  returns: v.object({ results: v.array(applyResultV) }),
  handler: async (ctx, args) => {
    if (args.entries.length > MAX_APPLY) {
      fail("VALIDATION_FAILED", `Replace in at most ${MAX_APPLY} entries at once`);
    }
    const environment = await ctx.db.get(args.environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    const { userId } = await requirePermission(ctx, environment.projectId, "content:update");
    const matcher = compile(args.query);
    const snapshot = await loadSnapshot(ctx, environment._id);
    // Content permissions, as for `scan`: whether a match is still there says what's in the
    // field, so only what the caller can read is compared (lib/contentRules.ts).
    const guard = await actorGuard(ctx, environment, userId, snapshot);

    const results: Infer<typeof applyResultV>[] = [];
    let total = 0;
    for (const change of args.entries) {
      const { entryId, locale } = change;
      const selected = change.fields.reduce((sum, field) => sum + field.matches.length, 0);
      const failed = (code: string, message: string) => ({
        entryId,
        locale,
        replaced: 0,
        skipped: selected,
        error: { code, message },
      });
      try {
        const entry = await ctx.db.get(entryId);
        const neutral = entry ? await getDocument(ctx, entryId, DRAFT, NEUTRAL_LOCALE) : null;
        const readable =
          entry && guard.limitsRead
            ? await allowedLocales(ctx, guard, { entry, action: "read", stage: DRAFT })
            : null;
        if (
          !entry ||
          !neutral ||
          entry.environmentId !== environment._id ||
          readable?.length === 0
        ) {
          results.push(failed("NOT_FOUND", "The entry no longer exists"));
          continue;
        }
        const reads = (code: string) => !readable || readable.includes(code);
        const model = modelById(snapshot, entry.modelId);
        const limited = guard.fields(model.id);
        const localeDoc =
          locale && reads(locale) ? await getDocument(ctx, entryId, DRAFT, locale) : null;
        // A shared field is saved through any locale the entry has; the draft's locales stay
        // as they are.
        const draftLocales = await ctx.db
          .query("entryDocuments")
          .withIndex("by_entry_stage_locale", (q) => q.eq("entryId", entryId).eq("stage", DRAFT))
          .collect();
        const saveDoc = locale
          ? localeDoc
          : draftLocales.find((doc) => doc.locale !== NEUTRAL_LOCALE && reads(doc.locale));
        const saveLocale = saveDoc?.locale ?? locale ?? environment.defaultLocale;
        // Matches in shared components are in their structure ("*"); the replaced structure
        // gets the saving locale's own inner values back, so the save keeps them
        // (docs/LOCALIZATION.md).
        const withOwnValues = (fieldId: string, value: unknown) =>
          mergeLocalized(model, snapshot, { [fieldId]: value }, saveDoc ? [saveDoc] : [])[fieldId];
        const data: Record<string, unknown> = {};
        let replaced = 0;
        let skipped = 0;
        for (const { field: apiId, matches } of change.fields) {
          const field = model.fields.find((candidate) => candidate.apiId === apiId);
          // In a locale, a shared component field's matches are in its localized inner values.
          const inner = locale !== null && field !== undefined && isSharedComponentField(field);
          const source = !field
            ? undefined
            : field.localized
              ? localeDoc?.data
              : inner
                ? localeDoc && localeDocumentValues(model, snapshot, neutral.data, localeDoc.data)
                : neutral.data;
          if (
            !field ||
            limited[apiId] === "hidden" ||
            !source ||
            (field.localized !== (locale !== null) && !inner)
          ) {
            skipped += matches.length;
            continue;
          }
          const result = replaceInValue(field, source[field.id], matcher, matches, snapshot);
          replaced += result.replaced;
          skipped += result.skipped;
          if (result.replaced === 0) continue;
          let value = result.value;
          if (inner && localeDoc) {
            // The locale's replaced values, laid out as its document holds them, read back
            // into its own view of the field: the structure with its localized values.
            const own = splitLocalized(model, snapshot, { [field.id]: value }).localized;
            const layer: StoredData = { ...localeDoc.data };
            if (own[field.id] === undefined) delete layer[field.id];
            else layer[field.id] = own[field.id];
            value = mergeLocalized(model, snapshot, neutral.data, [{ locale, data: layer }])[
              field.id
            ];
          } else if (!field.localized) {
            value = withOwnValues(field.id, value);
          }
          // Stored values are keyed by field id inside components; updateDraft takes apiIds.
          data[apiId] = toApi(model, snapshot, { [field.id]: value })[apiId];
        }
        if (replaced > 0) {
          await updateDraft(ctx, { entry, environment, userId, locale: saveLocale, data });
        }
        total += replaced;
        results.push({ entryId, locale, replaced, skipped });
      } catch (error) {
        // Only the checks' own errors: updateDraft raises them before it writes.
        if (!(error instanceof ConvexError)) throw error;
        const data: unknown = error.data;
        const code =
          typeof data === "object" && data !== null && "code" in data
            ? String(data.code)
            : "FAILED";
        const message =
          typeof data === "object" && data !== null && "message" in data
            ? String(data.message)
            : "Failed";
        results.push(failed(code, message));
      }
    }
    if (total > 0) {
      await audit(ctx, {
        projectId: environment.projectId,
        environmentId: environment._id,
        actorId: userId,
        action: "content.replace",
        targetType: "environment",
        targetId: environment._id,
        details: {
          find: args.query.find,
          replace: args.query.replace,
          regex: args.query.regex,
          replaced: total,
          entries: results.filter((result) => result.replaced > 0).map((result) => result.entryId),
        },
      });
    }
    return { results };
  },
});
