/**
 * The postMessage protocol between the Studio (the host) and an app in its sandboxed iframe
 * (docs/APPS.md, "Protocol"). Every message is an envelope `{ source, version, … }`; both sides
 * drop anything that doesn't parse here.
 *
 * - The app sends `ready` (with a nonce); the host answers `init` with the app's context.
 * - The app sends `request`s (an id, a method, its params); the host answers each with one
 *   `response`, carrying a result or an error.
 * - The host pushes `event`s: the field's value changed, the locale or theme switched…
 *
 * Values are JSON: no functions, dates, or other non-JSON objects cross the boundary.
 */
import { isMember, isRecord, isText, matches } from "./guards";
import { APP_LOCATION_TYPES, APP_SCOPES, type AppLocationType, type AppScope } from "./manifest";

export const PROTOCOL_VERSION = 1;
export const APP_SOURCE = "zelto-app";
export const HOST_SOURCE = "zelto-host";

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const API_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const LOCALE_PATTERN = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
const MAX_DEPTH = 32;
const MAX_STRING = 1_000_000;
const MAX_ITEMS = 10_000;

/** Whether `value` is plain JSON, within size limits that keep a frame from flooding the host. */
export function isJsonValue(value: unknown, depth = 0): value is JsonValue {
  if (value === null || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "string") return value.length <= MAX_STRING;
  if (depth >= MAX_DEPTH) return false;
  if (Array.isArray(value)) {
    return value.length <= MAX_ITEMS && value.every((item) => isJsonValue(item, depth + 1));
  }
  if (!isRecord(value) || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const entries = Object.entries(value);
  return entries.length <= MAX_ITEMS && entries.every(([, item]) => isJsonValue(item, depth + 1));
}

export const isJsonObject = (value: unknown): value is JsonObject =>
  isRecord(value) && isJsonValue(value);

export type Theme = "light" | "dark";
export const isTheme = (value: unknown): value is Theme => value === "light" || value === "dark";

/** The field a field location edits (or a table cell shows). */
export interface FieldContext {
  apiId: string;
  displayName: string;
  type: string;
  list: boolean;
  required: boolean;
  localized: boolean;
  value: JsonValue;
  errors: string[];
  disabled: boolean;
}

/** What the app knows when it starts; sent with `init`. */
export interface AppContext {
  /** Ties requests to this frame's session; a reloaded frame gets a new one. */
  session: string;
  app: { id: string; name: string; installationId: string; config: JsonObject };
  location: { type: AppLocationType; path: string };
  project: { slug: string; name: string };
  environment: { apiId: string };
  locale: string;
  theme: Theme;
  /** What the app may do here: its scopes that the signed-in person also has. */
  scopes: AppScope[];
  /** field and fieldCell. */
  field?: FieldContext;
  /**
   * The entry open in the editor (field, sidebar, entryAction), or a cell's row. `data` is
   * empty without the `content:read` scope.
   */
  entry?: { id: string | null; modelApiId: string; data: JsonObject };
  /** bulkAction: the selected entries. */
  selection?: { modelApiId: string; entryIds: string[] };
  /** A dialog's params, as passed to `dialog.open`. */
  dialog?: { params: JsonValue };
}

export type NavigateTarget =
  | { to: "entry"; modelApiId: string; entryId: string }
  | { to: "model"; modelApiId: string }
  | { to: "page" };

export type ToastTone = "info" | "success" | "error";
export type DialogSize = "small" | "medium" | "large";

/** Each request method: its params and its result. */
export interface Methods {
  /** Sets the frame's height (field, sidebar, dashboard and dialog frames). */
  "frame.resize": { params: { height: number }; result: null };
  /** field: sets the value, as the field's own editor would. */
  "field.setValue": { params: { value: JsonValue }; result: null };
  /** The open entry's data (API values by field apiId), as it is in the editor. */
  "entry.getData": { params: Record<string, never>; result: { data: JsonObject } };
  /** Sets one field of the open entry; the editor saves the draft as if typed. */
  "entry.setField": { params: { field: string; value: JsonValue }; result: null };
  /** Opens a page of the app in a dialog; resolves with what it closes with. */
  "dialog.open": {
    params: { path: string; title?: string; size?: DialogSize; params?: JsonValue };
    result: { result: JsonValue };
  };
  /** In a dialog: closes it, handing `result` to the opener. */
  "dialog.close": { params: { result?: JsonValue }; result: null };
  "toast.show": {
    params: { message: string; description?: string; tone?: ToastTone };
    result: null;
  };
  /** Opens the entry picker; resolves with the chosen ids, empty when cancelled. */
  "picker.entry": {
    params: { models?: string[]; multiple?: boolean };
    result: { entryIds: string[] };
  };
  /** Opens the asset picker; resolves with the chosen ids, empty when cancelled. */
  "picker.asset": {
    params: { multiple?: boolean; mimeTypes?: string[] };
    result: { assetIds: string[] };
  };
  navigate: { params: NavigateTarget; result: null };
  /** A short-lived Content API token for the app in this environment. */
  "api.session": {
    params: Record<string, never>;
    result: { url: string; token: string; expiresAt: number };
  };
}
export type Method = keyof Methods;
export type MethodParams<M extends Method> = Methods[M]["params"];
export type MethodResult<M extends Method> = Methods[M]["result"];

/** Events the host pushes, and their payloads. */
export interface Events {
  "field.value": { value: JsonValue };
  "field.errors": { errors: string[] };
  "field.disabled": { disabled: boolean };
  "entry.data": { data: JsonObject };
  locale: { locale: string };
  theme: { theme: Theme };
}
export type EventName = keyof Events;

/** The scope the open entry's data needs, in the context, in `entry.data` events and on request. */
export const ENTRY_DATA_SCOPE: AppScope = "content:read";

/** The scope a method needs; methods not listed need none. */
export const METHOD_SCOPES: Partial<Record<Method, AppScope>> = {
  "field.setValue": "content:update",
  "entry.getData": ENTRY_DATA_SCOPE,
  "entry.setField": "content:update",
  "picker.entry": "content:read",
  "picker.asset": "assets:read",
};

export interface AppError {
  /** INVALID_REQUEST, UNSUPPORTED, FORBIDDEN, NOT_FOUND, FAILED, TIMEOUT, or the host's own. */
  code: string;
  message: string;
}

export type AppMessage =
  | { type: "ready"; nonce: string }
  | { type: "request"; session: string; id: string; method: Method; params: unknown };

export type HostMessage =
  | { type: "init"; nonce: string; context: AppContext }
  | { type: "response"; session: string; id: string; ok: true; result: JsonValue }
  | { type: "response"; session: string; id: string; ok: false; error: AppError }
  | { type: "event"; session: string; event: EventName; payload: unknown };

type Parser<T> = (value: unknown) => T | null;

const optional = <T>(value: unknown, parse: (value: unknown) => T | null): T | undefined | null =>
  value === undefined ? undefined : parse(value);

const stringList = (value: unknown, pattern: RegExp, max: number): string[] | null =>
  Array.isArray(value) && value.length <= max && value.every((item) => matches(item, pattern))
    ? value.map(String)
    : null;

const booleanOf = (value: unknown) => (typeof value === "boolean" ? value : null);

/** A path inside the app: relative, never another origin. */
const isAppPath = (value: unknown): value is string =>
  isText(value, 500) && !/^[a-z][a-z0-9+.-]*:/i.test(value) && !value.startsWith("//");

const empty: Parser<Record<string, never>> = (value) =>
  value === undefined || (isRecord(value) && Object.keys(value).length === 0) ? {} : null;

/** Params parsers by method: the host checks every request with these. */
const PARAMS: { [M in Method]: Parser<MethodParams<M>> } = {
  "frame.resize": (value) => {
    if (!isRecord(value)) return null;
    const { height } = value;
    return typeof height === "number" && Number.isFinite(height) && height >= 0 && height <= 10_000
      ? { height: Math.round(height) }
      : null;
  },
  "field.setValue": (value) =>
    isRecord(value) && "value" in value && isJsonValue(value.value) ? { value: value.value } : null,
  "entry.getData": empty,
  "entry.setField": (value) =>
    isRecord(value) && matches(value.field, API_ID_PATTERN) && isJsonValue(value.value)
      ? { field: value.field, value: value.value }
      : null,
  "dialog.open": (value) => {
    if (!isRecord(value) || !isAppPath(value.path)) return null;
    const title = optional(value.title, (v) => (isText(v, 80) ? v : null));
    const size = optional(value.size, (v) =>
      v === "small" || v === "medium" || v === "large" ? v : null,
    );
    const params = optional(value.params, (v) => (isJsonValue(v) ? v : null));
    if (title === null || size === null || params === null) return null;
    return {
      path: value.path,
      ...(title === undefined ? {} : { title }),
      ...(size === undefined ? {} : { size }),
      ...(params === undefined ? {} : { params }),
    };
  },
  "dialog.close": (value) => {
    if (value === undefined) return {};
    if (!isRecord(value)) return null;
    const result = optional(value.result, (v) => (isJsonValue(v) ? v : null));
    if (result === null) return null;
    return result === undefined ? {} : { result };
  },
  "toast.show": (value) => {
    if (!isRecord(value) || !isText(value.message, 300)) return null;
    const description = optional(value.description, (v) => (isText(v, 1000) ? v : null));
    const tone = optional(value.tone, (v) =>
      v === "info" || v === "success" || v === "error" ? v : null,
    );
    if (description === null || tone === null) return null;
    return {
      message: value.message,
      ...(description === undefined ? {} : { description }),
      ...(tone === undefined ? {} : { tone }),
    };
  },
  "picker.entry": (value) => {
    if (value === undefined) return {};
    if (!isRecord(value)) return null;
    const models = optional(value.models, (v) => stringList(v, API_ID_PATTERN, 100));
    const multiple = optional(value.multiple, booleanOf);
    if (models === null || multiple === null) return null;
    return {
      ...(models === undefined ? {} : { models }),
      ...(multiple === undefined ? {} : { multiple }),
    };
  },
  "picker.asset": (value) => {
    if (value === undefined) return {};
    if (!isRecord(value)) return null;
    const multiple = optional(value.multiple, booleanOf);
    const mimeTypes = optional(value.mimeTypes, (v) =>
      stringList(v, /^[a-z]+\/(?:\*|[A-Za-z0-9.+-]+)$/, 20),
    );
    if (multiple === null || mimeTypes === null) return null;
    return {
      ...(multiple === undefined ? {} : { multiple }),
      ...(mimeTypes === undefined ? {} : { mimeTypes }),
    };
  },
  navigate: (value) => {
    if (!isRecord(value)) return null;
    if (value.to === "page") return { to: "page" };
    if (!matches(value.modelApiId, API_ID_PATTERN)) return null;
    if (value.to === "model") return { to: "model", modelApiId: value.modelApiId };
    if (value.to === "entry" && matches(value.entryId, ID_PATTERN)) {
      return { to: "entry", modelApiId: value.modelApiId, entryId: value.entryId };
    }
    return null;
  },
  "api.session": empty,
};

/** A request's params checked for its method, or null when they don't fit. */
export function parseParams<M extends Method>(method: M, params: unknown): MethodParams<M> | null {
  return PARAMS[method](params);
}

const isMethod = (value: unknown): value is Method =>
  typeof value === "string" && Object.hasOwn(PARAMS, value);

const isSession = (value: unknown): value is string =>
  typeof value === "string" && value.length >= 16 && value.length <= 64;

const EVENT_PAYLOADS: { [E in EventName]: Parser<Events[E]> } = {
  "field.value": (value) =>
    isRecord(value) && "value" in value && isJsonValue(value.value) ? { value: value.value } : null,
  "field.errors": (value) =>
    isRecord(value) && Array.isArray(value.errors) && value.errors.every((e) => isText(e, 1000))
      ? { errors: value.errors.map(String) }
      : null,
  "field.disabled": (value) =>
    isRecord(value) && typeof value.disabled === "boolean" ? { disabled: value.disabled } : null,
  "entry.data": (value) =>
    isRecord(value) && isJsonObject(value.data) ? { data: value.data } : null,
  locale: (value) =>
    isRecord(value) && matches(value.locale, LOCALE_PATTERN) ? { locale: value.locale } : null,
  theme: (value) => (isRecord(value) && isTheme(value.theme) ? { theme: value.theme } : null),
};

/** An event's payload checked for its name, or null when it doesn't fit. */
export function parseEvent<E extends EventName>(event: E, payload: unknown): Events[E] | null {
  return EVENT_PAYLOADS[event](payload);
}

const isEventName = (value: unknown): value is EventName =>
  typeof value === "string" && Object.hasOwn(EVENT_PAYLOADS, value);

function parseField(value: unknown): FieldContext | null {
  if (!isRecord(value)) return null;
  const { apiId, displayName, type, list, required, localized, errors, disabled } = value;
  if (
    !matches(apiId, API_ID_PATTERN) ||
    !isText(displayName, 200) ||
    !matches(type, /^[a-z][A-Za-z]{1,31}$/) ||
    typeof list !== "boolean" ||
    typeof required !== "boolean" ||
    typeof localized !== "boolean" ||
    typeof disabled !== "boolean" ||
    !isJsonValue(value.value) ||
    !Array.isArray(errors) ||
    !errors.every((error) => isText(error, 1000))
  ) {
    return null;
  }
  return {
    apiId,
    displayName,
    type,
    list,
    required,
    localized,
    value: value.value,
    errors: errors.map(String),
    disabled,
  };
}

/** The context in an `init` message, or null when it isn't a valid one. */
export function parseContext(value: unknown): AppContext | null {
  if (!isRecord(value)) return null;
  const { session, app, location, project, environment, locale, theme, scopes } = value;
  if (
    !isSession(session) ||
    !isRecord(app) ||
    !isText(app.id, 64) ||
    !isText(app.name, 60) ||
    !matches(app.installationId, ID_PATTERN) ||
    !isJsonObject(app.config) ||
    !isRecord(location) ||
    !isMember(APP_LOCATION_TYPES, location.type) ||
    typeof location.path !== "string" ||
    !isRecord(project) ||
    !isText(project.slug, 64) ||
    typeof project.name !== "string" ||
    !isRecord(environment) ||
    !matches(environment.apiId, API_ID_PATTERN) ||
    !matches(locale, LOCALE_PATTERN) ||
    !isTheme(theme) ||
    !Array.isArray(scopes) ||
    !scopes.every((scope) => isMember(APP_SCOPES, scope))
  ) {
    return null;
  }
  const context: AppContext = {
    session,
    app: { id: app.id, name: app.name, installationId: app.installationId, config: app.config },
    location: { type: location.type, path: location.path },
    project: { slug: project.slug, name: project.name },
    environment: { apiId: environment.apiId },
    locale,
    theme,
    scopes: [...scopes],
  };
  if (value.field !== undefined) {
    const field = parseField(value.field);
    if (!field) return null;
    context.field = field;
  }
  if (value.entry !== undefined) {
    const entry = value.entry;
    if (
      !isRecord(entry) ||
      !(entry.id === null || matches(entry.id, ID_PATTERN)) ||
      !matches(entry.modelApiId, API_ID_PATTERN) ||
      !isJsonObject(entry.data)
    ) {
      return null;
    }
    context.entry = {
      id: entry.id,
      modelApiId: entry.modelApiId,
      data: entry.data,
    };
  }
  if (value.selection !== undefined) {
    const selection = value.selection;
    const entryIds = isRecord(selection) ? stringList(selection.entryIds, ID_PATTERN, 1000) : null;
    if (!isRecord(selection) || !matches(selection.modelApiId, API_ID_PATTERN) || !entryIds) {
      return null;
    }
    context.selection = { modelApiId: selection.modelApiId, entryIds };
  }
  if (value.dialog !== undefined) {
    const dialog = value.dialog;
    if (!isRecord(dialog) || !isJsonValue(dialog.params)) return null;
    context.dialog = { params: dialog.params };
  }
  return context;
}

const isEnvelope = (data: unknown, source: string): data is Record<string, unknown> =>
  isRecord(data) && data.source === source && data.version === PROTOCOL_VERSION;

/** A message from an app, or null when `data` isn't a valid one. Params are checked later, by
 * method (`parseParams`), so an unknown method still gets an error response. */
export function parseAppMessage(data: unknown): AppMessage | null {
  if (!isEnvelope(data, APP_SOURCE)) return null;
  if (data.type === "ready") {
    return matches(data.nonce, ID_PATTERN) ? { type: "ready", nonce: data.nonce } : null;
  }
  if (data.type === "request") {
    if (!isSession(data.session) || !matches(data.id, ID_PATTERN) || !isMethod(data.method)) {
      return null;
    }
    return {
      type: "request",
      session: data.session,
      id: data.id,
      method: data.method,
      params: data.params,
    };
  }
  return null;
}

/** A message from the host, or null when `data` isn't a valid one. */
export function parseHostMessage(data: unknown): HostMessage | null {
  if (!isEnvelope(data, HOST_SOURCE)) return null;
  switch (data.type) {
    case "init": {
      const context = parseContext(data.context);
      return context && matches(data.nonce, ID_PATTERN)
        ? { type: "init", nonce: data.nonce, context }
        : null;
    }
    case "response": {
      if (!isSession(data.session) || !matches(data.id, ID_PATTERN)) return null;
      if (data.ok === true) {
        return isJsonValue(data.result)
          ? { type: "response", session: data.session, id: data.id, ok: true, result: data.result }
          : null;
      }
      const error = data.error;
      if (data.ok !== false || !isRecord(error)) return null;
      if (!matches(error.code, /^[A-Z][A-Z0-9_]{0,63}$/) || typeof error.message !== "string") {
        return null;
      }
      return {
        type: "response",
        session: data.session,
        id: data.id,
        ok: false,
        error: { code: error.code, message: error.message.slice(0, 1000) },
      };
    }
    case "event":
      return isSession(data.session) && isEventName(data.event)
        ? { type: "event", session: data.session, event: data.event, payload: data.payload }
        : null;
    default:
      return null;
  }
}

/** `message` in its envelope, ready for postMessage. */
export const appEnvelope = (message: AppMessage) => ({
  ...message,
  source: APP_SOURCE,
  version: PROTOCOL_VERSION,
});

export const hostEnvelope = (message: HostMessage) => ({
  ...message,
  source: HOST_SOURCE,
  version: PROTOCOL_VERSION,
});

/** How messages travel: a window pair in the browser, an in-memory pair in tests. */
export interface Transport {
  post(message: unknown): void;
  /** Calls `handler` with each message received; returns the unsubscribe. */
  listen(handler: (data: unknown) => void): () => void;
}

/** A random id for nonces, sessions and request ids. */
export function randomId(length = 24): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
}
