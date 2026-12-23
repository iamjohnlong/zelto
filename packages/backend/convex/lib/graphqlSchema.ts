import {
  type ApiData,
  ASSET_KINDS,
  type ColorValue,
  checkTransform,
  colorValue,
  type FieldDef,
  type FieldType,
  IMAGE_FITS,
  IMAGE_FORMATS,
  type ImageTransform,
  isComponentValue,
  isInverseField,
  type ModelDef,
  pairOfInverse,
  parseRichText,
  type RichTextNode,
  richTextComponents,
  richTextEmbeds,
  richTextToHtml,
  richTextToMarkdown,
  richTextToPlainText,
  type SchemaSnapshot,
  variantFields,
} from "@zelto/core";
import {
  type DocumentNode,
  GraphQLBoolean,
  GraphQLEnumType,
  type GraphQLEnumValueConfigMap,
  GraphQLError,
  type GraphQLFieldConfig,
  type GraphQLFieldConfigArgumentMap,
  type GraphQLFieldConfigMap,
  GraphQLFloat,
  GraphQLID,
  type GraphQLInputFieldConfigMap,
  GraphQLInputObjectType,
  GraphQLInt,
  GraphQLList,
  GraphQLNonNull,
  type GraphQLNullableInputType,
  type GraphQLNullableOutputType,
  GraphQLObjectType,
  type GraphQLOutputType,
  GraphQLScalarType,
  GraphQLSchema,
  GraphQLString,
  GraphQLUnionType,
  Kind,
  type OperationDefinitionNode,
  responsePathAsArray,
  type SelectionSetNode,
  valueFromASTUntyped,
} from "graphql";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { folderPath, listLibraryAssets } from "./assetLibrary";
import {
  assetFileUrl,
  isPubliclyServable,
  oversizeTransforms,
  transformSourceProblemOf,
} from "./assetUrls";
import { changesQueryField } from "./changesGraphql";
import { findPage } from "./contentPages";
import {
  type FilterKey,
  filterDescription,
  findEntries,
  LENGTH_OPS,
  LIST_OPS,
  loadView,
  type QueryScope,
  type Where,
  whereKeys,
} from "./contentQuery";
import type { ContentGuard } from "./contentRules";
import type { DeliveryTrace } from "./delivery";
import type { EntryView } from "./entryView";
import { distanceMeters } from "./geo";
import {
  distanceFromArgs,
  LocationBoundsInputType,
  LocationDistanceInputType,
  LocationInputType,
} from "./geoGraphql";
import {
  connectionField,
  cursorArgs,
  toGraphQLError,
  versionFields,
  versionTypes,
} from "./graphqlConnections";
import { inverseFields } from "./graphqlInverse";
import { buildMutationFields } from "./graphqlMutations";
import type { PublicModels } from "./publicAccess";
import { releasePerspective } from "./releasePerspective";
import type { RemoteContext, RemoteSourceInfo } from "./remoteContent";
import { buildRemoteParts, remoteFieldConfig } from "./remoteGraphql";
import { assetSrcSet, embeddedAssets, renderableAssets } from "./richTextAssets";
import { isSearchableModel } from "./semantic";
import { relatedEntryUnion, relatedField, similarInput } from "./semanticGraphql";
import { fieldPath, originOf, type SourceMaps, type ValueOrigin } from "./stega";
import { hierarchyFields, TaxonomyTermType, termSource } from "./taxonomyGraphql";
import { appliedVariant, matchingVariants, type VariantView, variantData } from "./variants";
import { entryStep, workflowOfModel } from "./workflows";

/**
 * How deeply an operation nests fields (`posts { author { name } }` is 3), following fragments.
 * Introspection fields (`__schema`, `__type`) don't count: type references nest deeply by design.
 */
export function queryDepth(document: DocumentNode, operation: OperationDefinitionNode): number {
  const fragments = new Map(
    document.definitions.flatMap((definition) =>
      definition.kind === Kind.FRAGMENT_DEFINITION
        ? [[definition.name.value, definition] as const]
        : [],
    ),
  );
  /** Each fragment's depth, worked out once however often it's spread. */
  const known = new Map<string, number>();
  const fragmentDepth = (name: string): number => {
    const found = known.get(name);
    if (found !== undefined) return found;
    // A fragment spread inside itself is invalid; validation reports it.
    known.set(name, 0);
    const depth = depthOf(fragments.get(name)?.selectionSet);
    known.set(name, depth);
    return depth;
  };
  const depthOf = (selectionSet: SelectionSetNode | undefined): number => {
    let depth = 0;
    for (const selection of selectionSet?.selections ?? []) {
      if (selection.kind === Kind.FIELD) {
        if (selection.name.value.startsWith("__")) continue;
        depth = Math.max(depth, 1 + depthOf(selection.selectionSet));
      } else if (selection.kind === Kind.INLINE_FRAGMENT) {
        depth = Math.max(depth, depthOf(selection.selectionSet));
      } else {
        depth = Math.max(depth, fragmentDepth(selection.name.value));
      }
    }
    return depth;
  };
  return depthOf(operation.selectionSet);
}

/**
 * The GraphQL Content API of one environment, generated from its schema snapshot. Types use the
 * models' apiIds; every list and single-entry query takes `stage` and `locales`. Field values
 * resolve inside one Convex query, so a request reads one consistent snapshot.
 */

export interface GraphQLContext {
  ctx: QueryCtx;
  /** Present when the request runs in a mutation: who writes, with which permissions. */
  writer?: { ctx: MutationCtx; actorId: string; permissions: readonly string[] };
  snapshot: SchemaSnapshot;
  environment: Doc<"environments">;
  /** Stages the API token may read. */
  stages: readonly string[];
  /** The stage read when a query doesn't name one (preview tokens: DRAFT). */
  defaultStage?: string;
  views: QueryScope["views"];
  /** The caller's content permissions (lib/contentRules.ts); null for reads without a token. */
  guard: ContentGuard | null;
  /** Remote data of the request (lib/remoteContent.ts); absent where it can't be fetched. */
  remote?: RemoteContext;
  /** What the read touched, for its cache headers and surrogate keys (lib/delivery.ts). */
  delivery?: DeliveryTrace;
  /** Content source maps a preview read asked for (lib/stega.ts, docs/VISUAL-EDITING.md). */
  sourceMaps?: SourceMaps;
  /**
   * The `zelto-locales` request header's locales (L10N-02): the chain read when a field
   * doesn't pass `locales`.
   */
  locales?: readonly string[];
}

/** What a model or component type resolves its fields from. */
export interface Source {
  typeName: string;
  data: ApiData;
  scope: QueryScope;
  view?: EntryView;
  /** Visual editing (lib/stega.ts): where a component sits in its entry. */
  origin?: ValueOrigin;
  /** Variants (lib/variants.ts): set on a variant's own type (`PostVariant`). */
  variant?: VariantView;
  /** A component item's stable id (docs/LOCALIZATION.md). */
  itemId?: string;
}

const lowerFirst = (name: string) => name.charAt(0).toLowerCase() + name.slice(1);
/** GraphQL names can't contain "-": locale `pt-BR` is the enum value `pt_BR`. */
const localeName = (code: string) => code.replace(/-/g, "_");

