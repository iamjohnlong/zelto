/** The `origin` of Zelto's payloads, which tells them apart from other tools' stega. */
export declare const STEGA_ORIGIN = "zelto";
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
export declare function sourceHref(ref: SourceRef): string;
/** The source a Studio URL from {@link sourceHref} names; null for any other URL. */
export declare function parseSourceHref(href: string): SourceRef | null;
/** What the skipping rules read of a field definition. */
export interface StegaField {
    type: string;
    /** `config.stega: false` opts the field out. */
    config?: {
        stega?: boolean | undefined;
    } | undefined;
}
/** Whether a field's values are stega-encoded: plain text types, unless the field opts out. */
export declare const isStegaField: (field: StegaField) => boolean;
/**
 * `text` with `ref` encoded into it, and no other stega: whatever the text already carried is
 * removed first. Empty strings, URLs and ISO dates get no source: the invisible characters
 * would make an empty value truthy or break a link or a date.
 */
export declare function encodeSource(text: string, ref: SourceRef): string;
/** Whether `text` carries stega (anyone's). */
export declare const hasStega: (text: string) => boolean;
/** The Zelto sources encoded in `text`, in order; other tools' payloads are skipped. */
export declare function decodeSources(text: string): SourceRef[];
/**
 * `value` without stega, deeply: strings, arrays and plain objects. Use it wherever text is
 * compared, used as a key or URL, or put in `<title>`/meta tags.
 */
export declare function clean<T>(value: T): T;
/** A string split into its visible text and its encoded part ("" when it has none). */
export declare function split(value: string): {
    cleaned: string;
    encoded: string;
};
