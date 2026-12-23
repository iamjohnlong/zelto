import { type FieldDef, type ModelDef, pairOfInverse, type ReferencePair } from "@zelto/core";
import { loadView, type QueryScope, type Where } from "./contentQuery";
import { inverseOwners } from "./inverseRefs";

/**
 * Two-way references (MOD-06, docs/SCHEMA.md) in the content APIs: an inverse field reads the
 * entries of the owning model whose owning field points at the entry, in the read's stage.
 */

/** How many entries an inverse field lists where it can't be paged (REST, the Studio). */
export const INVERSE_LIST_LIMIT = 100;

/**
 * Whether `scope`'s reader may follow `pair` from its inverse side: it reads the owning model
 * in the stage, and neither the inverse field nor the owning one is hidden from its role.
 */
export function inverseReadable(scope: QueryScope, pair: ReferencePair): boolean {
  const hidden = (model: ModelDef, field: FieldDef) =>
    scope.guard?.fields(model.id)[field.apiId] === "hidden";
  return (
    scope.readable?.(pair.ownerModel.apiId, scope.stage) !== false &&
    !hidden(pair.inverseModel, pair.inverse) &&
    !hidden(pair.ownerModel, pair.owner)
  );
}

/**
 * The filter on `pair`'s owning model that holds for the entries pointing at `entryId`, with
 * `where` on top: an inverse field is a read of the owning model through this filter, so it
 * pages, orders and counts like any list (lib/contentQuery.ts).
 */
export function ownersWhere(pair: ReferencePair, entryId: string, where?: Where | null): Where {
  const targets = pair.owner.config?.allowedModelIds ?? [];
  const link =
    targets.length > 1 ? { [pair.inverseModel.apiId]: { id: entryId } } : { id: entryId };
  return {
    [pair.owner.list ? `${pair.owner.apiId}_some` : pair.owner.apiId]: link,
    ...(where && Object.keys(where).length > 0 ? { AND: [where] } : {}),
  };
}

/**
 * An inverse field's value as ids, where it's written out whole (REST): up to
 * INVERSE_LIST_LIMIT owning entries, the latest link first, or the first of them for a single
 * field. Entries the reader can't read are left out.
 */
export async function inverseValue(
  scope: QueryScope,
  model: ModelDef,
  field: FieldDef,
  entryId: string,
): Promise<string[] | string | null> {
  const pair = pairOfInverse(scope.snapshot, model, field);
  const id = scope.ctx.db.normalizeId("entries", entryId);
  if (!pair || !id || !inverseReadable(scope, pair)) return field.list ? [] : null;
  // The read depends on the owning model's entries (lib/delivery.ts).
  scope.delivery?.list(pair.ownerModel.id);
  const owners = await inverseOwners(scope.ctx, {
    entryId: id,
    stage: scope.stage,
    pair,
    limit: INVERSE_LIST_LIMIT,
  });
  let ids: string[] = owners.ids;
  // Content permissions: only rules that limit reading can hide an owning entry.
  if (scope.guard?.limitsRead) {
    const views = await Promise.all(ids.map((owner) => loadView(scope, owner)));
    ids = ids.filter((_, index) => views[index] !== null);
  }
  return field.list ? ids : (ids[0] ?? null);
}
