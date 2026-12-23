import { MAX_INVERSE_EDIT_ENTRIES, pairOfInverse } from "@zelto/core";
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { requirePermission } from "./lib/access";
import { actorGuard, assertEntryAccess } from "./lib/contentRules";
import { describeEntry, localeChain } from "./lib/entryView";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { INVERSE_LIST_LIMIT } from "./lib/inverseRead";
import { inverseOwners } from "./lib/inverseRefs";
import { editInverseFields } from "./lib/inverseWrites";
import { loadSnapshot } from "./lib/snapshot";

/**
 * Two-way references in the Studio (MOD-06, docs/SCHEMA.md): what an entry's inverse field
 * holds, and editing it. The field stores nothing: its entries are the ones whose owning field
 * points at the entry, and an edit saves those entries (lib/inverseWrites.ts).
 */

async function loadField(
  ctx: QueryCtx | MutationCtx,
  args: { entryId: Id<"entries">; field: string },
  permission: "content:read" | "content:update",
) {
  const entry = await ctx.db.get(args.entryId);
  const environment = entry ? await ctx.db.get(entry.environmentId) : null;
  if (!entry || !environment) fail("NOT_FOUND", "Entry not found");
  const { userId } = await requirePermission(ctx, environment.projectId, permission);
  const snapshot = await loadSnapshot(ctx, environment._id);
  const model = snapshot.models.find((candidate) => candidate.id === entry.modelId);
  const field = model?.fields.find((candidate) => candidate.apiId === args.field);
  const pair = model && field ? pairOfInverse(snapshot, model, field) : null;
  if (!model || !pair) fail("NOT_FOUND", `No inverse field "${args.field}"`);
  // Content permissions: the entry must be readable, the field not hidden (lib/contentRules.ts).
  const guard = await actorGuard(ctx, environment, userId, snapshot);
  await assertEntryAccess(ctx, guard, { entry, action: "read", field: args.field });
  return { entry, environment, userId, snapshot, model, pair, guard };
}

/**
 * The entries an inverse field holds in `stage`, as ids (read their titles with
 * `entries.summaries`): the latest link first, up to 100, with `more` when there are others.
 * Entries the caller can't read are left out. `limit` is how many entries one edit may change.
 */
export const list = query({
  args: { entryId: v.id("entries"), field: v.string(), stage: v.string() },
  returns: v.object({ ids: v.array(v.id("entries")), more: v.boolean(), limit: v.number() }),
  handler: async (ctx, args) => {
    const { environment, snapshot, pair, guard } = await loadField(ctx, args, "content:read");
    const hidden = guard.fields(pair.ownerModel.id)[pair.owner.apiId] === "hidden";
    const owners = hidden
      ? { ids: [], more: false }
      : await inverseOwners(ctx, {
          entryId: args.entryId,
          stage: args.stage,
          pair,
          limit: INVERSE_LIST_LIMIT,
        });
    let { ids } = owners;
    if (guard.limitsRead) {
      const chain = localeChain(environment, environment.defaultLocale);
      const views = await Promise.all(
        ids.map(async (id) => {
          const entry = await ctx.db.get(id);
          return entry
            ? await describeEntry(ctx, { entry, snapshot, stage: args.stage, chain, guard })
            : null;
        }),
      );
      ids = ids.filter((_, index) => views[index] !== null);
    }
    return { ids, more: owners.more, limit: MAX_INVERSE_EDIT_ENTRIES };
  },
});

/**
 * Connects and disconnects entries of the owning model on an inverse field: saves the draft of
 * each (as the caller, in one transaction; any refusal undoes all of it). Returns the ids of
 * the entries it saved.
 */
export const update = mutation({
  args: {
    entryId: v.id("entries"),
    field: v.string(),
    locale: v.string(),
    connect: v.array(v.id("entries")),
    disconnect: v.array(v.id("entries")),
  },
  returns: v.array(v.id("entries")),
  handler: async (ctx, args) => {
    const loaded = await loadField(ctx, args, "content:update");
    return await editInverseFields(ctx, {
      ...loaded,
      locale: args.locale,
      edits: [{ field: args.field, connect: args.connect, disconnect: args.disconnect }],
    });
  },
});
