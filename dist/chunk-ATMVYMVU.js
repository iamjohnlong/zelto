// src/guards.ts
var isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var isText = (value, max) => typeof value === "string" && value.trim().length > 0 && value.length <= max;
var isMember = (list, value) => list.some((item) => item === value);
var matches = (value, pattern) => typeof value === "string" && pattern.test(value);

// src/manifest.ts
var APP_SCOPES = [
  "content:read",
  "content:create",
  "content:update",
  "content:delete",
  "content:publish",
  "assets:read",
  "schema:read"
];
var APP_SCOPE_INFO = {
  "content:read": {
    label: "Read content",
    description: "Entries in every stage, through the Content API.",
    permission: "content:read"
  },
  "content:create": {
    label: "Create entries",
    description: "New drafts, through the Content API.",
    permission: "content:create"
  },
  "content:update": {
    label: "Change drafts",
    description: "Edit the open entry's fields, and drafts through the Content API.",
    permission: "content:update"
  },
  "content:delete": {
    label: "Delete entries",
    description: "Move entries to the trash, through the Content API.",
    permission: "content:delete"
  },
  "content:publish": {
    label: "Publish",
    description: "Publish and unpublish entries, through the Content API.",
    permission: "content:publish"
  },
  "assets:read": {
    label: "Choose assets",
    description: "Pick assets in the Studio's asset picker. Reading them through the API takes content:read.",
    permission: "content:read"
  },
  "schema:read": {
    label: "Read the schema",
    description: "Models, fields and enumerations.",
    permission: "content:read"
  }
};
var APP_LOCATION_TYPES = [
  "field",
  "fieldCell",
  "sidebar",
  "page",
  "dashboard",
  "entryAction",
  "bulkAction"
];
var APP_LOCATION_INFO = {
  field: { label: "Field", description: "Replaces the editor of fields it's assigned to." },
  fieldCell: {
    label: "Table cell",
    description: "Shows the value of fields it's assigned to in content lists."
  },
  sidebar: { label: "Entry sidebar", description: "A panel beside the entry editor." },
  page: { label: "Page", description: "A page of its own, under Apps in the navigation." },
  dashboard: { label: "Dashboard widget", description: "A card on the project's home." },
  entryAction: { label: "Entry action", description: "An item in the entry's \u22EF menu." },
  bulkAction: { label: "Bulk action", description: "An action on entries selected in a list." }
};
var APP_CONFIG_TYPES = ["string", "text", "number", "boolean", "select"];
var APP_ID_PATTERN = /^[a-z][a-z0-9-]{1,63}$/;
var CONFIG_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
var API_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
var FIELD_TYPE_PATTERN = /^[a-z][A-Za-z]{1,31}$/;
var MAX_LOCATIONS = APP_LOCATION_TYPES.length;
var MAX_CONFIG_FIELDS = 20;
var MAX_CONFIG_TEXT = 2e3;
function httpUrl(text, base) {
  if (typeof text !== "string" || text.length > 2e3) return null;
  try {
    const url = new URL(text, base);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}
function locationUrl(baseUrl, path) {
  const base = httpUrl(baseUrl);
  const url = base ? httpUrl(path, base.toString()) : null;
  return url && base && url.origin === base.origin ? url.toString() : null;
}
function parseLocation(value, at, baseUrl, errors) {
  if (!isRecord(value)) {
    errors.push(`${at} must be an object`);
    return null;
  }
  const type = value.type;
  if (!isMember(APP_LOCATION_TYPES, type)) {
    errors.push(`${at}.type must be one of ${APP_LOCATION_TYPES.join(", ")}`);
    return null;
  }
  const location = { type, path: "" };
  if (!isText(value.path, 500) || !locationUrl(baseUrl, value.path)) {
    errors.push(`${at}.path must be a path on the app's origin`);
  } else location.path = value.path;
  if (value.title !== void 0 || type !== "field" && type !== "fieldCell") {
    if (!isText(value.title, 60)) errors.push(`${at}.title must be text of up to 60 characters`);
    else location.title = value.title.trim();
  }
  if (type === "field") {
    const types = value.fieldTypes;
    if (!Array.isArray(types) || types.length === 0 || types.length > 32 || !types.every((item) => typeof item === "string" && FIELD_TYPE_PATTERN.test(item))) {
      errors.push(`${at}.fieldTypes must list the field types it edits`);
    } else location.fieldTypes = [...new Set(types.map(String))];
    if (value.lists !== void 0) {
      if (typeof value.lists !== "boolean") errors.push(`${at}.lists must be true or false`);
      else location.lists = value.lists;
    }
  }
  if (value.height !== void 0) {
    const height = value.height;
    if (typeof height !== "number" || !Number.isInteger(height) || height < 24 || height > 2e3) {
      errors.push(`${at}.height must be a whole number of pixels from 24 to 2000`);
    } else location.height = height;
  }
  if (value.models !== void 0) {
    const models = value.models;
    if (!Array.isArray(models) || models.length > 100 || !models.every((item) => typeof item === "string" && API_ID_PATTERN.test(item))) {
      errors.push(`${at}.models must list model apiIds`);
    } else location.models = models.map(String);
  }
  return location;
}
function parseConfigField(value, at, errors) {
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
  const field = {
    key,
    label: typeof label === "string" ? label.trim() : key,
    type
  };
  if (value.description !== void 0) {
    if (!isText(value.description, 300)) errors.push(`${at}.description is too long`);
    else field.description = value.description;
  }
  if (value.required !== void 0) {
    if (typeof value.required !== "boolean") errors.push(`${at}.required must be true or false`);
    else field.required = value.required;
  }
  if (type === "select") {
    const options = value.options;
    if (!Array.isArray(options) || options.length === 0 || options.length > 50 || !options.every(
      (option) => isRecord(option) && isText(option.value, 100) && isText(option.label, 100)
    )) {
      errors.push(`${at}.options must list { value, label } choices`);
    } else {
      field.options = options.map((option) => ({
        value: String(option.value),
        label: String(option.label)
      }));
    }
  }
  if (value.default !== void 0) {
    const checked = checkConfigValue(field, value.default);
    if (checked.ok) field.default = checked.value;
    else errors.push(`${at}.default: ${checked.errors[0]}`);
  }
  return field;
}
function checkConfigValue(field, value) {
  switch (field.type) {
    case "string":
    case "text":
      return typeof value === "string" && value.length <= MAX_CONFIG_TEXT ? { ok: true, value } : { ok: false, errors: [`must be text of up to ${MAX_CONFIG_TEXT} characters`] };
    case "number":
      return typeof value === "number" && Number.isFinite(value) ? { ok: true, value } : { ok: false, errors: ["must be a number"] };
    case "boolean":
      return typeof value === "boolean" ? { ok: true, value } : { ok: false, errors: ["must be true or false"] };
    case "select":
      return typeof value === "string" && (field.options ?? []).some((o) => o.value === value) ? { ok: true, value } : { ok: false, errors: ["must be one of the choices"] };
  }
}
function parseManifest(data, manifestUrl) {
  const errors = [];
  if (!isRecord(data)) return { ok: false, errors: ["The manifest must be a JSON object"] };
  const source = httpUrl(manifestUrl);
  if (!source) return { ok: false, errors: ["The manifest URL must be an http(s) URL"] };
  if (typeof data.id !== "string" || !APP_ID_PATTERN.test(data.id)) {
    errors.push("id must be lowercase letters, digits and dashes (2 to 64)");
  }
  if (!isText(data.name, 60)) errors.push("name must be text of up to 60 characters");
  if (data.description !== void 0 && !isText(data.description, 500)) {
    errors.push("description must be text of up to 500 characters");
  }
  if (data.version !== void 0 && !isText(data.version, 40)) {
    errors.push("version must be text of up to 40 characters");
  }
  const base = httpUrl(data.baseUrl ?? "./", source.toString());
  if (!base) errors.push("baseUrl must be an http(s) URL");
  const baseUrl = base?.toString() ?? "";
  const icon = data.icon === void 0 ? void 0 : httpUrl(data.icon, source.toString());
  if (data.icon !== void 0 && !icon) errors.push("icon must be an image URL");
  const permissions = data.permissions ?? [];
  if (!Array.isArray(permissions) || !permissions.every((p) => isMember(APP_SCOPES, p))) {
    errors.push(`permissions must list scopes from ${APP_SCOPES.join(", ")}`);
  }
  const locations = [];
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
    if (locations.some((l) => l.type === "fieldCell") && !locations.some((l) => l.type === "field")) {
      errors.push("A fieldCell location needs a field location: it shows the fields assigned");
    }
  }
  const config = [];
  if (data.config !== void 0) {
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
      ...typeof data.description === "string" ? { description: data.description.trim() } : {},
      ...icon ? { icon: icon.toString() } : {},
      baseUrl,
      ...typeof data.version === "string" ? { version: data.version.trim() } : {},
      permissions: [...new Set(permissions)],
      locations,
      ...config.length > 0 ? { config } : {}
    }
  };
}
function parseConfig(fields, values) {
  const errors = [];
  const config = {};
  for (const key of Object.keys(values)) {
    if (!fields.some((field) => field.key === key)) errors.push(`"${key}" isn't a setting`);
  }
  for (const field of fields) {
    const value = values[field.key];
    const empty = value === void 0 || value === null || value === "";
    if (empty) {
      if (field.default !== void 0) config[field.key] = field.default;
      else if (field.required) errors.push(`${field.label} is required`);
      continue;
    }
    const checked = checkConfigValue(field, value);
    if (checked.ok) config[field.key] = checked.value;
    else errors.push(`${field.label} ${checked.errors[0]}`);
  }
  return errors.length > 0 ? { ok: false, errors } : { ok: true, value: config };
}
var findLocation = (manifest, type) => manifest.locations.find((location) => location.type === type);

export {
  isRecord,
  isText,
  isMember,
  matches,
  APP_SCOPES,
  APP_SCOPE_INFO,
  APP_LOCATION_TYPES,
  APP_LOCATION_INFO,
  APP_CONFIG_TYPES,
  locationUrl,
  parseManifest,
  parseConfig,
  findLocation
};