const DateScalar = new GraphQLScalarType<string, string>({
  name: "Date",
  description: "A calendar date, YYYY-MM-DD.",
  coerceOutputValue: (value) => String(value),
  coerceInputValue: (value) => {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      throw new GraphQLError("Date must be a YYYY-MM-DD string");
    }
    return value;
  },
  coerceInputLiteral: (node) => {
    if (node.kind !== Kind.STRING || !/^\d{4}-\d{2}-\d{2}$/.test(node.value)) {
      throw new GraphQLError("Date must be a YYYY-MM-DD string");
    }
    return node.value;
  },
});

const DateTimeScalar = new GraphQLScalarType<string, string>({
  name: "DateTime",
  description: "An ISO 8601 date and time in UTC.",
  coerceOutputValue: (value) =>
    typeof value === "number" ? new Date(value).toISOString() : String(value),
  coerceInputValue: (value) => {
    if (typeof value !== "string" || Number.isNaN(Date.parse(value))) {
      throw new GraphQLError("DateTime must be an ISO 8601 string");
    }
    return new Date(value).toISOString();
  },
  coerceInputLiteral: (node) => {
    if (node.kind !== Kind.STRING || Number.isNaN(Date.parse(node.value))) {
      throw new GraphQLError("DateTime must be an ISO 8601 string");
    }
    return new Date(node.value).toISOString();
  },
});

const JsonScalar = new GraphQLScalarType<unknown, unknown>({
  name: "Json",
  description: "Any JSON value.",
  coerceOutputValue: (value) => value,
  coerceInputValue: (value) => value,
  coerceInputLiteral: (node) => valueFromASTUntyped(node),
});

const LocationType = new GraphQLObjectType<{ lat: number; lng: number }>({
  name: "Location",
  fields: {
    latitude: { type: new GraphQLNonNull(GraphQLFloat), resolve: (value) => value.lat },
    longitude: { type: new GraphQLNonNull(GraphQLFloat), resolve: (value) => value.lng },
    // Hygraph's distance field (FT-11, lib/geo.ts).
    distance: {
      type: new GraphQLNonNull(GraphQLFloat),
      description: "The great-circle distance to `from`, in meters.",
      args: { from: { type: new GraphQLNonNull(LocationInputType) } },
      resolve: (value, args: { from: { latitude: number; longitude: number } }) =>
        distanceMeters(value, args.from),
    },
  },
});

/**
 * Color fields (FT-10, core colors.ts): every output form at once. This replaced the plain hex
 * string (a breaking change, made before any release); writes still take the hex string.
 */
const ColorRgbaType = new GraphQLObjectType<ColorValue["rgba"]>({
  name: "ColorRgba",
  description: "Red, green and blue (0-255) and alpha (0-1).",
  fields: {
    r: { type: new GraphQLNonNull(GraphQLInt) },
    g: { type: new GraphQLNonNull(GraphQLInt) },
    b: { type: new GraphQLNonNull(GraphQLInt) },
    a: { type: new GraphQLNonNull(GraphQLFloat) },
  },
});

const ColorType = new GraphQLObjectType<ColorValue>({
  name: "Color",
  fields: {
    hex: {
      type: new GraphQLNonNull(GraphQLString),
      description: "`#rrggbb`, or `#rrggbbaa` when not fully opaque; lowercase.",
    },
    rgba: { type: new GraphQLNonNull(ColorRgbaType) },
    css: {
      type: new GraphQLNonNull(GraphQLString),
      description: "A CSS color: `rgb(30 41 59)`, or `rgb(30 41 59 / 0.5)` with transparency.",
    },
  },
});

/** A rich text value as its resolvers see it: the parsed document and where it was read. */
interface RichTextSource {
  document: RichTextNode;
  scope: QueryScope;
}

const richTextFields = (): GraphQLFieldConfigMap<RichTextSource, GraphQLContext> => ({
  json: {
    type: new GraphQLNonNull(JsonScalar),
    description: "The document as ProseMirror JSON.",
    resolve: (value) => value.document,
  },
  html: {
    type: new GraphQLNonNull(GraphQLString),
    description:
      "HTML. Embedded assets render as figures (images with alt text and `srcset` when images are resized), embedded components as `<div data-component data-id data-props>` (docs/RICH-TEXT.md); embedded entries are left out: render them from `json` and `references`.",
    // Rich text embeds (lib/richTextAssets.ts): the embedded assets' URLs for the `img` tags.
    resolve: async (value) =>
      richTextToHtml(value.document, {
        assets: await renderableAssets(
          value.scope.ctx,
          value.scope.environment._id,
          value.document,
          !value.scope.guard,
          value.scope.chain,
        ),
      }),
  },
  markdown: {
    type: new GraphQLNonNull(GraphQLString),
    description:
      "Markdown with GitHub tables. Embedded assets are images or links, embedded components their HTML, embedded entries are left out.",
    resolve: async (value) =>
      richTextToMarkdown(value.document, {
        assets: await renderableAssets(
          value.scope.ctx,
          value.scope.environment._id,
          value.document,
          !value.scope.guard,
          value.scope.chain,
        ),
      }),
  },
  text: {
    type: new GraphQLNonNull(GraphQLString),
    description: "Plain text, blocks separated by blank lines.",
    resolve: (value) => richTextToPlainText(value.document),
  },
});

/** Rich text of fields that don't embed entries. */
const RichTextType = new GraphQLObjectType<RichTextSource, GraphQLContext>({
  name: "RichText",
  fields: richTextFields,
});

/** An asset as its resolvers see it: the stored row and where it was read. */
interface AssetSource {
  asset: Doc<"assets">;
  scope: QueryScope;
}

const ImageFitEnum = new GraphQLEnumType({
  name: "ImageFit",
  values: {
    COVER: { value: "cover", description: "Fill the box, cropping around the focal point." },
    CONTAIN: { value: "contain", description: "Fit inside the box, keeping the aspect ratio." },
    STRETCH: { value: "stretch", description: "Fill the box, distorting the image." },
  },
});

const ImageFormatEnum = new GraphQLEnumType({
  name: "ImageFormat",
  values: {
    WEBP: { value: "webp" },
    AVIF: { value: "avif" },
    JPG: { value: "jpg" },
    PNG: { value: "png" },
  },
});

const AssetKindEnum = new GraphQLEnumType({
  name: "AssetKind",
  values: Object.fromEntries(ASSET_KINDS.map((kind) => [kind.toUpperCase(), { value: kind }])),
});

const AssetTransformInput = new GraphQLInputObjectType({
  name: "AssetTransform",
  description:
    "Resizing and conversion for images, applied when the deployment has imgproxy configured; otherwise the original file is served.",
  fields: {
    width: { type: GraphQLInt, description: "Pixels, up to 8192." },
    height: { type: GraphQLInt, description: "Pixels, up to 8192." },
    fit: { type: ImageFitEnum, description: "COVER by default." },
    format: { type: ImageFormatEnum },
    quality: { type: GraphQLInt, description: "1 to 100." },
    dpr: { type: GraphQLFloat, description: "Device pixel ratio, 1 to 4." },
    blur: { type: GraphQLFloat, description: "Blur radius (sigma), 0.1 to 100." },
  },
});

const FocalPointType = new GraphQLObjectType<{ x: number; y: number }>({
  name: "FocalPoint",
  description: "Where crops center, from 0,0 (top left) to 1,1 (bottom right).",
  fields: {
    x: { type: new GraphQLNonNull(GraphQLFloat) },
    y: { type: new GraphQLNonNull(GraphQLFloat) },
  },
});

const numberOf = (value: unknown) => (typeof value === "number" ? value : undefined);

