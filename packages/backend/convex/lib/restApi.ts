import {
  COMPONENT_EMBED_TYPES,
  colorValue,
  componentItemOf,
  type FieldDef,
  isComponentValue,
  isInverseField,
  type ModelDef,
  type SchemaSnapshot,
  variantFields,
} from "@zelto/core";
import type { Doc } from "../_generated/dataModel";
import { folderPath } from "./assetLibrary";
import { assetFileUrl, SIGNED_ASSET_PATH } from "./assetUrls";
import {
  type FilterKey,
  filterDescription,
  LENGTH_OPS,
  LIST_OPS,
  loadView,
  type QueryScope,
  whereKeys,
} from "./contentQuery";
import type { EntryView } from "./entryView";
import { INVERSE_LIST_LIMIT, inverseValue } from "./inverseRead";
import type { PublicModels } from "./publicAccess";
import { remoteJson } from "./remoteContent";
import { getTerm, termAncestors } from "./taxonomies";
import { appliedVariant, matchingVariants, type VariantView } from "./variants";

/**
 * The REST Content API's shapes: how an entry is written out (with `select` and `populate`),
 * which collection names models answer to, and the OpenAPI document that describes it all.
 */

/** How many levels of references and assets `populate` may expand. */
export const MAX_POPULATE = 2;

const lowerFirst = (name: string) => name.charAt(0).toLowerCase() + name.slice(1);

/** A model's collection path: `posts` for a model, `siteSettings` for a singleton. */
export const collectionOf = (model: ModelDef) =>
  lowerFirst(model.kind === "singleton" ? model.apiId : model.pluralApiId);

export const modelOfCollection = (snapshot: SchemaSnapshot, collection: string) =>
  snapshot.models.find((model) => model.kind !== "component" && collectionOf(model) === collection);

const iso = (time: number | null) => (time === null ? null : new Date(time).toISOString());

export interface EntryJson {
  id: string;
  model: string;
  stage: string;
  locale: string;
  createdAt: string | null;
  updatedAt: string | null;
  publishedAt: string | null;
  localizations: string[];
  documentInStages: string[];
  fields: Record<string, unknown>;
  /** Hierarchical models (docs/TAXONOMIES.md): where the entry sits. */
  hierarchy?: { parent: string | null; ancestors: string[]; path: string | null };
  /**
   * Variants (docs/VARIANTS.md), on models with variants: the variant a read for `segments`
   * shows (null: none matched), and with `variants` the entry's variants with their fields.
   */
  variant?: VariantJson | null;
  variants?: (VariantJson & { fields: Record<string, unknown> })[];
}

export interface VariantJson {
  id: string;
  name: string | null;
  segments: string[];
  updatedAt: string | null;
  publishedAt: string | null;
  localizations: string[];
}

const variantJson = (variant: VariantView): VariantJson => ({
  id: variant.id,
  name: variant.name,
  segments: variant.segments,
  updatedAt: iso(variant.updatedAt),
  publishedAt: iso(variant.publishedAt),
  localizations: variant.localizations,
});

/** An asset as `populate` writes it: its file and, in the first locale that has them, texts. */
async function assetJson(scope: QueryScope, id: unknown) {
  if (typeof id !== "string") return null;
  const assetId = scope.ctx.db.normalizeId("assets", id);
  const asset = assetId ? await scope.ctx.db.get(assetId) : null;
  if (!asset || asset.environmentId !== scope.environment._id) return null;
  // Private assets don't exist for tokenless reads; tokens get signed URLs (docs/ASSETS.md).
  const url = await assetFileUrl(scope.ctx, asset, { publicRead: !scope.guard });
  if (!url) return null;
  const text = (texts: Record<string, string>) =>
    scope.chain.map((locale) => texts[locale]).find((value) => value) ?? null;
  return {
    id: asset._id,
    fileName: asset.fileName,
    mimeType: asset.mimeType,
    size: asset.size,
    width: asset.width ?? null,
    height: asset.height ?? null,
    alt: text(asset.alt),
    title: text(asset.title),
    folder: await folderPath(scope.ctx, asset.folderId),
    tags: asset.tags ?? [],
    private: url.includes(SIGNED_ASSET_PATH),
    url,
  };
}

/** Which models' entries a reader may see expanded; without it, every model's. */
type Readable = ((modelApiId: string) => boolean) | undefined;

/**
 * A field's value with references and assets expanded `depth` more levels: an id becomes the
 * entry (in the same stage and locales) or the asset, or null when it's missing there. A
 * reference the reader may not see stays an id.
 */
