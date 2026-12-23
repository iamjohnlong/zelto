import {
  isSortable,
  matchesFilter,
  TERM_WITHIN_PREFIX,
  tableFilterV,
  tableSortV,
  viewConfigProblems,
} from "@zelto/core";
import { paginationOptsValidator } from "convex/server";
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { requirePermission } from "./lib/access";
import { actorGuard, assertFieldsVisible } from "./lib/contentRules";
import { NEUTRAL_LOCALE } from "./lib/entryStore";
import { describeEntry, localeChain } from "./lib/entryView";
import { fail } from "./lib/errors";
import { query } from "./lib/functions";
import { getModelByApiId, loadSnapshot } from "./lib/snapshot";
import { getTerm, subtreeTerms } from "./lib/taxonomies";
import { entryStep, workflowOfModel } from "./lib/workflows";

const MAX_PAGE_SIZE = 100;
/** With filters, a page reads this many entries per row asked for, and returns the matches. */
const FILTER_SCAN_FACTOR = 4;
const MAX_SCAN = 200;

/**
 * A page of a model's entry table in a stage and locale: sorted by when entries changed or
 * were created, or by a filterable field, and filtered by any field. Sorting reads an index;
 * filters are checked on the entries read, so a filtered page can hold fewer rows than asked
 * for (or none) while more remain.
 */
export const rows = query({
  args: {
    environmentId: v.id("environments"),
    modelApiId: v.string(),
    stage: v.string(),
    locale: v.string(),
    filters: v.array(tableFilterV),
    sort: tableSortV,
    paginationOpts: paginationOptsValidator,
  },
  handler: async (ctx, args) => {
    const environment = await ctx.db.get(args.environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    const { userId } = await requirePermission(ctx, environment.projectId, "content:read");
    const snapshot = await loadSnapshot(ctx, environment._id);
    const model = getModelByApiId(snapshot, args.modelApiId);
    // Content permissions: hidden fields can't be filtered or sorted on, and rows the caller
    // can't read are left out like filtered ones (lib/contentRules.ts).
    const guard = await actorGuard(ctx, environment, userId, snapshot);
    assertFieldsVisible(guard, model, [
      args.sort.field,
      ...args.filters.map((filter) => filter.field),
    ]);
    const problems = viewConfigProblems(model, {
      columns: [],
      filters: args.filters,
      sort: args.sort,
    });
    if (problems.length > 0) fail("VALIDATION_FAILED", problems[0] ?? "Invalid table settings");

    const asked = Math.min(args.paginationOpts.numItems, MAX_PAGE_SIZE);
    const numItems =
      args.filters.length > 0 ? Math.min(asked * FILTER_SCAN_FACTOR, MAX_SCAN) : asked;
    const paginationOpts = { ...args.paginationOpts, numItems };
    const order = args.sort.direction;
    const sortField = model.fields.find((field) => field.id === args.sort.field);

    // The entry ids in sort order, from the index that serves the sort.
    let result: { page: Id<"entries">[]; isDone: boolean; continueCursor: string };
    if (sortField && isSortable(sortField)) {
      const locale = sortField.localized ? args.locale : NEUTRAL_LOCALE;
      const page = await ctx.db
        .query("fieldIndex")
        .withIndex("by_value", (q) =>
          q
            .eq("environmentId", environment._id)
            .eq("modelId", model.id)
            .eq("stage", args.stage)
            .eq("locale", locale)
            .eq("fieldId", sortField.id),
        )
        .order(order)
        .paginate(paginationOpts);
      result = { ...page, page: page.page.map((row) => row.entryId) };
    } else if (args.sort.field === "createdAt") {
      const page = await ctx.db
        .query("entries")
        .withIndex("by_env_model", (q) =>
          q.eq("environmentId", environment._id).eq("modelId", model.id),
        )
        .order(order)
        .paginate(paginationOpts);
      result = { ...page, page: page.page.map((entry) => entry._id) };
    } else {
      const page = await ctx.db
        .query("entryDocuments")
        .withIndex("by_list", (q) =>
          q
            .eq("environmentId", environment._id)
            .eq("modelId", model.id)
            .eq("stage", args.stage)
            .eq("locale", NEUTRAL_LOCALE),
        )
        .order(order)
        .paginate(paginationOpts);
      result = { ...page, page: page.page.map((doc) => doc.entryId) };
    }

    // Taxonomy filters on `@<termId>`: the term and every term below it.
    const within = new Map<string, Set<string>>();
    for (const filter of args.filters) {
      const value = filter.value;
      if (typeof value !== "string" || !value.startsWith(TERM_WITHIN_PREFIX)) continue;
      const term = await getTerm(ctx, environment._id, value.slice(TERM_WITHIN_PREFIX.length));
      const subtree = term ? await subtreeTerms(ctx, term) : [];
      within.set(value, new Set(subtree.map((row) => row.termId)));
    }
    const chain = localeChain(environment, args.locale);
    // Review workflows: each row's step, for the Step column and filter (lib/workflows.ts).
    const workflow = await workflowOfModel(ctx, environment._id, model.id);
    const views = await Promise.all(
      result.page.map(async (entryId) => {
        const entry = await ctx.db.get(entryId);
        const shown = entry
          ? await describeEntry(ctx, { entry, snapshot, stage: args.stage, chain, guard })
          : null;
        return shown && entry && workflow
          ? { ...shown, workflowStep: (await entryStep(ctx, workflow, entry, args.locale)).id }
          : shown;
      }),
    );
    return {
      ...result,
      page: views.flatMap((view) =>
        view && args.filters.every((filter) => matchesFilter(model, view, filter, within))
          ? [view]
          : [],
      ),
    };
  },
});
