/**
 * Content source maps as stega: a string value carries, in invisible characters appended to it,
 * where it came from. The encoding is `@vercel/stega`'s, and the payload is the one Vercel's
 * Content Link reads, `{ origin, href }`: `href` opens the field in the Zelto Studio, and every
 * other detail (project, environment, model, entry, field path, locale) is read back from it.
 * See docs/VISUAL-EDITING.md.
 */
import {
  VERCEL_STEGA_REGEX,
  vercelStegaClean,
  vercelStegaCombine,
  vercelStegaDecodeAll,
  vercelStegaSplit,
} from "@vercel/stega";

/** The `origin` of Zelto's payloads, which tells them apart from other tools' stega. */
export const STEGA_ORIGIN = "zelto";

/** Where a value on the page comes from. */
export interface SourceRef {
  /** The Studio's base URL, e.g. `https://studio.example.com`. */
  studio: string;
  /** The project's slug. */
  project: string;
  /** The environment's apiId. */
  environment: string;
  /** The entry's model apiId. */
  model: string;
  /** The entry's id. */
  entry: string;
  /** The field, as the API names errors: `title`, `seo.metaTitle`, `blocks[2].heading`. */
  path: string;
  /** The locale the value was read in (the first of the request's locales). */
  locale: string;
}

/** The payload stega carries: Vercel Content Link's `{ origin, href }`. */
export interface StegaPayload {
  origin: string;
  href: string;
}

/**
 * The Studio URL that opens the field: the entry's page in the environment and locale, with
 * the field to focus. Vercel's Content Link opens it as is.
 */
export function sourceHref(ref: SourceRef): string {
  const base = ref.studio.replace(/\/+$/, "");
  const query = new URLSearchParams({ env: ref.environment, locale: ref.locale, focus: ref.path });
  return `${base}/projects/${encodeURIComponent(ref.project)}/content/${encodeURIComponent(
    ref.model,
  )}/${encodeURIComponent(ref.entry)}?${query}`;
}

/** The source a Studio URL from {@link sourceHref} names; null for any other URL. */
export function parseSourceHref(href: string): SourceRef | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  const match = /^(.*)\/projects\/([^/]+)\/content\/([^/]+)\/([^/]+)\/?$/.exec(url.pathname);
  const environment = url.searchParams.get("env");
  const locale = url.searchParams.get("locale");
  const path = url.searchParams.get("focus");
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (!match || !environment || !locale || !path) return null;
  const [, prefix = "", ...segments] = match;
  try {
    const [project = "", model = "", entry = ""] = segments.map(decodeURIComponent);
    return { studio: `${url.origin}${prefix}`, project, environment, model, entry, path, locale };
  } catch {
    return null;
  }
}

/** Field types whose text is encoded. Every other type (slug, url, email, color, json, enum, ids,
 * numbers, dates, rich text, …) is left alone: its value is code, not copy. */
const ENCODED_TYPES: Record<string, true> = { string: true, text: true, markdown: true };

/** What the skipping rules read of a field definition. */
export interface StegaField {
  type: string;
  /** `config.stega: false` opts the field out. */
  config?: { stega?: boolean | undefined } | undefined;
}

/** Whether a field's values are stega-encoded: plain text types, unless the field opts out. */
export const isStegaField = (field: StegaField): boolean =>
  ENCODED_TYPES[field.type] === true && field.config?.stega !== false;

/**
 * `text` with `ref` encoded into it, and no other stega: whatever the text already carried is
 * removed first. Empty strings, URLs and ISO dates get no source: the invisible characters
 * would make an empty value truthy or break a link or a date.
 */
export function encodeSource(text: string, ref: SourceRef): string {
  const visible = clean(text);
  if (visible === "") return visible;
  const payload: StegaPayload = { origin: STEGA_ORIGIN, href: sourceHref(ref) };
  return vercelStegaCombine(visible, payload, "auto");
}

/** Whether `text` carries stega (anyone's). */
export const hasStega = (text: string): boolean => {
  VERCEL_STEGA_REGEX.lastIndex = 0;
  return VERCEL_STEGA_REGEX.test(text);
};

/** The payloads in one run of invisible characters; none when it isn't stega at all. */
function decodeRun(run: string): unknown[] {
  try {
    return vercelStegaDecodeAll<unknown>(run) ?? [];
  } catch {
    return [];
  }
}

/** The Zelto sources encoded in `text`, in order; other tools' payloads are skipped. */
export function decodeSources(text: string): SourceRef[] {
  return (text.match(VERCEL_STEGA_REGEX) ?? []).flatMap(decodeRun).flatMap((payload) => {
    if (typeof payload !== "object" || payload === null) return [];
    if (!("origin" in payload) || payload.origin !== STEGA_ORIGIN) return [];
    const ref =
      "href" in payload && typeof payload.href === "string" && parseSourceHref(payload.href);
    return ref ? [ref] : [];
  });
}

/**
 * `value` without stega, deeply: strings, arrays and plain objects. Use it wherever text is
 * compared, used as a key or URL, or put in `<title>`/meta tags.
 */
export function clean<T>(value: T): T {
  return vercelStegaClean(value);
}

/** A string split into its visible text and its encoded part ("" when it has none). */
export function split(value: string): { cleaned: string; encoded: string } {
  return vercelStegaSplit(value);
}