async function populateValue(
  scope: QueryScope,
  field: FieldDef,
  value: unknown,
  depth: number,
  readable: Readable,
): Promise<unknown> {
  if (value === null || value === undefined) return value;
  // Colors read as `{ hex, rgba, css }` at every depth, inside components too (FT-10).
  if (depth <= 0) return colorOutput(scope.snapshot, field, value);
  const each = async (item: unknown): Promise<unknown> => {
    if (field.type === "color") return colorValue(item);
    if (field.type === "reference") {
      const view = typeof item === "string" ? await loadView(scope, item) : null;
      if (view && readable && !readable(view.modelApiId)) return item;
      return view ? await entryJson(scope, view, { populate: depth - 1, readable }) : null;
    }
    if (field.type === "asset") return await assetJson(scope, item);
    // Taxonomies: the term, with its path of apiIds (docs/TAXONOMIES.md).
    if (field.type === "taxonomy") {
      const term =
        typeof item === "string" ? await getTerm(scope.ctx, scope.environment._id, item) : null;
      if (!term) return null;
      const ancestors = await termAncestors(scope.ctx, term);
      return {
        id: term.termId,
        apiId: term.apiId,
        name: scope.chain.map((code) => term.names?.[code]).find(Boolean) ?? term.name,
        path: [...ancestors, term].map((row) => row.apiId).join("/"),
      };
    }
    if (field.type === "component" && isComponentValue(item)) {
      const component = scope.snapshot.models.find((model) => model.apiId === item.component);
      return component
        ? {
            ...(item.id === undefined ? {} : { id: item.id }),
            component: item.component,
            data: await populateFields(scope, component, item.data, depth, readable),
          }
        : item;
    }
    if (field.type === "richText") return await populateRichText(scope, item, depth, readable);
    return item;
  };
  if (field.list && Array.isArray(value)) {
    const items = await Promise.all(value.map(each));
    return field.type === "reference" || field.type === "asset" || field.type === "taxonomy"
      ? items.filter((item) => item !== null)
      : items;
  }
  return await each(value);
}

/**
 * A value with its colors (the field's own, or inner fields' of component items, rich text's
 * embedded components included) as objects.
 */
function colorOutput(snapshot: SchemaSnapshot, field: FieldDef, value: unknown): unknown {
  if (field.type !== "color" && field.type !== "component" && field.type !== "richText") {
    return value;
  }
  const each = (item: unknown): unknown => {
    if (field.type === "color") return colorValue(item);
    if (field.type === "richText") return richTextColorOutput(snapshot, item);
    if (!isComponentValue(item)) return item;
    const component = snapshot.models.find((model) => model.apiId === item.component);
    if (!component) return item;
    const data = { ...item.data };
    for (const inner of component.fields) {
      const innerValue = data[inner.apiId];
      if (innerValue !== null && innerValue !== undefined) {
        data[inner.apiId] = colorOutput(snapshot, inner, innerValue);
      }
    }
    return { ...item, data };
  };
  return field.list && Array.isArray(value) ? value.map(each) : each(value);
}

/** A rich text node with the colors of its embedded components' items as objects. */
function richTextColorOutput(snapshot: SchemaSnapshot, node: unknown): unknown {
  if (typeof node !== "object" || node === null || Array.isArray(node)) return node;
  const result: Record<string, unknown> = Object.fromEntries(Object.entries(node));
  const attrs =
    typeof result.attrs === "object" && result.attrs !== null && !Array.isArray(result.attrs)
      ? Object.fromEntries(Object.entries(result.attrs))
      : null;
  if (attrs && typeof result.type === "string" && COMPONENT_EMBED_TYPES[result.type]) {
    const item = componentItemOf(attrs);
    const component =
      item &&
      snapshot.models.find((model) => model.kind === "component" && model.apiId === item.component);
    if (item && component) {
      const data = { ...item.data };
      for (const inner of component.fields) {
        const innerValue = data[inner.apiId];
        if (innerValue !== null && innerValue !== undefined) {
          data[inner.apiId] = colorOutput(snapshot, inner, innerValue);
        }
      }
      attrs.data = data;
      result.attrs = attrs;
    }
  }
  if (Array.isArray(result.content)) {
    result.content = result.content.map((child) => richTextColorOutput(snapshot, child));
  }
  return result;
}

/**
 * Rich text with its embeds expanded in place (docs/RICH-TEXT.md): an `embed` node's attrs get
 * `entry` (the entry, or null when it's missing or unreadable), an `assetEmbed`'s `asset`, and
 * an embedded component item's `data` its fields populated like a component field's.
 */
async function populateRichText(
  scope: QueryScope,
  node: unknown,
  depth: number,
  readable: Readable,
): Promise<unknown> {
  if (typeof node !== "object" || node === null || Array.isArray(node)) return node;
  const result: Record<string, unknown> = Object.fromEntries(Object.entries(node));
  const attrs =
    typeof result.attrs === "object" && result.attrs !== null && !Array.isArray(result.attrs)
      ? Object.fromEntries(Object.entries(result.attrs))
      : null;
  if (attrs && result.type === "embed" && typeof attrs.entryId === "string") {
    const view = await loadView(scope, attrs.entryId);
    attrs.entry =
      view && (!readable || readable(view.modelApiId))
        ? await entryJson(scope, view, { populate: depth - 1, readable })
        : null;
  } else if (attrs && result.type === "assetEmbed") {
    attrs.asset = await assetJson(scope, attrs.assetId);
  } else if (attrs && typeof result.type === "string" && COMPONENT_EMBED_TYPES[result.type]) {
    const item = componentItemOf(attrs);
    const component =
      item &&
      scope.snapshot.models.find(
        (model) => model.kind === "component" && model.apiId === item.component,
      );
    if (item && component) {
      attrs.data = await populateFields(scope, component, item.data, depth, readable);
    }
  }
  if (attrs) result.attrs = attrs;
  if (Array.isArray(result.content)) {
    result.content = await Promise.all(
      result.content.map((child) => populateRichText(scope, child, depth, readable)),
    );
  }
  return result;
}

