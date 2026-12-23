/** What server and client components share: locales, formatting, and preview marks. */

export const LOCALES = ["en", "de"] as const;
export type Locale = (typeof LOCALES)[number];

/** The route's `[locale]` segment as a locale, or null for anything else (`/favicon.ico`). */
export const localeOf = (segment: string): Locale | null =>
  LOCALES.find((locale) => locale === segment) ?? null;

/** The cookie holding a visit's preview token (httpOnly; set by `/api/draft`). */
export const PREVIEW_COOKIE = "zelto-preview";

/** A path on this site, so a preview link can't redirect anywhere else. */
export const localPath = (to: string | null) => {
  const base = "http://local.invalid";
  if (!to?.startsWith("/") || !URL.canParse(to, base)) return "/";
  const url = new URL(to, base);
  if (url.origin !== base) return "/";
  return url.pathname.replace(/^\/+/, "/") + url.search + url.hash;
};

/** Dates (`YYYY-MM-DD`) are calendar days, so they're formatted in UTC to keep the same day. */
export const formatDate = (value: string, locale: Locale) =>
  new Date(value).toLocaleDateString(locale, {
    year: "numeric",
    month: "long",
    day: "numeric",
    ...(value.length === 10 ? { timeZone: "UTC" } : {}),
  });

/** Where a part of the page comes from; see docs/VISUAL-EDITING.md. */
export interface SourceMark {
  /** The entry, on the element holding its fields (or any ancestor of them). */
  entry?: string;
  /** The entry's model apiId, beside `entry`. */
  model?: string;
  /** A field that isn't text (an image, a URL list): its path, e.g. `coverImage`. */
  field?: string;
  /** A block of a block list: `blocks[2]`. */
  block?: string;
  /** The block's component apiId (its `__typename`), for the preview's block controls. */
  blockType?: string;
}

/**
 * `data-zelto-*` attributes for click-to-edit, in preview mode only: text carries its source
 * in stega, and these mark what stega can't (images, blocks). The published site has neither.
 */
export function sourceAttributes(preview: boolean, mark: SourceMark): Record<string, string> {
  if (!preview) return {};
  const attributes: Record<string, string> = {};
  if (mark.entry) attributes["data-zelto-entry"] = mark.entry;
  if (mark.model) attributes["data-zelto-model"] = mark.model;
  if (mark.field) attributes["data-zelto-field"] = mark.field;
  if (mark.block) attributes["data-zelto-block"] = mark.block;
  if (mark.blockType) attributes["data-zelto-block-type"] = mark.blockType;
  return attributes;
}
