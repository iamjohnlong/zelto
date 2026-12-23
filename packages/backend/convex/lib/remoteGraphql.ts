import {
  type ExternalReferenceValue,
  type FieldDef,
  isExternalReferenceValue,
  type ModelDef,
  RESERVED_MODEL_API_IDS,
  type SchemaSnapshot,
} from "@zelto/core";
import {
  GraphQLBoolean,
  GraphQLEnumType,
  GraphQLError,
  type GraphQLFieldConfig,
  type GraphQLFieldConfigMap,
  GraphQLFloat,
  GraphQLID,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  GraphQLObjectType,
  type GraphQLOutputType,
  GraphQLScalarType,
  GraphQLString,
} from "graphql";
import type { GraphQLContext, Source } from "./graphqlSchema";
import { renderCall } from "./remoteCalls";
import {
  lookupCall,
  RemoteDataError,
  type RemoteSourceInfo,
  remoteFieldCall,
  renderOrFail,
} from "./remoteContent";
import { parseSdl, TYPE_PREFIX_PATTERN } from "./remoteSdl";

/**
 * Remote content in the GraphQL Content API (docs/REMOTE-CONTENT.md): each source's SDL types
 * under its type prefix, remote fields, external references (`<Type>Reference`, with `record`)
 * and top-level remote fields. A failing source makes its field null with an error at that path;
 * the rest of the query is unaffected.
 */

/** A source's types in the Content API. */
type RemoteType = GraphQLObjectType | GraphQLEnumType | GraphQLScalarType;

/** An external reference as its type resolves it: the stored value and the locale read. */
type ReferenceSource = ExternalReferenceValue & { locale: string };

/** A remote error as a GraphQL error at the resolver's path. */
const asGraphQLError = (error: unknown) =>
  error instanceof RemoteDataError
    ? new GraphQLError(error.message, { extensions: { code: error.code } })
    : error;

/** The data of a call, made through the request's RemoteContext. */
function remoteValue(context: GraphQLContext, resolve: () => unknown): unknown {
  if (!context.remote) {
    throw new GraphQLError("Remote data isn't available in this request", {
      extensions: { code: "REMOTE_UNAVAILABLE" },
    });
  }
  try {
    return resolve();
  } catch (error) {
    throw asGraphQLError(error);
  }
}

/** A value shaped for a remote field's list flag: a list field takes the items of an array. */
function shaped(value: unknown, list: boolean): unknown {
  if (value === null || value === undefined) return null;
  if (list !== Array.isArray(value)) {
    throw new GraphQLError(
      list
        ? "The source returned one value where the field expects a list; check its result path"
        : "The source returned a list where the field expects one value; check its result path",
      { extensions: { code: "REMOTE_SHAPE" } },
    );
  }
  return value;
}

const ARG_TYPES: Record<string, GraphQLScalarType> = {
  String: GraphQLString,
  Int: GraphQLInt,
  Float: GraphQLFloat,
  Boolean: GraphQLBoolean,
  ID: GraphQLID,
};

export interface RemoteSchemaParts {
  /** A source's type (by its SDL name), when the source's types made it into the schema. */
  typeOf(sourceId: string | undefined, name: string | undefined): GraphQLOutputType | undefined;
  /** The `<Prefix><Type>Reference` type of external references to a source's type. */
  referenceTypeOf(
    sourceId: string | undefined,
    name: string | undefined,
  ): GraphQLObjectType | undefined;
  /** Top-level remote fields by name (only for callers with a token). */
  rootFields: GraphQLFieldConfigMap<unknown, GraphQLContext>;
  /** Every remote type, so the schema lists them even when no field uses them yet. */
  types: RemoteType[];
}

/** Type names the Content API defines itself, beyond RESERVED_MODEL_API_IDS. */
const BUILT_IN_NAMES = [
  "String",
  "Int",
  "Float",
  "Boolean",
  "ID",
  "WorkflowStep",
  "BatchPayload",
  "BatchFailure",
];

