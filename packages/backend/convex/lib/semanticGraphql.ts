import type { ModelDef, SchemaSnapshot } from "@zelto/core";
import {
  GraphQLError,
  type GraphQLFieldConfig,
  GraphQLFloat,
  GraphQLID,
  GraphQLInputObjectType,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  type GraphQLObjectType,
  GraphQLString,
  GraphQLUnionType,
} from "graphql";
import { loadView, type QueryScope } from "./contentQuery";
import type { EntryView } from "./entryView";
import type { GraphQLContext, Source } from "./graphqlSchema";
import { isSearchableModel, lookupSimilar } from "./semantic";

/**
 * Semantic search in the GraphQL Content API (docs/SEMANTIC-SEARCH.md): the `_similar` filter's
 * input and the `related` field of entries. Both resolve through lib/semantic.ts.
 */

/** `_similar: { text | id, threshold, limit }` in every searchable model's where input. */
export const similarInput = () =>
  new GraphQLInputObjectType({
    name: "SimilarInput",
    description: "Semantic search: give either text or the id of an entry to find entries like it.",
    fields: {
      text: {
        type: GraphQLString,
        description: "Find entries about this (up to 2,000 characters).",
      },
      id: { type: GraphQLID, description: "Find entries like this one (it is left out)." },
      threshold: {
        type: GraphQLFloat,
        description: "The lowest similarity to include, from -1 to 1 (cosine similarity).",
      },
      limit: {
        type: GraphQLInt,
        description:
          "How many of the closest entries the other filters see: 50 by default, at most 200.",
      },
    },
  });

/** The most `related` returns. */
const MAX_RELATED = 20;

/** `related`'s type: any entry type of the schema. */
export const relatedEntryUnion = (types: () => GraphQLObjectType<Source, GraphQLContext>[]) =>
  new GraphQLUnionType({
    name: "RelatedEntry",
    description: "An entry of any model, as `related` returns it.",
    types,
    resolveType: (source: Source) => source.typeName,
  });

/**
 * `related(first, models)`: the entries closest in meaning to this one, in the stage and
 * locales being read, as the reader may read them. HTTP API only, like `_similar`.
 */
export function relatedField(deps: {
  snapshot: SchemaSnapshot;
  type: GraphQLUnionType;
  view: (source: Source) => EntryView;
  readable: (modelApiId: string, stage: string) => boolean;
  toSource: (view: EntryView, scope: QueryScope) => Source;
}): GraphQLFieldConfig<
  Source,
  GraphQLContext,
  { first?: number | null; models?: string[] | null }
> {
  return {
    type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(deps.type))),
    description:
      "Entries closest in meaning to this one (semantic search), closest first. Needs semantic search on; HTTP API only, not live queries.",
    args: {
      first: { type: GraphQLInt, description: `5 by default, at most ${MAX_RELATED}.` },
      models: {
        type: new GraphQLList(new GraphQLNonNull(GraphQLString)),
        description: "Only entries of these models (apiIds); every indexed model by default.",
      },
    },
    resolve: async (source, args) => {
      const first = Math.min(Math.max(args.first ?? 5, 0), MAX_RELATED);
      if (first === 0) return [];
      const view = deps.view(source);
      const scope = source.scope;
      let models: ModelDef[] = deps.snapshot.models.filter(
        (model) =>
          isSearchableModel(model, deps.snapshot) && deps.readable(model.apiId, scope.stage),
      );
      if (args.models) {
        const unknown = args.models.find((apiId) => !models.some((model) => model.apiId === apiId));
        if (unknown !== undefined) {
          throw new GraphQLError(`related: "${unknown}" isn't a model with searchable fields`, {
            extensions: { code: "BAD_REQUEST" },
          });
        }
        models = models.filter((model) => args.models?.includes(model.apiId));
      }
      const found = await lookupSimilar(scope, models, { limit: first }, view);
      if (found.status === "error") {
        throw new GraphQLError(found.message, { extensions: { code: found.code } });
      }
      if (found.status === "pending") return [];
      const views = await Promise.all(found.hits.map((hit) => loadView(scope, hit.id)));
      return views.flatMap((item) => (item ? [deps.toSource(item, scope)] : []));
    },
  };
}