async function populateFields(
  scope: QueryScope,
  model: ModelDef,
  data: Record<string, unknown>,
  depth: number,
  readable: Readable,
  select?: ReadonlySet<string>,
  /** The entry's id, for remote fields' `{{doc.id}}`; absent inside components. */
  entryId?: string,
): Promise<Record<string, unknown>> {
  const fields: Record<string, unknown> = {};
  for (const field of model.fields) {
    if (select && !select.has(field.apiId)) continue;
    // Content permissions: hidden fields aren't in the output at all (lib/contentRules.ts).
    if (scope.guard?.fields(model.id)[field.apiId] === "hidden") continue;
    // Remote content (docs/REMOTE-CONTENT.md): fetched through the read's remote data.
    if (field.type === "remote" || field.type === "externalReference") {
      fields[field.apiId] = remoteJson(scope, field, data, depth, entryId);
      continue;
    }
    // Two-way references: an inverse field reads the entries pointing at this one (lib/inverseRead.ts).
    if (isInverseField(field)) {
      const held = entryId === undefined ? null : await inverseValue(scope, model, field, entryId);
      fields[field.apiId] = await populateValue(scope, field, held, depth, readable);
      continue;
    }
    fields[field.apiId] = await populateValue(
      scope,
      field,
      data[field.apiId] ?? null,
      depth,
      readable,
    );
  }
  return fields;
}