/** Names a source's prefixed types can't take: the API's own, the models' and enumerations'. */
export function takenTypeNames(snapshot: SchemaSnapshot): Set<string> {
  return new Set([
    ...RESERVED_MODEL_API_IDS,
    ...BUILT_IN_NAMES,
    ...snapshot.models.map((model) => model.apiId),
    ...snapshot.enumerations.map((enumeration) => enumeration.apiId),
  ]);
}

/**
 * The GraphQL types of an environment's sources. A source whose SDL doesn't parse, or whose
 * prefixed names collide with taken names (takenTypeNames) or another source's, is left out:
 * its fields resolve to errors instead of breaking the schema.
 */
export function buildRemoteParts(
  sources: readonly RemoteSourceInfo[],
  snapshot: SchemaSnapshot,
  jsonScalar: GraphQLScalarType,
): RemoteSchemaParts {
  const builtins: Record<string, GraphQLOutputType> = {
    ID: GraphQLID,
    String: GraphQLString,
    Int: GraphQLInt,
    Float: GraphQLFloat,
    Boolean: GraphQLBoolean,
    JSON: jsonScalar,
    Json: jsonScalar,
  };
  const used = takenTypeNames(snapshot);
  const bySource = new Map<string, Map<string, RemoteType>>();
  const references = new Map<string, GraphQLObjectType>();
  const rootFields: GraphQLFieldConfigMap<unknown, GraphQLContext> = {};

  for (const source of sources) {
    const parsed = parseSdl(source.sdl);
    if (!("types" in parsed) || !TYPE_PREFIX_PATTERN.test(source.typePrefix)) continue;
    const prefixed = (name: string) => `${source.typePrefix}${name}`;
    const names = [...parsed.types.keys()].flatMap((name) => [
      prefixed(name),
      `${prefixed(name)}Reference`,
    ]);
    if (names.some((name) => used.has(name))) continue;
    for (const name of names) used.add(name);

    const types = new Map<string, RemoteType>();
    const outputOf = (name: string, list: boolean): GraphQLOutputType => {
      const base = builtins[name] ?? types.get(name) ?? jsonScalar;
      return list ? new GraphQLList(base) : base;
    };
    for (const type of parsed.types.values()) {
      if (type.kind === "scalar") {
        types.set(
          type.name,
          new GraphQLScalarType({
            name: prefixed(type.name),
            description: `${type.name} of ${source.name}, as the source sends it.`,
          }),
        );
      } else if (type.kind === "enum") {
        types.set(
          type.name,
          new GraphQLEnumType({
            name: prefixed(type.name),
            values: Object.fromEntries(type.values.map((value) => [value, { value }])),
          }),
        );
      } else {
        types.set(
          type.name,
          new GraphQLObjectType({
            name: prefixed(type.name),
            description: type.description ?? `${type.name} from the remote source ${source.name}.`,
            fields: () =>
              Object.fromEntries(
                type.fields.map((field) => [
                  field.name,
                  {
                    type: outputOf(field.type.name, field.type.list),
                    ...(field.description ? { description: field.description } : {}),
                  },
                ]),
              ),
          }),
        );
      }
    }
    bySource.set(source.sourceId, types);

    for (const [name, type] of types) {
      if (!(type instanceof GraphQLObjectType)) continue;
      references.set(
        `${source.sourceId}:${name}`,
        new GraphQLObjectType<ReferenceSource, GraphQLContext>({
          name: `${prefixed(name)}Reference`,
          description: `A ${name} record of ${source.name}, picked in an external reference field.`,
          fields: {
            id: { type: new GraphQLNonNull(GraphQLString), description: "The record's id." },
            source: { type: new GraphQLNonNull(GraphQLString) },
            type: { type: new GraphQLNonNull(GraphQLString) },
            label: {
              type: GraphQLString,
              description: "The record's title when it was picked.",
            },
            record: {
              type,
              description: "The record, fetched from the source (cached).",
              resolve: (reference, _args, context) =>
                remoteValue(context, () => {
                  const remote = context.remote;
                  if (!remote) return null;
                  return shaped(remote.get(lookupCall(remote, reference, reference.locale)), false);
                }),
            },
          },
        }),
      );
    }

    for (const root of source.rootFields) {
      const type = types.get(root.returnType);
      if (!type || !(type instanceof GraphQLObjectType || type instanceof GraphQLScalarType)) {
        continue;
      }
      rootFields[root.name] = {
        type: root.list ? new GraphQLList(type) : type,
        description: root.description ?? `Fetched from the remote source ${source.name}.`,
        args: Object.fromEntries(
          root.args.map((arg) => {
            const base = ARG_TYPES[arg.type] ?? GraphQLString;
            return [arg.name, { type: arg.required ? new GraphQLNonNull(base) : base }];
          }),
        ),
        resolve: (_root, args: Record<string, unknown>, context) =>
          remoteValue(context, () => {
            const remote = context.remote;
            if (!remote) return null;
            const call = renderOrFail(source, () =>
              renderCall(source, root.request, {
                args,
                locale: context.environment.defaultLocale,
              }),
            );
            return shaped(remote.get(call), root.list);
          }),
      };
    }
  }

  return {
    typeOf: (sourceId, name) => (sourceId && name ? bySource.get(sourceId)?.get(name) : undefined),
    referenceTypeOf: (sourceId, name) =>
      sourceId && name ? references.get(`${sourceId}:${name}`) : undefined,
    rootFields,
    types: [
      ...[...bySource.values()].flatMap((types) => [...types.values()]),
      ...references.values(),
    ],
  };
}

