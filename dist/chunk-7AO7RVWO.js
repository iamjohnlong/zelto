import {
  APP_LOCATION_TYPES,
  APP_SCOPES,
  isMember,
  isRecord,
  isText,
  matches
} from "./chunk-ATMVYMVU.js";

// src/protocol.ts
var PROTOCOL_VERSION = 1;
var APP_SOURCE = "zelto-app";
var HOST_SOURCE = "zelto-host";
var ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
var API_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
var LOCALE_PATTERN = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;
var MAX_DEPTH = 32;
var MAX_STRING = 1e6;
var MAX_ITEMS = 1e4;
function isJsonValue(value, depth = 0) {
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
var isJsonObject = (value) => isRecord(value) && isJsonValue(value);
var isTheme = (value) => value === "light" || value === "dark";
var ENTRY_DATA_SCOPE = "content:read";
var METHOD_SCOPES = {
  "field.setValue": "content:update",
  "entry.getData": ENTRY_DATA_SCOPE,
  "entry.setField": "content:update",
  "picker.entry": "content:read",
  "picker.asset": "assets:read"
};
var optional = (value, parse) => value === void 0 ? void 0 : parse(value);
var stringList = (value, pattern, max) => Array.isArray(value) && value.length <= max && value.every((item) => matches(item, pattern)) ? value.map(String) : null;
var booleanOf = (value) => typeof value === "boolean" ? value : null;
var isAppPath = (value) => isText(value, 500) && !/^[a-z][a-z0-9+.-]*:/i.test(value) && !value.startsWith("//");
var empty = (value) => value === void 0 || isRecord(value) && Object.keys(value).length === 0 ? {} : null;
var PARAMS = {
  "frame.resize": (value) => {
    if (!isRecord(value)) return null;
    const { height } = value;
    return typeof height === "number" && Number.isFinite(height) && height >= 0 && height <= 1e4 ? { height: Math.round(height) } : null;
  },
  "field.setValue": (value) => isRecord(value) && "value" in value && isJsonValue(value.value) ? { value: value.value } : null,
  "entry.getData": empty,
  "entry.setField": (value) => isRecord(value) && matches(value.field, API_ID_PATTERN) && isJsonValue(value.value) ? { field: value.field, value: value.value } : null,
  "dialog.open": (value) => {
    if (!isRecord(value) || !isAppPath(value.path)) return null;
    const title = optional(value.title, (v) => isText(v, 80) ? v : null);
    const size = optional(
      value.size,
      (v) => v === "small" || v === "medium" || v === "large" ? v : null
    );
    const params = optional(value.params, (v) => isJsonValue(v) ? v : null);
    if (title === null || size === null || params === null) return null;
    return {
      path: value.path,
      ...title === void 0 ? {} : { title },
      ...size === void 0 ? {} : { size },
      ...params === void 0 ? {} : { params }
    };
  },
  "dialog.close": (value) => {
    if (value === void 0) return {};
    if (!isRecord(value)) return null;
    const result = optional(value.result, (v) => isJsonValue(v) ? v : null);
    if (result === null) return null;
    return result === void 0 ? {} : { result };
  },
  "toast.show": (value) => {
    if (!isRecord(value) || !isText(value.message, 300)) return null;
    const description = optional(value.description, (v) => isText(v, 1e3) ? v : null);
    const tone = optional(
      value.tone,
      (v) => v === "info" || v === "success" || v === "error" ? v : null
    );
    if (description === null || tone === null) return null;
    return {
      message: value.message,
      ...description === void 0 ? {} : { description },
      ...tone === void 0 ? {} : { tone }
    };
  },
  "picker.entry": (value) => {
    if (value === void 0) return {};
    if (!isRecord(value)) return null;
    const models = optional(value.models, (v) => stringList(v, API_ID_PATTERN, 100));
    const multiple = optional(value.multiple, booleanOf);
    if (models === null || multiple === null) return null;
    return {
      ...models === void 0 ? {} : { models },
      ...multiple === void 0 ? {} : { multiple }
    };
  },
  "picker.asset": (value) => {
    if (value === void 0) return {};
    if (!isRecord(value)) return null;
    const multiple = optional(value.multiple, booleanOf);
    const mimeTypes = optional(
      value.mimeTypes,
      (v) => stringList(v, /^[a-z]+\/(?:\*|[A-Za-z0-9.+-]+)$/, 20)
    );
    if (multiple === null || mimeTypes === null) return null;
    return {
      ...multiple === void 0 ? {} : { multiple },
      ...mimeTypes === void 0 ? {} : { mimeTypes }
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
  "api.session": empty
};
function parseParams(method, params) {
  return PARAMS[method](params);
}
var isMethod = (value) => typeof value === "string" && Object.hasOwn(PARAMS, value);
var isSession = (value) => typeof value === "string" && value.length >= 16 && value.length <= 64;
var EVENT_PAYLOADS = {
  "field.value": (value) => isRecord(value) && "value" in value && isJsonValue(value.value) ? { value: value.value } : null,
  "field.errors": (value) => isRecord(value) && Array.isArray(value.errors) && value.errors.every((e) => isText(e, 1e3)) ? { errors: value.errors.map(String) } : null,
  "field.disabled": (value) => isRecord(value) && typeof value.disabled === "boolean" ? { disabled: value.disabled } : null,
  "entry.data": (value) => isRecord(value) && isJsonObject(value.data) ? { data: value.data } : null,
  locale: (value) => isRecord(value) && matches(value.locale, LOCALE_PATTERN) ? { locale: value.locale } : null,
  theme: (value) => isRecord(value) && isTheme(value.theme) ? { theme: value.theme } : null
};
function parseEvent(event, payload) {
  return EVENT_PAYLOADS[event](payload);
}
var isEventName = (value) => typeof value === "string" && Object.hasOwn(EVENT_PAYLOADS, value);
function parseField(value) {
  if (!isRecord(value)) return null;
  const { apiId, displayName, type, list, required, localized, errors, disabled } = value;
  if (!matches(apiId, API_ID_PATTERN) || !isText(displayName, 200) || !matches(type, /^[a-z][A-Za-z]{1,31}$/) || typeof list !== "boolean" || typeof required !== "boolean" || typeof localized !== "boolean" || typeof disabled !== "boolean" || !isJsonValue(value.value) || !Array.isArray(errors) || !errors.every((error) => isText(error, 1e3))) {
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
    disabled
  };
}
function parseContext(value) {
  if (!isRecord(value)) return null;
  const { session, app, location, project, environment, locale, theme, scopes } = value;
  if (!isSession(session) || !isRecord(app) || !isText(app.id, 64) || !isText(app.name, 60) || !matches(app.installationId, ID_PATTERN) || !isJsonObject(app.config) || !isRecord(location) || !isMember(APP_LOCATION_TYPES, location.type) || typeof location.path !== "string" || !isRecord(project) || !isText(project.slug, 64) || typeof project.name !== "string" || !isRecord(environment) || !matches(environment.apiId, API_ID_PATTERN) || !matches(locale, LOCALE_PATTERN) || !isTheme(theme) || !Array.isArray(scopes) || !scopes.every((scope) => isMember(APP_SCOPES, scope))) {
    return null;
  }
  const context = {
    session,
    app: { id: app.id, name: app.name, installationId: app.installationId, config: app.config },
    location: { type: location.type, path: location.path },
    project: { slug: project.slug, name: project.name },
    environment: { apiId: environment.apiId },
    locale,
    theme,
    scopes: [...scopes]
  };
  if (value.field !== void 0) {
    const field = parseField(value.field);
    if (!field) return null;
    context.field = field;
  }
  if (value.entry !== void 0) {
    const entry = value.entry;
    if (!isRecord(entry) || !(entry.id === null || matches(entry.id, ID_PATTERN)) || !matches(entry.modelApiId, API_ID_PATTERN) || !isJsonObject(entry.data)) {
      return null;
    }
    context.entry = {
      id: entry.id,
      modelApiId: entry.modelApiId,
      data: entry.data
    };
  }
  if (value.selection !== void 0) {
    const selection = value.selection;
    const entryIds = isRecord(selection) ? stringList(selection.entryIds, ID_PATTERN, 1e3) : null;
    if (!isRecord(selection) || !matches(selection.modelApiId, API_ID_PATTERN) || !entryIds) {
      return null;
    }
    context.selection = { modelApiId: selection.modelApiId, entryIds };
  }
  if (value.dialog !== void 0) {
    const dialog = value.dialog;
    if (!isRecord(dialog) || !isJsonValue(dialog.params)) return null;
    context.dialog = { params: dialog.params };
  }
  return context;
}
var isEnvelope = (data, source) => isRecord(data) && data.source === source && data.version === PROTOCOL_VERSION;
function parseAppMessage(data) {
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
      params: data.params
    };
  }
  return null;
}
function parseHostMessage(data) {
  if (!isEnvelope(data, HOST_SOURCE)) return null;
  switch (data.type) {
    case "init": {
      const context = parseContext(data.context);
      return context && matches(data.nonce, ID_PATTERN) ? { type: "init", nonce: data.nonce, context } : null;
    }
    case "response": {
      if (!isSession(data.session) || !matches(data.id, ID_PATTERN)) return null;
      if (data.ok === true) {
        return isJsonValue(data.result) ? { type: "response", session: data.session, id: data.id, ok: true, result: data.result } : null;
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
        error: { code: error.code, message: error.message.slice(0, 1e3) }
      };
    }
    case "event":
      return isSession(data.session) && isEventName(data.event) ? { type: "event", session: data.session, event: data.event, payload: data.payload } : null;
    default:
      return null;
  }
}
var appEnvelope = (message) => ({
  ...message,
  source: APP_SOURCE,
  version: PROTOCOL_VERSION
});
var hostEnvelope = (message) => ({
  ...message,
  source: HOST_SOURCE,
  version: PROTOCOL_VERSION
});
function randomId(length = 24) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join("");
}

export {
  PROTOCOL_VERSION,
  APP_SOURCE,
  HOST_SOURCE,
  isJsonValue,
  isJsonObject,
  isTheme,
  ENTRY_DATA_SCOPE,
  METHOD_SCOPES,
  parseParams,
  parseEvent,
  parseContext,
  parseAppMessage,
  parseHostMessage,
  appEnvelope,
  hostEnvelope,
  randomId
};
