import type { ModelDef } from "@zelto/core";
import { v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import { getInstanceRole, requirePermission } from "./lib/access";
import { requireUserId } from "./lib/auth";
import { actorGuard, allowedLocales } from "./lib/contentRules";
import { NEUTRAL_LOCALE } from "./lib/entryStore";
import { describeEntry, localeChain } from "./lib/entryView";
import { DRAFT, PUBLISHED } from "./lib/entryWrites";
import { fail } from "./lib/errors";
import { query } from "./lib/functions";
import { loadSnapshot } from "./lib/snapshot";
import { usernamesOf } from "./lib/users";

/** Counts stop here; a count at the cap reads as "N+". */
export const COUNT_CAP = 500;
/** How many recently edited entries the project home lists. */
const RECENT_LIMIT = 8;

const modelStatsV = v.object({
  apiId: v.string(),
  displayName: v.string(),
  kind: v.union(v.literal("model"), v.literal("singleton")),
  total: v.number(),
  published: v.number(),
  changed: v.number(),
  draft: v.number(),
});

const recentV = v.object({
  id: v.id("entries"),
  modelApiId: v.string(),
  modelName: v.string(),
  title: v.union(v.string(), v.null()),
  documentInStages: v.array(v.string()),
  updatedAt: v.number(),
  publishedAt: v.union(v.number(), v.null()),
  /** Whether the draft's content differs from what's published (lib/entryView.ts). */
  changed: v.boolean(),
  editor: v.union(v.string(), v.null()),
});

/** The title field's text, when the model has one and the entry a value for it. */
function titleOf(model: ModelDef, data: Record<string, unknown>): string | null {
  const titleField = model.fields.find((field) => field.id === model.titleFieldId);
  const value = titleField ? data[titleField.apiId] : undefined;
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * What a project's home shows for one environment: entries per content model by status, the
 * asset count, the latest edits, and (for those who manage them) pending schema proposals, API
 * tokens and members. Counts are capped at `COUNT_CAP`.
 */
export const overview = query({
  args: { environmentId: v.id("environments") },
  returns: v.object({
    models: v.array(modelStatsV),
    assets: v.number(),
    members: v.number(),
    proposals: v.union(v.number(), v.null()),
    tokens: v.union(v.number(), v.null()),
    recent: v.array(recentV),
  }),
  handler: async (ctx, { environmentId }) => {
    const environment = await ctx.db.get(environmentId);
    if (!environment) fail("NOT_FOUND", "Environment not found");
    const { permissions, userId } = await requirePermission(
      ctx,
      environment.projectId,
      "content:read",
    );
    const snapshot = await loadSnapshot(ctx, environmentId);
    // Content permissions: recent edits the caller can't read are left out (lib/contentRules.ts).
    const guard = await actorGuard(ctx, environment, userId, snapshot);
    const contentModels = snapshot.models.filter((model) => model.kind !== "component");

    const latest: { doc: Doc<"entryDocuments">; model: ModelDef }[] = [];
    const models = await Promise.all(
      contentModels.map(async (model) => {
        // The neutral ("*") documents, most recently edited first.
        const [listed = [], published = []] = await Promise.all(
          [DRAFT, PUBLISHED].map((stage) =>
            ctx.db
              .query("entryDocuments")
              .withIndex("by_list", (q) =>
                q
                  .eq("environmentId", environmentId)
                  .eq("modelId", model.id)
                  .eq("stage", stage)
                  .eq("locale", NEUTRAL_LOCALE),
              )
              .order("desc")
              .take(COUNT_CAP),
          ),
        );
        // Content permissions: only entries the person reads in some locale of their draft
        // count, among the latest COUNT_CAP (lib/contentRules.ts).
        const readable = guard.limitsRead
          ? await Promise.all(
              listed.map((doc) =>
                allowedLocales(ctx, guard, {
                  entry: { _id: doc.entryId, modelId: model.id },
                  action: "read",
                  stage: DRAFT,
                }),
              ),
            )
          : null;
        const drafts = readable
          ? listed.filter((_doc, index) => (readable[index]?.length ?? 0) > 0)
          : listed;
        const publishedAt = new Map(published.map((doc) => [doc.entryId, doc.publishedAt ?? 0]));
        let changed = 0;
        let draft = 0;
        for (const doc of drafts) {
          const live = publishedAt.get(doc.entryId);
          if (live === undefined) draft++;
          else if (doc.updatedAt > live) changed++;
        }
        latest.push(...drafts.slice(0, RECENT_LIMIT).map((doc) => ({ doc, model })));
        return {
          apiId: model.apiId,
          displayName: model.displayName,
          kind: model.kind === "singleton" ? ("singleton" as const) : ("model" as const),
          total: drafts.length,
          published: drafts.length - changed - draft,
          changed,
          draft,
        };
      }),
    );

    const top = latest.sort((a, b) => b.doc.updatedAt - a.doc.updatedAt).slice(0, RECENT_LIMIT);
    const chain = localeChain(environment, environment.defaultLocale);
    const [views, editors] = await Promise.all([
      Promise.all(
        top.map(async ({ doc }) => {
          const entry = await ctx.db.get(doc.entryId);
          return entry
            ? await describeEntry(ctx, { entry, snapshot, stage: DRAFT, chain, guard })
            : null;
        }),
      ),
      usernamesOf(
        ctx,
        top.map(({ doc }) => doc.updatedBy),
      ),
    ]);
    const recent = top.flatMap(({ doc, model }, index) => {
      const view = views[index];
      if (!view) return [];
      return [
        {
          id: view.id,
          modelApiId: model.apiId,
          modelName: model.displayName,
          title: titleOf(model, view.data),
          documentInStages: view.documentInStages,
          updatedAt: view.updatedAt,
          publishedAt: view.publishedAt,
          changed: view.changed,
          editor: editors.get(doc.updatedBy) ?? null,
        },
      ];
    });

    const [assets, members, proposals, tokens] = await Promise.all([
      ctx.db
        .query("assets")
        .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
        .take(COUNT_CAP),
      ctx.db
        .query("projectMembers")
        .withIndex("by_project_user", (q) => q.eq("projectId", environment.projectId))
        .take(COUNT_CAP),
      permissions.includes("schema:write")
        ? ctx.db
            .query("schemaChangesets")
            .withIndex("by_env_status", (q) =>
              q.eq("environmentId", environmentId).eq("status", "draft"),
            )
            .take(COUNT_CAP)
        : null,
      permissions.includes("settings:write")
        ? ctx.db
            .query("apiTokens")
            .withIndex("by_project", (q) => q.eq("projectId", environment.projectId))
            .take(COUNT_CAP)
        : null,
    ]);

    return {
      models,
      assets: assets.length,
      members: members.length,
      proposals: proposals?.length ?? null,
      // Preview tokens are managed with the preview settings, not counted as API tokens.
      tokens: tokens?.filter((token) => token.kind === undefined).length ?? null,
      recent,
    };
  },
});

/**
 * The project cards of the projects list: for each project the caller can open, its primary
 * environment's locales, models and entries (capped at `COUNT_CAP`), its environments and
 * members, and when its content last changed.
 */
export const projectCards = query({
  args: {},
  returns: v.array(
    v.object({
      slug: v.string(),
      environments: v.number(),
      locales: v.number(),
      models: v.number(),
      entries: v.number(),
      members: v.number(),
      updatedAt: v.number(),
    }),
  ),
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const role = await getInstanceRole(ctx, userId);
    const projects =
      role === "owner" || role === "admin"
        ? await ctx.db.query("projects").take(500)
        : (
            await Promise.all(
              (
                await ctx.db
                  .query("projectMembers")
                  .withIndex("by_user", (q) => q.eq("userId", userId))
                  .take(500)
              ).map((membership) => ctx.db.get(membership.projectId)),
            )
          ).filter((project) => project !== null);

    return await Promise.all(
      projects.map(async (project) => {
        const [environments, members] = await Promise.all([
          ctx.db
            .query("environments")
            .withIndex("by_project_apiId", (q) => q.eq("projectId", project._id))
            .take(100),
          ctx.db
            .query("projectMembers")
            .withIndex("by_project_user", (q) => q.eq("projectId", project._id))
            .take(COUNT_CAP),
        ]);
        const primary = environments.find((environment) => environment.isPrimary);
        const [models, entries] = primary
          ? await Promise.all([
              ctx.db
                .query("models")
                .withIndex("by_env_modelId", (q) => q.eq("environmentId", primary._id))
                .collect(),
              ctx.db
                .query("entries")
                .withIndex("by_env_model", (q) => q.eq("environmentId", primary._id))
                // Trashed entries don't count (lib/trash.ts).
                .filter((q) => q.eq(q.field("deletedAt"), undefined))
                .take(COUNT_CAP),
            ])
          : [[], []];
        return {
          slug: project.slug,
          environments: environments.length,
          locales: primary?.locales.length ?? 0,
          models: models.filter((model) => model.kind !== "component").length,
          entries: entries.length,
          members: members.length,
          updatedAt: Math.max(project._creationTime, ...entries.map((entry) => entry.updatedAt)),
        };
      }),
    );
  },
});
