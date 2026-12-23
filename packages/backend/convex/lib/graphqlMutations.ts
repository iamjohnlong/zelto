import type { FieldDef, ModelDef, Permission, SchemaSnapshot } from "@zelto/core";
import { ConvexError } from "convex/values";
import {
  type GraphQLEnumType,
  GraphQLError,
  type GraphQLFieldConfigArgumentMap,
  type GraphQLFieldConfigMap,
  GraphQLID,
  type GraphQLInputObjectType,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  type GraphQLScalarType,
  GraphQLString,
} from "graphql";
import type { Doc } from "../_generated/dataModel";

import { type FilterKey, findEntries, type QueryScope, type Where } from "./contentQuery";
import { type EntryView, localeChain } from "./entryView";
import {
  createEntry,
  DRAFT,
  PUBLISHED,
  publishEntry,
  removeEntry,
  unpublishEntry,
  updateDraft,
} from "./entryWrites";
import { buildMutationInputs, graphQLErrorOf, NestedWrites } from "./graphqlNested";
import type { GraphQLContext, Source } from "./graphqlSchema";
import { scheduleEntryAction } from "./publishing";
import { moveEntryLocales } from "./workflowMoves";

/**
 * The GraphQL Content API's mutations, per model: create, update, upsert, delete, publish and
 * unpublish one entry, and update, delete, publish and unpublish many. They write through the
 * same functions as the Studio, so they validate, audit and notify webhooks the same way, and
 * they need the token permission of their kind (`content:create`, `content:update`,
 * `content:delete`, `content:publish`). Writes go to the DRAFT, in `locale` for localized
 * fields. Reference and component fields take nested operations (lib/graphqlNested.ts); asset
 * fields take ids; rich text, location and JSON fields the same JSON the queries return.
 */

/** At most this many entries per batch mutation, as in the Studio's bulk actions. */
const MAX_BATCH = 50;

/** The arguments of a batch mutation. */
interface ManyArgs {
  where?: Where | null;
  first?: number | null;
  data?: Record<string, unknown>;
  locale?: string | null;
  locales?: string[] | null;
  to?: string | null;
  from?: string | null;
}

type Writer = NonNullable<GraphQLContext["writer"]>;

export interface MutationDeps {
  environment: Doc<"environments">;
  snapshot: SchemaSnapshot;
  objectTypes: ReadonlyMap<string, GraphQLObjectType<Source, GraphQLContext>>;
  enumTypes: ReadonlyMap<string, GraphQLEnumType>;
  scalars: Partial<Record<FieldDef["type"], GraphQLScalarType>>;
  jsonScalar: GraphQLScalarType;
  filters: ReadonlyMap<
    string,
    {
      keys: ReadonlyMap<string, FilterKey>;
      whereInput: GraphQLInputObjectType;
      uniqueInput: GraphQLInputObjectType;
    }
  >;
  stageEnum: GraphQLEnumType;
  localeEnum: GraphQLEnumType;
  toSource: (view: EntryView, scope: QueryScope) => Source;
}

const ACTIONS: Record<Permission & `content:${string}`, string> = {
  "content:read": "read content",
  "content:create": "create entries",
  "content:update": "update entries",
  "content:delete": "delete entries",
  "content:publish": "publish entries",
};