/** The GraphQL transform input as an ImageTransform; nulls mean "not set". */
const transformOf = (input: { [key: string]: unknown }): ImageTransform => ({
  width: numberOf(input.width),
  height: numberOf(input.height),
  fit: IMAGE_FITS.find((fit) => fit === input.fit),
  format: IMAGE_FORMATS.find((format) => format === input.format),
  quality: numberOf(input.quality),
  dpr: numberOf(input.dpr),
  blur: numberOf(input.blur),
});

/** The first text among the locales being read, or null. */
const localizedText = (texts: Record<string, string>, chain: readonly string[]) =>
  chain.map((code) => texts[code]).find((text) => text !== undefined) ?? null;

const AssetType = new GraphQLObjectType<AssetSource, GraphQLContext>({
  name: "Asset",
  description: "An uploaded file. Assets aren't staged: every stage reads the same library.",
  fields: {
    id: { type: new GraphQLNonNull(GraphQLID), resolve: ({ asset }) => asset._id },
    fileName: { type: new GraphQLNonNull(GraphQLString), resolve: ({ asset }) => asset.fileName },
    mimeType: { type: new GraphQLNonNull(GraphQLString), resolve: ({ asset }) => asset.mimeType },
    kind: { type: new GraphQLNonNull(AssetKindEnum), resolve: ({ asset }) => asset.kind },
    size: {
      type: new GraphQLNonNull(GraphQLInt),
      description: "Bytes.",
      resolve: ({ asset }) => asset.size,
    },
    width: { type: GraphQLInt, resolve: ({ asset }) => asset.width ?? null },
    height: { type: GraphQLInt, resolve: ({ asset }) => asset.height ?? null },
    alt: {
      type: GraphQLString,
      description: "Alternative text, in the first of the requested locales that has one.",
      resolve: ({ asset, scope }) => localizedText(asset.alt, scope.chain),
    },
    title: {
      type: GraphQLString,
      resolve: ({ asset, scope }) => localizedText(asset.title, scope.chain),
    },
    lqip: {
      type: GraphQLString,
      description: "A tiny blurred preview as a data URL, to show while the image loads.",
      resolve: ({ asset }) => asset.lqip ?? null,
    },
    dominantColor: { type: GraphQLString, resolve: ({ asset }) => asset.dominantColor ?? null },
    focalPoint: { type: FocalPointType, resolve: ({ asset }) => asset.focalPoint ?? null },
    folder: {
      type: GraphQLString,
      description: "The library folder's path, like `Marketing/Banners`; null in the root.",
      resolve: ({ asset, scope }) => folderPath(scope.ctx, asset.folderId),
    },
    tags: {
      type: new GraphQLNonNull(new GraphQLList(new GraphQLNonNull(GraphQLString))),
      resolve: ({ asset }) => asset.tags ?? [],
    },
    private: {
      type: new GraphQLNonNull(GraphQLBoolean),
      description: "Whether `url` is a signed URL that expires (docs/ASSETS.md).",
      resolve: async ({ asset, scope }) => !(await isPubliclyServable(scope.ctx, asset)),
    },
    createdAt: {
      type: new GraphQLNonNull(DateTimeScalar),
      resolve: ({ asset }) => asset._creationTime,
    },
    url: {
      type: new GraphQLNonNull(GraphQLString),
      description:
        "The file: a stable URL, or for private assets a signed URL that expires. With `transform`, an image resized and converted by imgproxy (when configured).",
      args: { transform: { type: AssetTransformInput } },
      resolve: async (
        { asset, scope },
        args: { transform?: { [key: string]: unknown } | null },
      ) => {
        const transform = args.transform ? transformOf(args.transform) : undefined;
        const problem = transform && checkTransform(transform);
        if (problem) throw new GraphQLError(problem, { extensions: { code: "BAD_REQUEST" } });
        // Originals over the transform limits (AST-03): the original, or an error if refused.
        const tooLarge = transform && transformSourceProblemOf(asset);
        if (tooLarge && oversizeTransforms() === "refuse") {
          throw new GraphQLError(tooLarge, {
            extensions: { code: "TRANSFORM_SOURCE_TOO_LARGE" },
          });
        }
        // Private files: signed URLs for tokens and members; tokenless reads never get here,
        // since their asset fields resolve to null (lib/assetUrls.ts).
        const url = await assetFileUrl(scope.ctx, asset, { publicRead: !scope.guard, transform });
        if (!url) throw new GraphQLError("The asset's file isn't available");
        return url;
      },
    },
    srcSet: {
      type: GraphQLString,
      description:
        "Resized candidates for an `img` `srcset` (`<url> 480w, …`), `transform` applied at each of `widths` (default 480 to 1920, never wider than the image); null when images aren't resized (no imgproxy) or the file isn't a resizable image.",
      args: {
        widths: { type: new GraphQLList(new GraphQLNonNull(GraphQLInt)) },
        transform: { type: AssetTransformInput },
      },
      resolve: async (
        { asset, scope },
        args: { widths?: readonly number[] | null; transform?: { [key: string]: unknown } | null },
      ) => {
        const transform = args.transform ? transformOf(args.transform) : undefined;
        const problem = transform && checkTransform(transform);
        if (problem) throw new GraphQLError(problem, { extensions: { code: "BAD_REQUEST" } });
        return await assetSrcSet(scope.ctx, asset, {
          publicRead: !scope.guard,
          ...(args.widths ? { widths: args.widths } : {}),
          ...(transform ? { transform } : {}),
        });
      },
    },
  },
});

const SCALARS: Partial<Record<FieldType, GraphQLScalarType>> = {
  string: GraphQLString,
  text: GraphQLString,
  markdown: GraphQLString,
  slug: GraphQLString,
  email: GraphQLString,
  url: GraphQLString,
  // Code fields (FT-19): the source text; its language is in the schema, not the value.
  code: GraphQLString,
  // Inputs and filters: the hex string. Output reads the `Color` type (`outputType`).
  color: GraphQLString,
  int: GraphQLInt,
  float: GraphQLFloat,
  boolean: GraphQLBoolean,
  date: DateScalar,
  datetime: DateTimeScalar,
  json: JsonScalar,
};

