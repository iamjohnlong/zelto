import { isMember, isRecord, isText } from "./guards";

/**
 * App manifests (docs/APPS.md): what an app is, where it shows up in the Studio, what it may do
 * and what it asks for on install. The Studio fetches a manifest from its URL, checks it with
 * `parseManifest`, and stores it with the installation. Shared by the backend, the Studio and
 * app authors, so it has no dependencies.
 */

/** What an app may do, asked for in its manifest and granted on install. */
export const APP_SCOPES = [
  "content:read",
  "content:create",
  "content:update",
  "content:delete",
  "content:publish",
  "assets:read",
  "schema:read",
] as const;
export type AppScope = (typeof APP_SCOPES)[number];

/**
 * Each scope in the words the consent screen shows, and the project permission it needs: an app
 * only gets a scope when the person holds that permission (installing, or using the app).
 * Reading assets and the schema come with reading content. The Studio shows these in the reader's
 * language.
 */
export const APP_SCOPE_INFO: Record<
  AppScope,
  { label: string; description: string; permission: string }
> = {
  "content:read": {
    label: "Read content",
    description: "Entries in every stage, through the Content API.",
    permission: "content:read",
  },
  "content:create": {
    label: "Create entries",
    description: "New drafts, through the Content API.",
    permission: "content:create",
  },
  "content:update": {
    label: "Change drafts",
    description: "Edit the open entry's fields, and drafts through the Content API.",
    permission: "content:update",
  },
  "content:delete": {
    label: "Delete entries",
    description: "Move entries to the trash, through the Content API.",
    permission: "content:delete",
  },
  "content:publish": {
    label: "Publish",
    description: "Publish and unpublish entries, through the Content API.",
    permission: "content:publish",
  },
  "assets:read": {
    label: "Choose assets",
    description:
      "Pick assets in the Studio's asset picker. Reading them through the API takes content:read.",
    permission: "content:read",
  },
  "schema:read": {
    label: "Read the schema",
    description: "Models, fields and enumerations.",
    permission: "content:read",
  },
};

/** Where an app can show up in the Studio. */
export const APP_LOCATION_TYPES = [
  "field",
  "fieldCell",
  "sidebar",
  "page",
  "dashboard",
  "entryAction",
  "bulkAction",
] as const;
export type AppLocationType = (typeof APP_LOCATION_TYPES)[number];

export const APP_LOCATION_INFO: Record<AppLocationType, { label: string; description: string }> = {
  field: { label: "Field", description: "Replaces the editor of fields it's assigned to." },
  fieldCell: {
    label: "Table cell",
    description: "Shows the value of fields it's assigned to in content lists.",
  },
  sidebar: { label: "Entry sidebar", description: "A panel beside the entry editor." },
  page: { label: "Page", description: "A page of its own, under Apps in the navigation." },
  dashboard: { label: "Dashboard widget", description: "A card on the project's home." },
  entryAction: { label: "Entry action", description: "An item in the entry's ⋯ menu." },
  bulkAction: { label: "Bulk action", description: "An action on entries selected in a list." },
};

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

export const APP_CONFIG_TYPES = ["string", "text", "number", "boolean", "select"] as const;
export type AppConfigType = (typeof APP_CONFIG_TYPES)[number];

