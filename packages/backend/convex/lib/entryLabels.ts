import type { ModelDef, SchemaSnapshot } from "@zelto/core";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { allowedLocales, type ContentGuard, contentGuard } from "./contentRules";
import { describeContent, localeChain } from "./entryView";
import { DRAFT } from "./entryWrites";
import { loadSnapshot } from "./snapshot";
import { usernamesOf } from "./users";
import { TOKEN_ACTOR } from "./webhooks";

/**
 * How the tasks list and the activity feed name entries and people (convex/tasks.ts,
 * convex/activity.ts), with the reader's content rules applied: entries they may not read
 * (lib/contentRules.ts) and fields hidden from them are left out.
 */

export interface EntryLabel {
  id: Id<"entries">;
  modelApiId: string;
  modelName: string;
  title: string | null;
  /** In the trash, or purged. */
  deleted: boolean;
}

export interface Labeler {
  guard: ContentGuard;
  snapshot: SchemaSnapshot;
  /** The entry as the reader may see it; null when they may not read it. */
  entry(entryId: Id<"entries">, modelId?: string): Promise<EntryLabel | null>;
  /** Whether `field` (an apiId) of the model is hidden from the reader. */
  hidden(modelId: string | undefined, field: string | undefined): boolean;
}

function titleOf(model: ModelDef, data: Record<string, unknown>): string | null {
  const titleField = model.fields.find((field) => field.id === model.titleFieldId);
  const value = titleField ? data[titleField.apiId] : undefined;
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** A labeler for `userId` reading `environment`; it remembers each entry it looked at. */
export async function entryLabeler(
  ctx: QueryCtx,
  environment: Doc<"environments">,
  userId: string,
): Promise<Labeler> {
  const guard = await contentGuard(ctx, {
    environment,
    principal: { kind: "user", userId },
  });
  const snapshot = guard.snapshot ?? (await loadSnapshot(ctx, environment._id));
  const cache = new Map<string, Promise<EntryLabel | null>>();
  const chain = localeChain(environment, environment.defaultLocale);
  const label = async (entryId: Id<"entries">, modelId?: string): Promise<EntryLabel | null> => {
    const entry = await ctx.db.get(entryId);
    const model = snapshot.models.find((m) => m.id === (entry?.modelId ?? modelId));
    if (!entry) {
      // Purged: only readers whose rules don't limit reading still see that it was there.
      if (guard.limitsRead) return null;
      return {
        id: entryId,
        modelApiId: model?.apiId ?? "",
        modelName: model?.displayName ?? "Entry",
        title: null,
        deleted: true,
      };
    }
    if (guard.limitsRead) {
      const locales = await allowedLocales(ctx, guard, { entry, action: "read", stage: DRAFT });
      if (locales && locales.length === 0) return null;
    }
    const read = await describeContent(ctx, { entry, snapshot, stage: DRAFT, chain, guard });
    return {
      id: entryId,
      modelApiId: model?.apiId ?? "",
      modelName: model?.displayName ?? "Entry",
      title: read ? titleOf(read.model, read.view.data) : null,
      deleted: entry.deletedAt !== undefined,
    };
  };
  return {
    guard,
    snapshot,
    entry: (entryId, modelId) => {
      let found = cache.get(entryId);
      if (!found) {
        found = label(entryId, modelId);
        cache.set(entryId, found);
      }
      return found;
    },
    hidden: (modelId, field) =>
      modelId !== undefined && field !== undefined && guard.fields(modelId)[field] === "hidden",
  };
}

/** Names of members (usernames) and API tokens (`token:<id>`), by actor id. */
export async function actorNames(
  ctx: QueryCtx,
  actorIds: Iterable<string>,
): Promise<Map<string, string>> {
  const ids = [...new Set(actorIds)];
  const usernames = await usernamesOf(
    ctx,
    ids.filter((id) => !id.startsWith(TOKEN_ACTOR)),
  );
  const names = new Map<string, string>();
  for (const id of ids) {
    if (id.startsWith(TOKEN_ACTOR)) {
      const tokenId = ctx.db.normalizeId("apiTokens", id.slice(TOKEN_ACTOR.length));
      const token = tokenId ? await ctx.db.get(tokenId) : null;
      names.set(id, token ? `${token.name} (API token)` : "Revoked API token");
    } else {
      names.set(id, usernames.get(id) ?? "Deleted user");
    }
  }
  return names;
}