export function buildContentSchema(
  environment: Doc<"environments">,
  snapshot: SchemaSnapshot,
  /**
   * Set for a request without a token: only these models (and components) exist in the schema,
   * each readable in its listed stages only, and there are no mutations or asset queries.
   */
  publicModels?: PublicModels,
  /** The environment's remote sources (docs/REMOTE-CONTENT.md): their types and root fields. */
  remoteSources: readonly RemoteSourceInfo[] = [],
): GraphQLSchema {
  /** Whether a request may see an entry of `modelApiId` in `stage`; references to others are null. */
  const readable = (modelApiId: string, stage: string) =>
    !publicModels || (publicModels[modelApiId]?.includes(stage) ?? false);
  const stageEnum = new GraphQLEnumType({
    name: "Stage",
    values: Object.fromEntries(
      environment.stages.map((stage) => [
        stage.apiId,
        { value: stage.apiId, description: stage.displayName },
      ]),
    ),
  });
  const localeEnum = new GraphQLEnumType({
    name: "Locale",
    values: Object.fromEntries(
      environment.locales.map((locale) => [
        localeName(locale.code),
        { value: locale.code, description: locale.displayName },
      ]),
    ),
  });
  // Entries' versions (PUB-03, lib/graphqlConnections.ts): for tokens and members only.
  const versions = publicModels
    ? null
    : versionTypes({ stageEnum, localeEnum, dateTime: DateTimeScalar, json: JsonScalar });
  const enumTypes = new Map(
    snapshot.enumerations.map((enumeration) => [
      enumeration.id,
      new GraphQLEnumType({
        name: enumeration.apiId,
        values: Object.fromEntries(
          enumeration.values.map((value) => [
            value.apiId,
            { value: value.apiId, description: value.displayName },
          ]),
        ) satisfies GraphQLEnumValueConfigMap,
      }),
    ]),
  );
  const objectTypes = new Map<string, GraphQLObjectType<Source, GraphQLContext>>();
  // Remote sources' types under their prefixes (lib/remoteGraphql.ts).
  const remoteParts = buildRemoteParts(remoteSources, snapshot, JsonScalar);
  const unionTypes = new Map<string, GraphQLUnionType>();
  // Semantic search (lib/semanticGraphql.ts): the `_similar` input and `related`'s entry union.
  const SimilarInputType = similarInput();
  const RelatedEntryType = relatedEntryUnion(() =>
    snapshot.models.flatMap((model) => {
      const type = model.kind === "component" ? undefined : objectTypes.get(model.id);
      return type ? [type] : [];
    }),
  );

  /**
   * One type, or a union named after the field when several models are allowed (`suffix`
   * tells a field's unions apart: rich text has one for entries and one for components).
   */
  const targetType = (
    owner: ModelDef,
    field: FieldDef,
    modelIds: readonly string[],
    suffix = "Union",
  ) => {
    const targets = modelIds.flatMap((id) => {
      const type = objectTypes.get(id);
      return type ? [type] : [];
    });
    if (targets.length === 1 && targets[0]) return targets[0];
    const name = `${owner.apiId}${field.apiId.charAt(0).toUpperCase()}${field.apiId.slice(1)}${suffix}`;
    let union = unionTypes.get(name);
    if (!union) {
      union = new GraphQLUnionType({
        name,
        types: () => targets,
        resolveType: (source: Source) => source.typeName,
      });
      unionTypes.set(name, union);
    }
    return union;
  };

  const richTextTypes = new Map<string, GraphQLObjectType<RichTextSource, GraphQLContext>>();

  /**
   * `RichText`, or for a field that embeds entries, assets or components a type of its own
   * named after the field (docs/RICH-TEXT.md), with `references`: the embedded entries,
   * resolved in the stage and locales being read; `assets`: the embedded assets; and
   * `components`: the embedded component items, typed, in document order.
   */
  const richTextType = (owner: ModelDef, field: FieldDef) => {
    const allowed = (field.config?.allowedModelIds ?? []).filter((id) => objectTypes.has(id));
    const components = (field.config?.allowedComponentIds ?? []).filter((id) =>
      objectTypes.has(id),
    );
    const assets = field.config?.allowAssetEmbeds === true;
    if (allowed.length === 0 && components.length === 0 && !assets) return RichTextType;
    const componentApiIds = new Set(
      snapshot.models.filter((model) => components.includes(model.id)).map((model) => model.apiId),
    );
    const name = `${owner.apiId}${field.apiId.charAt(0).toUpperCase()}${field.apiId.slice(1)}RichText`;
    let type = richTextTypes.get(name);
    if (!type) {
      type = new GraphQLObjectType<RichTextSource, GraphQLContext>({
        name,
        fields: () => ({
          ...richTextFields(),
          ...(allowed.length > 0
            ? {
                references: {
                  type: nonNull(new GraphQLList(nonNull(targetType(owner, field, allowed)))),
                  description:
                    "The entries the text embeds, in document order. Ones missing from this stage are left out.",
                  resolve: async (value: RichTextSource) => {
                    const views = await Promise.all(
                      richTextEmbeds(value.document).map((id) => loadView(value.scope, id)),
                    );
                    return views.flatMap((view) =>
                      view && readable(view.modelApiId, value.scope.stage)
                        ? [toSource(view, value.scope)]
                        : [],
                    );
                  },
                },
              }
            : {}),
          ...(assets
            ? {
                assets: {
                  type: nonNull(new GraphQLList(nonNull(AssetType))),
                  description:
                    "The assets the text embeds (`assetEmbed` nodes by `assetId`), in document order; ones no longer in the library are left out. Their `url(transform:)` and `srcSet` give resized images.",
                  resolve: async (value: RichTextSource) =>
                    (
                      await embeddedAssets(
                        value.scope.ctx,
                        value.scope.environment._id,
                        value.document,
                        !value.scope.guard,
                      )
                    ).map((asset) => ({ asset, scope: value.scope }) satisfies AssetSource),
                },
              }
            : {}),
          ...(components.length > 0
            ? {
                components: {
                  type: nonNull(
                    new GraphQLList(nonNull(targetType(owner, field, components, "Component"))),
                  ),
                  description:
                    "The component items the text embeds (`componentEmbed` and `inlineComponentEmbed` nodes by `id`), typed, in document order.",
                  resolve: (value: RichTextSource) =>
                    richTextComponents(value.document).flatMap((item) =>
                      componentApiIds.has(item.component)
                        ? [
                            {
                              typeName: item.component,
                              ...(item.id === undefined ? {} : { itemId: item.id }),
                              data: item.data,
                              scope: value.scope,
                            } satisfies Source,
                          ]
                        : [],
                    ),
                },
              }
            : {}),
        }),
      });
      richTextTypes.set(name, type);
    }
    return type;
  };

  const outputType = (owner: ModelDef, field: FieldDef): GraphQLOutputType => {
    let base: GraphQLNullableOutputType;
    switch (field.type) {
      case "enum":
        base = enumTypes.get(field.config?.enumerationId ?? "") ?? GraphQLString;
        break;
      case "location":
        base = LocationType;
        break;
      case "color":
        base = ColorType;
        break;
      case "asset":
        base = AssetType;
        break;
      // Taxonomies: the shared term type (lib/taxonomyGraphql.ts).
      case "taxonomy":
        base = TaxonomyTermType;
        break;
      case "richText":
        base = richTextType(owner, field);
        break;
      case "reference":
        base = targetType(owner, field, field.config?.allowedModelIds ?? []);
        break;
      case "component":
        base = targetType(owner, field, field.config?.allowedComponentIds ?? []);
        break;
      default:
        base = SCALARS[field.type] ?? JsonScalar;
    }
    // Drafts may lack required values, so user fields are nullable; list items never are.
    return field.list ? new GraphQLList(new GraphQLNonNull(base)) : base;
  };

  const resolveItem = async (
    field: FieldDef,
    item: unknown,
    source: Source,
    index?: number,
  ): Promise<unknown> => {
    if (field.type === "reference") {
      if (typeof item !== "string") return null;
      const view = await loadView(source.scope, item);
      if (!view || !readable(view.modelApiId, source.scope.stage)) return null;
      return {
        typeName: view.modelApiId,
        data: view.data,
        scope: source.scope,
        view,
      } satisfies Source;
    }
    if (field.type === "component") {
      if (!isComponentValue(item)) return null;
      const origin = originOf(source);
      return {
        typeName: item.component,
        ...(item.id === undefined ? {} : { itemId: item.id }),
        data: item.data as ApiData,
        scope: source.scope,
        ...(origin
          ? { origin: { ...origin, path: fieldPath(origin, field.apiId, index, item.id) } }
          : {}),
      } satisfies Source;
    }
    if (field.type === "taxonomy") return await termSource(item, source.scope);
    if (field.type === "asset") {
      if (typeof item !== "string") return null;
      const { ctx, environment } = source.scope;
      const assetId = ctx.db.normalizeId("assets", item);
      const asset = assetId ? await ctx.db.get(assetId) : null;
      if (!asset || asset.environmentId !== environment._id) return null;
      // Private assets don't exist for tokenless reads (lib/assetUrls.ts, docs/ASSETS.md).
      if (!source.scope.guard && !(await isPubliclyServable(ctx, asset))) return null;
      return { asset, scope: source.scope } satisfies AssetSource;
    }
    if (field.type === "richText") {
      const parsed = parseRichText(item);
      return "document" in parsed
        ? ({ document: parsed.document, scope: source.scope } satisfies RichTextSource)
        : null;
    }
    if (field.type === "color") return colorValue(item);
    return item;
  };

  const userField = (
    owner: ModelDef,
    field: FieldDef,
  ): GraphQLFieldConfig<Source, GraphQLContext> => ({
    type: outputType(owner, field),
    ...(field.description ? { description: field.description } : {}),
    // Deprecation (FS-08): the field gets `@deprecated(reason:)` in the schema.
    ...(field.deprecated
      ? { deprecationReason: field.deprecationReason ?? "No longer supported." }
      : {}),
    resolve: async (source, _args, context, info) => {
      // Variants (lib/variants.ts): a read for segments shows its variant's value of the field.
      const data =
        field.variant && source.view && source.scope.segments
          ? await variantData(source.scope, source.view)
          : source.data;
      const value = data[field.apiId];
      let resolved: unknown;
      if (value === undefined || value === null) {
        resolved = field.list ? [] : null;
      } else if (field.list && Array.isArray(value)) {
        const items = await Promise.all(
          value.map((item, index) => resolveItem(field, item, source, index)),
        );
        resolved = items.filter((item) => item !== null);
      } else {
        resolved = await resolveItem(field, value, source);
      }
      // Visual editing: a preview read may ask for content source maps (lib/stega.ts).
      const maps = context.sourceMaps;
      const origin = maps && originOf(source);
      return maps && origin
        ? maps.field(resolved, {
            field,
            origin,
            stage: source.scope.stage,
            locale: source.scope.chain[0] ?? context.environment.defaultLocale,
            responsePath: responsePathAsArray(info.path).join("."),
          })
        : resolved;
    },
  });

  const nonNull = <T extends GraphQLNullableOutputType>(type: T) => new GraphQLNonNull(type);
  const viewOf = (source: Source): EntryView => {
    if (!source.view) throw new GraphQLError("Not an entry");
    return source.view;
  };
  // Review workflows (docs/WORKFLOWS.md): an entry's step, for API tokens (not public reads).
  const WorkflowStepType = new GraphQLObjectType({
    name: "WorkflowStep",
    description: "The step of its model's review workflow an entry is in.",
    fields: {
      apiId: { type: nonNull(GraphQLString) },
      name: { type: nonNull(GraphQLString) },
      color: { type: nonNull(GraphQLString) },
      workflow: { type: nonNull(GraphQLString), description: "The workflow's name." },
    },
  });

  // Variants (lib/variants.ts, docs/VARIANTS.md): each model with variants gets a type for them,
  // holding the fields that vary.
  const variantTypes = new Map<string, GraphQLObjectType<Source, GraphQLContext>>();
  const variantOf = (source: Source): VariantView => {
    if (!source.variant) throw new GraphQLError("Not a variant");
    return source.variant;
  };
  const toVariantSource = (variant: VariantView, model: ModelDef, scope: QueryScope): Source => ({
    typeName: `${model.apiId}Variant`,
    data: variant.data,
    scope,
    variant,
  });
  for (const model of snapshot.models) {
    if (model.kind === "component" || variantFields(model).length === 0) continue;
    if (publicModels && !publicModels[model.apiId]) continue;
    variantTypes.set(
      model.id,
      new GraphQLObjectType<Source, GraphQLContext>({
        name: `${model.apiId}Variant`,
        description: `A variant of a ${model.apiId} entry for some segments: its values of the fields that vary. Fields it doesn't set are null.`,
        fields: () => {
          const fields: GraphQLFieldConfigMap<Source, GraphQLContext> = {
            id: { type: nonNull(GraphQLID), resolve: (s) => variantOf(s).id },
            name: { type: GraphQLString, resolve: (s) => variantOf(s).name },
            segments: {
              type: nonNull(new GraphQLList(nonNull(GraphQLID))),
              description: "The segments it targets, by apiId.",
              resolve: (s) => variantOf(s).segments,
            },
            updatedAt: { type: nonNull(DateTimeScalar), resolve: (s) => variantOf(s).updatedAt },
            publishedAt: { type: DateTimeScalar, resolve: (s) => variantOf(s).publishedAt },
            localizations: {
              type: nonNull(new GraphQLList(nonNull(localeEnum))),
              resolve: (s) => variantOf(s).localizations,
            },
          };
          for (const field of variantFields(model)) fields[field.apiId] = userField(model, field);
          return fields;
        },
      }),
    );
  }

  for (const model of snapshot.models) {
    if (publicModels && model.kind !== "component" && !publicModels[model.apiId]) continue;
    objectTypes.set(
      model.id,
      new GraphQLObjectType<Source, GraphQLContext>({
        name: model.apiId,
        ...(model.description ? { description: model.description } : {}),
        fields: () => {
          const fields: GraphQLFieldConfigMap<Source, GraphQLContext> = {};
          if (model.kind !== "component") {
            fields.id = { type: nonNull(GraphQLID), resolve: (s) => viewOf(s).id };
            fields.createdAt = {
              type: nonNull(DateTimeScalar),
              resolve: (s) => viewOf(s).createdAt,
            };
            fields.updatedAt = {
              type: nonNull(DateTimeScalar),
              resolve: (s) => viewOf(s).updatedAt,
            };
            fields.publishedAt = { type: DateTimeScalar, resolve: (s) => viewOf(s).publishedAt };
            fields.stage = { type: nonNull(stageEnum), resolve: (s) => viewOf(s).stage };
            fields.locale = { type: nonNull(localeEnum), resolve: (s) => viewOf(s).locale };
            fields.localizations = {
              type: nonNull(new GraphQLList(nonNull(localeEnum))),
              resolve: (s) => viewOf(s).localizations,
            };
            fields.documentInStages = {
              type: nonNull(new GraphQLList(nonNull(stageEnum))),
              // Of the stages the reader may read. A deleted stage's documents linger until its
              // purge finishes; they're not in the enum.
              resolve: (s) =>
                viewOf(s).documentInStages.filter(
                  (stage) =>
                    stageEnum.getValue(stage) &&
                    (s.scope.readable?.(viewOf(s).modelApiId, stage) ?? true),
                ),
            };
            if (!publicModels) {
              fields.workflowStep = {
                type: WorkflowStepType,
                description: "The workflow step the entry is in; null when its model has none.",
                resolve: async (s, _args, context) => {
                  const workflow = await workflowOfModel(
                    context.ctx,
                    context.environment._id,
                    model.id,
                  );
                  const entry = workflow ? await context.ctx.db.get(viewOf(s).id) : null;
                  if (!workflow || !entry) return null;
                  // Per-locale workflows: the step of the locale read (L10N-07).
                  const step = await entryStep(context.ctx, workflow, entry, viewOf(s).locale);
                  return { ...step, workflow: workflow.name };
                },
              };
            }
            // Versions (PUB-03): `history` and `version(revision:)`, not for public reads.
            if (versions) {
              Object.assign(
                fields,
                versionFields({ model, types: versions, stageEnum, view: viewOf }),
              );
            }
            // Hierarchies: parent, children, ancestors and path (lib/taxonomyGraphql.ts).
            if (model.hierarchical) {
              Object.assign(
                fields,
                hierarchyFields({
                  model,
                  type: () =>
                    objectTypes.get(model.id) as GraphQLObjectType<Source, GraphQLContext>,
                  view: viewOf,
                  readable,
                  toSource,
                }),
              );
            }
            // Semantic search: the entries closest in meaning (docs/SEMANTIC-SEARCH.md).
            if (isSearchableModel(model, snapshot)) {
              fields.related = relatedField({
                snapshot,
                type: RelatedEntryType,
                view: viewOf,
                readable,
                toSource,
              });
            }
            // Variants: the variant this read shows, and the entry's variants (lib/variants.ts).
            const variantType = variantTypes.get(model.id);
            if (variantType) {
              fields.variant = {
                type: variantType,
                description:
                  "The variant whose values this read shows: the first one targeting the `segments` the query asked for. Null when it shows the entry's own values.",
                resolve: async (s) => {
                  const variant = await appliedVariant(s.scope, viewOf(s));
                  return variant ? toVariantSource(variant, model, s.scope) : null;
                },
              };
              fields.variants = {
                type: nonNull(new GraphQLList(nonNull(variantType))),
                description:
                  "The entry's variants in this stage: with `segments`, those targeting any of them, best match first; without, all of them in order.",
                args: { segments: { type: new GraphQLList(new GraphQLNonNull(GraphQLID)) } },
                resolve: async (s, args: { segments?: string[] | null }) =>
                  (await matchingVariants(s.scope, viewOf(s), args.segments ?? null)).map(
                    (variant) => toVariantSource(variant, model, s.scope),
                  ),
              };
            }
          } else {
            fields.id = {
              type: nonNull(GraphQLID),
              description: "The item's stable id, unique within its entry and kept across locales.",
              resolve: (s) => s.itemId,
            };
          }
          for (const field of model.fields) {
            // A reference only to models this request can't see isn't part of its schema.
            const hidden =
              field.type === "reference" &&
              !(field.config?.allowedModelIds ?? []).some((id) => objectTypes.has(id));
            if (hidden) continue;
            // Two-way references: an inverse field reads the owning model (lib/graphqlInverse.ts).
            const pair = pairOfInverse(snapshot, model, field);
            const owning = pair && filtersByModel.get(pair.ownerModel.id);
            const owningType = pair && objectTypes.get(pair.ownerModel.id);
            if (pair && owning && owningType) {
              Object.assign(
                fields,
                inverseFields({
                  pair,
                  field,
                  type: owningType,
                  keys: owning.keys,
                  whereInput: owning.whereInput,
                  orderByEnum: owning.orderByEnum,
                  connection:
                    queryFields[`${lowerFirst(pair.ownerModel.pluralApiId)}Connection`]?.type,
                  view: viewOf,
                  toSource,
                }),
              );
              continue;
            }
            if (isInverseField(field)) continue;
            // Remote and external reference fields resolve through their source (lib/remoteGraphql.ts).
            fields[field.apiId] =
              field.type === "remote" || field.type === "externalReference"
                ? remoteFieldConfig(remoteParts, model, field, JsonScalar)
                : userField(model, field);
          }
          return fields;
        },
      }),
    );
  }

  const scopeArgs = {
    stage: {
      type: stageEnum,
      description:
        "Defaults to the token's default stage: DRAFT for preview tokens, else PUBLISHED.",
    },
    locales: {
      type: new GraphQLList(new GraphQLNonNull(localeEnum)),
      description:
        "Locales to read, in fallback order. Defaults to the default locale and its fallbacks.",
    },
    release: {
      type: GraphQLID,
      description:
        "Read the stage as it will be once this release runs: its publishes read from DRAFT, its unpublishes are hidden. Needs a token that can read DRAFT.",
    },
  };
  // Variants (lib/variants.ts): every entry query takes segments once a model has variants.
  const segmentArgs: GraphQLFieldConfigArgumentMap = snapshot.models.some(
    (model) => variantFields(model).length > 0,
  )
    ? {
        segments: {
          type: new GraphQLList(new GraphQLNonNull(GraphQLID)),
          description:
            "The reader's segments by apiId, most specific first: entries with a variant targeting one of them show its values (docs/VARIANTS.md).",
        },
      }
    : {};

  const scopeOf = (
    context: GraphQLContext,
    args: {
      stage?: string | null;
      locales?: string[] | null;
      release?: string | null;
      segments?: string[] | null;
    },
    model?: ModelDef,
  ): QueryScope => {
    const stage =
      args.stage ??
      context.defaultStage ??
      (context.environment.stages.some((s) => s.apiId === "PUBLISHED") ? "PUBLISHED" : "DRAFT");
    if (model && !readable(model.apiId, stage)) {
      throw new GraphQLError(`${model.apiId} isn't public in the ${stage} stage`, {
        extensions: { code: "FORBIDDEN" },
      });
    }
    if (!context.stages.includes(stage)) {
      throw new GraphQLError(`This token can't read the ${stage} stage`, {
        extensions: { code: "FORBIDDEN" },
      });
    }
    // A release perspective shows drafts, so it's for callers that may read them.
    if (args.release && (publicModels || !context.stages.includes("DRAFT"))) {
      throw new GraphQLError("Reading a release needs a token that can read the DRAFT stage", {
        extensions: { code: "FORBIDDEN" },
      });
    }
    context.delivery?.read(stage, Boolean(args.release));
    // `locales`, else the `zelto-locales` header's, else the default locale and its fallbacks.
    const chain =
      args.locales && args.locales.length > 0
        ? args.locales
        : context.locales && context.locales.length > 0
          ? [...context.locales]
          : [
              context.environment.defaultLocale,
              ...(context.environment.locales.find(
                (l) => l.code === context.environment.defaultLocale,
              )?.fallbacks ?? []),
            ];
    return {
      ctx: context.ctx,
      snapshot: context.snapshot,
      environment: context.environment,
      stage,
      chain,
      views: context.views,
      guard: context.guard,
      // Reference and stage filters only see what the reader may read (lib/contentQuery.ts).
      readable: (modelApiId: string, readStage: string) =>
        readable(modelApiId, readStage) && context.stages.includes(readStage),
      ...(context.delivery ? { delivery: context.delivery } : {}),
      // `_similar` and `related` look up through the request's remote data (lib/semantic.ts).
      ...(context.remote ? { remote: context.remote } : {}),
      ...(args.segments && args.segments.length > 0 ? { segments: args.segments } : {}),
      ...(args.release
        ? {
            release: releasePerspective(
              context.ctx,
              context.environment,
              args.release,
              context.views,
            ),
          }
        : {}),
    };
  };

  const toSource = (view: EntryView, scope: QueryScope): Source => ({
    typeName: view.modelApiId,
    data: view.data,
    scope,
    view,
  });

  const list = (type: GraphQLNullableInputType) => new GraphQLList(new GraphQLNonNull(type));
  /** Where inputs of models and components, by name, shared by every field that filters on them. */
  const componentWhereInputs = new Map<string, GraphQLInputObjectType>();
  /** A model's or component's where input (`AuthorWhereInput`), built once. */
  const namedWhereInput = (apiId: string, keys: ReadonlyMap<string, FilterKey>) => {
    const name = `${apiId}WhereInput`;
    let input = componentWhereInputs.get(name);
    if (!input) {
      input = whereInputOf(name, apiId, keys);
      componentWhereInputs.set(name, input);
    }
    return input;
  };
  /** `compareWithParent` inside a stage filter (Hygraph's comparator). */
  const ComparatorInput = new GraphQLInputObjectType({
    name: "WhereComparatorInput",
    fields: {
      outdated_to: {
        type: GraphQLBoolean,
        description:
          "true: the stage's content differs from the stage read and was changed before it.",
      },
    },
  });

  /** A where input: an input field per key, and AND, OR and NOT lists of itself. */
  const whereInputOf = (name: string, owner: string, keys: ReadonlyMap<string, FilterKey>) => {
    const input: GraphQLInputObjectType = new GraphQLInputObjectType({
      name,
      fields: () => {
        const fields: GraphQLInputFieldConfigMap = {};
        for (const [key, filter] of keys) {
          const type = keyType(owner, filter);
          const description = filterDescription(filter);
          if (type) fields[key] = { type, ...(description ? { description } : {}) };
        }
        return {
          ...fields,
          AND: { type: list(input) },
          OR: { type: list(input) },
          NOT: { type: list(input) },
        };
      },
    });
    return input;
  };

  /** The input type of one where key of `owner` (a model or component apiId). */
  const keyType = (owner: string, key: FilterKey): GraphQLNullableInputType | undefined => {
    if (key.op === "search") return GraphQLString;
    if (key.op === "similar") return SimilarInputType;
    if ("components" in key) return componentInput(owner, key.target.field, key.components);
    if ("references" in key) return referenceInput(owner, key.target.field, key.references);
    if (key.op === "empty") return GraphQLBoolean;
    if (key.op === "compare_with_parent") return ComparatorInput;
    if (key.target.kind === "stages") {
      // `documentInStages_*`: the model's filters, `stage` and `compareWithParent`.
      const name = `${owner}WhereStageInput`;
      let input = componentWhereInputs.get(name);
      if (!input) {
        input = whereInputOf(name, owner, key.target.keys);
        componentWhereInputs.set(name, input);
      }
      return input;
    }
    if (LENGTH_OPS[key.op]) return GraphQLInt;
    const { target } = key;
    // Location fields: distance and area filters (lib/geo.ts).
    if (key.op === "distance_lt") return LocationDistanceInputType;
    if (key.op === "within") return LocationBoundsInputType;
    let type: GraphQLNullableInputType | undefined;
    if (target.kind === "system") {
      // Hierarchies: `parent` and `_descendants_of` take entry ids, `path` a path.
      type =
        target.name === "id" || target.name === "parent" || target.name === "descendants"
          ? GraphQLID
          : target.name === "path"
            ? GraphQLString
            : target.name === "stage"
              ? stageEnum
              : DateTimeScalar;
    } else if (target.field.type === "taxonomy") {
      // Taxonomy filters name terms by apiId (or id).
      type = GraphQLString;
    } else if (target.field.type === "enum") {
      type = enumTypes.get(target.field.config?.enumerationId ?? "");
    } else {
      // Rich text filters match its plain text.
      type = target.field.type === "richText" ? GraphQLString : SCALARS[target.field.type];
    }
    return type && LIST_OPS[key.op] ? list(type) : type;
  };

  /**
   * A component filter's input: the component's where input (`SeoWhereInput`), or for a field
   * that allows several components one input field per component, each taking its where input
   * (`PageBlocksComponentWhereInput`).
   */
  const componentInput = (
    owner: string,
    field: FieldDef,
    components: ReadonlyMap<string, ReadonlyMap<string, FilterKey>>,
  ): GraphQLInputObjectType => {
    const inputs = [...components].map(
      ([apiId, keys]) => [apiId, namedWhereInput(apiId, keys)] as const,
    );
    const [only] = inputs;
    if (only && inputs.length === 1) return only[1];
    const name = `${owner}${field.apiId.charAt(0).toUpperCase()}${field.apiId.slice(1)}ComponentWhereInput`;
    let input = componentWhereInputs.get(name);
    if (!input) {
      input = new GraphQLInputObjectType({
        name,
        description:
          "Names the components to match, each with its filter; naming none matches any component.",
        fields: Object.fromEntries(inputs.map(([apiId, type]) => [apiId, { type }])),
      });
      componentWhereInputs.set(name, input);
    }
    return input;
  };

  /**
   * A reference filter's input: the referenced model's where input (`AuthorWhereInput`), or for
   * a union one input field per model, each taking its where input (`PostRelatedUnionWhereInput`).
   * Models the schema doesn't have (not public) are left out, and the filter with them.
   */
  const referenceInput = (
    owner: string,
    field: FieldDef,
    references: ReadonlyMap<string, ReadonlyMap<string, FilterKey>>,
  ): GraphQLInputObjectType | undefined => {
    const inputs = [...references].flatMap(([apiId, keys]) => {
      const model = snapshot.models.find((candidate) => candidate.apiId === apiId);
      return model && objectTypes.has(model.id)
        ? [[apiId, namedWhereInput(apiId, keys)] as const]
        : [];
    });
    const [only] = inputs;
    if (!only) return undefined;
    if (references.size === 1) return only[1];
    const name = `${owner}${field.apiId.charAt(0).toUpperCase()}${field.apiId.slice(1)}UnionWhereInput`;
    let input = componentWhereInputs.get(name);
    if (!input) {
      input = new GraphQLInputObjectType({
        name,
        description:
          "Names the models to match, each with its filter; naming none matches any entry.",
        fields: Object.fromEntries(inputs.map(([apiId, type]) => [apiId, { type }])),
      });
      componentWhereInputs.set(name, input);
    }
    return input;
  };

  const queryFields: GraphQLFieldConfigMap<unknown, GraphQLContext> = {};
  const filtersByModel = new Map<string, ReturnType<typeof filterTypes>>();
  for (const model of snapshot.models) {
    if (model.kind === "component") continue;
    const type = objectTypes.get(model.id);
    if (!type) continue;
    const { keys, whereInput, uniqueInput, orderByEnum } = filterTypes(model);
    filtersByModel.set(model.id, { keys, whereInput, uniqueInput, orderByEnum });

    if (model.kind === "singleton") {
      queryFields[lowerFirst(model.apiId)] = {
        type,
        args: { ...scopeArgs, ...segmentArgs },
        resolve: async (_root, args, context) => {
          const scope = scopeOf(context, args, model);
          try {
            const [view] = await findEntries(scope, model, keys, { first: 1 });
            if (!view) context.delivery?.list(model.id);
            return view ? toSource(view, scope) : null;
          } catch (error) {
            throw toGraphQLError(error);
          }
        },
      };
      continue;
    }
    queryFields[lowerFirst(model.apiId)] = {
      type,
      args: { where: { type: new GraphQLNonNull(uniqueInput) }, ...scopeArgs, ...segmentArgs },
      resolve: async (_root, args, context) => {
        const scope = scopeOf(context, args, model);
        const where: Where = args.where;
        if (Object.values(where).every((value) => value === undefined || value === null)) {
          throw new GraphQLError(`Give one unique field of ${model.apiId} in where`);
        }
        try {
          const [view] = await findEntries(scope, model, keys, { where, first: 1 });
          // Not found: publishing a match must refresh it, so it's purged with the lists.
          if (!view) context.delivery?.list(model.id);
          return view ? toSource(view, scope) : null;
        } catch (error) {
          throw toGraphQLError(error);
        }
      },
    };
    queryFields[lowerFirst(model.pluralApiId)] = {
      type: nonNull(new GraphQLList(nonNull(type))),
      args: {
        where: { type: whereInput },
        orderBy: {
          type: orderByEnum,
          description: "Defaults to updatedAt_DESC; with _search, the best matches first.",
        },
        first: { type: GraphQLInt, description: "Page size: 25 by default, at most 100." },
        skip: { type: GraphQLInt },
        ...distanceFromArgs,
        // Cursor paging (lib/contentPages.ts): the cursors are the connection's.
        ...cursorArgs,
        ...scopeArgs,
        ...segmentArgs,
      },
      resolve: async (_root, args, context) => {
        const scope = scopeOf(context, args, model);
        context.delivery?.list(model.id);
        try {
          const views =
            args.after != null || args.before != null || args.last != null
              ? (await findPage(scope, model, keys, args)).edges.map((edge) => edge.view)
              : await findEntries(scope, model, keys, args);
          return views.map((view) => toSource(view, scope));
        } catch (error) {
          throw toGraphQLError(error);
        }
      },
    };
    // Relay connection (API-01, lib/graphqlConnections.ts): edges, cursors, page info, count.
    queryFields[`${lowerFirst(model.pluralApiId)}Connection`] = connectionField({
      model,
      type,
      keys,
      whereInput,
      orderByEnum,
      scopeArgs: { ...scopeArgs, ...segmentArgs },
      scopeOf: (context, args) => scopeOf(context, args, model),
      toSource,
    });
  }

  /** Where, unique-where and order-by inputs of a model, plus how each where key filters. */
  function filterTypes(model: ModelDef) {
    const keys = whereKeys(model, snapshot);
    const uniqueFields: GraphQLInputFieldConfigMap = { id: { type: GraphQLID } };
    const orderValues: GraphQLEnumValueConfigMap = {};
    for (const name of ["createdAt", "updatedAt", "publishedAt"]) {
      orderValues[`${name}_ASC`] = { value: `${name}_ASC` };
      orderValues[`${name}_DESC`] = { value: `${name}_DESC` };
    }
    for (const field of model.fields) {
      // Filterable location fields order by distance, from `distanceFrom` (lib/geo.ts).
      if (keys.get(`${field.apiId}_distance_lt`) && model.kind !== "component") {
        orderValues[`${field.apiId}_distance_ASC`] = { value: `${field.apiId}_distance_ASC` };
        orderValues[`${field.apiId}_distance_DESC`] = { value: `${field.apiId}_distance_DESC` };
      }
      // Filterable fields have an equality key, and they're the ones to order by.
      const key = keys.get(field.apiId);
      if (key?.op !== "eq") continue;
      const type = keyType(model.apiId, key);
      if (field.unique && type) uniqueFields[field.apiId] = { type };
      orderValues[`${field.apiId}_ASC`] = { value: `${field.apiId}_ASC` };
      orderValues[`${field.apiId}_DESC`] = { value: `${field.apiId}_DESC` };
    }

    const whereInput = namedWhereInput(model.apiId, keys);
    const uniqueInput = new GraphQLInputObjectType({
      name: `${model.apiId}WhereUniqueInput`,
      fields: uniqueFields,
    });
    const orderByEnum = new GraphQLEnumType({
      name: `${model.apiId}OrderByInput`,
      values: orderValues,
    });
    return { keys, whereInput, uniqueInput, orderByEnum };
  }

  const assetUnique = new GraphQLInputObjectType({
    name: "AssetWhereUniqueInput",
    fields: { id: { type: new GraphQLNonNull(GraphQLID) } },
  });
  queryFields.asset = {
    type: AssetType,
    description: "One asset by id, or null.",
    args: { where: { type: new GraphQLNonNull(assetUnique) }, locales: scopeArgs.locales },
    resolve: async (
      _source,
      args: { where: { id: string }; locales?: string[] | null },
      context,
    ) => {
      const scope = scopeOf(context, { locales: args.locales ?? null });
      const assetId = scope.ctx.db.normalizeId("assets", args.where.id);
      const asset = assetId ? await scope.ctx.db.get(assetId) : null;
      return asset && asset.environmentId === scope.environment._id ? { asset, scope } : null;
    },
  };
  queryFields.assets = {
    type: nonNull(new GraphQLList(nonNull(AssetType))),
    description: "The asset library, newest first.",
    args: {
      kind: { type: AssetKindEnum },
      where: {
        type: new GraphQLInputObjectType({
          name: "AssetWhereInput",
          fields: {
            folder: {
              type: GraphQLString,
              description: 'A folder path like "Marketing/Banners"; "" for the root.',
            },
            tags_contains_some: {
              type: new GraphQLList(new GraphQLNonNull(GraphQLString)),
              description: "Assets with at least one of these tags.",
            },
          },
        }),
      },
      first: { type: GraphQLInt, description: "Page size: 25 by default, at most 100." },
      skip: { type: GraphQLInt, description: "`skip + first` can't exceed 1,000." },
      locales: scopeArgs.locales,
    },
    resolve: async (
      _source,
      args: {
        kind?: Doc<"assets">["kind"] | null;
        where?: { folder?: string | null; tags_contains_some?: string[] | null } | null;
        first?: number | null;
        skip?: number | null;
        locales?: string[] | null;
      },
      context,
    ) => {
      const scope = scopeOf(context, { locales: args.locales ?? null });
      context.delivery?.assets();
      const first = Math.min(Math.max(args.first ?? 25, 0), 100);
      const skip = Math.max(args.skip ?? 0, 0);
      if (skip + first > 1000) {
        throw new GraphQLError("skip + first can't exceed 1,000", {
          extensions: { code: "BAD_REQUEST" },
        });
      }
      // Folder and tag filters (docs/ASSETS.md): lib/assetLibrary.ts.
      const rows = await listLibraryAssets(scope.ctx, scope.environment._id, {
        kind: args.kind ?? undefined,
        folderPath: args.where?.folder ?? undefined,
        tags: args.where?.tags_contains_some ?? undefined,
        limit: skip + first,
      });
      return rows.slice(skip).map((asset) => ({ asset, scope }));
    },
  };
  // The change feed (lib/changesGraphql.ts): for tokens and members, not public reads.
  if (!publicModels) queryFields.changes = changesQueryField;
  // Top-level remote fields (FED-02): for tokens and members; a model's query keeps its name.
  if (!publicModels) {
    for (const [name, config] of Object.entries(remoteParts.rootFields)) {
      if (!(name in queryFields)) queryFields[name] = config;
    }
  }

  const mutationFields = publicModels
    ? {}
    : buildMutationFields({
        environment,
        snapshot,
        objectTypes,
        enumTypes,
        scalars: SCALARS,
        jsonScalar: JsonScalar,
        filters: filtersByModel,
        stageEnum,
        localeEnum,
        toSource,
      });
  return new GraphQLSchema({
    query: new GraphQLObjectType({
      name: "Query",
      fields: publicModels
        ? Object.fromEntries(
            Object.entries(queryFields).filter(([name]) => name !== "asset" && name !== "assets"),
          )
        : queryFields,
    }),
    ...(Object.keys(mutationFields).length > 0
      ? { mutation: new GraphQLObjectType({ name: "Mutation", fields: mutationFields }) }
      : {}),
    // Component and union types are reachable only through fields; list them so they all exist.
    types: [...objectTypes.values(), ...remoteParts.types],
  });
}
