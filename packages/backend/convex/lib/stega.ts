import { type FieldDef, isComponentValue, type SchemaSnapshot } from "@zelto/core";
import {
  clean,
  encodeSource,
  hasStega,
  isStegaField,
  type SourceRef,
  sourceHref,
} from "@zelto/visual-editing/stega";
import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";

/**
 * Content source maps for visual editing (docs/VISUAL-EDITING.md). A preview read may ask for
 * them: `stega` hides where each text value comes from inside the value (Vercel's stega
 * encoding, readable by Vercel Content Link and `@zelto/visual-editing`), and `sourceMap`
 * returns the other fields' sources beside the data, by response path.
 *
 * They apply only to reads with an API token, and only to stages other than PUBLISHED: a public
 * or published read is never encoded, whatever it asks for.
 *
 * A read that asks for them carries no other markers: stega found in stored text (or in anything
 * else the response holds) is removed, so a marker always comes from here.
 */

/** What a read asks for. */
export interface SourceMapRequest {
  stega?: boolean;
  sourceMap?: boolean;
}

/** Header values that turn an option on. */
const ON: Record<string, true> = { "1": true, true: true };

/**
 * What a GraphQL HTTP request asks for: the `X-Zelto-Stega` and `X-Zelto-Source-Map`
 * headers (`1`), or `extensions.zelto.{stega,sourceMap}` in the body (JSON text in a GET).
 */
export function sourceMapRequestOf(request: Request, extensions: unknown): SourceMapRequest {
  let parsed = extensions;
  if (typeof extensions === "string") {
    try {
      parsed = JSON.parse(extensions);
    } catch {
      parsed = undefined;
    }
  }
  const options =
    typeof parsed === "object" && parsed !== null && "zelto" in parsed ? parsed.zelto : null;
  const flags: Record<string, unknown> =
    typeof options === "object" && options !== null
      ? Object.fromEntries(Object.entries(options))
      : {};
  const asked = (header: string, key: string) =>
    ON[request.headers.get(header)?.trim().toLowerCase() ?? ""] === true || flags[key] === true;
  return {
    stega: asked("X-Zelto-Stega", "stega"),
    sourceMap: asked("X-Zelto-Source-Map", "sourceMap"),
  };
}

/** One entry of a plain source map: where the value at a response path comes from. */
export interface SourceMapEntry {
  entry: string;
  model: string;
  /** The field path in the entry: `coverImage`, `blocks[id=cmp_x1y2z3].images`. */
  path: string;
  locale: string;
  /** The field's type. */
  type: string;
  /** Opens the field in the Studio. */
  href: string;
}

/** Where a value sits: its entry, and the path of the object holding it (`""` at the top). */
export interface ValueOrigin {
  entry: string;
  model: string;
  path: string;
}

const PUBLISHED = "PUBLISHED";

/** The Studio's URL; the same `SITE_URL` sign-in uses (convex/auth.ts). */
const studioUrl = () => process.env.SITE_URL ?? "http://localhost:3000";

/**
 * A field's path inside the object at `origin`: `title`, `seo.metaTitle`, `tags[2]`. An item of
 * a component list is named by its id when it has one (`blocks[id=cmp_x1y2z3]`), so the path
 * still finds the block after the list is reordered.
 */
export const fieldPath = (origin: ValueOrigin, apiId: string, index?: number, itemId?: unknown) =>
  `${origin.path ? `${origin.path}.` : ""}${apiId}${
    index === undefined ? "" : typeof itemId === "string" ? `[id=${itemId}]` : `[${index}]`
  }`;

/** Where an object of the GraphQL API sits: an entry at its top, or a component inside one. */
export const originOf = (source: {
  origin?: ValueOrigin | undefined;
  view?: { id: string; modelApiId: string } | undefined;
}): ValueOrigin | undefined =>
  source.origin ??
  (source.view ? { entry: source.view.id, model: source.view.modelApiId, path: "" } : undefined);

/** The source maps of one read; create it with {@link createSourceMaps}. */
export class SourceMaps {
  readonly stega: boolean;
  /** The plain source map, by response path; present when the read asked for it. */
  readonly map: Record<string, SourceMapEntry> | undefined;
  readonly #base: Pick<SourceRef, "studio" | "project" | "environment">;
  /** The texts encoded so far, which {@link SourceMaps.clean} keeps. */
  readonly #encoded = new Set<string>();

  constructor(
    base: Pick<SourceRef, "studio" | "project" | "environment">,
    request: SourceMapRequest,
  ) {
    this.#base = base;
    this.stega = request.stega === true;
    this.map = request.sourceMap ? {} : undefined;
  }