export function buildMutationFields(
  deps: MutationDeps,
): GraphQLFieldConfigMap<unknown, GraphQLContext> {
  const { environment, snapshot } = deps;
  const fields: GraphQLFieldConfigMap<unknown, GraphQLContext> = {};

  const BatchFailure = new GraphQLObjectType({
    name: "BatchFailure",
    fields: {
      id: { type: new GraphQLNonNull(GraphQLID) },
      code: { type: new GraphQLNonNull(GraphQLString) },
      message: { type: new GraphQLNonNull(GraphQLString) },
    },
  });
  const BatchPayload = new GraphQLObjectType({
    name: "BatchPayload",
    description: "How many entries the batch changed, and the ones it couldn't, with why.",
    fields: {
      count: { type: new GraphQLNonNull(GraphQLInt) },
      failed: { type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(BatchFailure))) },
    },
  });

  // `<Model>CreateInput`, `<Model>UpdateInput` and the nested operations (lib/graphqlNested.ts).
  const inputs = buildMutationInputs({
    snapshot,
    enumTypes: deps.enumTypes,
    scalars: deps.scalars,
    jsonScalar: deps.jsonScalar,
    uniqueInput: (modelId) => deps.filters.get(modelId)?.uniqueInput,
  });

  /** Fails unless the caller reads `stage`: a mutation finds, changes and returns content there. */
  const assertReads = (context: GraphQLContext, stage: string) => {
    if (!context.stages.includes(stage)) {
      throw new GraphQLError(`This token can't read the ${stage} stage`, {
        extensions: { code: "FORBIDDEN" },
      });
    }
  };

  /** The caller, once it may make this kind of change and read the stages the mutation uses. */
  const writerOf = (
    context: GraphQLContext,
    permission: keyof typeof ACTIONS,
    ...stages: string[]
  ) => {
    const writer = context.writer;
    if (!writer) {
      throw new GraphQLError("Send mutations as POST requests", {
        extensions: { code: "BAD_REQUEST" },
      });
    }
    if (!writer.permissions.includes(permission)) {
      throw new GraphQLError(`This token can't ${ACTIONS[permission]}`, {
        extensions: { code: "FORBIDDEN" },
      });
    }
    for (const stage of stages) assertReads(context, stage);
    return writer;
  };

  const scopeFor = (context: GraphQLContext, stage: string, locale: string): QueryScope => ({
    ctx: context.ctx,
    snapshot,
    environment,
    stage,
    chain: localeChain(environment, locale),
    views: context.views,
    guard: context.guard, // Content permissions (lib/contentRules.ts)
    readable: (_model, readStage) => context.stages.includes(readStage),
  });

  /** The entry a mutation returns, read fresh in `stage` after the write. */
  const payload = async (
    context: GraphQLContext,
    model: ModelDef,
    entryId: string,
    stage: string,
    locale: string,
  ) => {
    context.views.clear();
    const scope = scopeFor(context, stage, locale);
    const filters = deps.filters.get(model.id);
    if (!filters) return null;
    const [view] = await findEntries(scope, model, filters.keys, {
      where: { id: entryId },
      first: 1,
    });
    return view ? deps.toSource(view, scope) : null;
  };

  /** The one entry `where` names in `stage`; fails when none or several match. */
  const findOne = async (
    context: GraphQLContext,
    model: ModelDef,
    where: Where | undefined,
    stage: string,
  ): Promise<Doc<"entries">> => {
    let entryId: string | undefined;
    if (model.kind === "singleton" && !where) {
      const entry = await context.ctx.db
        .query("entries")
        .withIndex("by_env_model", (q) =>
          q.eq("environmentId", environment._id).eq("modelId", model.id),
        )
        // A trashed singleton entry doesn't count (lib/trash.ts).
        .filter((q) => q.eq(q.field("deletedAt"), undefined))
        .first();
      entryId = entry?._id;
    } else {
      if (!where || Object.values(where).every((value) => value === undefined || value === null)) {
        throw new GraphQLError(`Give one unique field of ${model.apiId} in where`, {
          extensions: { code: "BAD_REQUEST" },
        });
      }
      const filters = deps.filters.get(model.id);
      const views = filters
        ? await findEntries(
            scopeFor(context, stage, environment.defaultLocale),
            model,
            filters.keys,
            {
              where,
              first: 2,
            },
          )
        : [];
      if (views.length > 1) {
        throw new GraphQLError(`Several ${model.apiId} entries match in ${stage}; use the id`, {
          extensions: { code: "BAD_REQUEST" },
        });
      }
      entryId = views[0]?.id;
    }
    const id = entryId ? context.ctx.db.normalizeId("entries", entryId) : null;
    const entry = id ? await context.ctx.db.get(id) : null;
    if (!entry || entry.environmentId !== environment._id || entry.modelId !== model.id) {
      throw new GraphQLError(`No ${model.apiId} entry matches in ${stage}`, {
        extensions: { code: "NOT_FOUND" },
      });
    }
    return entry;
  };

  /** Runs a write, turning its errors into GraphQL errors. */
  const write = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      throw graphQLErrorOf(error);
    }
  };

  const localeArg = {
    type: deps.localeEnum,
    description: "The locale localized fields are written in. Defaults to the default locale.",
  };
  const localesArg = {
    type: new GraphQLList(new GraphQLNonNull(deps.localeEnum)),
    description: "Defaults to every locale the draft has.",
  };
  /** What schedulePublish / scheduleUnpublish return: the planned action (lib/publishing.ts). */
  const ScheduledAction = new GraphQLObjectType({
    name: "ScheduledAction",
    description: "A publish or unpublish planned for a time; it runs as whoever scheduled it.",
    fields: {
      id: { type: new GraphQLNonNull(GraphQLID) },
      action: { type: new GraphQLNonNull(GraphQLString) },
      stage: { type: new GraphQLNonNull(GraphQLString) },
      locales: { type: new GraphQLList(new GraphQLNonNull(GraphQLString)) },
      runAt: { type: new GraphQLNonNull(GraphQLString), description: "ISO-8601, UTC." },
      status: { type: new GraphQLNonNull(GraphQLString) },
    },
  });
  const atArg = {
    type: new GraphQLNonNull(deps.scalars.datetime ?? GraphQLString),
    description: "When to run it: an ISO-8601 date-time in UTC (ending in Z), in the future.",
  };
  /** Plans `action` of the entry at `at`, as the caller; returns the plan. */
  const scheduleAction = async (
    context: GraphQLContext,
    entry: Doc<"entries">,
    plan: { action: "publish" | "unpublish"; stage: string; locales: string[] | undefined },
    at: string,
  ) => {
    const writer = writerOf(context, "content:publish", DRAFT);
    const runAt = Date.parse(at);
    const scheduleId = await write(() =>
      scheduleEntryAction(writer.ctx, {
        ...plan,
        entryId: entry._id,
        environment,
        actorId: writer.actorId,
        runAt,
      }),
    );
    return {
      id: scheduleId,
      ...plan,
      runAt: new Date(runAt).toISOString(),
      status: "pending",
    };
  };

  for (const model of snapshot.models) {
    if (model.kind === "component") continue;
    const type = deps.objectTypes.get(model.id);
    const filters = deps.filters.get(model.id);
    if (!type || !filters) continue;
    const singleton = model.kind === "singleton";
    const whereArg: GraphQLFieldConfigArgumentMap = singleton
      ? {}
      : { where: { type: new GraphQLNonNull(filters.uniqueInput) } };
    const localeOf = (args: { locale?: string | null }) => args.locale ?? environment.defaultLocale;
    /** Nested operations of one mutation, as the writer and in its locale. */
    const nestedFor = (context: GraphQLContext, writer: Writer, locale: string) =>
      new NestedWrites({
        ctx: writer.ctx,
        environment,
        snapshot,
        actorId: writer.actorId,
        locale,
        allow: (permission) => {
          writerOf(context, permission, DRAFT);
        },
        findOne: (target, where) => findOne(context, target, where, DRAFT),
      });

    const create = async (
      context: GraphQLContext,
      input: Record<string, unknown>,
      locale: string,
    ) => {
      const writer = writerOf(context, "content:create", DRAFT);
      const nested = nestedFor(context, writer, locale);
      const entryId = await write(async () => {
        // Related entries first: the new entry references them.
        const data = await nested.data(model, input, null);
        const id = await createEntry(writer.ctx, {
          environment,
          userId: writer.actorId,
          modelApiId: model.apiId,
          locale,
          data,
        });
        await nested.finish();
        return id;
      });
      return await payload(context, model, entryId, DRAFT, locale);
    };
    const update = async (
      context: GraphQLContext,
      entry: Doc<"entries">,
      input: Record<string, unknown>,
      locale: string,
    ) => {
      const writer = writerOf(context, "content:update", DRAFT);
      const nested = nestedFor(context, writer, locale);
      await write(async () => {
        const data = await nested.data(model, input, () => nested.view(entry, model));
        await updateDraft(writer.ctx, { entry, environment, userId: writer.actorId, locale, data });
        await nested.finish();
      });
      return await payload(context, model, entry._id, DRAFT, locale);
    };

    if (!singleton) {
      fields[`create${model.apiId}`] = {
        type,
        description: `Creates a ${model.apiId} entry; it starts as a draft.`,
        args: { data: { type: new GraphQLNonNull(inputs.create(model)) }, locale: localeArg },
        resolve: async (_root, args, context) => await create(context, args.data, localeOf(args)),
      };
      fields[`update${model.apiId}`] = {
        type,
        description: `Changes a ${model.apiId} entry's draft.`,
        args: {
          ...whereArg,
          data: { type: new GraphQLNonNull(inputs.update(model)) },
          locale: localeArg,
        },
        resolve: async (_root, args, context) => {
          writerOf(context, "content:update", DRAFT);
          const entry = await findOne(context, model, args.where, DRAFT);
          return await update(context, entry, args.data, localeOf(args));
        },
      };
    }
    fields[`upsert${model.apiId}`] = {
      type,
      description: singleton
        ? `Creates ${model.apiId}'s entry, or changes its draft when it exists.`
        : `Changes the ${model.apiId} entry \`where\` names, or creates one when none matches.`,
      args: {
        ...whereArg,
        upsert: { type: new GraphQLNonNull(inputs.upsert(model)) },
        locale: localeArg,
      },
      resolve: async (_root, args, context) => {
        assertReads(context, DRAFT);
        let entry: Doc<"entries"> | null = null;
        try {
          entry = await findOne(context, model, args.where, DRAFT);
        } catch (error) {
          if (!(error instanceof GraphQLError) || error.extensions.code !== "NOT_FOUND")
            throw error;
        }
        return entry
          ? await update(context, entry, args.upsert.update, localeOf(args))
          : await create(context, args.upsert.create, localeOf(args));
      },
    };
    fields[`delete${model.apiId}`] = {
      type,
      description: `Deletes a ${model.apiId} entry from every stage; returns its last draft.`,
      args: whereArg,
      resolve: async (_root, args, context) => {
        const writer = writerOf(context, "content:delete", DRAFT);
        const entry = await findOne(context, model, args.where, DRAFT);
        const before = await payload(context, model, entry._id, DRAFT, environment.defaultLocale);
        await write(() => removeEntry(writer.ctx, { entry, environment, userId: writer.actorId }));
        context.views.clear();
        return before;
      },
    };
    fields[`publish${model.apiId}`] = {
      type,
      description: `Publishes a ${model.apiId} entry's draft to \`to\` (PUBLISHED by default); returns it there.`,
      args: { ...whereArg, locales: localesArg, to: { type: deps.stageEnum } },
      resolve: async (_root, args, context) => {
        const to = args.to ?? PUBLISHED;
        const writer = writerOf(context, "content:publish", DRAFT, to);
        const entry = await findOne(context, model, args.where, DRAFT);
        await write(() =>
          publishEntry(writer.ctx, {
            entry,
            environment,
            userId: writer.actorId,
            locales: args.locales ?? undefined,
            toStage: to,
          }),
        );
        return await payload(
          context,
          model,
          entry._id,
          to,
          args.locales?.[0] ?? environment.defaultLocale,
        );
      },
    };
    fields[`unpublish${model.apiId}`] = {
      type,
      description: `Removes a ${model.apiId} entry from \`from\` (PUBLISHED by default), or only some locales of it; returns its draft.`,
      args: { ...whereArg, locales: localesArg, from: { type: deps.stageEnum } },
      resolve: async (_root, args, context) => {
        const from = args.from ?? PUBLISHED;
        const writer = writerOf(context, "content:publish", DRAFT, from);
        const entry = await findOne(context, model, args.where, from);
        await write(() =>
          unpublishEntry(writer.ctx, {
            entry,
            environment,
            userId: writer.actorId,
            fromStage: from,
            locales: args.locales ?? undefined,
          }),
        );
        return await payload(context, model, entry._id, DRAFT, environment.defaultLocale);
      },
    };
    // Review workflows (lib/workflowMoves.ts): returns the entry's draft after the move.
    fields[`moveTo${model.apiId}Step`] = {
      type,
      description: `Moves a ${model.apiId} entry to a step of its workflow by the step's API ID (e.g. IN_REVIEW); a step that publishes publishes the draft in the same move. In a workflow that moves each locale on its own, \`locales\` names the locales to move (required there; refused elsewhere), each published alone. Returns its draft (in the first locale moved).`,
      args: {
        ...whereArg,
        step: { type: new GraphQLNonNull(GraphQLString) },
        comment: { type: GraphQLString },
        locales: {
          type: localesArg.type,
          description:
            "Per-locale workflows: the locales to move, all or none. Required there; refused by workflows that move entries as a whole.",
        },
      },
      resolve: async (_root, args, context) => {
        const writer = writerOf(context, "content:update", DRAFT);
        const entry = await findOne(context, model, args.where, DRAFT);
        await write(() =>
          moveEntryLocales(writer.ctx, {
            entry,
            environment,
            actorId: writer.actorId,
            step: args.step,
            comment: args.comment ?? undefined,
            locales: args.locales ?? undefined,
          }),
        );
        return await payload(
          context,
          model,
          entry._id,
          DRAFT,
          args.locales?.[0] ?? environment.defaultLocale,
        );
      },
    };
    fields[`schedulePublish${model.apiId}`] = {
      type: new GraphQLNonNull(ScheduledAction),
      description: `Publishes a ${model.apiId} entry's draft to \`to\` (PUBLISHED by default) at \`at\`, as the caller; their permission is checked when it runs.`,
      args: { ...whereArg, locales: localesArg, to: { type: deps.stageEnum }, at: atArg },
      resolve: async (_root, args, context) => {
        writerOf(context, "content:publish", DRAFT);
        const entry = await findOne(context, model, args.where, DRAFT);
        const plan = {
          action: "publish" as const,
          stage: args.to ?? PUBLISHED,
          locales: args.locales ?? undefined,
        };
        return await scheduleAction(context, entry, plan, args.at);
      },
    };
    fields[`scheduleUnpublish${model.apiId}`] = {
      type: new GraphQLNonNull(ScheduledAction),
      description: `Removes a ${model.apiId} entry from \`from\` (PUBLISHED by default), or only some locales of it, at \`at\`.`,
      args: { ...whereArg, locales: localesArg, from: { type: deps.stageEnum }, at: atArg },
      resolve: async (_root, args, context) => {
        writerOf(context, "content:publish", DRAFT);
        const entry = await findOne(context, model, args.where, DRAFT);
        const plan = {
          action: "unpublish" as const,
          stage: args.from ?? PUBLISHED,
          locales: args.locales ?? undefined,
        };
        return await scheduleAction(context, entry, plan, args.at);
      },
    };
    if (singleton) continue;

    /** Runs `act` on up to 50 entries that `where` matches in `stage`, each on its own. */
    const many =
      (
        permission: keyof typeof ACTIONS,
        stage: (args: ManyArgs) => string,
        act: (writer: Writer, entry: Doc<"entries">, args: ManyArgs) => Promise<unknown>,
      ) =>
      async (_root: unknown, args: ManyArgs, context: GraphQLContext) => {
        const writer = writerOf(context, permission, DRAFT, stage(args));
        const first = Math.min(Math.max(args.first ?? MAX_BATCH, 0), MAX_BATCH);
        const views = await findEntries(
          scopeFor(context, stage(args), environment.defaultLocale),
          model,
          filters.keys,
          {
            where: args.where ?? null,
            first,
          },
        );
        let count = 0;
        const failed: { id: string; code: string; message: string }[] = [];
        for (const view of views) {
          const entry = await context.ctx.db.get(view.id);
          if (!entry) continue;
          try {
            await act(writer, entry, args);
            count++;
          } catch (error) {
            // Each write checks everything before it writes, so a failed entry is unchanged.
            if (!(error instanceof ConvexError)) throw error;
            const graphQLError = graphQLErrorOf(error);
            failed.push({
              id: view.id,
              code: String(graphQLError.extensions.code),
              message: graphQLError.message,
            });
          }
        }
        context.views.clear();
        return { count, failed };
      };
    const manyArgs = {
      where: {
        type: filters.whereInput,
        description: "Entries to change; all of them when left out.",
      },
      first: {
        type: GraphQLInt,
        description: `How many matching entries to change: ${MAX_BATCH} at most.`,
      },
    };
    const plural = model.pluralApiId.charAt(0).toUpperCase() + model.pluralApiId.slice(1);
    const draft = () => DRAFT;
    const updateManyInput = inputs.updateMany(model);
    if (updateManyInput) {
      fields[`updateMany${plural}`] = {
        type: new GraphQLNonNull(BatchPayload),
        description: `Sets the same values on the drafts of ${model.apiId} entries that match.`,
        args: {
          ...manyArgs,
          data: { type: new GraphQLNonNull(updateManyInput) },
          locale: localeArg,
        },
        resolve: many("content:update", draft, (writer, entry, args) =>
          updateDraft(writer.ctx, {
            entry,
            environment,
            userId: writer.actorId,
            locale: args.locale ?? environment.defaultLocale,
            data: args.data ?? {},
          }),
        ),
      };
    }
    fields[`deleteMany${plural}`] = {
      type: new GraphQLNonNull(BatchPayload),
      description: `Deletes ${model.apiId} entries whose drafts match.`,
      args: manyArgs,
      resolve: many("content:delete", draft, (writer, entry) =>
        removeEntry(writer.ctx, { entry, environment, userId: writer.actorId }),
      ),
    };
    fields[`publishMany${plural}`] = {
      type: new GraphQLNonNull(BatchPayload),
      description: `Publishes ${model.apiId} entries whose drafts match.`,
      args: { ...manyArgs, locales: localesArg, to: { type: deps.stageEnum } },
      resolve: many("content:publish", draft, (writer, entry, args) =>
        publishEntry(writer.ctx, {
          entry,
          environment,
          userId: writer.actorId,
          locales: args.locales ?? undefined,
          toStage: args.to ?? PUBLISHED,
        }),
      ),
    };
    fields[`unpublishMany${plural}`] = {
      type: new GraphQLNonNull(BatchPayload),
      description: `Removes ${model.apiId} entries that match in \`from\` (PUBLISHED by default) from it.`,
      args: { ...manyArgs, locales: localesArg, from: { type: deps.stageEnum } },
      resolve: many(
        "content:publish",
        (args) => args.from ?? PUBLISHED,
        (writer, entry, args) =>
          unpublishEntry(writer.ctx, {
            entry,
            environment,
            userId: writer.actorId,
            fromStage: args.from ?? PUBLISHED,
            locales: args.locales ?? undefined,
          }),
      ),
    };
  }
  return fields;
}
