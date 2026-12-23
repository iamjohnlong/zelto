/**
 * App manifests (docs/APPS.md): what an app is, where it shows up in the Studio, what it may do
 * and what it asks for on install. The Studio fetches a manifest from its URL, checks it with
 * `parseManifest`, and stores it with the installation. Shared by the backend, the Studio and
 * app authors, so it has no dependencies.
 */
/** What an app may do, asked for in its manifest and granted on install. */
export declare const APP_SCOPES: readonly ["content:read", "content:create", "content:update", "content:delete", "content:publish", "assets:read", "schema:read"];
export type AppScope = (typeof APP_SCOPES)[number];
/**
 * Each scope in the words the consent screen shows, and the project permission it needs: an app
 * only gets a scope when the person holds that permission (installing, or using the app).
 * Reading assets and the schema come with reading content. The Studio shows these in the reader's
 * language.
 */
export declare const APP_SCOPE_INFO: Record<AppScope, {
    label: string;
    description: string;
    permission: string;
}>;
/** Where an app can show up in the Studio. */
export declare const APP_LOCATION_TYPES: readonly ["field", "fieldCell", "sidebar", "page", "dashboard", "entryAction", "bulkAction"];
export type AppLocationType = (typeof APP_LOCATION_TYPES)[number];
export declare const APP_LOCATION_INFO: Record<AppLocationType, {
    label: string;
    description: string;
}>;
/** One place an app shows up: the page loaded there (relative to the app's base URL). */
export interface AppLocation {
    type: AppLocationType;
    /** Resolved against the base URL; it must stay on the base URL's origin. */
    path: string;
    /** The panel, page, card or menu item's name; required except for field and fieldCell. */
    title?: string;
    /** field: the field types it can edit (`int`, `string`, `json`…). */
    fieldTypes?: string[];
    /** field: whether it edits list fields too. */
    lists?: boolean;
    /** The frame's starting height in pixels; the app resizes it as it renders. */
    height?: number;
    /** entryAction, bulkAction, sidebar: only for these models (apiIds); all when absent. */
    models?: string[];
}
export declare const APP_CONFIG_TYPES: readonly ["string", "text", "number", "boolean", "select"];
export type AppConfigType = (typeof APP_CONFIG_TYPES)[number];
/** A setting asked for on install; apps read the values from their context. Not for secrets. */
export interface AppConfigField {
    key: string;
    label: string;
    type: AppConfigType;
    description?: string;
    required?: boolean;
    /** select: the choices. */
    options?: {
        value: string;
        label: string;
    }[];
    default?: string | number | boolean;
}
export type AppConfigValue = string | number | boolean;
export type AppConfig = Record<string, AppConfigValue>;
export interface AppManifest {
    /** A stable id: lowercase letters, digits and dashes. */
    id: string;
    name: string;
    description?: string;
    /** An image URL, resolved against the manifest's URL. */
    icon?: string;
    /** Where its pages are; the manifest's directory when absent. */
    baseUrl: string;
    version?: string;
    permissions: AppScope[];
    locations: AppLocation[];
    config?: AppConfigField[];
}
export type ParseResult<T> = {
    ok: true;
    value: T;
} | {
    ok: false;
    errors: string[];
};
/**
 * The URL a location loads: `path` resolved against the app's base URL. Null when it leaves the
 * base URL's origin (`//evil.example`, `https://…`), so an app only ever loads its own pages.
 */
export declare function locationUrl(baseUrl: string, path: string): string | null;
/**
 * Checks `data` (a manifest's JSON, fetched from `manifestUrl`) and returns the manifest with its
 * base URL made absolute, or every problem found.
 */
export declare function parseManifest(data: unknown, manifestUrl: string): ParseResult<AppManifest>;
/**
 * Checks config values against the manifest's settings: unknown keys and wrong types are refused,
 * required settings must be set, and defaults fill the rest.
 */
export declare function parseConfig(fields: readonly AppConfigField[], values: Record<string, unknown>): ParseResult<AppConfig>;
/** The location of `type` an app has, if any. */
export declare const findLocation: (manifest: Pick<AppManifest, "locations">, type: AppLocationType) => AppLocation | undefined;