  #encode(text: string, ref: SourceRef): string {
    const encoded = encodeSource(text, ref);
    this.#encoded.add(encoded);
    return encoded;
  }

  /**
   * Response data without any stega but this read's own: run it over the finished response, so
   * rich text, JSON, asset names and every other value {@link SourceMaps.field} leaves alone is
   * covered.
   */
  clean(value: unknown): unknown {
    if (typeof value === "string") {
      return hasStega(value) && !this.#encoded.has(value) ? clean(value) : value;
    }
    if (Array.isArray(value)) return value.map((item) => this.clean(item));
    if (typeof value !== "object" || value === null) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [clean(key), this.clean(item)]),
    );
  }

  /**
   * `value` (a field's value as the API returns it) with its source: text fields encoded, any
   * other field recorded in the plain map at `responsePath`. Values read in PUBLISHED are
   * returned as they are.
   */
  field(
    value: unknown,
    args: {
      field: FieldDef;
      origin: ValueOrigin;
      stage: string;
      locale: string;
      responsePath: string;
    },
  ): unknown {
    const { field, origin, stage, locale } = args;
    if (stage === PUBLISHED || value === null || value === undefined) return value;
    const ref = (index?: number): SourceRef => ({
      ...this.#base,
      model: origin.model,
      entry: origin.entry,
      path: fieldPath(origin, field.apiId, index),
      locale,
    });
    if (isStegaField(field)) {
      if (!this.stega) return value;
      if (typeof value === "string") return this.#encode(value, ref());
      if (Array.isArray(value)) {
        return value.map((item, index) =>
          typeof item === "string" ? this.#encode(item, ref(index)) : item,
        );
      }
      return value;
    }
    if (this.map) {
      const source = ref();
      this.map[args.responsePath] = {
        entry: source.entry,
        model: source.model,
        path: source.path,
        locale,
        type: field.type,
        href: sourceHref(source),
      };
    }
    return value;
  }
}

/** Source maps for a token read of `environment`; undefined when the read asks for none. */
export async function createSourceMaps(
  ctx: QueryCtx,
  environment: Doc<"environments">,
  request: SourceMapRequest | undefined,
): Promise<SourceMaps | undefined> {
  if (!request?.stega && !request?.sourceMap) return undefined;
  const project = await ctx.db.get(environment.projectId);
  if (!project) return undefined;
  return new SourceMaps(
    { studio: studioUrl(), project: project.slug, environment: environment.apiId },
    request,
  );
}

/** An entry as the REST API writes it (lib/restApi.ts), as far as source maps read it. */
interface RestEntry {
  id: string;
  model: string;
  stage: string;
  locale: string;
  fields: Record<string, unknown>;
}

const isRestEntry = (value: unknown): value is RestEntry =>
  typeof value === "object" &&
  value !== null &&
  "id" in value &&
  typeof value.id === "string" &&
  "model" in value &&
  typeof value.model === "string" &&
  "stage" in value &&
  typeof value.stage === "string" &&
  "locale" in value &&
  typeof value.locale === "string" &&
  "fields" in value &&
  typeof value.fields === "object" &&
  value.fields !== null;

/** A REST entry (and the entries `populate` expanded into it) with its sources, in place. */
function sourceMapRestEntry(
  maps: SourceMaps,
  snapshot: SchemaSnapshot,
  json: unknown,
  jsonPath: string,
): void {
  if (!isRestEntry(json)) return;
  const entry = json;
  const walk = (
    modelApiId: string,
    data: Record<string, unknown>,
    origin: ValueOrigin,
    dataPath: string,
  ) => {
    const model = snapshot.models.find((candidate) => candidate.apiId === modelApiId);
    if (!model) return;
    for (const field of model.fields) {
      if (!(field.apiId in data)) continue;
      const value = data[field.apiId];
      const responsePath = `${dataPath}.${field.apiId}`;
      data[field.apiId] = maps.field(value, {
        field,
        origin,
        stage: entry.stage,
        locale: entry.locale,
        responsePath,
      });
      const items = field.list && Array.isArray(value) ? value : [value];
      items.forEach((item, index) => {
        const itemPath = field.list ? `${responsePath}[${index}]` : responsePath;
        if (field.type === "component" && isComponentValue(item)) {
          walk(
            item.component,
            item.data,
            {
              ...origin,
              path: fieldPath(origin, field.apiId, field.list ? index : undefined, item.id),
            },
            `${itemPath}.data`,
          );
        } else if (field.type === "reference") {
          sourceMapRestEntry(maps, snapshot, item, itemPath);
        }
      });
    }
  };
  walk(
    entry.model,
    entry.fields,
    { entry: entry.id, model: entry.model, path: "" },
    `${jsonPath}.fields`,
  );
}

/** What a REST read asks for: `?stega=1` and `?sourceMap=1`. */
export const restSourceMapRequest = (params: Record<string, string>): SourceMapRequest => ({
  stega: ON[params.stega ?? ""] === true,
  sourceMap: ON[params.sourceMap ?? ""] === true,
});

/**
 * A REST read's body (`data`: one entry or a list) with its sources: text values encoded in
 * place, any other stega removed, and with `sourceMap` asked for, the plain source map by JSON
 * path (`data[0].fields.x`).
 */
export function sourceMapRestBody(
  maps: SourceMaps,
  snapshot: SchemaSnapshot,
  body: Record<string, unknown>,
): Record<string, unknown> {
  const { data } = body;
  if (Array.isArray(data)) {
    for (const [index, entry] of data.entries()) {
      sourceMapRestEntry(maps, snapshot, entry, `data[${index}]`);
    }
  } else {
    sourceMapRestEntry(maps, snapshot, data, "data");
  }
  const cleaned = Object.fromEntries(
    Object.entries(body).map(([key, value]) => [key, maps.clean(value)]),
  );
  return maps.map ? { ...cleaned, sourceMap: maps.map } : cleaned;
}