/** A setting asked for on install; apps read the values from their context. Not for secrets. */
export interface AppConfigField {
  key: string;
  label: string;
  type: AppConfigType;
  description?: string;
  required?: boolean;
  /** select: the choices. */
  options?: { value: string; label: string }[];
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

export type ParseResult<T> = { ok: true; value: T } | { ok: false; errors: string[] };

const APP_ID_PATTERN = /^[a-z][a-z0-9-]{1,63}$/;
const CONFIG_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const API_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const FIELD_TYPE_PATTERN = /^[a-z][A-Za-z]{1,31}$/;
const MAX_LOCATIONS = APP_LOCATION_TYPES.length;
const MAX_CONFIG_FIELDS = 20;
const MAX_CONFIG_TEXT = 2000;

/** `text` as an absolute http(s) URL, resolved against `base`; null when it isn't one. */
function httpUrl(text: unknown, base?: string): URL | null {
  if (typeof text !== "string" || text.length > 2000) return null;
  try {
    const url = new URL(text, base);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

/**
 * The URL a location loads: `path` resolved against the app's base URL. Null when it leaves the
 * base URL's origin (`//evil.example`, `https://…`), so an app only ever loads its own pages.
 */
export function locationUrl(baseUrl: string, path: string): string | null {
  const base = httpUrl(baseUrl);
  const url = base ? httpUrl(path, base.toString()) : null;
  return url && base && url.origin === base.origin ? url.toString() : null;
}

function parseLocation(value: unknown, at: string, baseUrl: string, errors: string[]) {
  if (!isRecord(value)) {
    errors.push(`${at} must be an object`);
    return null;
  }
  const type = value.type;
  if (!isMember(APP_LOCATION_TYPES, type)) {
    errors.push(`${at}.type must be one of ${APP_LOCATION_TYPES.join(", ")}`);
    return null;
  }
  const location: AppLocation = { type, path: "" };
  if (!isText(value.path, 500) || !locationUrl(baseUrl, value.path)) {
    errors.push(`${at}.path must be a path on the app's origin`);
  } else location.path = value.path;
  if (value.title !== undefined || (type !== "field" && type !== "fieldCell")) {
    if (!isText(value.title, 60)) errors.push(`${at}.title must be text of up to 60 characters`);
    else location.title = value.title.trim();
  }
  if (type === "field") {
    const types = value.fieldTypes;
    if (
      !Array.isArray(types) ||
      types.length === 0 ||
      types.length > 32 ||
      !types.every((item) => typeof item === "string" && FIELD_TYPE_PATTERN.test(item))
    ) {
      errors.push(`${at}.fieldTypes must list the field types it edits`);
    } else location.fieldTypes = [...new Set(types.map(String))];
    if (value.lists !== undefined) {
      if (typeof value.lists !== "boolean") errors.push(`${at}.lists must be true or false`);
      else location.lists = value.lists;
    }
  }
  if (value.height !== undefined) {
    const height = value.height;
    if (typeof height !== "number" || !Number.isInteger(height) || height < 24 || height > 2000) {
      errors.push(`${at}.height must be a whole number of pixels from 24 to 2000`);
    } else location.height = height;
  }
  if (value.models !== undefined) {
    const models = value.models;
    if (
      !Array.isArray(models) ||
      models.length > 100 ||
      !models.every((item) => typeof item === "string" && API_ID_PATTERN.test(item))
    ) {
      errors.push(`${at}.models must list model apiIds`);
    } else location.models = models.map(String);
  }
  return location;
}

function parseConfigField(value: unknown, at: string, errors: string[]): AppConfigField | null {
  if (!isRecord(value)) {
    errors.push(`${at} must be an object`);
    return null;
  }
  const { key, label, type } = value;
  if (typeof key !== "string" || !CONFIG_KEY_PATTERN.test(key)) {
    errors.push(`${at}.key must be letters, digits and _ (up to 40)`);
    return null;
  }
  if (!isText(label, 80)) errors.push(`${at}.label must be text of up to 80 characters`);
  if (!isMember(APP_CONFIG_TYPES, type)) {
    errors.push(`${at}.type must be one of ${APP_CONFIG_TYPES.join(", ")}`);
    return null;
  }
  const field: AppConfigField = {
    key,
    label: typeof label === "string" ? label.trim() : key,
    type,
  };
  if (value.description !== undefined) {
    if (!isText(value.description, 300)) errors.push(`${at}.description is too long`);
    else field.description = value.description;
  }
  if (value.required !== undefined) {
    if (typeof value.required !== "boolean") errors.push(`${at}.required must be true or false`);
    else field.required = value.required;
  }
  if (type === "select") {
    const options = value.options;
    if (
      !Array.isArray(options) ||
      options.length === 0 ||
      options.length > 50 ||
      !options.every(
        (option) => isRecord(option) && isText(option.value, 100) && isText(option.label, 100),
      )
    ) {
      errors.push(`${at}.options must list { value, label } choices`);
    } else {
      field.options = options.map((option) => ({
        value: String(option.value),
        label: String(option.label),
      }));
    }
  }
  if (value.default !== undefined) {
    const checked = checkConfigValue(field, value.default);
    if (checked.ok) field.default = checked.value;
    else errors.push(`${at}.default: ${checked.errors[0]}`);
  }
  return field;
}

/** One config value, checked against its field. */
function checkConfigValue(field: AppConfigField, value: unknown): ParseResult<AppConfigValue> {
  switch (field.type) {
    case "string":
    case "text":
      return typeof value === "string" && value.length <= MAX_CONFIG_TEXT
        ? { ok: true, value }
        : { ok: false, errors: [`must be text of up to ${MAX_CONFIG_TEXT} characters`] };
    case "number":
      return typeof value === "number" && Number.isFinite(value)
        ? { ok: true, value }
        : { ok: false, errors: ["must be a number"] };
    case "boolean":
      return typeof value === "boolean"
        ? { ok: true, value }
        : { ok: false, errors: ["must be true or false"] };
    case "select":
      return typeof value === "string" && (field.options ?? []).some((o) => o.value === value)
        ? { ok: true, value }
        : { ok: false, errors: ["must be one of the choices"] };
  }
}

/**
 * Checks `data` (a manifest's JSON, fetched from `manifestUrl`) and returns the manifest with its
 * base URL made absolute, or every problem found.
 */
export function parseManifest(data: unknown, manifestUrl: string): ParseResult<AppManifest> {
  const errors: string[] = [];
  if (!isRecord(data)) return { ok: false, errors: ["The manifest must be a JSON object"] };
  const source = httpUrl(manifestUrl);
  if (!source) return { ok: false, errors: ["The manifest URL must be an http(s) URL"] };
  if (typeof data.id !== "string" || !APP_ID_PATTERN.test(data.id)) {
    errors.push("id must be lowercase letters, digits and dashes (2 to 64)");
  }
  if (!isText(data.name, 60)) errors.push("name must be text of up to 60 characters");
  if (data.description !== undefined && !isText(data.description, 500)) {
    errors.push("description must be text of up to 500 characters");
  }
  if (data.version !== undefined && !isText(data.version, 40)) {
    errors.push("version must be text of up to 40 characters");
  }
  const base = httpUrl(data.baseUrl ?? "./", source.toString());
  if (!base) errors.push("baseUrl must be an http(s) URL");
  const baseUrl = base?.toString() ?? "";
  const icon = data.icon === undefined ? undefined : httpUrl(data.icon, source.toString());
  if (data.icon !== undefined && !icon) errors.push("icon must be an image URL");

  const permissions = data.permissions ?? [];
  if (!Array.isArray(permissions) || !permissions.every((p) => isMember(APP_SCOPES, p))) {
    errors.push(`permissions must list scopes from ${APP_SCOPES.join(", ")}`);
  }
  const locations: AppLocation[] = [];
  if (!Array.isArray(data.locations) || data.locations.length === 0) {
    errors.push("locations must list where the app shows up");
  } else if (data.locations.length > MAX_LOCATIONS) {
    errors.push(`An app has at most ${MAX_LOCATIONS} locations`);
  } else if (base) {
    data.locations.forEach((value, index) => {
      const location = parseLocation(value, `locations[${index}]`, baseUrl, errors);
      if (!location) return;
      if (locations.some((other) => other.type === location.type)) {
        errors.push(`locations[${index}]: an app has one ${location.type} location`);
      }
      locations.push(location);
    });
    if (
      locations.some((l) => l.type === "fieldCell") &&
      !locations.some((l) => l.type === "field")
    ) {
      errors.push("A fieldCell location needs a field location: it shows the fields assigned");
    }
  }
  const config: AppConfigField[] = [];
  if (data.config !== undefined) {
    if (!Array.isArray(data.config) || data.config.length > MAX_CONFIG_FIELDS) {
      errors.push(`config must list at most ${MAX_CONFIG_FIELDS} settings`);
    } else {
      data.config.forEach((value, index) => {
        const field = parseConfigField(value, `config[${index}]`, errors);
        if (!field) return;
        if (config.some((other) => other.key === field.key)) {
          errors.push(`config[${index}]: the key "${field.key}" is used twice`);
        }
        config.push(field);
      });
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      id: String(data.id),
      name: String(data.name).trim(),
      ...(typeof data.description === "string" ? { description: data.description.trim() } : {}),
      ...(icon ? { icon: icon.toString() } : {}),
      baseUrl,
      ...(typeof data.version === "string" ? { version: data.version.trim() } : {}),
      permissions: [...new Set(permissions as AppScope[])],
      locations,
      ...(config.length > 0 ? { config } : {}),
    },
  };
}

/**
 * Checks config values against the manifest's settings: unknown keys and wrong types are refused,
 * required settings must be set, and defaults fill the rest.
 */
export function parseConfig(
  fields: readonly AppConfigField[],
  values: Record<string, unknown>,
): ParseResult<AppConfig> {
  const errors: string[] = [];
  const config: AppConfig = {};
  for (const key of Object.keys(values)) {
    if (!fields.some((field) => field.key === key)) errors.push(`"${key}" isn't a setting`);
  }
  for (const field of fields) {
    const value = values[field.key];
    const empty = value === undefined || value === null || value === "";
    if (empty) {
      if (field.default !== undefined) config[field.key] = field.default;
      else if (field.required) errors.push(`${field.label} is required`);
      continue;
    }
    const checked = checkConfigValue(field, value);
    if (checked.ok) config[field.key] = checked.value;
    else errors.push(`${field.label} ${checked.errors[0]}`);
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: config };
}

/** The location of `type` an app has, if any. */
export const findLocation = (
  manifest: Pick<AppManifest, "locations">,
  type: AppLocationType,
): AppLocation | undefined => manifest.locations.find((location) => location.type === type);