/**
 * A remote or external reference field of `model` (a model or component). A remote field renders
 * its request from the entry's data (`{{doc.<apiId>}}`, `{{doc.id}}`) and the first locale read
 * (`{{locale}}`); an external reference returns the stored `{ source, type, id, label }` with
 * `record` fetched by id.
 */
export function remoteFieldConfig(
  parts: RemoteSchemaParts,
  model: ModelDef,
  field: FieldDef,
  jsonScalar: GraphQLScalarType,
): GraphQLFieldConfig<Source, GraphQLContext> {
  const description = field.description ? { description: field.description } : {};
  const { remoteSourceId, remoteType } = field.config ?? {};
  if (field.type === "externalReference") {
    const referenceType = parts.referenceTypeOf(remoteSourceId, remoteType);
    const base = referenceType ?? jsonScalar;
    return {
      type: field.list ? new GraphQLList(new GraphQLNonNull(base)) : base,
      ...description,
      resolve: (source) => {
        const value = source.data[field.apiId];
        // `record` is fetched in the first locale read; without the type (its source is gone or
        // broken) the stored value is returned as JSON.
        const locale = source.scope.chain[0] ?? source.scope.environment.defaultLocale;
        const item = (
          reference: ExternalReferenceValue,
        ): ReferenceSource | ExternalReferenceValue =>
          referenceType ? { ...reference, locale } : reference;
        if (field.list) {
          return Array.isArray(value) ? value.filter(isExternalReferenceValue).map(item) : [];
        }
        return isExternalReferenceValue(value) ? item(value) : null;
      },
    };
  }
  const base = parts.typeOf(remoteSourceId, remoteType) ?? jsonScalar;
  return {
    type: field.list ? new GraphQLList(base) : base,
    ...description,
    resolve: (source, _args, context) => {
      // The entry stores nothing for a remote field, so its data can't show that it's hidden.
      if (source.scope.guard?.fields(model.id)[field.apiId] === "hidden") return null;
      return remoteValue(context, () => {
        const remote = context.remote;
        if (!remote) return null;
        const call = remoteFieldCall(
          remote,
          field,
          source.data,
          source.view?.id,
          source.scope.chain[0] ?? context.environment.defaultLocale,
        );
        return shaped(remote.get(call), field.list);
      });
    },
  };
}