/** An entry as the REST API writes it; `select` limits its fields, `populate` expands them. */
export async function entryJson(
  scope: QueryScope,
  view: EntryView,
  options: {
    select?: ReadonlySet<string> | undefined;
    populate?: number;
    /** Set for a request without a token: references to other models aren't expanded. */
    readable?: Readable;
    /**
     * Variants (docs/VARIANTS.md): list the entry's variants, those targeting any of
     * `segments` (all of them when null), best match first.
     */
    variants?: { segments: readonly string[] | null } | undefined;
  },
): Promise<EntryJson> {
  const model = scope.snapshot.models.find((candidate) => candidate.apiId === view.modelApiId);
  // Variants: a read for segments shows its variant's values (lib/variants.ts).
  const varying = model ? variantFields(model) : [];
  const applied = varying.length > 0 ? await appliedVariant(scope, view) : null;
  const data = applied ? { ...view.data, ...applied.data } : view.data;
  const populate = options.populate ?? 0;
  return {
    id: view.id,
    model: view.modelApiId,
    stage: view.stage,
    locale: view.locale,
    createdAt: iso(view.createdAt),
    updatedAt: iso(view.updatedAt),
    publishedAt: iso(view.publishedAt),
    localizations: view.localizations,
    documentInStages: view.documentInStages.filter(
      (stage) => scope.readable?.(view.modelApiId, stage) ?? true,
    ),
    fields: model
      ? await populateFields(
          scope,
          model,
          data,
          populate,
          options.readable,
          options.select,
          view.id,
        )
      : view.data,
    ...(view.hierarchy
      ? {
          hierarchy: {
            parent: view.hierarchy.parentId,
            ancestors: view.hierarchy.ancestorIds,
            path: view.hierarchy.path,
          },
        }
      : {}),
    ...(varying.length > 0 && scope.segments
      ? { variant: applied ? variantJson(applied) : null }
      : {}),
    ...(model && varying.length > 0 && options.variants
      ? {
          variants: await Promise.all(
            (await matchingVariants(scope, view, options.variants.segments)).map(
              async (variant) => ({
                ...variantJson(variant),
                fields: await populateFields(
                  scope,
                  { ...model, fields: varying },
                  variant.data,
                  populate,
                  options.readable,
                  options.select,
                ),
              }),
            ),
          ),
        }
      : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// OpenAPI 3.1

type Schema = Record<string, unknown>;

function fieldSchema(field: FieldDef, snapshot: SchemaSnapshot): Schema {
  let schema: Schema;
  switch (field.type) {
    case "int":
      schema = { type: "integer" };
      break;
    case "float":
      schema = { type: "number" };
      break;
    case "boolean":
      schema = { type: "boolean" };
      break;
    case "date":
      schema = { type: "string", format: "date" };
      break;
    case "datetime":
      schema = { type: "string", format: "date-time" };
      break;
    case "email":
      schema = { type: "string", format: "email" };
      break;
    case "url":
      schema = { type: "string", format: "uri" };
      break;
    // Code fields (FT-19): the source text, in the field's language.
    case "code":
      schema = {
        type: "string",
        description: `Source code (${field.config?.codeLanguage ?? "plaintext"}).`,
        "x-code-language": field.config?.codeLanguage ?? "plaintext",
      };
      break;
    // Colors (FT-10): read as every form at once; written as the hex string (or that object).
    case "color":
      schema = {
        type: "object",
        description:
          "The color as `hex` (`#rrggbb` or `#rrggbbaa`), `rgba` and a CSS `css` string. Write the hex string, or this object.",
        properties: {
          hex: { type: "string" },
          rgba: {
            type: "object",
            properties: {
              r: { type: "integer" },
              g: { type: "integer" },
              b: { type: "integer" },
              a: { type: "number" },
            },
            required: ["r", "g", "b", "a"],
          },
          css: { type: "string" },
        },
        required: ["hex", "rgba", "css"],
      };
      break;
    case "enum": {
      const enumeration = snapshot.enumerations.find((e) => e.id === field.config?.enumerationId);
      schema = { type: "string", enum: enumeration?.values.map((value) => value.apiId) ?? [] };
      break;
    }
    case "reference":
      schema = { type: "string", description: "An entry id; an entry with `populate`." };
      break;
    case "asset":
      schema = { type: "string", description: "An asset id; the asset with `populate`." };
      break;
    case "taxonomy":
      schema = { type: "string", description: "A term id; the term with `populate`." };
      break;
    case "location":
      schema = {
        type: "object",
        properties: { lat: { type: "number" }, lng: { type: "number" } },
        required: ["lat", "lng"],
      };
      break;
    case "richText":
      schema = {
        type: "object",
        description:
          "A ProseMirror JSON document (docs/RICH-TEXT.md). With `populate`, `embed` nodes' attrs get `entry`, `assetEmbed` nodes' `asset`, and embedded components' `data` is populated.",
      };
      break;
    case "component":
      schema = {
        type: "object",
        description:
          "`{ id, component, data }`: the item's stable id (optional when writing: a new item gets one, and an item keeps its id so its translations stay attached), the component's apiId and its fields.",
        properties: {
          id: { type: "string" },
          component: { type: "string" },
          data: { type: "object" },
        },
      };
      break;
    case "json":
      schema = {};
      break;
    // Remote content (docs/REMOTE-CONTENT.md).
    case "remote":
      schema = {
        description: `Fetched from a remote source (${field.config?.remoteType ?? "JSON"}); null when it fails, with a line in \`remoteErrors\`.`,
      };
      break;
    case "externalReference":
      schema = {
        type: "object",
        description: "A record of a remote source; `record` holds it with `populate`.",
        properties: {
          source: { type: "string" },
          type: { type: "string" },
          id: { type: "string" },
          label: { type: "string" },
          record: { description: "The remote record (with `populate`)." },
        },
        required: ["source", "type", "id"],
      };
      break;
    default:
      schema = { type: "string" };
  }
  if (field.description) schema.description = field.description;
  // Two-way references: what an inverse field reads, and that writing it saves other entries.
  const owning = snapshot.models.find((model) => model.id === field.config?.inverseOf?.modelId);
  if (isInverseField(field)) {
    const owner = owning?.fields.find((other) => other.id === field.config?.inverseOf?.fieldId);
    schema.description = [
      schema.description,
      `The inverse of ${owning?.apiId}.${owner?.apiId}: the ${owning?.pluralApiId} whose ${owner?.apiId} references this entry${field.list ? ` (the latest ${INVERSE_LIST_LIMIT}; filter ${owning?.pluralApiId} on ${owner?.apiId} for more)` : ""}. Writing it saves those entries.`,
    ]
      .filter(Boolean)
      .join(" ");
  }
  // Deprecation (FS-08): OpenAPI's flag, with the reason in the description.
  if (field.deprecated) {
    schema.deprecated = true;
    if (field.deprecationReason) {
      schema.description = [schema.description, `Deprecated: ${field.deprecationReason}`]
        .filter(Boolean)
        .join(" ");
    }
  }
  return field.list ? { type: "array", items: schema } : schema;
}

/**
 * The OpenAPI document of an environment's REST API, generated from its schema. With
 * `publicModels` (a request without a token) it lists only those models, read-only.
 */
export function openApiDocument(
  environment: Doc<"environments">,
  snapshot: SchemaSnapshot,
  baseUrl: string,
  publicModels?: PublicModels,
): Record<string, unknown> {
  // Variants (docs/VARIANTS.md): reads take segments once a model has variants.
  const hasVariants = snapshot.models.some((model) => variantFields(model).length > 0);
  const schemas: Record<string, Schema> = {
    Entry: {
      type: "object",
      properties: {
        id: { type: "string" },
        model: { type: "string" },
        stage: { type: "string", enum: environment.stages.map((stage) => stage.apiId) },
        locale: { type: "string" },
        createdAt: { type: "string", format: "date-time" },
        updatedAt: { type: "string", format: "date-time" },
        publishedAt: { type: ["string", "null"], format: "date-time" },
        localizations: { type: "array", items: { type: "string" } },
        documentInStages: { type: "array", items: { type: "string" } },
      },
    },
    Error: {
      type: "object",
      properties: {
        error: {
          type: "object",
          properties: {
            code: { type: "string" },
            message: { type: "string" },
            details: {},
          },
          required: ["code", "message"],
        },
      },
    },
  };
  if (hasVariants) {
    schemas.Variant = {
      type: "object",
      properties: {
        id: { type: "string" },
        name: { type: ["string", "null"] },
        segments: { type: "array", items: { type: "string" }, description: "Segment apiIds." },
        updatedAt: { type: "string", format: "date-time" },
        publishedAt: { type: ["string", "null"], format: "date-time" },
        localizations: { type: "array", items: { type: "string" } },
      },
    };
  }
  const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
  const errors = Object.fromEntries(
    ["400", "401", "403", "404", "409", "422"].map((status) => [
      status,
      { description: "An error", content: { "application/json": { schema: ref("Error") } } },
    ]),
  );
  const param = (name: string, description: string, schema: Schema = { type: "string" }) => ({
    name,
    in: "query",
    description,
    schema,
  });
  const readParams = [
    param("stage", "The stage to read; defaults to PUBLISHED, or DRAFT for preview tokens.", {
      type: "string",
      enum: environment.stages.map((stage) => stage.apiId),
    }),
    param(
      "locale",
      "Locales to read, in fallback order, comma-separated. Defaults to the `Zelto-Locales` header's, then the default locale and its fallbacks.",
    ),
    {
      name: "Zelto-Locales",
      in: "header",
      description: "Locales to read, in fallback order, comma-separated, when there's no `locale`.",
      schema: { type: "string" },
    },
    param("select", "Fields to include, comma-separated apiIds."),
    param("populate", `Expand references and assets this many levels (0–${MAX_POPULATE}).`, {
      type: "integer",
      minimum: 0,
      maximum: MAX_POPULATE,
    }),
    // Variants (docs/VARIANTS.md): every read takes them once a model has variants.
    ...(hasVariants
      ? [
          param(
            "segments",
            "The reader's segments by apiId, comma-separated, most specific first: entries with a variant targeting one of them show its values.",
          ),
          param(
            "variants",
            "List entries' variants: those targeting any of these segments (comma-separated apiIds), or `*` for all.",
          ),
        ]
      : []),
  ];
  const json = (schema: Schema) => ({ "application/json": { schema } });

  /**
   * The JSON Schema of a where filter, registered as `name` together with those of the
   * components it filters on (`<Component>Where`); returns a reference to it.
   */
  const whereSchema = (name: string, owner: string, keys: ReadonlyMap<string, FilterKey>) => {
    if (!schemas[name]) {
      const properties: Record<string, Schema> = {};
      // Registered before it's filled: filters nest in AND, OR, NOT and component filters.
      schemas[name] = { type: "object", properties, additionalProperties: false };
      for (const [key, filter] of keys) {
        const schema = keySchema(owner, filter);
        if (!schema) continue;
        const description = filterDescription(filter);
        properties[key] = description ? { ...schema, description } : schema;
      }
      for (const logical of ["AND", "OR", "NOT"]) {
        properties[logical] = { type: "array", items: ref(name) };
      }
    }
    return ref(name);
  };

  /**
   * The JSON Schema of the value one where key of `owner` (a model or component) takes;
   * undefined for a reference filter on models a tokenless reader can't read.
   */
  const keySchema = (owner: string, key: FilterKey): Schema | undefined => {
    if (key.op === "search") return { type: "string" };
    // Semantic search (docs/SEMANTIC-SEARCH.md): text, or `{ text | id, threshold?, limit? }`.
    if (key.op === "similar") {
      return {
        oneOf: [
          { type: "string", maxLength: 2000 },
          {
            type: "object",
            properties: {
              text: { type: "string", maxLength: 2000 },
              id: { type: "string", description: "Entries like this one (it is left out)." },
              threshold: { type: "number", minimum: -1, maximum: 1 },
              limit: { type: "integer", minimum: 1, maximum: 200 },
            },
            additionalProperties: false,
          },
        ],
      };
    }
    if ("components" in key) {
      const refs = [...key.components].map(
        ([apiId, keys]) => [apiId, whereSchema(`${apiId}Where`, apiId, keys)] as const,
      );
      const [only] = refs;
      if (only && refs.length === 1) return only[1];
      const field = key.target.field.apiId;
      const name = `${owner}${field.charAt(0).toUpperCase()}${field.slice(1)}ComponentWhere`;
      schemas[name] ??= {
        type: "object",
        description:
          "Names the components to match, each with its filter; naming none matches any component.",
        properties: Object.fromEntries(refs),
        additionalProperties: false,
      };
      return ref(name);
    }
    if ("references" in key) {
      // Without a token, only public models can be filtered through.
      const refs = [...key.references]
        .filter(([apiId]) => !publicModels || publicModels[apiId] !== undefined)
        .map(([apiId, keys]) => [apiId, whereSchema(`${apiId}Where`, apiId, keys)] as const);
      const [only] = refs;
      if (!only) return undefined;
      if (key.references.size === 1) {
        return key.op === "reference" ? { oneOf: [only[1], { type: "null" }] } : only[1];
      }
      const field = key.target.field.apiId;
      const name = `${owner}${field.charAt(0).toUpperCase()}${field.slice(1)}UnionWhere`;
      schemas[name] ??= {
        type: "object",
        description:
          "Names the models to match, each with its filter; naming none matches any entry.",
        properties: Object.fromEntries(refs),
        additionalProperties: false,
      };
      return key.op === "reference" ? { oneOf: [ref(name), { type: "null" }] } : ref(name);
    }
    if (key.op === "empty") return { type: "boolean" };
    if (key.op === "compare_with_parent") {
      return {
        type: "object",
        properties: { outdated_to: { type: "boolean" } },
        additionalProperties: false,
      };
    }
    // `documentInStages_*`: the model's filters, `stage` and `compareWithParent`.
    if (key.target.kind === "stages")
      return whereSchema(`${owner}WhereStage`, owner, key.target.keys);
    if (LENGTH_OPS[key.op]) return { type: "integer", minimum: 0 };
    // Location fields: distance and area filters (lib/geo.ts, docs/GEO.md).
    if (key.op === "distance_lt") {
      return {
        type: "object",
        properties: {
          from: {
            type: "object",
            properties: {
              latitude: { type: "number", minimum: -90, maximum: 90 },
              longitude: { type: "number", minimum: -180, maximum: 180 },
            },
            required: ["latitude", "longitude"],
          },
          meters: { type: "number", minimum: 0 },
        },
        required: ["from", "meters"],
        additionalProperties: false,
      };
    }
    if (key.op === "within") {
      const latitude = { type: "number", minimum: -90, maximum: 90 };
      const longitude = { type: "number", minimum: -180, maximum: 180 };
      return {
        type: "object",
        properties: { north: latitude, south: latitude, east: longitude, west: longitude },
        required: ["north", "south", "east", "west"],
        additionalProperties: false,
      };
    }
    const { target } = key;
    let item: Schema;
    if (target.kind === "system") {
      // Hierarchies: `parent` (null: the top level) and `_descendants_of` take entry ids.
      item =
        target.name === "parent"
          ? { type: ["string", "null"] }
          : target.name === "stage"
            ? { type: "string", enum: environment.stages.map((stage) => stage.apiId) }
            : target.name === "id" || target.name === "descendants" || target.name === "path"
              ? { type: "string" }
              : { type: "string", format: "date-time" };
    } else if (target.field.type === "taxonomy") {
      item = { type: "string", description: "A term's apiId or id." };
    } else if (target.field.type === "richText" || target.field.type === "color") {
      // Rich text filters match its plain text; colors are filtered by their hex.
      item = { type: "string" };
    } else {
      item = fieldSchema({ ...target.field, list: false, description: undefined }, snapshot);
    }
    return LIST_OPS[key.op] ? { type: "array", items: item } : item;
  };
  const paths: Record<string, unknown> = {};
  // Cursor pages (lib/contentPages.ts) and versions (lib/versionHistory.ts, PUB-03).
  schemas.PageInfo = {
    type: "object",
    description:
      "Where a page sits. A page can be short, even empty, while more entries remain: continue from its cursors.",
    properties: {
      hasNextPage: { type: "boolean" },
      hasPreviousPage: { type: "boolean" },
      startCursor: { type: ["string", "null"] },
      endCursor: { type: ["string", "null"] },
    },
  };
  schemas.Version = {
    type: "object",
    properties: {
      revision: { type: "integer", description: "Counts the entry's publishes." },
      stage: { type: "string" },
      locales: {
        type: "array",
        items: { type: "string" },
        description: "The locales it published.",
      },
      createdAt: { type: "string", format: "date-time" },
    },
  };
  /** The versions paths of an entry at `path` (tokens only). */
  const versionPaths = (path: string, parameters: unknown[]): Record<string, unknown> => {
    if (publicModels) return {};
    const revision = { name: "revision", in: "path", required: true, schema: { type: "integer" } };
    return {
      [`${path}/versions`]: {
        ...(parameters.length > 0 ? { parameters } : {}),
        get: {
          tags: ["Versions"],
          summary: "List the entry's published versions, newest first",
          parameters: [
            ...readParams,
            param("first", "25 by default, at most 100.", { type: "integer" }),
            param("skip", "Versions to skip.", { type: "integer" }),
          ],
          responses: {
            200: {
              description: "Versions in the stages the token can read",
              content: json({
                type: "object",
                properties: { data: { type: "array", items: ref("Version") } },
              }),
            },
            ...errors,
          },
        },
      },
      [`${path}/versions/{revision}`]: {
        parameters: [...parameters, revision],
        get: {
          tags: ["Versions"],
          summary: "Read one published version in the requested locales",
          parameters: readParams,
          responses: {
            200: {
              description: "The version: its values by apiId in `fields`, references as ids",
              content: json({
                type: "object",
                properties: {
                  data: {
                    allOf: [
                      ref("Version"),
                      {
                        type: "object",
                        properties: { locale: { type: "string" }, fields: { type: "object" } },
                      },
                    ],
                  },
                },
              }),
            },
            ...errors,
          },
        },
      },
    };
  };

  for (const model of snapshot.models) {
    if (model.kind === "component") continue;
    if (publicModels && !publicModels[model.apiId]) continue;
    const name = model.apiId;
    schemas[`${name}Fields`] = {
      type: "object",
      properties: Object.fromEntries(
        model.fields.map((field) => [field.apiId, fieldSchema(field, snapshot)]),
      ),
    };
    schemas[`${name}Entry`] = {
      allOf: [
        ref("Entry"),
        {
          type: "object",
          properties: {
            fields: ref(`${name}Fields`),
            ...(model.hierarchical
              ? {
                  hierarchy: {
                    type: "object",
                    properties: {
                      parent: { type: ["string", "null"] },
                      ancestors: { type: "array", items: { type: "string" } },
                      path: { type: ["string", "null"] },
                    },
                  },
                }
              : {}),
            ...(variantFields(model).length > 0
              ? {
                  variant: {
                    description: "The variant shown, with `segments`; null when none matched.",
                    oneOf: [ref("Variant"), { type: "null" }],
                  },
                  variants: {
                    description: "The entry's variants, with `variants`.",
                    type: "array",
                    items: {
                      allOf: [
                        ref("Variant"),
                        {
                          type: "object",
                          properties: { fields: { type: "object", description: "Its values." } },
                        },
                      ],
                    },
                  },
                }
              : {}),
          },
        },
      ],
    };
    const one = json({ type: "object", properties: { data: ref(`${name}Entry`) } });
    const body = { required: true, content: json(ref(`${name}Fields`)) };
    const localeParam = param("locale", "The locale localized fields are written in.");
    const base = `/${collectionOf(model)}`;
    const tag = [name];
    const publishBody = (stageKey: "to" | "from") => ({
      required: false,
      content: json({
        type: "object",
        properties: {
          locales: { type: "array", items: { type: "string" } },
          // Stages: any stage but DRAFT, custom ones included.
          [stageKey]: {
            type: "string",
            enum: environment.stages
              .map((stage) => stage.apiId)
              .filter((stage) => stage !== "DRAFT"),
          },
        },
      }),
    });
    // Review workflows (docs/WORKFLOWS.md): moves the entry to a step of its model's workflow.
    const transition = {
      tags: tag,
      operationId: `moveTo${name}Step`,
      summary: `Move a ${name} to a workflow step`,
      requestBody: {
        required: true,
        content: json({
          type: "object",
          required: ["step"],
          properties: {
            step: { type: "string", description: "The step's API ID, e.g. IN_REVIEW." },
            comment: { type: "string" },
            locale: {
              type: "string",
              description:
                "Per-locale workflows: the locale to move. Required there (or `locales`); refused by workflows that move entries as a whole.",
            },
            locales: {
              type: "array",
              items: { type: "string" },
              description: "Per-locale workflows: several locales to move, all or none.",
            },
          },
        }),
      },
      responses: {
        200: {
          description:
            "The move: the step API IDs and the stages it published to; per locale in `locales` for per-locale workflows",
          content: json({
            type: "object",
            properties: {
              data: {
                type: "object",
                properties: {
                  from: { type: "string" },
                  to: { type: "string" },
                  publishedTo: { type: "array", items: { type: "string" } },
                  locales: {
                    type: "array",
                    items: {
                      type: "object",
                      properties: {
                        locale: { type: "string" },
                        from: { type: "string" },
                        to: { type: "string" },
                        publishedTo: { type: "array", items: { type: "string" } },
                      },
                    },
                  },
                },
              },
            },
          }),
        },
        ...errors,
      },
    };

    if (model.kind === "singleton") {
      paths[base] = {
        get: {
          tags: tag,
          operationId: `get${name}`,
          summary: `Read ${name}`,
          parameters: readParams,
          responses: { 200: { description: "The entry", content: one }, ...errors },
        },
        put: {
          tags: tag,
          operationId: `upsert${name}`,
          summary: `Create or change ${name}'s draft`,
          parameters: [localeParam],
          requestBody: body,
          responses: { 200: { description: "The draft", content: one }, ...errors },
        },
        delete: {
          tags: tag,
          operationId: `delete${name}`,
          summary: `Delete ${name}`,
          responses: { 204: { description: "Deleted" }, ...errors },
        },
      };
      paths[`${base}/publish`] = {
        post: {
          tags: tag,
          operationId: `publish${name}`,
          summary: `Publish ${name}`,
          requestBody: publishBody("to"),
          responses: { 200: { description: "The published entry", content: one }, ...errors },
        },
      };
      paths[`${base}/unpublish`] = {
        post: {
          tags: tag,
          operationId: `unpublish${name}`,
          summary: `Unpublish ${name}`,
          requestBody: publishBody("from"),
          responses: { 200: { description: "The draft", content: one }, ...errors },
        },
      };
      paths[`${base}/transition`] = { post: transition };
      Object.assign(paths, versionPaths(base, []));
      continue;
    }
    const idParam = { name: "id", in: "path", required: true, schema: { type: "string" } };
    paths[base] = {
      get: {
        tags: tag,
        operationId: `list${model.pluralApiId}`,
        summary: `List ${model.pluralApiId}`,
        parameters: [
          ...readParams,
          {
            name: "where",
            in: "query",
            description:
              'A filter as JSON, with the GraphQL API\'s where keys, e.g. {"title_starts_with":"A"}.',
            content: json(whereSchema(`${name}Where`, name, whereKeys(model, snapshot))),
          },
          param(
            "orderBy",
            "`<field>_ASC` or `<field>_DESC`; defaults to updatedAt_DESC, or with _search the best matches first. Filterable location fields: `<field>_distance_ASC`/`_DESC`.",
          ),
          param(
            "distanceFrom",
            "`<latitude>,<longitude>`: where `<field>_distance_ASC`/`_DESC` measure from; defaults to the `from` of that field's `_distance_lt` filter.",
          ),
          param("first", "Page size: 25 by default, at most 100.", { type: "integer" }),
          param("last", "The last entries (before `before`), at most 100; not with first.", {
            type: "integer",
          }),
          param("after", "Entries after this cursor: a page's `meta.pageInfo.endCursor`."),
          param("before", "Entries before this cursor: a page's `meta.pageInfo.startCursor`."),
          param("skip", "Entries to skip (after the cursor); skip + first is at most 1,000.", {
            type: "integer",
          }),
          param(
            "count",
            "`true` adds `meta.count`: the entries matching `where`, exact up to 1,000 (`meta.countCapped` past it).",
            { type: "boolean" },
          ),
        ],
        responses: {
          200: {
            description: "A page of entries",
            content: json({
              type: "object",
              properties: {
                data: { type: "array", items: ref(`${name}Entry`) },
                meta: {
                  type: "object",
                  properties: {
                    first: { type: "integer" },
                    last: { type: "integer" },
                    skip: { type: "integer" },
                    pageInfo: ref("PageInfo"),
                    count: { type: "integer" },
                    countCapped: { type: "boolean" },
                  },
                },
              },
            }),
          },
          ...errors,
        },
      },
      post: {
        tags: tag,
        operationId: `create${name}`,
        summary: `Create a ${name}`,
        parameters: [localeParam],
        requestBody: body,
        responses: { 201: { description: "The new draft", content: one }, ...errors },
      },
    };
    paths[`${base}/{id}`] = {
      parameters: [idParam],
      get: {
        tags: tag,
        operationId: `get${name}`,
        summary: `Read a ${name}`,
        parameters: readParams,
        responses: { 200: { description: "The entry", content: one }, ...errors },
      },
      patch: {
        tags: tag,
        operationId: `update${name}`,
        summary: `Change a ${name}'s draft`,
        parameters: [localeParam],
        requestBody: body,
        responses: { 200: { description: "The draft", content: one }, ...errors },
      },
      delete: {
        tags: tag,
        operationId: `delete${name}`,
        summary: `Delete a ${name}`,
        responses: { 204: { description: "Deleted" }, ...errors },
      },
    };
    paths[`${base}/{id}/publish`] = {
      parameters: [idParam],
      post: {
        tags: tag,
        operationId: `publish${name}`,
        summary: `Publish a ${name}`,
        requestBody: publishBody("to"),
        responses: { 200: { description: "The published entry", content: one }, ...errors },
      },
    };
    paths[`${base}/{id}/unpublish`] = {
      parameters: [idParam],
      post: {
        tags: tag,
        operationId: `unpublish${name}`,
        summary: `Unpublish a ${name}`,
        requestBody: publishBody("from"),
        responses: { 200: { description: "The draft", content: one }, ...errors },
      },
    };
    paths[`${base}/{id}/transition`] = { parameters: [idParam], post: transition };
    Object.assign(paths, versionPaths(`${base}/{id}`, [idParam]));
  }

  // Public readers can only read: keep each path's GET and drop paths without one.
  const publicPaths = publicModels
    ? Object.fromEntries(
        Object.entries(paths).flatMap(([path, item]) => {
          if (typeof item !== "object" || item === null || !("get" in item)) return [];
          return [
            [
              path,
              "parameters" in item
                ? { parameters: item.parameters, get: item.get }
                : { get: item.get },
            ],
          ];
        }),
      )
    : undefined;

  return {
    openapi: "3.1.0",
    info: {
      title: `Zelto Content API (${environment.displayName})`,
      version: String(environment.schemaVersion),
      description: publicModels
        ? `The public entries of this environment, readable without a token: send ?project=<slug>&environment=${environment.apiId} with each request. Send an API token as \`Authorization: Bearer <token>\` for everything else.`
        : "Entries of this environment. Send an API token as `Authorization: Bearer <token>`.",
    },
    servers: [{ url: baseUrl }],
    security: publicModels ? [] : [{ bearer: [] }],
    paths: publicPaths ?? paths,
    components: {
      schemas,
      securitySchemes: { bearer: { type: "http", scheme: "bearer" } },
    },
  };
}
