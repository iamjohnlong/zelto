#!/usr/bin/env node
import {
  API_ID_PATTERN,
  CODE_LANGUAGES,
  ConfigError,
  FIELD_TYPES,
  INDEXABLE_TYPES,
  ITEM_ID_PATTERN,
  MAX_FILTERABLE_FIELDS_PER_MODEL,
  NON_LOCALIZABLE_TYPES,
  RESERVED_FIELD_API_IDS,
  RESERVED_MODEL_API_IDS,
  SEARCHABLE_TYPES,
  SchemaError,
  UNIQUE_CAPABLE_TYPES,
  applyOps,
  conditionFieldIds,
  diffSchemas,
  hierarchySlugField,
  humanizeApiId,
  isComponentValue,
  isDeepEqual,
  isDestructiveOp,
  isExternalReferenceValue,
  isInverseField,
  isMissingValue,
  isSafeLinkHref,
  isSharedComponentField,
  localeDocumentValues,
  mergeLocalized,
  migrationValuesOf,
  newId,
  parseRichText,
  pluralize,
  remoteRequestV,
  resolveConfig,
  richTextEmbeds,
  richTextToPlainText,
  slugTemplateToApiIds,
  slugify,
  splitLocalized,
  toApi,
  toFieldApiId,
  toModelApiId,
  toStored,
  validateEntryData,
  variantFields
} from "./chunk-EN6NFIWM.js";

// src/bin.ts
import { createHash as createHash3 } from "node:crypto";
import { existsSync as existsSync3 } from "node:fs";
import { readdir as readdir4, readFile as readFile6, stat as stat3, writeFile as writeFile5 } from "node:fs/promises";
import { basename as basename2, extname as extname3, join as join4, resolve as resolve3 } from "node:path";
import { createInterface as createInterface3 } from "node:readline/promises";
import { parseArgs as parseArgs7 } from "node:util";

// ../core/src/describeOp.ts
var show = (value) => value === void 0 ? "unset" : JSON.stringify(value);
function changes(patch, before) {
  return Object.entries(patch).map(
    ([key, value]) => `${key} ${show(before?.[key])} \u2192 ${value === null ? "unset" : show(value)}`
  ).join(", ");
}
var fills = (value) => value === void 0 ? "" : ` (fills empty entries with ${JSON.stringify(value)})`;
function describeOp(op, before, after) {
  const model = (id) => before.models.find((m) => m.id === id) ?? after.models.find((m) => m.id === id);
  const modelName = (id) => model(id)?.apiId ?? id;
  const fieldOf = (modelId, fieldId) => model(modelId)?.fields.find((f) => f.id === fieldId) ?? after.models.find((m) => m.id === modelId)?.fields.find((f) => f.id === fieldId);
  const enumeration = (id) => before.enumerations.find((e) => e.id === id) ?? after.enumerations.find((e) => e.id === id);
  switch (op.op) {
    case "createModel":
      return `+ ${op.model.kind} ${op.model.apiId} (${op.model.fields.length} fields)`;
    case "updateModel":
      return `~ model ${modelName(op.modelId)}: ${changes(op.patch, model(op.modelId))}`;
    case "deleteModel":
      return `- model ${modelName(op.modelId)} (deletes its entries)`;
    // Migration values (FS-05): existing entries without a value get it.
    case "addField": {
      const inverseOf = op.field.config?.inverseOf;
      const owner = inverseOf ? `, inverse of ${modelName(inverseOf.modelId)}.${fieldOf(inverseOf.modelId, inverseOf.fieldId)?.apiId ?? inverseOf.fieldId}` : "";
      return `+ field ${modelName(op.modelId)}.${op.field.apiId} (${op.field.type}${op.field.list ? " list" : ""}${owner})${fills(op.migrationValue)}`;
    }
    case "updateField": {
      const field = fieldOf(op.modelId, op.fieldId);
      return `~ field ${modelName(op.modelId)}.${field?.apiId ?? op.fieldId}: ${changes(op.patch, field)}${fills(op.migrationValue)}`;
    }
    case "deleteField": {
      const field = fieldOf(op.modelId, op.fieldId);
      const effect = field?.config?.inverseOf ? "an inverse field: the links stay on the owning field" : "deletes its values";
      return `- field ${modelName(op.modelId)}.${field?.apiId ?? op.fieldId} (${effect})`;
    }
    case "reorderFields":
      return `~ fields of ${modelName(op.modelId)} reordered`;
    case "createGroup":
      return `+ ${op.group.kind} group ${modelName(op.modelId)}.${op.group.apiId}`;
    case "updateGroup":
    case "deleteGroup": {
      const group = [...before.models, ...after.models].filter((m) => m.id === op.modelId).flatMap((m) => m.groups ?? []).find((g) => g.id === op.groupId);
      const name = `${modelName(op.modelId)}.${group?.apiId ?? op.groupId}`;
      return op.op === "updateGroup" ? `~ group ${name}: ${changes(op.patch, group)}` : `- group ${name} (ungroups its fields)`;
    }
    case "reorderGroups":
      return `~ groups of ${modelName(op.modelId)} reordered`;
    case "createEnumeration":
      return `+ enumeration ${op.enumeration.apiId} (${op.enumeration.values.map((v4) => v4.apiId).join(", ")})`;
    case "updateEnumeration": {
      const current = enumeration(op.enumerationId);
      const { values, ...rest } = op.patch;
      const parts = [
        ...Object.keys(rest).length > 0 ? [changes(rest, current)] : [],
        ...values ? [`values ${values.map((v4) => v4.apiId).join(", ")}`] : []
      ];
      return `~ enumeration ${current?.apiId ?? op.enumerationId}: ${parts.join(", ")}`;
    }
    case "deleteEnumeration":
      return `- enumeration ${enumeration(op.enumerationId)?.apiId ?? op.enumerationId}`;
    case "createTaxonomy":
      return `+ taxonomy ${op.taxonomy.apiId}`;
    case "updateTaxonomy": {
      const current = [...before.taxonomies ?? [], ...after.taxonomies ?? []].find(
        (t) => t.id === op.taxonomyId
      );
      return `~ taxonomy ${current?.apiId ?? op.taxonomyId}: ${changes(op.patch, current)}`;
    }
    case "deleteTaxonomy": {
      const current = before.taxonomies?.find((t) => t.id === op.taxonomyId);
      return `- taxonomy ${current?.apiId ?? op.taxonomyId} (deletes its terms)`;
    }
  }
}

// ../core/src/entryDiff.ts
var MAX_DIFF_CELLS = 4e6;
function diffEntryData(model, snapshot, before, after) {
  const changes2 = [];
  for (const field of model.fields) {
    const from = before[field.apiId];
    const to = after[field.apiId];
    const fromMissing = isMissingValue(from);
    const toMissing = isMissingValue(to);
    if (fromMissing && toMissing || isDeepEqual(from, to)) continue;
    changes2.push({
      fieldId: field.id,
      apiId: field.apiId,
      displayName: field.displayName,
      type: field.type,
      localized: field.localized,
      change: fromMissing ? "added" : toMissing ? "removed" : "changed",
      before: fromMissing ? null : from,
      after: toMissing ? null : to,
      detail: detailOf(field, snapshot, fromMissing ? null : from, toMissing ? null : to)
    });
  }
  return changes2;
}
var TEXT_TYPES = {
  string: true,
  text: true,
  markdown: true,
  code: true,
  slug: true,
  email: true,
  url: true
};
function detailOf(field, snapshot, before, after) {
  if (field.type === "component")
    return { kind: "component", notes: componentNotes(field, snapshot, before, after) };
  if (field.list || field.type === "reference" || field.type === "asset") {
    return itemsDiff(asItems(before), asItems(after));
  }
  if (field.type === "richText") return richTextDiff(before, after);
  if (TEXT_TYPES[field.type] && (before === null || typeof before === "string") && (after === null || typeof after === "string")) {
    return { kind: "text", segments: diffWords(before ?? "", after ?? "") };
  }
  return {
    kind: "value",
    before: describeValue(field, snapshot, before),
    after: describeValue(field, snapshot, after)
  };
}
var asItems = (value) => value === null || value === void 0 ? [] : Array.isArray(value) ? value : [value];
function itemsDiff(before, after) {
  const matched = after.map(() => false);
  const removed = [];
  const order = [];
  for (const item of before) {
    const index = after.findIndex(
      (candidate, position2) => !matched[position2] && isDeepEqual(candidate, item)
    );
    if (index === -1) removed.push(item);
    else {
      matched[index] = true;
      order.push(index);
    }
  }
  const added = after.filter((_, position2) => !matched[position2]);
  const reordered = order.some(
    (index, position2) => position2 > 0 && index < (order[position2 - 1] ?? 0)
  );
  return { kind: "items", added, removed, reordered };
}
function diffWords(before, after) {
  const a = before.match(/\s+|[^\s]+/g) ?? [];
  const b3 = after.match(/\s+|[^\s]+/g) ?? [];
  let start = 0;
  while (start < a.length && start < b3.length && a[start] === b3[start]) start++;
  let endA = a.length;
  let endB = b3.length;
  while (endA > start && endB > start && a[endA - 1] === b3[endB - 1]) {
    endA--;
    endB--;
  }
  const segments = [];
  const push = (op, text2) => {
    if (!text2) return;
    const last = segments.at(-1);
    if (last && last.op === op) last.text += text2;
    else segments.push({ op, text: text2 });
  };
  push("equal", a.slice(0, start).join(""));
  const midA = a.slice(start, endA);
  const midB = b3.slice(start, endB);
  if (midA.length * midB.length > MAX_DIFF_CELLS) {
    push("delete", midA.join(""));
    push("insert", midB.join(""));
  } else {
    const width = midB.length + 1;
    const table = new Uint32Array((midA.length + 1) * width);
    for (let i2 = midA.length - 1; i2 >= 0; i2--) {
      for (let j3 = midB.length - 1; j3 >= 0; j3--) {
        table[i2 * width + j3] = midA[i2] === midB[j3] ? (table[(i2 + 1) * width + j3 + 1] ?? 0) + 1 : Math.max(table[(i2 + 1) * width + j3] ?? 0, table[i2 * width + j3 + 1] ?? 0);
      }
    }
    let i = 0;
    let j2 = 0;
    while (i < midA.length || j2 < midB.length) {
      if (i < midA.length && j2 < midB.length && midA[i] === midB[j2]) {
        push("equal", midA[i] ?? "");
        i++;
        j2++;
      } else if (j2 < midB.length && // On a tie the deletion goes first, so a replaced word reads old → new.
      (i === midA.length || (table[i * width + j2 + 1] ?? 0) > (table[(i + 1) * width + j2] ?? 0))) {
        push("insert", midB[j2] ?? "");
        j2++;
      } else {
        push("delete", midA[i] ?? "");
        i++;
      }
    }
  }
  push("equal", a.slice(endA).join(""));
  return segments;
}
var BLOCK_NAMES = {
  paragraph: ["paragraph", "paragraphs"],
  heading: ["heading", "headings"],
  bulletList: ["bulleted list", "bulleted lists"],
  orderedList: ["numbered list", "numbered lists"],
  blockquote: ["quote", "quotes"],
  codeBlock: ["code block", "code blocks"],
  table: ["table", "tables"],
  horizontalRule: ["divider", "dividers"],
  embed: ["embedded entry", "embedded entries"]
};
var documentOf = (value) => {
  const parsed = parseRichText(value);
  return "document" in parsed ? parsed.document : null;
};
function richTextDiff(before, after) {
  const from = documentOf(before);
  const to = documentOf(after);
  const fromText = richTextToPlainText(from);
  const toText = richTextToPlainText(to);
  const notes = [];
  const counts = (document) => {
    const found = {};
    const visit2 = (node) => {
      if (BLOCK_NAMES[node.type]) found[node.type] = (found[node.type] ?? 0) + 1;
      for (const child of node.content ?? []) visit2(child);
    };
    if (document) visit2(document);
    return found;
  };
  const fromCounts = counts(from);
  const toCounts = counts(to);
  for (const [type, [one, many]] of Object.entries(BLOCK_NAMES)) {
    const difference = (toCounts[type] ?? 0) - (fromCounts[type] ?? 0);
    if (difference === 0) continue;
    const count = Math.abs(difference);
    notes.push(`${difference > 0 ? "Added" : "Removed"} ${count} ${count === 1 ? one : many}`);
  }
  if (notes.length === 0 && fromText === toText) {
    const fromEmbeds = from ? richTextEmbeds(from) : [];
    const toEmbeds = to ? richTextEmbeds(to) : [];
    notes.push(
      isDeepEqual(fromEmbeds, toEmbeds) ? "Formatting changed" : "Embedded entries changed"
    );
  }
  return { kind: "richText", segments: diffWords(fromText, toText), notes };
}
function componentNotes(field, snapshot, before, after) {
  const nameOf = (apiId) => snapshot.models.find((model) => model.kind === "component" && model.apiId === apiId)?.displayName ?? apiId;
  const labelOf2 = (item) => isComponentValue(item) ? nameOf(item.component) : "Block";
  const inner = (from2, to2, prefix) => {
    if (!isComponentValue(from2) || !isComponentValue(to2)) return [`${prefix} changed`];
    if (from2.component !== to2.component) {
      return [`${prefix}: ${nameOf(from2.component)} replaced by ${nameOf(to2.component)}`];
    }
    const component = snapshot.models.find((model) => model.apiId === to2.component);
    if (!component) return [`${prefix} changed`];
    return diffEntryData(component, snapshot, from2.data, to2.data).map(
      (change) => `${prefix}: ${change.displayName} ${change.change === "changed" ? "changed" : change.change === "added" ? "set" : "cleared"}`
    );
  };
  if (!field.list) {
    if (before === null) return [`Added ${labelOf2(after)}`];
    if (after === null) return [`Removed ${labelOf2(before)}`];
    return inner(before, after, labelOf2(before));
  }
  const from = asItems(before);
  const to = asItems(after);
  const sameShape = from.length === to.length && from.every((item, index) => {
    const other = to[index];
    return isComponentValue(item) && isComponentValue(other) && item.component === other.component;
  });
  if (sameShape) {
    return from.flatMap(
      (item, index) => isDeepEqual(item, to[index]) ? [] : inner(item, to[index], `${labelOf2(item)} ${index + 1}`)
    );
  }
  const items = itemsDiff(from, to);
  return [
    ...items.added.map((item) => `Added ${labelOf2(item)}`),
    ...items.removed.map((item) => `Removed ${labelOf2(item)}`),
    ...items.reordered ? ["Blocks reordered"] : []
  ];
}
function describeValue(field, snapshot, value) {
  if (isMissingValue(value)) return "Empty";
  if (field.list && Array.isArray(value)) {
    return value.map((item) => describeValue({ ...field, list: false }, snapshot, item)).join(", ");
  }
  switch (field.type) {
    case "boolean":
      return value === true ? "Yes" : "No";
    case "enum": {
      const enumeration = snapshot.enumerations.find((e) => e.id === field.config?.enumerationId);
      return enumeration?.values.find((item) => item.apiId === value)?.displayName ?? String(value);
    }
    case "location":
      if (typeof value === "object" && value !== null && "lat" in value && "lng" in value) {
        return `${String(value.lat)}, ${String(value.lng)}`;
      }
      break;
    case "richText":
      return richTextToPlainText(documentOf(value)) || "Empty";
    case "component":
      return isComponentValue(value) ? snapshot.models.find((model) => model.apiId === value.component)?.displayName ?? value.component : "Component";
    case "externalReference":
      if (isExternalReferenceValue(value)) return value.label ?? `${value.type} ${value.id}`;
      break;
  }
  if (typeof value === "string") return value;
  if (typeof value === "number") return String(value);
  const json = JSON.stringify(value);
  return json.length > 200 ? `${json.slice(0, 199)}\u2026` : json;
}

// ../core/src/netAddress.ts
var PRIVATE_SUFFIXES = [".localhost", ".local", ".internal", ".home.arpa"];
var PRIVATE_V4 = [
  [0, 8],
  // 0.0.0.0/8 "this network"
  [167772160, 8],
  // 10/8
  [1681915904, 10],
  // 100.64/10 carrier-grade NAT (Alibaba Cloud metadata)
  [2130706432, 8],
  // 127/8 loopback
  [2851995648, 16],
  // 169.254/16 link-local (cloud metadata)
  [2822734096, 32],
  // 168.63.129.16 Azure's platform services
  [2886729728, 12],
  // 172.16/12
  [3221225472, 24],
  // 192.0.0/24 protocol assignments (Oracle Cloud metadata)
  [3221225984, 24],
  // 192.0.2/24 documentation
  [3227017984, 24],
  // 192.88.99/24 6to4 relays (deprecated)
  [3232235520, 16],
  // 192.168/16
  [3323068416, 15],
  // 198.18/15 benchmarking
  [3325256704, 24],
  // 198.51.100/24 documentation
  [3405803776, 24],
  // 203.0.113/24 documentation
  [3758096384, 3]
  // 224/3 multicast and reserved
];
function ipv4Number(host) {
  const parts = host.split(".");
  if (parts.length !== 4 || !parts.every((part) => /^\d{1,3}$/.test(part))) return void 0;
  const octets = parts.map(Number);
  if (octets.some((octet) => octet > 255)) return void 0;
  return octets.reduce((value, octet) => value * 256 + octet, 0);
}
var privateIpv4 = (address) => PRIVATE_V4.some(([network, bits2]) => address >= network && address < network + 2 ** (32 - bits2));
function ipv6Groups(host) {
  let text2 = host.replace(/%.*$/, "");
  const dotted = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text2);
  if (dotted?.[1] && dotted[2]) {
    const v4 = ipv4Number(dotted[2]);
    if (v4 === void 0) return void 0;
    text2 = `${dotted[1]}${Math.floor(v4 / 65536).toString(16)}:${(v4 % 65536).toString(16)}`;
  }
  const halves = text2.split("::");
  if (halves.length > 2) return void 0;
  const parse3 = (part) => part === "" ? [] : part.split(":").map(
    (group) => /^[0-9a-f]{1,4}$/i.test(group) ? Number.parseInt(group, 16) : Number.NaN
  );
  const head = parse3(halves[0] ?? "");
  const tail = halves.length === 2 ? parse3(halves[1] ?? "") : [];
  if ([...head, ...tail].some(Number.isNaN)) return void 0;
  if (halves.length === 1) return head.length === 8 ? head : void 0;
  const fill = 8 - head.length - tail.length;
  return fill < 1 ? void 0 : [...head, ...new Array(fill).fill(0), ...tail];
}
function privateIpv6(groups) {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = groups;
  const embedded = (high, low) => privateIpv4(high * 65536 + low);
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0) {
    if (g5 === 65535 || g5 === 0) return g5 === 0 && g6 === 0 && g7 <= 1 || embedded(g6, g7);
  }
  return (g0 & 57344) !== 8192 || g0 === 8193 && g1 < 512 || // 2001::/23 protocol assignments (Teredo, benchmarking…)
  g0 === 8193 && g1 === 3512 || // 2001:db8::/32 documentation
  g0 === 8194 && embedded(g1, g2) || // 6to4 around a private IPv4
  g0 === 16383 && g1 < 4096;
}
function blockedHostReason(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (host === "localhost" || PRIVATE_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    return `${host} is a local name`;
  }
  const v4 = ipv4Number(host);
  if (v4 !== void 0) return privateIpv4(v4) ? `${host} is a private address` : void 0;
  if (host.includes(":")) {
    const groups = ipv6Groups(host);
    return !groups || privateIpv6(groups) ? `${host} is a private address` : void 0;
  }
  return void 0;
}

// ../core/src/schemaTypes.ts
import { v } from "convex/values";
var fieldTypeV = v.union(...FIELD_TYPES.map((type) => v.literal(type)));
var validationsV = v.object({
  minLength: v.optional(v.number()),
  maxLength: v.optional(v.number()),
  min: v.optional(v.number()),
  max: v.optional(v.number()),
  minItems: v.optional(v.number()),
  maxItems: v.optional(v.number()),
  pattern: v.optional(
    v.object({
      regex: v.string(),
      flags: v.optional(v.string()),
      message: v.optional(v.string())
    })
  ),
  /**
   * FS-07: custom validators (`cvl_…`, docs/CUSTOM-VALIDATORS.md) the value must pass, run in
   * the server's sandbox on save and/or publish as each validator says.
   */
  custom: v.optional(v.array(v.string()))
});
var FIELD_CONDITION_OPS = ["eq", "not", "in", "isEmpty", "isNotEmpty"];
var fieldConditionRuleV = v.object({
  fieldId: v.string(),
  op: v.union(...FIELD_CONDITION_OPS.map((op) => v.literal(op))),
  /** `eq`/`not`: one value; `in`: a list of values; absent for `isEmpty`/`isNotEmpty`. */
  value: v.optional(v.any())
});
var fieldConditionV = v.object({
  match: v.union(v.literal("all"), v.literal("any")),
  rules: v.array(fieldConditionRuleV)
});
var assetRulesV = v.object({
  minBytes: v.optional(v.number()),
  maxBytes: v.optional(v.number()),
  minWidth: v.optional(v.number()),
  maxWidth: v.optional(v.number()),
  minHeight: v.optional(v.number()),
  maxHeight: v.optional(v.number()),
  aspectRatio: v.optional(v.string())
});
var fieldConfigV = v.object({
  allowedModelIds: v.optional(v.array(v.string())),
  /**
   * Two-way references (MOD-06, inverse.ts): this reference field is the inverse of another
   * model's reference field (the owning side, by stable ids). It stores nothing: its value is
   * the entries whose owning field points at the entry. `allowedModelIds` is the owning model.
   */
  inverseOf: v.optional(v.object({ modelId: v.string(), fieldId: v.string() })),
  allowedComponentIds: v.optional(v.array(v.string())),
  enumerationId: v.optional(v.string()),
  slugSourceFieldId: v.optional(v.string()),
  /**
   * Slug fields (FT-04, slugTemplate.ts): the slug is built from other fields, by field id, like
   * `{fld_a.fld_b}/{fld_c}`; a dotted path reads a field of the entry a single reference points
   * to. Used instead of `slugSourceFieldId`.
   */
  slugTemplate: v.optional(v.string()),
  /**
   * JSON fields (FT-09): a JSON Schema (as JSON text, since Convex keys can't start with `$`) the
   * value must match, on every write.
   */
  jsonSchema: v.optional(v.string()),
  /** Code fields (FT-19): the language, one of CODE_LANGUAGES; absent: plaintext. */
  codeLanguage: v.optional(v.string()),
  /** Asset fields: size and dimension rules for the file. */
  assetRules: v.optional(assetRulesV),
  /** Conditional fields: the field shows in the editor (and is validated) only when this holds. */
  showWhen: v.optional(fieldConditionV),
  /** Conditional fields: the field is required to publish when this holds (and it's shown). */
  requiredWhen: v.optional(fieldConditionV),
  /**
   * Asset fields: MIME types an asset may have, exact or with a wildcard subtype (`image/*`).
   * Rich text fields with `allowAssetEmbeds`: the file types embedded assets may have.
   */
  allowedMimeTypes: v.optional(v.array(v.string())),
  /** Rich text fields: assets of the library may be embedded (docs/RICH-TEXT.md). */
  allowAssetEmbeds: v.optional(v.boolean()),
  /** Taxonomy fields: the taxonomy (`tax_…`) whose terms the field takes. */
  taxonomyId: v.optional(v.string()),
  /** Taxonomy fields: only terms without children may be picked. */
  leafOnly: v.optional(v.boolean()),
  /** Taxonomy fields: only this term (`trm_…`) and its descendants may be picked. */
  rootTermId: v.optional(v.string()),
  /** Remote and external reference fields: the remote source's stable id (`rsc_…`). */
  remoteSourceId: v.optional(v.string()),
  /** Remote and external reference fields: the source's SDL type (without its type prefix). */
  remoteType: v.optional(v.string()),
  /** Remote fields: what to ask the source, templated with `{{doc.<apiId>}}` and `{{locale}}`. */
  remoteRequest: v.optional(remoteRequestV),
  /**
   * Text fields: `false` keeps the field's values free of stega in preview reads (visual
   * editing, docs/VISUAL-EDITING.md), e.g. text used as an id or in markup attributes.
   */
  stega: v.optional(v.boolean())
});
var visibilityV = v.union(
  v.literal("readWrite"),
  v.literal("readOnly"),
  v.literal("hidden"),
  v.literal("apiOnly")
);
var fieldDefV = v.object({
  id: v.string(),
  apiId: v.string(),
  displayName: v.string(),
  description: v.optional(v.string()),
  /** FS-06: the hint the Studio shows in the empty input. */
  placeholder: v.optional(v.string()),
  /**
   * FS-06: what AI Assist and content agents are told about the field; they fall back to the
   * description (the editors' help text) when it's absent.
   */
  aiInstructions: v.optional(v.string()),
  /**
   * FS-08: the field is on its way out. The GraphQL field gets `@deprecated(reason:)`, OpenAPI
   * `deprecated: true`, and the Studio warns about it. Absent when false.
   */
  deprecated: v.optional(v.boolean()),
  /** FS-08: why, and what to use instead; only on deprecated fields. */
  deprecationReason: v.optional(v.string()),
  type: fieldTypeV,
  list: v.boolean(),
  required: v.boolean(),
  unique: v.boolean(),
  localized: v.boolean(),
  visibility: visibilityV,
  filterable: v.boolean(),
  searchable: v.boolean(),
  initialValue: v.optional(v.any()),
  validations: v.optional(validationsV),
  config: v.optional(fieldConfigV),
  /** The id of the model's field group this field sits in; absent means ungrouped. */
  groupId: v.optional(v.string()),
  /**
   * Variants (PERS-01, docs/VARIANTS.md): the field's value can differ per variant of an entry.
   * Only in models with `variants`; absent when false.
   */
  variant: v.optional(v.boolean())
});
var fieldGroupKindV = v.union(v.literal("tab"), v.literal("section"));
var fieldGroupDefV = v.object({
  id: v.string(),
  apiId: v.string(),
  displayName: v.string(),
  kind: fieldGroupKindV,
  description: v.optional(v.string()),
  /** Sections only: start collapsed in the editor. */
  collapsed: v.optional(v.boolean())
});
var modelKindV = v.union(
  v.literal("model"),
  v.literal("singleton"),
  v.literal("component")
);
var modelDefV = v.object({
  id: v.string(),
  apiId: v.string(),
  pluralApiId: v.string(),
  displayName: v.string(),
  description: v.optional(v.string()),
  kind: modelKindV,
  fields: v.array(fieldDefV),
  titleFieldId: v.optional(v.string()),
  /** Ordered field groups; absent when the model has none (never an empty array). */
  groups: v.optional(v.array(fieldGroupDefV)),
  /**
   * Hierarchies (MOD-16): entries get an optional parent entry of the same model and an order
   * among siblings. Absent when false.
   */
  hierarchical: v.optional(v.boolean()),
  /**
   * Variants (PERS-01, docs/VARIANTS.md): entries can have variants for segments, which override
   * the fields marked `variant`. Absent when false.
   */
  variants: v.optional(v.boolean())
});
var enumerationValueV = v.object({
  id: v.string(),
  apiId: v.string(),
  displayName: v.string()
});
var enumerationDefV = v.object({
  id: v.string(),
  apiId: v.string(),
  displayName: v.string(),
  values: v.array(enumerationValueV)
});
var taxonomyDefV = v.object({
  id: v.string(),
  apiId: v.string(),
  displayName: v.string(),
  description: v.optional(v.string())
});
var schemaSnapshotV = v.object({
  models: v.array(modelDefV),
  enumerations: v.array(enumerationDefV),
  /** Absent when the environment has none (never an empty array). */
  taxonomies: v.optional(v.array(taxonomyDefV))
});
var EMPTY_SNAPSHOT = { models: [], enumerations: [] };

// ../core/src/permissions.ts
var PERMISSIONS = [
  "project:admin",
  "members:manage",
  "settings:read",
  "settings:write",
  "audit:read",
  "schema:write",
  "environments:manage",
  "content:read",
  "content:create",
  "content:update",
  "content:delete",
  "content:publish"
];
var CONTENT_PERMISSIONS = PERMISSIONS.filter((permission) => permission.startsWith("content:"));
var SYSTEM_ROLES = {
  owner: { name: "Owner", permissions: PERMISSIONS },
  admin: { name: "Admin", permissions: PERMISSIONS },
  developer: {
    name: "Developer",
    permissions: PERMISSIONS.filter((p) => p !== "project:admin" && p !== "members:manage")
  },
  editor: { name: "Editor", permissions: [...CONTENT_PERMISSIONS, "settings:read"] },
  contributor: {
    name: "Contributor",
    permissions: ["content:read", "content:create", "content:update", "settings:read"]
  },
  viewer: { name: "Viewer", permissions: ["content:read"] }
};

// ../core/src/schemaLint.ts
var SCHEMA_LINT_RULES = {
  "missing-title": { severity: "warning", title: "Model without a title field" },
  "deep-nesting": { severity: "warning", title: "Deeply nested components" },
  "filterable-candidate": { severity: "info", title: "Field likely filtered but not filterable" },
  "unique-semantics": { severity: "warning", title: "Unique field that isn't an identifier" },
  "localized-unique": { severity: "warning", title: "Localized unique field" },
  "unused-component": { severity: "warning", title: "Unused component" },
  "unused-enumeration": { severity: "warning", title: "Unused enumeration" },
  "unused-taxonomy": { severity: "warning", title: "Unused taxonomy" },
  "one-way-reference": { severity: "info", title: "Reference without a way back" },
  "wide-model": { severity: "warning", title: "Very wide model" },
  naming: { severity: "warning", title: "Inconsistent apiId casing" },
  "rich-text-embeds": { severity: "info", title: "Rich text without embeds" },
  "required-without-initial": {
    severity: "info",
    title: "Required fields without initial values"
  },
  "required-not-editable": { severity: "error", title: "Required field editors can't fill" },
  "condition-not-editable": {
    severity: "warning",
    title: "Condition on a field editors can't set"
  },
  "condition-redundant": { severity: "info", title: "Required-when on an always required field" },
  "localized-inner-ignored": {
    severity: "info",
    title: "Localized fields inside a localized component field"
  },
  "localized-component-without-text": {
    severity: "info",
    title: "Localized component field without text"
  },
  "deprecated-in-use": { severity: "warning", title: "Deprecated field still in use" },
  "slug-path-in-hierarchy": { severity: "warning", title: "Path slug in a hierarchical model" }
};
var WIDE_MODEL_FIELDS = 60;
var MAX_COMPONENT_DEPTH = 3;
var LARGE_MODEL_ENTRIES = 500;
var FILTER_CANDIDATES = {
  slug: true,
  enum: true,
  boolean: true,
  date: true,
  datetime: true,
  taxonomy: true
};
var IDENTIFIER_TYPES = { slug: true, email: true, url: true };
var IDENTIFIER_NAME = /(slug|sku|code|key|handle|email|isbn|ean|upc|gtin|uuid|guid|id|ref|reference|number|no|username|login|domain|path|url|uri|hash)$/i;
var PASCAL_CASE = /^[A-Z][A-Za-z0-9]*$/;
var CAMEL_CASE = /^[a-z][A-Za-z0-9]*$/;
var SEVERITY_ORDER = { error: 0, warning: 1, info: 2 };
function lintSchema(snapshot, options = {}) {
  const findings = [];
  const counts = options.entryCounts ?? {};
  const modelsById = new Map(snapshot.models.map((model) => [model.id, model]));
  const add = (rule, finding) => {
    const { fix, severity, ...rest } = finding;
    findings.push({
      rule,
      severity: severity ?? SCHEMA_LINT_RULES[rule].severity,
      ...rest,
      // A fix is offered only when it applies cleanly to the schema as it is.
      ...fix && fixApplies(snapshot, fix.ops) ? { fix } : {}
    });
  };
  const allFields = snapshot.models.flatMap((model) => model.fields);
  const usedComponents = new Set(
    allFields.flatMap((field) => field.config?.allowedComponentIds ?? [])
  );
  const usedEnumerations = new Set(allFields.flatMap((field) => field.config?.enumerationId ?? []));
  const usedTaxonomies = new Set(allFields.flatMap((field) => field.config?.taxonomyId ?? []));
  const takenNames = /* @__PURE__ */ new Set([
    ...snapshot.models.flatMap((model) => [model.apiId, model.pluralApiId]),
    ...snapshot.enumerations.map((enumeration) => enumeration.apiId),
    ...(snapshot.taxonomies ?? []).map((taxonomy) => taxonomy.apiId)
  ]);
  for (const model of snapshot.models) {
    const modelId = model.id;
    const count = counts[modelId];
    const fieldTarget = (field) => `${model.apiId}.${field.apiId}`;
    const filterable = model.fields.filter((field) => field.filterable).length;
    if (model.kind === "model" && model.titleFieldId === void 0) {
      const candidate = model.fields.find((field) => field.type === "string" && !field.list);
      add("missing-title", {
        message: `${model.apiId} has no title field, so its entries show as ids in lists, pickers and search results`,
        hint: candidate ? `Make ${candidate.apiId} (or another single string field) the title field` : "Add a single string field, like title or name, and make it the title field",
        target: model.apiId,
        modelId,
        ...candidate ? {
          fix: {
            title: `Use ${model.apiId}.${candidate.apiId} as the title field`,
            ops: [{ op: "updateModel", modelId, patch: { titleFieldId: candidate.id } }]
          }
        } : {}
      });
    }
    if (model.kind !== "component") {
      const chain = deepestComponentChain(model, modelsById);
      if (chain.length - 1 > MAX_COMPONENT_DEPTH) {
        add("deep-nesting", {
          message: `${model.apiId} nests components ${chain.length - 1} levels deep (${chain.join(" \u2192 ")})`,
          hint: `Keep components at most ${MAX_COMPONENT_DEPTH} levels deep: flatten a level, or reference entries instead of embedding them`,
          target: model.apiId,
          modelId
        });
      }
    }
    if (model.fields.length > WIDE_MODEL_FIELDS) {
      add("wide-model", {
        message: `${model.apiId} has ${model.fields.length} fields`,
        hint: "Move related fields into components, or split the model; field groups (tabs, sections) make long forms easier to edit",
        target: model.apiId,
        modelId
      });
    }
    if (!PASCAL_CASE.test(model.apiId) || !PASCAL_CASE.test(model.pluralApiId)) {
      const apiId = toModelApiId(humanizeApiId(model.apiId));
      const pluralApiId = toModelApiId(humanizeApiId(model.pluralApiId));
      add("naming", {
        message: `${model.apiId} (plural ${model.pluralApiId}) isn't PascalCase like the other type names`,
        hint: `Rename it ${apiId} (plural ${pluralApiId}); API clients that use the old names need updating`,
        target: model.apiId,
        modelId,
        fix: {
          title: `Rename ${model.apiId} to ${apiId}`,
          ops: [{ op: "updateModel", modelId, patch: { apiId, pluralApiId } }]
        }
      });
    }
    const reported = /* @__PURE__ */ new Set();
    for (const field of model.fields) {
      if (field.type !== "reference" || model.kind === "component") continue;
      for (const targetId of field.config?.allowedModelIds ?? []) {
        const target = modelsById.get(targetId);
        if (!target || target.id === model.id || reported.has(target.id)) continue;
        const pointsBack = target.fields.some(
          (other) => other.type === "reference" && other.config?.allowedModelIds?.includes(model.id)
        );
        if (pointsBack) continue;
        reported.add(target.id);
        const inverseApiId = toFieldApiId(humanizeApiId(model.pluralApiId));
        const free = !isInverseField(field) && inverseApiId !== "" && !target.fields.some((other) => other.apiId === inverseApiId);
        add("one-way-reference", {
          message: `${fieldTarget(field)} points at ${target.apiId}, but nothing on ${target.apiId} leads back to ${model.pluralApiId}`,
          hint: `Find them by filtering ${model.pluralApiId} on ${field.apiId}; make the reference two-way (an inverse field on ${target.apiId}) only if editors or queries need the link from there`,
          target: fieldTarget(field),
          modelId,
          fieldId: field.id,
          ...free ? {
            fix: {
              title: `Add ${target.apiId}.${inverseApiId} as the inverse of ${fieldTarget(field)}`,
              ops: [
                {
                  op: "addField",
                  modelId: target.id,
                  field: {
                    id: newId("fld"),
                    apiId: inverseApiId,
                    displayName: humanizeApiId(model.pluralApiId),
                    type: "reference",
                    list: true,
                    required: false,
                    unique: false,
                    localized: false,
                    visibility: "readWrite",
                    filterable: false,
                    searchable: false,
                    config: {
                      allowedModelIds: [model.id],
                      inverseOf: { modelId: model.id, fieldId: field.id }
                    }
                  }
                }
              ]
            }
          } : {}
        });
      }
    }
    const referenceTargets = [
      ...new Set(
        model.fields.filter((field) => field.type === "reference").flatMap((field) => field.config?.allowedModelIds ?? []).filter((id) => modelsById.get(id)?.kind !== "component")
      )
    ];
    for (const field of model.fields) {
      const target = fieldTarget(field);
      const fieldId = field.id;
      if (FILTER_CANDIDATES[field.type] && !field.filterable && model.kind === "model" && (field.type === "slug" || (count ?? 0) >= LARGE_MODEL_ENTRIES)) {
        add("filterable-candidate", {
          message: field.type === "slug" ? `${target} is a slug but isn't filterable, so entries can't be looked up by it` : `${target} (${field.type}) isn't filterable, and ${model.apiId} has ${count}+ entries`,
          hint: "Make it filterable so the API can filter and sort by it with an index instead of refusing the query",
          target,
          modelId,
          fieldId,
          ...filterable < MAX_FILTERABLE_FIELDS_PER_MODEL ? {
            fix: {
              title: `Make ${target} filterable`,
              ops: [{ op: "updateField", modelId, fieldId, patch: { filterable: true } }]
            }
          } : {}
        });
      }
      if (field.unique && !IDENTIFIER_TYPES[field.type] && !IDENTIFIER_NAME.test(field.apiId)) {
        add("unique-semantics", {
          message: `${target} (${field.type}) is unique, so no two published entries may share it`,
          hint: "Uniqueness suits identifiers like slugs, SKUs or emails; for names and titles it blocks publishing look-alikes. Use a slug field for uniqueness instead",
          target,
          modelId,
          fieldId,
          fix: {
            title: `Make ${target} not unique`,
            ops: [{ op: "updateField", modelId, fieldId, patch: { unique: false } }]
          }
        });
      }
      if (field.unique && field.localized) {
        add("localized-unique", {
          message: `${target} is unique and localized: values are unique within each locale only`,
          hint: "Identifiers usually work across locales: make the field not localized, or keep it if each locale needs its own value (like localized slugs)",
          target,
          modelId,
          fieldId
        });
      }
      if (!CAMEL_CASE.test(field.apiId)) {
        const apiId = toFieldApiId(humanizeApiId(field.apiId));
        add("naming", {
          message: `${target} isn't camelCase like the other field names`,
          hint: `Rename it ${apiId}; API clients that use the old name need updating`,
          target,
          modelId,
          fieldId,
          ...apiId && !model.fields.some((other) => other.apiId === apiId) ? {
            fix: {
              title: `Rename ${target} to ${apiId}`,
              ops: [{ op: "updateField", modelId, fieldId, patch: { apiId } }]
            }
          } : {}
        });
      }
      if (field.type === "richText" && (field.config?.allowedModelIds ?? []).length === 0 && referenceTargets.length > 0) {
        const names = referenceTargets.map((id) => modelsById.get(id)?.apiId ?? id);
        add("rich-text-embeds", {
          message: `${target} can't embed entries, though ${model.apiId} references ${names.join(", ")}`,
          hint: `Allow embedding ${names.join(", ")} so editors can link them inline`,
          target,
          modelId,
          fieldId,
          fix: {
            title: `Let ${target} embed ${names.join(", ")}`,
            ops: [
              {
                op: "updateField",
                modelId,
                fieldId,
                patch: { config: { ...field.config, allowedModelIds: referenceTargets } }
              }
            ]
          }
        });
      }
      const requiredSometimes = field.required || field.config?.requiredWhen !== void 0;
      if (requiredSometimes && field.visibility !== "readWrite" && field.initialValue === void 0) {
        add("required-not-editable", {
          severity: field.visibility === "hidden" ? "error" : "warning",
          message: `${target} is required but ${field.visibility === "hidden" ? "hidden from" : `${field.visibility === "readOnly" ? "read-only" : "API-only"} in`} the Studio, so editors can't publish without an API client filling it`,
          hint: "Give it an initial value, make it editable, or make it optional",
          target,
          modelId,
          fieldId,
          fix: {
            title: `Make ${target} editable`,
            ops: [{ op: "updateField", modelId, fieldId, patch: { visibility: "readWrite" } }]
          }
        });
      }
      if (model.hierarchical && hierarchySlugField(model)?.id === field.id && field.config?.slugTemplate?.includes("/")) {
        add("slug-path-in-hierarchy", {
          message: `${target}'s template makes slugs with "/", but ${model.apiId} is hierarchical: an entry's path is built from its ancestors, and uses only the last segment of each slug`,
          hint: 'Take the "/" parts out of the template and let parent entries build the path, or turn the hierarchy off',
          target,
          modelId,
          fieldId
        });
      }
      if (field.deprecated) {
        const dependants = [
          ...field.required ? ["it's required to publish"] : [],
          ...model.titleFieldId === field.id ? ["it's the title field"] : [],
          ...model.fields.filter(
            (other) => other.config?.slugSourceFieldId === field.id || other.config?.slugTemplate?.includes(field.id) || conditionFieldIds(other).includes(field.id)
          ).map((other) => `${model.apiId}.${other.apiId} is built or shown from it`)
        ];
        if (dependants.length > 0) {
          add("deprecated-in-use", {
            message: `${target} is deprecated, but ${dependants.join("; ")}`,
            hint: "Make it optional and move what depends on it to its replacement before removing it",
            target,
            modelId,
            fieldId,
            ...field.required ? {
              fix: {
                title: `Make ${target} optional`,
                ops: [{ op: "updateField", modelId, fieldId, patch: { required: false } }]
              }
            } : {}
          });
        }
      }
      for (const sourceId of new Set(conditionFieldIds(field))) {
        const source = model.fields.find((other) => other.id === sourceId);
        if (!source || source.visibility === "readWrite") continue;
        add("condition-not-editable", {
          message: `${target} depends on ${model.apiId}.${source.apiId}, which editors can't change in the Studio (${source.visibility})`,
          hint: "Make the field the condition reads editable, or base the condition on another field",
          target,
          modelId,
          fieldId
        });
      }
      if (field.required && field.config?.requiredWhen) {
        const { requiredWhen: _redundant, ...config } = field.config;
        add("condition-redundant", {
          message: `${target} is always required, so its "required when" condition has no effect`,
          hint: "Remove the condition, or make the field optional so the condition decides",
          target,
          modelId,
          fieldId,
          fix: {
            title: `Remove ${target}'s required-when condition`,
            ops: [
              {
                op: "updateField",
                modelId,
                fieldId,
                patch: { config: Object.keys(config).length > 0 ? config : null }
              }
            ]
          }
        });
      }
      if (field.type === "component" && field.localized) {
        const below = componentsBelow(field, modelsById);
        const inner = below.flatMap(
          (component) => component.fields.filter((candidate) => candidate.localized).map((candidate) => `${component.apiId}.${candidate.apiId}`)
        );
        if (inner.length > 0) {
          add("localized-inner-ignored", {
            message: `${target} is localized, so each locale has its own items: the localized flag of ${inner.join(", ")} has no effect in it`,
            hint: "That's fine where the component is also used by shared component fields. Otherwise make the field shared (not localized) to share the items and translate only those inner fields",
            target,
            modelId,
            fieldId
          });
        }
        const hasText = below.some(
          (component) => component.fields.some((candidate) => TEXT_TYPES2[candidate.type])
        );
        if (!hasText) {
          add("localized-component-without-text", {
            message: `${target} is localized, but its components have no text to translate: each locale keeps its own copy of the same items`,
            hint: "Make the field shared (not localized) so every locale uses the same items; localize inner fields that need translating",
            target,
            modelId,
            fieldId,
            fix: {
              title: `Share ${target}'s items across locales`,
              ops: [{ op: "updateField", modelId, fieldId, patch: { localized: false } }]
            }
          });
        }
      }
    }
    const requiredBare = model.fields.filter(
      (field) => field.required && field.initialValue === void 0
    );
    if (requiredBare.length > 0 && count !== void 0 && count > 0) {
      add("required-without-initial", {
        message: `${model.apiId} has ${count === 1 ? "an entry" : `${count} entries`}, and ${requiredBare.map((field) => field.apiId).join(", ")} ${requiredBare.length === 1 ? "is" : "are"} required without an initial value`,
        hint: "Entries saved before a field became required may lack a value and can't be republished until someone fills it; give new required fields an initial value",
        target: model.apiId,
        modelId
      });
    }
    if (model.kind === "component" && !usedComponents.has(model.id)) {
      add("unused-component", {
        message: `No field uses the component ${model.apiId}`,
        hint: "Add it to a component field, or delete it",
        target: model.apiId,
        modelId,
        fix: { title: `Delete component ${model.apiId}`, ops: [{ op: "deleteModel", modelId }] }
      });
    }
  }
  for (const enumeration of snapshot.enumerations) {
    if (!PASCAL_CASE.test(enumeration.apiId)) {
      const apiId = toModelApiId(humanizeApiId(enumeration.apiId));
      add("naming", {
        message: `Enumeration ${enumeration.apiId} isn't PascalCase like the other type names`,
        hint: `Rename it ${apiId}; API clients that use the old name need updating`,
        target: enumeration.apiId,
        enumerationId: enumeration.id,
        ...!takenNames.has(apiId) ? {
          fix: {
            title: `Rename ${enumeration.apiId} to ${apiId}`,
            ops: [{ op: "updateEnumeration", enumerationId: enumeration.id, patch: { apiId } }]
          }
        } : {}
      });
    }
    const styles = new Set(enumeration.values.map((value) => caseStyle(value.apiId)));
    if (styles.size > 1) {
      add("naming", {
        message: `Values of ${enumeration.apiId} mix naming styles (${enumeration.values.map((value) => value.apiId).join(", ")})`,
        hint: "Pick one style for the values, like camelCase or UPPER_CASE; renaming a value changes what the API returns",
        target: enumeration.apiId,
        enumerationId: enumeration.id
      });
    }
    if (!usedEnumerations.has(enumeration.id)) {
      add("unused-enumeration", {
        message: `No enum field uses the enumeration ${enumeration.apiId}`,
        hint: "Use it in an enum field, or delete it",
        target: enumeration.apiId,
        enumerationId: enumeration.id,
        fix: {
          title: `Delete enumeration ${enumeration.apiId}`,
          ops: [{ op: "deleteEnumeration", enumerationId: enumeration.id }]
        }
      });
    }
  }
  for (const taxonomy of snapshot.taxonomies ?? []) {
    if (usedTaxonomies.has(taxonomy.id)) continue;
    add("unused-taxonomy", {
      message: `No taxonomy field uses the taxonomy ${taxonomy.apiId}`,
      hint: "Add a taxonomy field that uses it, or delete it (its terms go with it)",
      target: taxonomy.apiId,
      taxonomyId: taxonomy.id,
      fix: {
        title: `Delete taxonomy ${taxonomy.apiId} and its terms`,
        ops: [{ op: "deleteTaxonomy", taxonomyId: taxonomy.id }]
      }
    });
  }
  return findings.map((finding, index) => ({ finding, index })).sort(
    (a, b3) => SEVERITY_ORDER[a.finding.severity] - SEVERITY_ORDER[b3.finding.severity] || a.index - b3.index
  ).map(({ finding }) => finding);
}
var TEXT_TYPES2 = {
  string: true,
  text: true,
  markdown: true,
  richText: true
};
function componentsBelow(field, modelsById) {
  const found = /* @__PURE__ */ new Map();
  const visit2 = (current) => {
    for (const id of current.config?.allowedComponentIds ?? []) {
      const component = modelsById.get(id);
      if (!component || found.has(id)) continue;
      found.set(id, component);
      for (const inner of component.fields) if (inner.type === "component") visit2(inner);
    }
  };
  visit2(field);
  return [...found.values()];
}
function deepestComponentChain(model, modelsById) {
  const walk = (current, seen) => {
    let deepest = [];
    for (const field of current.fields) {
      if (field.type !== "component") continue;
      for (const id of field.config?.allowedComponentIds ?? []) {
        const child = modelsById.get(id);
        if (!child || seen.has(id)) continue;
        const chain = walk(child, /* @__PURE__ */ new Set([...seen, id]));
        if (chain.length > deepest.length) deepest = chain;
      }
    }
    return [current.apiId, ...deepest];
  };
  return walk(model, /* @__PURE__ */ new Set([model.id]));
}
function caseStyle(apiId) {
  if (/^[A-Z0-9_]+$/.test(apiId)) return "upper";
  if (apiId.includes("_")) return "snake";
  if (/^[A-Z]/.test(apiId)) return "pascal";
  return "camel";
}
function fixApplies(snapshot, ops) {
  try {
    applyOps(snapshot, ops);
    return true;
  } catch {
    return false;
  }
}
function lintSummary(findings) {
  const summary = { error: 0, warning: 0, info: 0 };
  for (const finding of findings) summary[finding.severity] += 1;
  return summary;
}

// ../core/src/schemaPlan.ts
function planSchema(current, desired, migrationValues = {}) {
  const ops = diffSchemas(current, desired).map((op) => {
    if (op.op === "addField" && op.field.required) {
      const value = migrationValues[op.field.id];
      return value === void 0 ? op : { ...op, migrationValue: value };
    }
    if (op.op === "updateField" && op.patch.required === true) {
      const value = migrationValues[op.fieldId];
      return value === void 0 ? op : { ...op, migrationValue: value };
    }
    return op;
  });
  applyOps(current, ops);
  return { ops, destructive: ops.filter((op) => isDestructiveOp(op, current)) };
}

// ../core/src/translationFiles.ts
var TRANSLATION_FORMATS = ["xliff2", "xliff12", "csv"];

// ../core/src/webhooks.ts
var WEBHOOK_EVENTS = [
  "entry.create",
  "entry.update",
  "entry.publish",
  "entry.unpublish",
  "entry.delete",
  "entry.transition",
  /** An entry's variant was published to, or removed from, a stage, or deleted (PERS-01). */
  "variant.publish",
  "variant.unpublish",
  "variant.delete",
  "asset.create",
  /** An asset's file was replaced, keeping its id and URL (docs/ASSETS.md). */
  "asset.replace",
  "asset.delete",
  /** An environment alias was promoted or rolled back to another environment (ENV-02). */
  "environment.promote",
  /** A task was created, or marked done (COL-04, docs/COLLABORATION.md). */
  "task.create",
  "task.complete"
];
var SIGNATURE_HEADER = "Zelto-Signature";
var hex = (bytes) => Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
async function hmacHex(secret, message) {
  const encoder3 = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder3.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  return hex(await crypto.subtle.sign("HMAC", key, encoder3.encode(message)));
}
async function signWebhook(secret, timestamp, body) {
  return `t=${timestamp},v1=${await hmacHex(secret, `${timestamp}.${body}`)}`;
}

// ../management/src/http.ts
var DEFAULT_RETRIES = 3;
var DEFAULT_MAX_WAIT_MS = 6e4;
function retryDelay(response, attempt) {
  const header = response.headers.get("Retry-After")?.trim();
  if (header) {
    if (/^\d+$/.test(header)) return Number(header) * 1e3;
    const date = Date.parse(header);
    if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  }
  return 1e3 * 2 ** attempt;
}
async function send(remote, path, init) {
  const fetchImpl = remote.fetch ?? fetch;
  const url = new URL(path, remote.url);
  const retries = remote.retry === false ? 0 : remote.retry?.retries ?? DEFAULT_RETRIES;
  const maxWaitMs = remote.retry === false ? 0 : remote.retry?.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  for (let attempt = 0; ; attempt++) {
    const response = await fetchImpl(url, init);
    if (response.status !== 429 || attempt >= retries) return response;
    const wait = retryDelay(response, attempt);
    if (wait > maxWaitMs) return response;
    await response.body?.cancel();
    await new Promise((resolve4) => setTimeout(resolve4, wait));
  }
}
var ApiError = class extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
    this.name = "ApiError";
  }
};
function errorOf(status, body, text2) {
  const error = typeof body === "object" && body !== null && "error" in body ? body.error : void 0;
  if (typeof error === "object" && error !== null && "code" in error && "message" in error) {
    return new ApiError(
      status,
      String(error.code),
      String(error.message),
      "details" in error ? error.details : void 0
    );
  }
  return new ApiError(status, "HTTP_ERROR", `${status} ${text2.slice(0, 200)}`);
}
async function call(remote, path, init = {}) {
  const response = await send(remote, path, {
    ...init,
    headers: {
      Authorization: `Bearer ${remote.token}`,
      "Content-Type": "application/json",
      ...init.headers
    }
  });
  const text2 = await response.text();
  let body;
  try {
    body = JSON.parse(text2);
  } catch {
    body = void 0;
  }
  if (!response.ok) throw errorOf(response.status, body, text2);
  const value = body;
  return value;
}
var post = (remote, path, body) => call(remote, `/management/v1/${path}`, { method: "POST", body: JSON.stringify(body) });
async function fetchText(remote, path) {
  const response = await send(remote, path, {
    headers: { Authorization: `Bearer ${remote.token}` }
  });
  const text2 = await response.text();
  if (!response.ok) {
    let body;
    try {
      body = JSON.parse(text2);
    } catch {
      body = void 0;
    }
    throw errorOf(response.status, body, text2);
  }
  return text2;
}

// ../management/src/environments.ts
var listEnvironments = (remote) => call(remote, "/management/v1/environments");
var cloneEnvironment = (remote, clone) => post(
  remote,
  "environments/clone",
  clone
);
var cloneStatus = async (remote, id) => (await call(
  remote,
  `/management/v1/environments/clone?id=${encodeURIComponent(id)}`
)).clone;
var promoteAlias = (remote, alias, environment) => post(remote, "aliases/promote", { alias, environment });
var rollbackAlias = (remote, alias) => post(remote, "aliases/rollback", { alias });
var schemaDiff = (remote, from, to) => call(remote, `/management/v1/schema/diff?${new URLSearchParams({ from, to })}`);
var proposeSchemaDiff = (remote, diff) => post(
  remote,
  "schema/diff",
  diff
);

// ../management/src/schema.ts
var fetchSchema = (remote) => call(remote, "/management/v1/schema");
var applyPlan = (remote, plan) => call(remote, "/management/v1/schema/apply", {
  method: "POST",
  body: JSON.stringify(plan)
});
var fetchSdl = (remote) => fetchText(remote, "/graphql/schema.graphql");

// ../management/src/settings.ts
var fetchSettings = (remote) => call(remote, "/management/v1/settings");
var applySettings = (remote, plan) => call(
  remote,
  "/management/v1/settings/apply",
  { method: "POST", body: JSON.stringify(plan) }
);

// src/codegen.ts
function printConfig(snapshot, settings = {}, kept = { statements: [], properties: [] }) {
  const config = {
    ...snapshot.enumerations.length > 0 ? { enumerations: snapshot.enumerations.map(toEnumerationInput) } : {},
    ...snapshot.taxonomies?.length ? {
      taxonomies: snapshot.taxonomies.map(
        (taxonomy) => ({
          id: taxonomy.id,
          apiId: taxonomy.apiId,
          ...taxonomy.displayName !== humanizeApiId(taxonomy.apiId) ? { displayName: taxonomy.displayName } : {},
          ...taxonomy.description !== void 0 ? { description: taxonomy.description } : {}
        })
      )
    } : {},
    models: snapshot.models.map((model) => toModelInput(model, snapshot)),
    ...settings
  };
  const body = kept.properties.length === 0 ? printValue(config, 0) : `{
${[
    ...Object.entries(config).filter(([, value]) => value !== void 0).map(([key, value]) => `${key}: ${printValue(value, 2)}`),
    ...kept.properties
  ].map((entry) => `  ${entry},`).join("\n")}
}`;
  return [
    "// Schema and settings as code: `zelto plan` shows what `zelto apply` would change.",
    'import { defineConfig } from "@zelto/cli";',
    ...kept.statements.length > 0 ? ["", ...kept.statements] : [],
    "",
    `export default defineConfig(${body});`,
    ""
  ].join("\n");
}
function toEnumerationInput(enumeration) {
  const input = {
    id: enumeration.id,
    apiId: enumeration.apiId,
    ...enumeration.displayName !== humanizeApiId(enumeration.apiId) ? { displayName: enumeration.displayName } : {},
    values: enumeration.values.map((value) => ({
      id: value.id,
      apiId: value.apiId,
      ...value.displayName !== value.apiId ? { displayName: value.displayName } : {}
    }))
  };
  return input;
}
function toModelInput(model, snapshot) {
  const titleField = model.fields.find((field) => field.id === model.titleFieldId);
  return {
    id: model.id,
    apiId: model.apiId,
    ...model.pluralApiId !== pluralize(model.apiId) ? { pluralApiId: model.pluralApiId } : {},
    ...model.displayName !== humanizeApiId(model.apiId) ? { displayName: model.displayName } : {},
    ...model.description !== void 0 ? { description: model.description } : {},
    ...model.kind !== "model" ? { kind: model.kind } : {},
    ...model.hierarchical ? { hierarchical: true } : {},
    ...model.variants ? { variants: true } : {},
    ...titleField ? { titleField: titleField.apiId } : {},
    ...model.groups ? {
      groups: model.groups.map(
        (group) => ({
          id: group.id,
          apiId: group.apiId,
          ...group.displayName !== humanizeApiId(group.apiId) ? { displayName: group.displayName } : {},
          kind: group.kind,
          ...group.description !== void 0 ? { description: group.description } : {},
          ...group.collapsed !== void 0 ? { collapsed: group.collapsed } : {}
        })
      )
    } : {},
    fields: model.fields.map((field) => toFieldInput(field, model, snapshot))
  };
}
function toFieldInput(field, model, snapshot) {
  const modelApiId = (id) => snapshot.models.find((candidate) => candidate.id === id)?.apiId ?? id;
  const { config } = field;
  const enumeration = snapshot.enumerations.find((e) => e.id === config?.enumerationId);
  const taxonomy = snapshot.taxonomies?.find((t) => t.id === config?.taxonomyId);
  const slugSource = model.fields.find((f) => f.id === config?.slugSourceFieldId);
  const codeLanguage = CODE_LANGUAGES.find((language) => language === config?.codeLanguage);
  const group = model.groups?.find((candidate) => candidate.id === field.groupId);
  const inverseOwner = snapshot.models.find((m) => m.id === config?.inverseOf?.modelId);
  const inverseField = inverseOwner?.fields.find((f) => f.id === config?.inverseOf?.fieldId);
  const condition = (input) => {
    const rules = input.rules.map(
      (rule) => ({
        field: model.fields.find((f) => f.id === rule.fieldId)?.apiId ?? rule.fieldId,
        op: rule.op,
        ...rule.value !== void 0 ? { value: rule.value } : {}
      })
    );
    const [only] = rules;
    if (only && rules.length === 1 && input.match === "all") return only;
    return input.match === "all" ? { all: rules } : { any: rules };
  };
  const flags = ["list", "required", "unique", "localized", "filterable", "searchable", "variant"].filter((flag) => field[flag]).map((flag) => [flag, true]);
  return {
    id: field.id,
    apiId: field.apiId,
    ...field.displayName !== humanizeApiId(field.apiId) ? { displayName: field.displayName } : {},
    ...field.description !== void 0 ? { description: field.description } : {},
    ...field.placeholder !== void 0 ? { placeholder: field.placeholder } : {},
    ...field.aiInstructions !== void 0 ? { aiInstructions: field.aiInstructions } : {},
    ...field.deprecated ? { deprecated: true } : {},
    ...field.deprecationReason !== void 0 ? { deprecationReason: field.deprecationReason } : {},
    type: field.type,
    ...Object.fromEntries(flags),
    ...field.visibility !== "readWrite" ? { visibility: field.visibility } : {},
    ...field.initialValue !== void 0 ? { initialValue: field.initialValue } : {},
    ...field.validations ? { validations: field.validations } : {},
    // Two-way references: an inverse field names its owning field; its model follows from it.
    ...inverseOwner && inverseField ? { inverseOf: `${inverseOwner.apiId}.${inverseField.apiId}` } : config?.allowedModelIds ? { models: config.allowedModelIds.map(modelApiId) } : {},
    ...config?.allowedComponentIds ? { components: config.allowedComponentIds.map(modelApiId) } : {},
    ...enumeration ? { enumeration: enumeration.apiId } : {},
    ...taxonomy ? { taxonomy: taxonomy.apiId } : {},
    ...config?.leafOnly ? { leafOnly: true } : {},
    ...config?.rootTermId ? { rootTerm: config.rootTermId } : {},
    ...config?.stega === void 0 ? {} : { stega: config.stega },
    ...slugSource ? { slugSource: slugSource.apiId } : {},
    ...config?.slugTemplate ? { slugTemplate: slugTemplateToApiIds(model, snapshot, config.slugTemplate) } : {},
    ...config?.jsonSchema !== void 0 ? { jsonSchema: JSON.parse(config.jsonSchema) } : {},
    ...codeLanguage ? { codeLanguage } : {},
    ...config?.assetRules ? { assetRules: config.assetRules } : {},
    ...config?.allowedMimeTypes ? { mimeTypes: config.allowedMimeTypes } : {},
    ...config?.allowAssetEmbeds ? { assetEmbeds: true } : {},
    ...config?.remoteSourceId ? { remoteSource: config.remoteSourceId } : {},
    ...config?.remoteType ? { remoteType: config.remoteType } : {},
    ...config?.remoteRequest ? { remoteRequest: config.remoteRequest } : {},
    ...group ? { group: group.apiId } : {},
    ...config?.showWhen ? { showWhen: condition(config.showWhen) } : {},
    ...config?.requiredWhen ? { requiredWhen: condition(config.requiredWhen) } : {}
  };
}
var LINE_WIDTH = 100;
var IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
function printValue(value, indent) {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  const entries = Array.isArray(value) ? value.map((item) => printValue(item, indent + 2)) : Object.entries(value).filter(([, item]) => item !== void 0).map(
    ([key, item]) => `${IDENTIFIER.test(key) ? key : JSON.stringify(key)}: ${printValue(item, indent + 2)}`
  );
  const [open, close] = Array.isArray(value) ? ["[", "]"] : ["{", "}"];
  if (entries.length === 0) return `${open}${close}`;
  const inline = Array.isArray(value) ? `[${entries.join(", ")}]` : `{ ${entries.join(", ")} }`;
  if (!inline.includes("\n") && indent + inline.length <= LINE_WIDTH) return inline;
  const pad = " ".repeat(indent + 2);
  return `${open}
${entries.map((entry) => `${pad}${entry},`).join("\n")}
${" ".repeat(indent)}${close}`;
}

// src/environments.ts
import { createHash } from "node:crypto";
import { readdir as readdir2, readFile as readFile3, stat as stat2, writeFile as writeFile2 } from "node:fs/promises";
import { basename, extname, join as join2 } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs as parseArgs2 } from "node:util";

// src/transfer.ts
import { readFile as readFile2 } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";

// ../../node_modules/.pnpm/convex-helpers@0.1.138_@standard-schema+spec@1.1.0_convex@1.51.1_react@19.3.1__prettier_1d347ec9e6c1c87b26c0955b4ff94faf/node_modules/convex-helpers/dist/validators.js
import { asObjectValidator, v as v2 } from "convex/values";

// ../../node_modules/.pnpm/convex-helpers@0.1.138_@standard-schema+spec@1.1.0_convex@1.51.1_react@19.3.1__prettier_1d347ec9e6c1c87b26c0955b4ff94faf/node_modules/convex-helpers/dist/index.js
var _error = Symbol();

// ../../node_modules/.pnpm/convex-helpers@0.1.138_@standard-schema+spec@1.1.0_convex@1.51.1_react@19.3.1__prettier_1d347ec9e6c1c87b26c0955b4ff94faf/node_modules/convex-helpers/dist/validators.js
var deprecated = v2.optional(v2.any());
var ValidationError = class extends Error {
  expected;
  got;
  path;
  constructor(expected, got, path) {
    const message = `Validator error${path ? ` for ${path}` : ""}: Expected \`${expected}\`, got \`${got}\``;
    super(message);
    this.expected = expected;
    this.got = got;
    this.path = path;
    this.name = "ValidationError";
  }
};
function validate(validator, value, opts) {
  let valid = true;
  let expected = validator.kind === "function" ? "function handle" : validator.kind;
  let got;
  if (value === void 0) {
    if (validator.isOptional !== "optional") {
      valid = false;
    }
  } else {
    switch (validator.kind) {
      case "null": {
        if (value !== null) {
          valid = false;
        }
        break;
      }
      case "float64": {
        if (typeof value !== "number") {
          expected = "number";
          valid = false;
        }
        break;
      }
      case "int64": {
        if (typeof value !== "bigint") {
          expected = "bigint";
          valid = false;
        }
        break;
      }
      case "boolean": {
        if (typeof value !== "boolean") {
          valid = false;
        }
        break;
      }
      case "string": {
        if (typeof value !== "string") {
          valid = false;
        }
        break;
      }
      case "function": {
        valid = typeof value === "string" && value.startsWith("function://");
        break;
      }
      case "bytes": {
        if (!(value instanceof ArrayBuffer)) {
          valid = false;
        }
        break;
      }
      case "any": {
        break;
      }
      case "literal": {
        if (value !== validator.value) {
          valid = false;
          expected = validator.value;
          if (["string", "number", "boolean", "bigint"].includes(typeof value)) {
            got = `"${value}"`;
          }
        }
        break;
      }
      case "id": {
        if (typeof value !== "string") {
          valid = false;
        } else if (opts?.db) {
          expected = `Id<${validator.tableName}>`;
          const id = validator.tableName.startsWith("_") ? opts.db.system.normalizeId(validator.tableName, value) : opts.db.normalizeId(validator.tableName, value);
          if (!id) {
            valid = false;
          }
        }
        break;
      }
      case "array": {
        if (!Array.isArray(value)) {
          valid = false;
          break;
        }
        for (const [index, v4] of value.entries()) {
          const path = `${opts?._pathPrefix ?? ""}[${index}]`;
          valid = validate(validator.element, v4, {
            ...opts,
            _pathPrefix: path
          });
          if (!valid) {
            expected = validator.element.kind;
            break;
          }
        }
        break;
      }
      case "object": {
        if (typeof value !== "object" || value === null) {
          valid = false;
          break;
        }
        if (!isSimpleObject(value)) {
          const prototype = Object.getPrototypeOf(value);
          expected = (prototype?.constructor?.name ?? typeof prototype) || "object";
          valid = false;
          break;
        }
        for (const [k, fieldValidator] of Object.entries(validator.fields)) {
          const fieldValue = hasOwn(value, k) ? value[k] : void 0;
          valid = validate(fieldValidator, fieldValue, {
            ...opts,
            _pathPrefix: appendPath(opts, k)
          });
          if (!valid) {
            break;
          }
        }
        if (!opts?.allowUnknownFields) {
          for (const k of Object.keys(value)) {
            if (!hasOwn(validator.fields, k) && value[k] !== void 0) {
              if (opts?.throw) {
                throw new ValidationError("nothing", typeof value[k], appendPath(opts, k));
              }
              valid = false;
              break;
            }
          }
        }
        break;
      }
      case "union": {
        valid = false;
        let error;
        for (const member of validator.members) {
          try {
            if (validate(member, value, opts)) {
              valid = true;
              break;
            }
          } catch (e) {
            error = e;
          }
        }
        if (!valid && error) {
          throw error;
        }
        break;
      }
      case "record": {
        if (typeof value !== "object" || value === null) {
          valid = false;
          break;
        }
        if (!isSimpleObject(value)) {
          got = Object.getPrototypeOf(value)?.constructor?.name || typeof value;
          valid = false;
          break;
        }
        for (const [k, fieldValue] of Object.entries(value)) {
          if (fieldValue === void 0) {
            continue;
          }
          valid = validate(validator.key, k, {
            ...opts,
            _pathPrefix: appendPath(opts, k)
          });
          if (!valid) {
            expected = validator.key.kind;
            break;
          }
          valid = validate(validator.value, fieldValue, {
            ...opts,
            _pathPrefix: appendPath(opts, k)
          });
          if (!valid) {
            expected = validator.value.kind;
            break;
          }
        }
        break;
      }
    }
  }
  if (!valid && opts?.throw) {
    throw new ValidationError(expected, got ?? (value === null ? "null" : typeof value), opts?._pathPrefix);
  }
  return valid;
}
function isSimpleObject(value) {
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype || // Objects generated from other contexts (e.g. across Node.js `vm` modules) will not satisfy the previous
  // conditions but are still simple objects.
  prototype?.constructor?.name === "Object";
}
function hasOwn(target, key) {
  return Object.prototype.hasOwnProperty.call(target, key);
}
function appendPath(opts, path) {
  return opts?._pathPrefix ? `${opts._pathPrefix}.${path}` : path;
}

// ../importers/src/guards.ts
var isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
var arrayOf = (value) => Array.isArray(value) ? value : [];
var stringOf = (value) => typeof value === "string" ? value : void 0;

// ../importers/src/bundle.ts
var BUNDLE_FORMAT = "zelto-bundle";
var BUNDLE_VERSION = 5;
var ASSET_VISIBILITIES = ["public", "private", "draft"];
var NEUTRAL_LOCALE = "*";
var BundleError = class extends Error {
};
var encoder = new TextEncoder();
var decoder = new TextDecoder();
function makeManifest(source, parts) {
  return {
    format: BUNDLE_FORMAT,
    version: BUNDLE_VERSION,
    createdAt: (/* @__PURE__ */ new Date()).toISOString(),
    source,
    counts: {
      models: parts.schema.models.length,
      enumerations: parts.schema.enumerations.length,
      entries: parts.entries.length,
      assets: parts.assets.length,
      terms: parts.terms?.length ?? 0
    }
  };
}
var jsonl = (rows) => rows.map((row) => `${JSON.stringify(row)}
`).join("");
function bundleFiles(bundle) {
  const manifest = makeManifest(bundle.manifest.source, bundle);
  return {
    "manifest.json": encoder.encode(`${JSON.stringify(manifest, null, 2)}
`),
    "schema.json": encoder.encode(`${JSON.stringify(bundle.schema, null, 2)}
`),
    "environment.json": encoder.encode(`${JSON.stringify(bundle.environment, null, 2)}
`),
    "entries.jsonl": encoder.encode(jsonl(bundle.entries)),
    "assets.jsonl": encoder.encode(jsonl(bundle.assets)),
    "terms.jsonl": encoder.encode(jsonl(orderTerms(bundle.terms ?? []))),
    ...bundle.files
  };
}
function orderTerms(terms) {
  const ids = new Set(terms.map((term) => term.id));
  const children = /* @__PURE__ */ new Map();
  for (const term of terms) {
    const parent = term.parent !== null && ids.has(term.parent) ? term.parent : null;
    const siblings = children.get(parent);
    if (siblings) siblings.push(term);
    else children.set(parent, [term]);
  }
  const ordered = [];
  const visit2 = (parent) => {
    const level = (children.get(parent) ?? []).sort((a, b3) => a.position - b3.position);
    for (const term of level) {
      ordered.push(term);
      visit2(term.id);
    }
  };
  visit2(null);
  return ordered;
}
function parseJson(files, path) {
  const bytes = files[path];
  if (!bytes) throw new BundleError(`The bundle has no ${path}`);
  try {
    return JSON.parse(decoder.decode(bytes));
  } catch (error) {
    throw new BundleError(`${path} isn't valid JSON: ${error.message}`);
  }
}
function parseJsonl(files, path) {
  const bytes = files[path];
  if (!bytes) return [];
  return decoder.decode(bytes).split("\n").flatMap((line, index) => {
    if (!line.trim()) return [];
    try {
      return [JSON.parse(line)];
    } catch {
      throw new BundleError(`${path} line ${index + 1} isn't valid JSON`);
    }
  });
}
function readBundle(files) {
  const manifest = parseJson(files, "manifest.json");
  if (!isRecord(manifest) || manifest.format !== BUNDLE_FORMAT) {
    throw new BundleError("manifest.json isn't a Zelto bundle manifest");
  }
  if (typeof manifest.version !== "number" || manifest.version > BUNDLE_VERSION) {
    throw new BundleError(
      `The bundle is format version ${String(manifest.version)}; this version of Zelto reads up to ${BUNDLE_VERSION}`
    );
  }
  if (!isRecord(manifest.source) || typeof manifest.source.id !== "string") {
    throw new BundleError("manifest.json has no source id");
  }
  const schema = parseJson(files, "schema.json");
  if (!validate(schemaSnapshotV, schema)) {
    throw new BundleError("schema.json isn't a Zelto schema snapshot");
  }
  const environment = parseJson(files, "environment.json");
  if (!isRecord(environment) || typeof environment.defaultLocale !== "string" || !Array.isArray(environment.locales) || !Array.isArray(environment.stages)) {
    throw new BundleError("environment.json needs defaultLocale, locales and stages");
  }
  const entries = parseJsonl(files, "entries.jsonl");
  for (const [index, entry] of entries.entries()) {
    if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.model !== "string" || !isRecord(entry.documents)) {
      throw new BundleError(`entries.jsonl line ${index + 1} needs id, model and documents`);
    }
    if (entry.variants !== void 0 && (!Array.isArray(entry.variants) || !entry.variants.every(
      (variant) => isRecord(variant) && typeof variant.id === "string" && Array.isArray(variant.segments) && variant.segments.every((segment) => typeof segment === "string") && isRecord(variant.documents)
    ))) {
      throw new BundleError(
        `entries.jsonl line ${index + 1} has variants without id, segments and documents`
      );
    }
  }
  const assets = parseJsonl(files, "assets.jsonl");
  for (const [index, asset] of assets.entries()) {
    if (!isRecord(asset) || typeof asset.id !== "string" || typeof asset.fileName !== "string" || typeof asset.mimeType !== "string") {
      throw new BundleError(`assets.jsonl line ${index + 1} needs id, fileName and mimeType`);
    }
    if (asset.visibility !== void 0 && !ASSET_VISIBILITIES.some((visibility) => visibility === asset.visibility)) {
      throw new BundleError(
        `assets.jsonl line ${index + 1} has a visibility other than ${ASSET_VISIBILITIES.join(", ")}`
      );
    }
  }
  const terms = parseJsonl(files, "terms.jsonl");
  for (const [index, term] of terms.entries()) {
    if (!isRecord(term) || typeof term.id !== "string" || typeof term.taxonomy !== "string" || typeof term.apiId !== "string" || typeof term.name !== "string" || term.parent !== null && typeof term.parent !== "string" || typeof term.position !== "number") {
      throw new BundleError(
        `terms.jsonl line ${index + 1} needs id, taxonomy, apiId, name, parent and position`
      );
    }
  }
  const assetFiles = Object.fromEntries(
    Object.entries(files).filter(([path]) => path.startsWith("assets/"))
  );
  return {
    manifest,
    schema,
    environment,
    entries,
    assets,
    terms,
    files: assetFiles
  };
}
async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
async function addAssetFile(bundle, asset, bytes) {
  const sha256 = await sha256Hex(bytes);
  const path = `assets/${sha256}`;
  bundle.files[path] = bytes;
  asset.sha256 = sha256;
  asset.file = path;
  asset.size = bytes.byteLength;
}
async function finalizeAssetFiles(bundle) {
  const files = {};
  for (const asset of bundle.assets) {
    const bytes = asset.file ? bundle.files[asset.file] : void 0;
    if (bytes) await addAssetFile({ files }, asset, bytes);
  }
  bundle.files = files;
}

// ../importers/src/importer.ts
var DRAFT = "DRAFT";
var PUBLISHED = "PUBLISHED";
var DEFAULT_STAGES = [
  { apiId: DRAFT, displayName: "Draft" },
  { apiId: PUBLISHED, displayName: "Published" }
];
function setValue(entry, stage, field, locale, value) {
  entry.documents[stage] ??= { [NEUTRAL_LOCALE]: {} };
  const documents = entry.documents[stage];
  const key = field.localized ? locale : NEUTRAL_LOCALE;
  const data = documents[key] ?? {};
  documents[key] = data;
  data[field.apiId] = value;
}
function copyStage(entry, from, to) {
  const documents = entry.documents[from];
  if (documents) entry.documents[to] = structuredClone(documents);
}
function checkSchema(schema) {
  applyOps(EMPTY_SNAPSHOT, diffSchemas(EMPTY_SNAPSHOT, schema));
  return schema;
}
function makeBundle(args) {
  const schema = checkSchema(args.schema);
  for (const entry of args.entries) {
    for (const documents of Object.values(entry.documents)) documents[NEUTRAL_LOCALE] ??= {};
  }
  return {
    manifest: makeManifest(args.source, { ...args, schema }),
    schema,
    environment: args.environment,
    entries: args.entries,
    assets: args.assets,
    files: {}
  };
}

// ../../node_modules/.pnpm/marked@18.4.0/node_modules/marked/lib/marked.esm.js
function G() {
  return { async: false, breaks: false, extensions: null, gfm: true, hooks: null, pedantic: false, renderer: null, silent: false, tokenizer: null, walkTokens: null };
}
var $ = G();
function ge(l3) {
  $ = l3;
}
var N = { exec: () => null };
function j(l3) {
  let e = [];
  return (t) => {
    let n = Math.max(0, Math.min(3, t - 1)), r = e[n];
    return r || (r = l3(n), e[n] = r), r;
  };
}
function h(l3, e = "") {
  let t = typeof l3 == "string" ? l3 : l3.source, n = { replace: (r, s) => {
    let o = typeof s == "string" ? s : s.source;
    return o = o.replace(b.caret, "$1"), t = t.replace(r, o), n;
  }, getRegex: () => new RegExp(t, e) };
  return n;
}
var ze = ((l3 = "") => {
  try {
    return !!new RegExp("(?<=1)(?<!1)" + l3);
  } catch {
    return false;
  }
})();
var Me = "^ *([^\\n ].*)\\n {0,3}((?:\\| *)?:?-+:? *(?:\\| *:?-+:? *)*(?:\\| *)?)";
var b = { codeRemoveIndent: /^(?: {0,3}\t| {1,4})/gm, listInterruptsParagraph: /^ {0,3}(?:[*+-]|0{0,8}1[.)])[ \t]+[^ \t\n]/, outputLinkReplace: /\\([\[\]])/g, indentCodeCompensation: /^( {1,3})(?:`{3}|~{3})/, beginningSpace: /^[ \t]{1,3}/, endingHash: /#$/, startingSpaceChar: /^ /, endingSpaceChar: / $/, endingSpaceTabChar: /[ \t]$/, nonSpaceChar: /[^ ]/, newLineCharGlobal: /\n/g, tabCharGlobal: /\t/g, leadingSpaceTab: /^[ \t]+/, multipleSpaceGlobal: /\s+/g, multipleSpaceTabGlobal: /[ \t\r\n]+/g, blankLine: /^[ \t]*$/, doubleBlankLine: /\n[ \t]*\n[ \t]*$/, textIndentedContinuation: /^(?:\n(?: {4}| {0,3}\t)[ \t]*[^ \t\n][^\n]*)+/, blockquoteStart: /^ {0,3}>/, blockquoteSetextReplace: /\n {0,3}((?:=+|-+)[ \t]*)(?=\n|$)/g, blockquoteSetextReplace2: /^ {0,3}>[ \t]?/gm, blockquoteMarkerWhitespace: /^( {0,3}>)(\t[ \t]*)/gm, blockquoteFenceOpen: /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/, blockquoteFenceClose: /^ {0,3}(`{3,}|~{3,})[ \t]*$/, blockquoteListItemStart: /^ {0,3}(?:[*+-]|\d{1,9}[.)])(?:[ \t]|$)/, nestedBlockMarker: /^ {0,3}(?:(?:[*+-]|\d{1,9}[.)])(?: |$)|> ?)/, listReplaceNesting: /^ {1,4}(?=( {4})*[^ ])/g, listIsTask: /^\[[ xX]\][ \t]+\S/, listReplaceTask: /^\[[ xX]\][ \t]+/, listTaskCheckbox: /\[[ xX]\]/, anyLine: /\n.*\n/, hrefBrackets: /^<(.*)>$/, tableHeader: new RegExp(Me + "(?:\\n|$)"), tableDelimiter: /[:|]/, tableAlignChars: /^\||\| *$/g, tableRowBlankLine: /\n[ \t]*$/, tableAlignRight: /^ *-+: *$/, tableAlignCenter: /^ *:-+: *$/, tableAlignLeft: /^ *:-+ *$/, startATag: /^<a /i, endATag: /^<\/a>/i, startPreScriptTag: /^<(pre|code|kbd|script)(\s|>)/i, endPreScriptTag: /^<\/(pre|code|kbd|script)(\s|>)/i, startAngleBracket: /^</, endAngleBracket: />$/, pedanticHrefTitle: /^([^'"]*[^\s])\s+(['"])(.*)\2/, unicodeAlphaNumeric: /[\p{L}\p{N}]/u, numericCharacterReference: /&#(?:(\d{1,7})|[Xx]([A-Fa-f0-9]{1,6}));/, numericCharacterReferenceOrAmpersand: /&#(?:(\d{1,7})|[Xx]([A-Fa-f0-9]{1,6}));|&(?!(#\d{1,7}|#[Xx][a-fA-F0-9]{1,6}|\w+);)/g, escapeTest: /[&<>"']/, escapeReplace: /[&<>"']/g, escapeTestNoEncode: /[<>"']|&(?!(#\d{1,7}|#[Xx][a-fA-F0-9]{1,6}|\w+);)/, escapeReplaceNoEncode: /[<>"']|&(?!(#\d{1,7}|#[Xx][a-fA-F0-9]{1,6}|\w+);)/g, caret: /(^|[^\[])\^/g, percentDecode: /%25/g, findPipe: /\|/g, splitPipe: / \|/, slashPipe: /\\\|/g, carriageReturn: /\r\n|\r/g, spaceLine: /^ +$/gm, notSpaceStart: /^\S*/, endingNewline: /\n$/, listItemRegex: (l3) => new RegExp(`^( {0,3}${l3})((?:[	 ][^\\n]*)?(?:\\n|$))`), nextBulletRegex: j((l3) => new RegExp(`^ {0,${l3}}(?:[*+-]|\\d{1,9}[.)])((?:[ 	][^\\n]*)?(?:\\n|$))`)), hrRegex: j((l3) => new RegExp(`^ {0,${l3}}((?:-[ 	]*){3,}|(?:_[ 	]*){3,}|(?:\\*[ 	]*){3,})(?:\\n+|$)`)), fencesBeginRegex: j((l3) => new RegExp(`^ {0,${l3}}(?:\`{3,}(?=[^\`\\n]*(?:\\n|$))|~~~)`)), headingBeginRegex: j((l3) => new RegExp(`^ {0,${l3}}#{1,6}(?:\\s|$)`)), pedanticHeadingBeginRegex: j((l3) => new RegExp(`^ {0,${l3}}#`)), htmlBeginRegex: j((l3) => new RegExp(`^ {0,${l3}}(?:</?(?:${me})(?:[ \\t]+|$|/?>)|<(?:(?:script|pre|style|textarea)(?:[\\s>]|$)|!--)|<\\?|<![A-Za-z]|<!\\[CDATA\\[)`, "i")), blockquoteBeginRegex: j((l3) => new RegExp(`^ {0,${l3}}>`)), nestedContainerMarkers: /^(?: {0,3}(?:(?:[*+-]|\d{1,9}[.)])[ \t]+|>[ \t]?))+/ };
var Ye = /^(?:[ \t]*(?:\n|$))+/;
var et = /^((?: {4}| {0,3}\t)[^\n]+(?:\n(?:[ \t]*(?:\n|$))*)?)+/;
var tt = /^ {0,3}(`{3,}(?=[^`\n]*(?:\n|$))|~{3,})([^\n]*)(?:\n|$)(?:|([\s\S]*?)(?:\n|$))(?: {0,3}(?:(?=`)\1`*|(?=~)\1~*)[ \t]*(?=\n|$)|$)/;
var ee = /^ {0,3}((?:-[\t ]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})(?:\n+|$)/;
var nt = /^ {0,3}(#{1,6})(?=\s|$)(.*)(?:\n+|$)/;
var fe = / {0,3}(?:[*+-]|\d{1,9}[.)])/;
var me = "address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|meta|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul";
var te = h(" {0,3}(?:</?(?:tag)(?:[ \\t]+|\\n|/?>)|<(?:(?:script|pre|style|textarea)(?:[\\s>]|$)|!--)|<\\?|<![A-Za-z]|<!\\[CDATA\\[)").replace("tag", me).getRegex();
var Be = /^(?!bull |blockCode|fences|blockquote|heading|html|table)((?:.|\n(?![ \t]*\n|bull |fences|blockquote|heading|hr|html|table))+?)\n {0,3}(=+|-+)[ \t]*(?:\n+|$)/;
var De = h(Be).replace(/bull/g, fe).replace(/blockCode/g, /(?: {4}| {0,3}\t)/).replace(/fences/g, / {0,3}(?:`{3,}(?=[^`\n]*(?:\n|$))|~{3,})/).replace(/blockquote/g, / {0,3}>/).replace(/heading/g, / {0,3}#{1,6}(?:\s|$)/).replace(/hr/g, / {0,3}(?:(?:-[\t ]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})(?:\n+|$)/).replace(/\|table/g, "").replace(/html/g, te).getRegex();
var rt = h(Be).replace(/bull/g, fe).replace(/blockCode/g, /(?: {4}| {0,3}\t)/).replace(/fences/g, / {0,3}(?:`{3,}(?=[^`\n]*(?:\n|$))|~{3,})/).replace(/blockquote/g, / {0,3}>/).replace(/heading/g, / {0,3}#{1,6}(?:\s|$)/).replace(/hr/g, / {0,3}(?:(?:-[\t ]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})(?:\n+|$)/).replace(/table/g, / {0,3}\|?(?:[:\- ]*\|)+[\:\- ]*\n/).replace(/html/g, te).getRegex();
var xe = /^([^\n]+(?:\n(?!hr|heading|lheading|blockquote|fences|list|html|table|[ \t]+\n)[^\n]+)*)/;
var st = /^[^\n]+/;
var be = /(?!\s*\])(?:\\[\s\S]|[^\[\]\\\n]|\n(?![ \t]*\n))+/;
var it = h(/^ {0,3}\[(label)\]: *(?:\n[ \t]*)?([^<\s][^\s]*|<(?:\\.|[^\n<>\\])*>)(?:(?: +(?:\n[ \t]*)?| *\n[ \t]*)(title))? *(?:\n+|$)/).replace("label", be).replace("title", /(?:"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\\n]|\n(?!\n))*'|\((?:\\[\s\S]|[^()\\])*\))/).getRegex();
var ot = h(/^(bull)([ \t][^\n]*?)?(?:\n|$)/).replace(/bull/g, fe).getRegex();
var Re = /<!--(?:-?>|[\s\S]*?(?:-->|$))/;
var at = h("^ {0,3}(?:<(script|pre|style|textarea)[\\s>][\\s\\S]*?(?:</\\1>[^\\n]*\\n*|$)|comment[^\\n]*(\\n+|$)|<\\?[\\s\\S]*?(?:\\?>[^\\n]*\\n*|$)|<![A-Z][\\s\\S]*?(?:>[^\\n]*\\n*|$)|<!\\[CDATA\\[[\\s\\S]*?(?:\\]\\]>[^\\n]*\\n*|$)|</?(tag)(?:[ \\t]+|\\n|/?>|$)[\\s\\S]*?(?:(?:\\n[ 	]*)+\\n|$)|<(?!(?:script|pre|style|textarea)(?![a-z0-9-]))([a-z][a-z0-9-]*)(?:attribute)*?[ \\t]*/?>(?=[ \\t]*(?:\\n|$))[\\s\\S]*?(?:(?:\\n[ 	]*)+\\n|$)|</[a-z][a-z0-9-]*\\s*>(?=[ \\t]*(?:\\n|$))[\\s\\S]*?(?:(?:\\n[ 	]*)+\\n|$))", "i").replace("comment", Re).replace("tag", me).replace("attribute", /[ \t]+[a-zA-Z:_][\w.:-]*(?:[ \t]*=[ \t]*"[^"\n]*"|[ \t]*=[ \t]*'[^'\n]*'|[ \t]*=[ \t]*[^\s"'=<>`]+)?/).getRegex();
var qe = (l3) => h(xe).replace("hr", ee).replace("heading", " {0,3}#{1,6}(?:\\s|$)").replace("|lheading", "").replace("|table", "").replace("blockquote", " {0,3}>").replace("fences", " {0,3}(?:`{3,}(?=[^`\\n]*(?:\\n|$))|~~~)[^\\n]*(?:\\n|$)").replace("list", l3).replace("html", te).getRegex();
var lt = qe(b.listInterruptsParagraph);
var ut = qe(/ {0,3}(?:[*+-]|\d{1,9}[.)])(?:[ \t]|\n|$)/);
var Le = / {0,3}> ?(?:(?!blank)(paragraph)|[^\n]*)(?:\n|$)/;
var pt = h(/^(first)(?:next)*/).replace("first", h(Le).replace("blank", /[ \t]*(?:\n|$)| {4}/).getRegex()).replace("next", h(Le).replace("blank", /[ \t]*(?:\n|$)/).getRegex()).replace(/paragraph/g, ut).getRegex();
var Oe = { blockquote: pt, code: et, def: it, fences: tt, heading: nt, hr: ee, html: at, lheading: De, list: ot, newline: Ye, paragraph: lt, table: N, text: st };
var ct = h(Me + "(?:\\n((?:(?! *\\n|hr|heading|blockquote|code|fences|list|html).*(?:\\n|$))*)\\n*|$)").replace("hr", ee).replace("heading", " {0,3}#{1,6}(?:\\s|$)").replace("blockquote", " {0,3}>").replace("code", "(?: {4}| {0,3}	)[^\\n]").replace("fences", " {0,3}(?:`{3,}(?=[^`\\n]*(?:\\n|$))|~~~)[^\\n]*(?:\\n|$)").replace("list", " {0,3}(?:[*+-]|0{0,8}1[.)])[ \\t]").replace("html", te).getRegex();
var ht = { ...Oe, lheading: rt, table: ct, paragraph: h(xe).replace("hr", ee).replace("heading", " {0,3}#{1,6}(?:\\s|$)").replace("|lheading", "").replace("table", b.tableHeader).replace("blockquote", " {0,3}>").replace("fences", " {0,3}(?:`{3,}(?=[^`\\n]*(?:\\n|$))|~~~)[^\\n]*(?:\\n|$)").replace("list", b.listInterruptsParagraph).replace("html", te).getRegex() };
var dt = { ...Oe, html: h(`^ *(?:comment(?: *\\n|\\s*$)|<(tag)[\\s\\S]+?</\\1>(?: *\\n{2,}|\\s*$)|<tag(?:"[^"]*"|'[^']*'|\\s[^'"/>\\s]*)*?/?>(?: *\\n{2,}|\\s*$))`).replace("comment", Re).replace(/tag/g, "(?!(?:a|em|strong|small|s|cite|q|dfn|abbr|data|time|code|var|samp|kbd|sub|sup|i|b|u|mark|ruby|rt|rp|bdi|bdo|span|br|wbr|ins|del|img)\\b)\\w+(?!:|[^\\w\\s@]*@)\\b").getRegex(), def: /^ *\[([^\]]+)\]: *<?([^\s>]+)>?(?: +(["(][^\n]+[")]))? *(?:\n+|$)/, heading: /^(#{1,6})(.*)(?:\n+|$)/, fences: N, lheading: /^(.+?)\n {0,3}(=+|-+) *(?:\n+|$)/, paragraph: h(xe).replace("hr", ee).replace("heading", ` *#{1,6} *[^
]`).replace("|table", "").replace("blockquote", " {0,3}>").replace("|fences", "").replace("|list", "").replace("|html", "").replace("|tag", "").replace("lheading", De).getRegex() };
var gt = /^\\([!"#$%&'()*+,\-./:;<=>?@\[\]\\^_`{|}~])/;
var kt = /^(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/;
var He = /^( {2,}|\\)\n(?!\s*$)[ \t]*/;
var ft = /^(`+|[^`])(?:(?= {2,}\n)|[\s\S]*?(?:(?=[\\<!\[`*_]|\b_|$)|[^ ](?= {2,}\n)))/;
var E = /[\p{P}\p{S}]/u;
var Q = /[\s\p{P}\p{S}]/u;
var ne = /[^\s\p{P}\p{S}]/u;
var mt = h(/^((?![*_])punctSpace)/, "u").replace(/punctSpace/g, Q).getRegex();
var xt = /[\p{Pi}\p{Ps}"']/u;
var ve = /(?!~)[\p{P}\p{S}]/u;
var bt = /(?!~)[\s\p{P}\p{S}]/u;
var Rt = /(?:[^\s\p{P}\p{S}]|~)/u;
var Ot = h(/link|precode-code|html/, "g").replace("link", /\[(?:[^\[\]`]|(?<a>`+)[^`]+\k<a>(?!`))*?\]\((?:\\[\s\S]|[^\\\(\)]|\((?:\\[\s\S]|[^\\\(\)])*\))*\)/).replace("precode-", ze ? "(?<!`)()" : "(^^|[^`])").replace("code", /(?<b>`+)[^`]+\k<b>(?!`)/).replace("html", /<(?! )[^<>]*?>/).getRegex();
var Ze = /^(?:\*+(?:((?!\*)punct)|([^\s*]))?)|^_+(?:((?!_)punct)|([^\s_]))?/;
var Tt = h(Ze, "u").replace(/punct/g, E).getRegex();
var wt = h(Ze, "u").replace(/punct/g, ve).getRegex();
var Pt = /^(?:\*+(?:((?!\*)(?!openQuote)punct)|([^\s*]))?)|^_+(?:((?!_)(?!openQuote)punct)|([^\s_]))?/;
var yt = h(Pt, "u").replace(/openQuote/g, xt).replace(/punct/g, E).getRegex();
var je = "^[^_*]*?__[^_*]*?\\*[^_*]*?(?=__)|[^*]+(?=[^*])|(?!\\*)punct(\\*+)(?=[\\s]|$)|notPunctSpace(\\*+)(?!\\*)(?=punctSpace|$)|(?!\\*)punctSpace(\\*+)(?=notPunctSpace)|[\\s](\\*+)(?!\\*)(?=punct)|(?!\\*)punct(\\*+)(?!\\*)(?=punct)|notPunctSpace(\\*+)(?=notPunctSpace)";
var St = h(je, "gu").replace(/notPunctSpace/g, ne).replace(/punctSpace/g, Q).replace(/punct/g, E).getRegex();
var _t = h(je, "gu").replace(/notPunctSpace/g, Rt).replace(/punctSpace/g, bt).replace(/punct/g, ve).getRegex();
var $t = "^[^_*]*?__[^_*]*?\\*[^_*]*?(?=__)|[^*]+(?=[^*])|(?!\\*)punct(\\*+)(?=[\\s]|$)|notPunctSpace(\\*+)(?!\\*)(?=punctSpace|$)|(?!\\*)[\\s](\\*+)(?=notPunctSpace)|[\\s](\\*+)(?!\\*)(?=punct)|(?!\\*)punct(\\*+)(?!\\*)(?=punct)|(?:(?!\\*)punct|notPunctSpace)(\\*+)(?!\\*)(?=notPunctSpace)";
var Ct = h($t, "gu").replace(/notPunctSpace/g, ne).replace(/punctSpace/g, Q).replace(/punct/g, E).getRegex();
var It = h("^[^_*]*?\\*\\*[^_*]*?_[^_*]*?(?=\\*\\*)|[^_]+(?=[^_])|(?!_)punct(_+)(?=[\\s]|$)|notPunctSpace(_+)(?!_)(?=punctSpace|$)|(?!_)punctSpace(_+)(?=notPunctSpace)|[\\s](_+)(?!_)(?=punct)|(?!_)punct(_+)(?!_)(?=punct)", "gu").replace(/notPunctSpace/g, ne).replace(/punctSpace/g, Q).replace(/punct/g, E).getRegex();
var Lt = "^[^_*]*?\\*\\*[^_*]*?_[^_*]*?(?=\\*\\*)|[^_]+(?=[^_])|(?!_)punct(_+)(?=[\\s]|$)|notPunctSpace(_+)(?!_)(?=punctSpace|$)|(?!_)[\\s](_+)(?=notPunctSpace)|[\\s](_+)(?!_)(?=punct)|(?!_)punct(_+)(?!_)(?=punct)|(?:(?!_)punct|notPunctSpace)(_+)(?!_)(?=notPunctSpace)";
var At = h(Lt, "gu").replace(/notPunctSpace/g, ne).replace(/punctSpace/g, Q).replace(/punct/g, E).getRegex();
var Et = h(/^~~?(?:((?!~)punct)|[^\s~])/, "u").replace(/punct/g, E).getRegex();
var zt = "^[^~]+(?=[^~])|(?!~)punct(~~?)(?=[\\s]|$)|notPunctSpace(~~?)(?!~)(?=punctSpace|$)|(?!~)punctSpace(~~?)(?=notPunctSpace)|[\\s](~~?)(?!~)(?=punct)|(?!~)punct(~~?)(?!~)(?=punct)|notPunctSpace(~~?)(?=notPunctSpace)";
var Mt = h(zt, "gu").replace(/notPunctSpace/g, ne).replace(/punctSpace/g, Q).replace(/punct/g, E).getRegex();
var Bt = h(/\\(punct)/, "gu").replace(/punct/g, E).getRegex();
var Dt = h(/(`+)(?:[^`]|[^`][\s\S]*?[^`])\1(?!`)|`+|\\(punct)/, "gu").replace(/punct/g, E).getRegex();
var qt = h(/^<(scheme:[^\s\x00-\x1f<>]*|email)>/).replace("scheme", /[a-zA-Z][a-zA-Z0-9+.-]{1,31}/).replace("email", /[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+(@)[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+(?![-_])/).getRegex();
var Ht = h(Re).replace("(?:-->|$)", "-->").getRegex();
var vt = h("^comment|^</[a-zA-Z][a-zA-Z0-9-]*\\s*>|^<[a-zA-Z][a-zA-Z0-9-]*(?:attribute)*?\\s*/?>|^<\\?[\\s\\S]*?\\?>|^<![a-zA-Z]+\\s[\\s\\S]*?>|^<!\\[CDATA\\[[\\s\\S]*?\\]\\]>").replace("comment", Ht).replace("attribute", /\s+[a-zA-Z:_][\w.:-]*(?:\s*=\s*"[^"]*"|\s*=\s*'[^']*'|\s*=\s*[^\s"'=<>`]+)?/).getRegex();
var Ne = /\[(?:\\[\s\S]|[^\[\]\\])*\]/;
var le = h(/(?:\[(?:brackets|\\[\s\S]|[^\[\]\\])*\]|\\[\s\S]|`+(?!`)[^`]*?`+(?!`)|``+(?=\])|[^\[\]\\`])*?/).replace("brackets", Ne).getRegex();
var ue = /\\[^ \t\n\x00-\x1f]|\\(?=[ \t\n])|[^ \t\n\x00-\x1f\\()]/;
var Zt = h(/\((?:char)*\)/).replace("char", ue).getRegex();
var jt = h(/\((?:char|p1)*\)/).replace("char", ue).replace("p1", Zt).getRegex();
var Nt = h(/\((?:char|p2)*\)/).replace("char", ue).replace("p2", jt).getRegex();
var Ft = h(/(?!<)(?:char|p3)+/).replace("char", ue).replace("p3", Nt).getRegex();
var Gt = h(/^!?\[(label)\]\([ \t\n]*(href)(?:(?:[ \t]+(?:\n[ \t]*)?|\n[ \t]*)(title))?[ \t\n]*\)/).replace("label", le).replace("href", h(/<(?:\\.|[^\n<>\\])*>|bareHref|(?=\))/).replace("bareHref", Ft).getRegex()).replace("title", /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\((?:\\[\s\S]|[^)\\])*\)/).getRegex();
var Qt = h(/^!?\[(label)\]\[(ref)\]/).replace("label", le).replace("ref", be).getRegex();
var Wt = h(/^!?\[(ref)\](?:\[\])?/).replace("ref", be).getRegex();
var Ae = /(?!\s*\])(?:\\[\s\S]|[^\[\]\\]){1,999}/;
var Ut = h(/(?:[^\[\]\\`]*(?:\[(?:brackets|\\[\s\S]|[^\[\]\\])*\]|\\[\s\S]|`+(?!`)[^`]*?`+(?!`)|``+(?=\]))){0,999}?[^\[\]\\`]*?/).replace("brackets", Ne).getRegex();
var Kt = h("reflink|nolink(?!\\()", "g").replace("reflink", h(/^!?\[(label)\]\[(ref)\]/).replace("label", Ut).replace("ref", Ae).getRegex()).replace("nolink", h(/^!?\[(ref)\](?:\[\])?/).replace("ref", Ae).getRegex()).getRegex();
var Ee = /[hH][tT][tT][pP][sS]?|[fF][tT][pP]/;
var Xt = /[A-Za-z0-9._+-]+@[a-zA-Z0-9-_]+(?:\.[a-zA-Z0-9-_]*[a-zA-Z0-9])+(?![\w-])/;
var Vt = h(/(?:mailto:email|xmpp:email(?:\/[A-Za-z0-9@.]+)?)/).replace(/email/g, Xt).getRegex();
var Te = { _backpedal: N, anyPunctuation: Bt, anyPunctuationOutsideCode: Dt, autolink: qt, blockSkip: Ot, br: He, code: kt, del: N, delLDelim: N, delRDelim: N, emStrongLDelim: Tt, emStrongRDelimAst: St, emStrongRDelimUnd: It, escape: gt, link: Gt, nolink: Wt, punctuation: mt, reflink: Qt, reflinkSearch: Kt, tag: vt, text: ft, url: N };
var Jt = { ...Te, emStrongLDelim: yt, emStrongRDelimAst: Ct, emStrongRDelimUnd: At, link: h(/^!?\[(label)\]\((.*?)\)/).replace("label", le).getRegex(), reflink: h(/^!?\[(label)\]\s*\[([^\]]*)\]/).replace("label", le).getRegex() };
var ke = { ...Te, emStrongRDelimAst: _t, emStrongLDelim: wt, delLDelim: Et, delRDelim: Mt, url: h(/^emailProtocol|^((?:protocol):\/\/|www\.)(?:[a-zA-Z0-9\-]+\.?)+[^\s<]*|^email/).replace("emailProtocol", Vt).replace("protocol", Ee).replace("email", /[A-Za-z0-9._+-]+(@)[a-zA-Z0-9-_]+(?:\.[a-zA-Z0-9-_]*[a-zA-Z0-9])+(?![\w-])/).getRegex(), _backpedal: /(?:[^?!.,:;*_'"~()&]+|\([^)]*\)|&(?![a-zA-Z0-9]+;$)|[?!.,:;*_'"~)]+(?!$))+/, del: /^(~~?)(?=[^\s~])((?:\\[\s\S]|[^\\])*?(?:\\[\s\S]|[^\s~\\]))\1(?=[^~]|$)/, text: h(/^(?:[A-Za-z0-9.+-]+(?=@)|[^a-zA-Z0-9](?=emailProtocol)|(`+|~+|[^`~])(?:(?=[`~])|(?= {2,}\n)|(?=[a-zA-Z0-9.!#$%&'*+\/=?_`{\|}~-]+@)|[\s\S]*?(?:(?=[\\<!\[`*~_]|\b_|protocol:\/\/|wwwStart|$)|[^ ](?= {2,}\n)|[^a-zA-Z0-9](?=emailProtocol)|[^a-zA-Z0-9.!#$%&'*+\/=?_`{\|}~-](?=[a-zA-Z0-9.!#$%&'*+\/=?_`{\|}~-]+@))))/).replace("protocol", Ee).replace(/emailProtocol/g, /(?:mailto|xmpp):/).replace("wwwStart", ze ? "(?<![^\\s*_~(])www\\." : "www\\.").getRegex() };
var Yt = { ...ke, br: h(He).replace("{2,}", "*").getRegex(), text: h(ke.text).replace("\\b_", "\\b_| {2,}\\n").replace(/\{2,\}/g, "*").getRegex() };
var re = { normal: Oe, gfm: ht, pedantic: dt };
var W = { normal: Te, gfm: ke, breaks: Yt, pedantic: Jt };
var en = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
var Fe = (l3) => en[l3];
function P(l3, e) {
  if (e) {
    if (b.escapeTest.test(l3)) return l3.replace(b.escapeReplace, Fe);
  } else if (b.escapeTestNoEncode.test(l3)) return l3.replace(b.escapeReplaceNoEncode, Fe);
  return l3;
}
function Qe(l3) {
  return b.numericCharacterReference.test(l3) ? l3.replace(b.numericCharacterReferenceOrAmpersand, (e, t, n) => {
    if (t === void 0 && n === void 0) return "&amp;";
    let r = t === void 0 ? Number.parseInt(n, 16) : Number.parseInt(t, 10);
    return r === 0 || r > 1114111 || r >= 55296 && r <= 57343 ? "\uFFFD" : r === 38 ? "&amp;" : String.fromCodePoint(r);
  }) : l3;
}
function we(l3) {
  try {
    l3 = encodeURI(l3).replace(b.percentDecode, "%");
  } catch {
    return null;
  }
  return l3;
}
function pe(l3, e) {
  let t = l3.replace(b.findPipe, (s, o, i) => {
    let a = false, p = o;
    for (; --p >= 0 && i[p] === "\\"; ) a = !a;
    return a ? "|" : " |";
  }), n = t.split(b.splitPipe), r = 0;
  if (n[0].trim() || n.shift(), n.length > 0 && !n.at(-1)?.trim() && n.pop(), e) if (n.length > e) n.splice(e);
  else for (; n.length < e; ) n.push("");
  for (; r < n.length; r++) n[r] = n[r].trim().replace(b.slashPipe, "|");
  return n;
}
function z(l3, e, t) {
  let n = l3.length;
  if (n === 0) return "";
  let r = 0;
  for (; r < n; ) {
    let s = l3.charAt(n - r - 1);
    if (s === e && !t) r++;
    else if (s !== e && t) r++;
    else break;
  }
  return l3.slice(0, n - r);
}
function Pe(l3) {
  let e = l3.split(`
`), t = e.length - 1;
  for (; t >= 0 && b.blankLine.test(e[t]); ) t--;
  return e.length - t <= 2 ? l3 : e.slice(0, t + 1).join(`
`);
}
function K(l3, e = false) {
  let t = e ? b.multipleSpaceGlobal : b.multipleSpaceTabGlobal;
  return l3.trim().replace(t, " ").toLowerCase().toUpperCase().toLowerCase();
}
function ye(l3, e) {
  if (l3.indexOf(e[0]) === -1 && l3.indexOf(e[1]) === -1) return -1;
  let t = 0;
  for (let n = 0; n < l3.length; n++) if (l3[n] === "\\") n++;
  else if (l3[n] === e[0]) t++;
  else if (l3[n] === e[1] && (t--, t < 0)) return n;
  return t > 0 ? -2 : -1;
}
var U = /* @__PURE__ */ new WeakMap();
function Se(l3) {
  let e = { "*": -1, _: -1 }, t = -1, n = l3.length;
  for (let r = 0; r < n; r++) {
    let s = l3[r];
    if (s !== "*" && s !== "_" && s !== "~") continue;
    let o = r === 0 ? `
` : l3[r - 1], i = r + 1;
    for (; i < n && l3[i] === s; ) i++;
    o !== " " && o !== "	" && o !== `
` && o !== "\r" && o !== "\f" && (s === "~" ? t = r : e[s] = r), r = i - 1;
  }
  return { maskedSrc: l3, lastPossibleEmStrongCloserIndex: e, lastPossibleDelCloserIndex: t };
}
function We(l3, e) {
  let t = Se(e), n = U.get(l3);
  n ? n.push(t) : U.set(l3, [t]);
}
function Ue(l3) {
  let e = U.get(l3);
  e && (e.pop(), e.length === 0 && U.delete(l3));
}
function ce(l3, e, t) {
  let n = U.get(l3)?.at(-1);
  return n && n.maskedSrc === e ? n.lastPossibleEmStrongCloserIndex[t] : Se(e).lastPossibleEmStrongCloserIndex[t];
}
function he(l3, e) {
  let t = U.get(l3)?.at(-1);
  return t && t.maskedSrc === e ? t.lastPossibleDelCloserIndex : Se(e).lastPossibleDelCloserIndex;
}
function X(l3, e = 0) {
  let t = e, n = "";
  for (let r of l3) if (r === "	") {
    let s = 4 - t % 4;
    n += " ".repeat(s), t += s;
  } else n += r, t++;
  return n;
}
function Ke(l3) {
  let e, t = false;
  return l3.map((n) => {
    if (t) return n;
    let { depth: r, expanded: s, keptIndent: o, content: i } = tn(n, e?.depth ?? 1 / 0);
    if (e?.depth !== r && (e = void 0), e) {
      let p = b.blockquoteFenceClose.exec(i)?.[1];
      return !p || p[0] !== e.marker[0] || p.length < e.marker.length ? o : (e = void 0, s);
    }
    if (t = b.blockquoteListItemStart.test(i), t) return n;
    let a = b.blockquoteFenceOpen.exec(i)?.[1];
    return a && (e = { marker: a, depth: r }), s;
  }).join(`
`);
}
function tn(l3, e) {
  let t = 0, n = 0, r = 0, s = 0, o = "";
  for (; r < e; ) {
    let u = t, d = n;
    for (; l3[u] === " " || l3[u] === "	"; ) d += Ge(l3[u], d), u++;
    if (l3[u] !== ">" || d - s > 3) break;
    o += " ".repeat(d - n) + ">", r++, t = u + 1, n = d + 1, s = l3[t] === " " || l3[t] === "	" ? n + 1 : n;
  }
  if (r === 0) return { depth: r, expanded: l3, keptIndent: l3, content: l3 };
  let i = "", a = "";
  for (; (l3[t] === " " || l3[t] === "	") && n < s + 4; ) {
    let u = Ge(l3[t], n);
    i += " ".repeat(u), a += n < s && u > 1 ? " ".repeat(u) : l3[t], n += u, t++;
  }
  let p = l3.slice(t);
  return { depth: r, expanded: o + i + p, keptIndent: o + a + p, content: " ".repeat(Math.max(0, n - s)) + p };
}
function Ge(l3, e) {
  return l3 === "	" ? 4 - e % 4 : 1;
}
function nn(l3, e) {
  let t = "";
  for (let n = 0; n < l3.length; n++) {
    if (l3[n] === "`") {
      let r = e.inline.code.exec(l3.slice(n));
      if (r) {
        t += r[0], n += r[0].length - 1;
        continue;
      }
    }
    if (l3[n] === "\\" && (l3[n + 1] === "[" || l3[n + 1] === "]")) {
      t += l3[n + 1], n++;
      continue;
    }
    t += l3[n];
  }
  return t;
}
function Xe(l3, e, t, n, r) {
  let s = e.href, o = e.title || null, i = nn(l3[1], r), a = l3[0].charAt(0) === "!", p = n.state.inLink, u = n.state.linkEmitted, d = n.state.inRawBlock;
  n.state.inLink = true, n.state.linkEmitted = false;
  let k = n.inlineTokens(i), g = n.state.linkEmitted;
  if (n.state.linkEmitted = u, n.state.inLink = p, !a) {
    if (g) {
      n.state.inRawBlock = d;
      return;
    }
    n.state.linkEmitted = true;
  }
  return { type: a ? "image" : "link", raw: t, href: s, title: o, text: i, tokens: k };
}
function rn(l3, e, t, n) {
  let r = l3.match(t.other.indentCodeCompensation);
  if (r === null) return e;
  let s = r[1].length;
  return e.split(`
`).map((o) => {
    let i = o.match(t.other.beginningSpace);
    if (i === null) return o;
    let [a] = i, p = a.indexOf("	");
    if (p !== -1 && p < s) {
      if (n) return " ".repeat(4 - s) + o.slice(p + 1);
      if (l3[s] === "~") return o;
    }
    return o.slice(Math.min(a.length, s));
  }).join(`
`);
}
function Ve(l3, e, t, n) {
  if (!e.includes("<")) return false;
  for (let r = 0; r < e.length; r++) {
    if (e[r] === "\\") {
      r++;
      continue;
    }
    if (e[r] === "`") {
      let i = n.inline.code.exec(e.slice(r));
      if (i) {
        r += i[0].length - 1;
        continue;
      }
    }
    if (e[r] !== "<") continue;
    let s = l3.slice(t + r), o = n.inline.tag.exec(s) || n.inline.autolink.exec(s);
    if (o) {
      if (o[0].length > e.length - r) return true;
      r += o[0].length - 1;
    }
  }
  return false;
}
var C = class {
  options;
  rules;
  lexer;
  constructor(e) {
    this.options = e || $;
  }
  space(e) {
    let t = this.rules.block.newline.exec(e);
    if (t && t[0].length > 0) return { type: "space", raw: t[0] };
  }
  code(e) {
    let t = this.rules.block.code.exec(e);
    if (t) {
      let n = this.options.pedantic ? t[0] : Pe(t[0]), r = n.replace(this.rules.other.codeRemoveIndent, "");
      return { type: "code", raw: n, codeBlockStyle: "indented", text: r };
    }
  }
  fences(e) {
    let t = this.rules.block.fences.exec(e);
    if (t) {
      let n = t[0], r = rn(n, t[3] || "", this.rules, this.lexer.state.top && !this.lexer.state.inBlockquote);
      t[3] !== void 0 && (r === "" || r.endsWith(`
`)) && (r += `
`);
      let s = t[2];
      if (s) {
        let o = 0, i = s.length;
        for (; o < i && (s[o] === " " || s[o] === "	"); ) o++;
        for (; i > o && (s[i - 1] === " " || s[i - 1] === "	"); ) i--;
        s = s.slice(o, i).replace(this.rules.inline.anyPunctuation, "$1");
      }
      return { type: "code", raw: n, lang: s, text: r };
    }
  }
  heading(e) {
    let t = this.rules.block.heading.exec(e);
    if (t) {
      let n = t[2].trim();
      if (this.rules.other.endingHash.test(n)) {
        let r = z(n, "#");
        (this.options.pedantic || !r || this.rules.other.endingSpaceTabChar.test(r)) && (n = r.trim());
      }
      return { type: "heading", raw: z(t[0], `
`), depth: t[1].length, text: n, tokens: this.lexer.inline(n) };
    }
  }
  hr(e) {
    let t = this.rules.block.hr.exec(e);
    if (t) return { type: "hr", raw: z(t[0], `
`) };
  }
  blockquote(e) {
    let t = this.rules.block.blockquote.exec(e);
    if (t) {
      let n = z(t[0], `
`).split(`
`), r = "", s = "", o = [];
      for (; n.length > 0; ) {
        let i = false, a = [], p;
        for (p = 0; p < n.length; p++) if (this.rules.other.blockquoteStart.test(n[p])) a.push(n[p]), i = true;
        else if (!i) a.push(n[p]);
        else break;
        n = n.slice(p);
        let u = a.join(`
`), k = (this.lexer.state.top && !this.lexer.state.inBlockquote && u.includes("	") ? Ke(a) : u).replace(this.rules.other.blockquoteMarkerWhitespace, (w, f, m) => m.startsWith(" ") ? f + " " + m.slice(1) : f + X(m, f.length)).replace(this.rules.other.blockquoteSetextReplace, `
    $1`).replace(this.rules.other.blockquoteSetextReplace2, "");
        r = r ? `${r}
${u}` : u, s = s ? `${s}
${k}` : k;
        let g = this.lexer.state.top, c = this.lexer.state.inBlockquote, R = this.lexer.state.lastToken;
        if (this.lexer.state.top = true, this.lexer.state.inBlockquote = true, this.lexer.blockTokens(k, o, true), this.lexer.state.top = g, this.lexer.state.inBlockquote = c, n.length === 0) break;
        let x = o.at(-1);
        if (x?.type === "code" || x?.type === "heading" || x?.type === "hr" || x?.type === "html" || x?.type === "table") break;
        if (x?.type === "blockquote") {
          let w = x, f = n.join(`
`), m = w.raw + `
` + f.replace(this.rules.other.blockquoteSetextReplace2, "");
          this.lexer.state.inBlockquote = true, this.lexer.state.lastToken = o.at(-2);
          let _ = this.blockquote(m);
          this.lexer.state.inBlockquote = c, this.lexer.state.lastToken = R, o[o.length - 1] = _;
          let T = m.substring(_.raw.length).replace(/^\n/, ""), H = T ? T.split(`
`).length : 0, D = H ? n.slice(0, -H) : n;
          if (D.length > 0 && (r = `${r}
${D.join(`
`)}`), s = s.substring(0, s.length - w.text.length) + _.text, n = n.slice(D.length), n.length > 0 && this.rules.other.blockquoteStart.test(n[0])) continue;
          break;
        } else if (x?.type === "list") {
          let w = x, f = w.raw + `
` + n.join(`
`);
          this.lexer.state.inBlockquote = true, this.lexer.state.lastToken = o.at(-2);
          let m = this.list(f);
          this.lexer.state.top = g, this.lexer.state.inBlockquote = c, this.lexer.state.lastToken = R, o[o.length - 1] = m;
          let _ = m.raw.length > w.raw.length ? f.slice(w.raw.length + 1, m.raw.length).split(`
`).length : 0;
          if (_ > 0) {
            let T = n.slice(0, _).join(`
`);
            r = `${r}
${T}`, s = `${s}
${T}`;
          }
          if (n = n.slice(_), n.length > 0 && !this.rules.other.blockquoteStart.test(n[0])) break;
          continue;
        }
      }
      return { type: "blockquote", raw: r, tokens: o, text: s };
    }
  }
  list(e) {
    let t = this.rules.block.list.exec(e);
    if (t) {
      if (!this.options.pedantic && this.lexer.state.lastToken?.type === "text" && !this.rules.other.listInterruptsParagraph.test(e)) return;
      let n = e, r = () => n.length - e.length, s = t[1].trim(), o = s.length > 1, i = { type: "list", raw: "", ordered: o, start: o ? +s.slice(0, -1) : "", loose: false, items: [] };
      s = o ? `\\d{1,9}\\${s.slice(-1)}` : `\\${s}`, this.options.pedantic && (s = o ? s : "[*+-]");
      let a = this.rules.other.listItemRegex(s), p = false;
      for (; e; ) {
        let g = false, c = "";
        if (!(t = a.exec(e)) || this.rules.block.hr.test(e)) break;
        let R = r();
        e = e.substring(t[0].length);
        let x = t[2].split(`
`, 1)[0], w = t[1].length, f = this.options.pedantic ? X(x, w) : x.replace(this.rules.other.leadingSpaceTab, (D) => X(D, w)), m = e.split(`
`, 1)[0], _ = !f.trim(), T = 0;
        if (this.options.pedantic ? (T = 2, c = f.trimStart()) : _ ? T = w + 1 : (T = f.search(this.rules.other.nonSpaceChar), T = T > 4 ? 1 : T, c = f.slice(T), f = c, T += w), _ && this.rules.other.blankLine.test(m) && (e = e.substring(m.length + 1), g = true), !g) {
          let D = this.rules.other.nextBulletRegex(T), V = this.rules.other.hrRegex(T), ie = this.rules.other.fencesBeginRegex(T), Z = this.options.pedantic ? this.rules.other.pedanticHeadingBeginRegex(T) : this.rules.other.headingBeginRegex(T), J = this.rules.other.htmlBeginRegex(T), oe = this.rules.other.blockquoteBeginRegex(T), ae = false;
          for (; e; ) {
            let $e = e.split(`
`, 1)[0], L;
            if (m = $e, this.options.pedantic ? (m = m.replace(this.rules.other.listReplaceNesting, "  "), L = m) : L = m.replace(this.rules.other.leadingSpaceTab, (I) => X(I)), ie.test(m) || Z.test(m) || J.test(m) || oe.test(m) || D.test(m) || V.test(m)) break;
            if (L.search(this.rules.other.nonSpaceChar) >= T || !m.trim()) c += `
` + L.slice(T), ae = false;
            else {
              if (_) break;
              let I = f;
              if (!this.options.pedantic && !c.includes(`
`) && !f.includes("	")) {
                let A;
                for (; !V.test(I) && (A = this.rules.other.nestedBlockMarker.exec(I)); ) I = I.slice(A[0].length);
                if (!I.trim()) break;
              }
              if (I.replace(this.rules.other.tabCharGlobal, "    ").search(this.rules.other.nonSpaceChar) >= 4 || ie.test(I) || Z.test(I) || J.test(I) || V.test(I)) break;
              if (!this.options.pedantic && !ae) {
                let A = f.replace(this.rules.other.nestedContainerMarkers, "");
                if (this.rules.block.fences.test(A) || this.rules.block.heading.test(A) || this.rules.block.hr.test(A)) break;
              }
              let Ce = !this.options.pedantic && /^ {0,3}(?:=+|-+) *$/.test(m) && this.rules.block.lheading.test(`${f}
${m}`) ? `    ${L.replace(/^ {0,3}/, "")}` : m, de = !this.options.pedantic && !ae && L.startsWith("    ") ? this.rules.block.list.exec(f) : null;
              if (de?.[2]) {
                let A = de[1].length, Ie = de[2].replace(this.rules.other.leadingSpaceTab, (Je) => X(Je, A)), Y = Ie.search(this.rules.other.nonSpaceChar);
                Y > 0 && Y <= 4 && !this.rules.other.nestedBlockMarker.test(Ie.slice(Y)) && L.search(this.rules.other.nonSpaceChar) >= A + Y && this.rules.other.listInterruptsParagraph.test(L.slice(A + Y)) && (Ce = `    ${L}`);
              }
              c += `
` + Ce, ae = true;
            }
            _ = !m.trim(), e = e.substring($e.length + 1), f = L.slice(T);
          }
        }
        let H = n.slice(R, r());
        i.loose || (p ? i.loose = true : this.rules.other.doubleBlankLine.test(H) && (p = true)), i.items.push({ type: "list_item", raw: H, task: !!this.options.gfm && this.rules.other.listIsTask.test(c), loose: false, text: c, tokens: [] });
      }
      let u = i.items.at(-1);
      if (u) u.raw = u.raw.trimEnd(), u.text = u.text.trimEnd();
      else return;
      i.raw = n.slice(0, r()).trimEnd();
      let d = [], k = this.lexer.state.top;
      for (let g of i.items) if (this.lexer.state.top = false, d.push(this.lexer.inlineQueue.length), g.tokens = this.lexer.blockTokens(g.text, []), !i.loose) {
        let c = g.tokens.filter((x) => x.type === "space"), R = c.length > 0 && c.some((x) => this.rules.other.anyLine.test(x.raw));
        i.loose = R;
      }
      this.lexer.state.top = k;
      for (let g = 0; g < i.items.length; g++) {
        let c = i.items[g], R = c.tokens[0];
        if (c.task && (R?.type === "text" || R?.type === "paragraph")) {
          c.text = c.text.replace(this.rules.other.listReplaceTask, ""), R.raw = R.raw.replace(this.rules.other.listReplaceTask, ""), R.text = R.text.replace(this.rules.other.listReplaceTask, "");
          let x = this.lexer.inlineQueue;
          for (let f = d[g]; f < x.length; f++) if (x[f].tokens === R.tokens) {
            x[f].src = x[f].src.replace(this.rules.other.listReplaceTask, "");
            break;
          }
          let w = this.rules.other.listTaskCheckbox.exec(c.raw);
          if (w) {
            let f = { type: "checkbox", raw: w[0] + " ", checked: w[0] !== "[ ]" };
            c.checked = f.checked, i.loose ? c.tokens[0] && ["paragraph", "text"].includes(c.tokens[0].type) && "tokens" in c.tokens[0] && c.tokens[0].tokens ? (c.tokens[0].raw = f.raw + c.tokens[0].raw, c.tokens[0].text = f.raw + c.tokens[0].text, c.tokens[0].tokens.unshift(f)) : c.tokens.unshift({ type: "paragraph", raw: f.raw, text: f.raw, tokens: [f] }) : c.tokens.unshift(f);
          }
        } else c.task && (c.task = false);
      }
      if (i.loose) for (let g of i.items) {
        g.loose = true;
        for (let c of g.tokens) c.type === "text" && (c.type = "paragraph");
      }
      return i;
    }
  }
  html(e) {
    let t = this.rules.block.html.exec(e);
    if (t) {
      if (this.lexer.state.lastToken?.type === "paragraph" && !this.rules.other.htmlBeginRegex(4).test(e)) return;
      let n = Pe(t[0]);
      return { type: "html", block: true, raw: n, pre: t[1] === "pre" || t[1] === "script" || t[1] === "style", text: n };
    }
  }
  def(e) {
    let t = this.rules.block.def.exec(e);
    if (t) {
      if (!this.rules.other.startAngleBracket.test(t[2]) && ye(t[2], "()") !== -1) return;
      let n = K(t[1], this.options.pedantic), r = t[2] ? t[2].replace(this.rules.other.hrefBrackets, "$1").replace(this.rules.inline.anyPunctuation, "$1") : "", s = t[3] ? t[3].substring(1, t[3].length - 1).replace(this.rules.inline.anyPunctuation, "$1") : t[3];
      return { type: "def", tag: n, raw: z(t[0], `
`), href: r, title: s };
    }
  }
  table(e) {
    let t, n;
    if (this.options.gfm && !this.options.pedantic) {
      let i = this.rules.other.tableHeader.exec(e);
      if (!i || !this.rules.other.tableDelimiter.test(i[2]) || (t = pe(i[1]), n = i[2].replace(this.rules.other.tableAlignChars, "").split("|"), t.length !== n.length)) return;
    }
    let r = this.rules.block.table.exec(e);
    if (!r || !this.rules.other.tableDelimiter.test(r[2])) return;
    t ??= pe(r[1]), n ??= r[2].replace(this.rules.other.tableAlignChars, "").split("|");
    let s = r[3]?.trim() ? r[3].replace(this.rules.other.tableRowBlankLine, "").split(`
`) : [], o = { type: "table", raw: z(r[0], `
`), header: [], align: [], rows: [] };
    if (t.length === n.length) {
      for (let i of n) this.rules.other.tableAlignRight.test(i) ? o.align.push("right") : this.rules.other.tableAlignCenter.test(i) ? o.align.push("center") : this.rules.other.tableAlignLeft.test(i) ? o.align.push("left") : o.align.push(null);
      for (let i = 0; i < t.length; i++) o.header.push({ text: t[i], tokens: this.lexer.inline(t[i]), header: true, align: o.align[i] });
      for (let i of s) o.rows.push(pe(i, o.header.length).map((a, p) => ({ text: a, tokens: this.lexer.inline(a), header: false, align: o.align[p] })));
      return o;
    }
  }
  lheading(e) {
    let t = this.rules.block.lheading.exec(e);
    if (t) {
      let n = t[1].trim();
      return { type: "heading", raw: z(t[0], `
`), depth: t[2].charAt(0) === "=" ? 1 : 2, text: n, tokens: this.lexer.inline(n) };
    }
  }
  paragraph(e) {
    let t = this.rules.block.paragraph.exec(e);
    if (t) {
      let n = t[1].charAt(t[1].length - 1) === `
` ? t[1].slice(0, -1) : t[1];
      return { type: "paragraph", raw: t[0], text: n, tokens: this.lexer.inline(n) };
    }
  }
  text(e) {
    let t = this.rules.block.text.exec(e);
    if (t) {
      let n = t[0], r = t[0], s = this.rules.other.textIndentedContinuation.exec(e.slice(n.length));
      return s && (n += s[0], r += s[0].replace(this.rules.other.codeRemoveIndent, "")), { type: "text", raw: n, text: r, tokens: this.lexer.inline(r) };
    }
  }
  escape(e) {
    if (e.charCodeAt(0) !== 92) return;
    let t = this.rules.inline.escape.exec(e);
    if (t) return { type: "escape", raw: t[0], text: t[1] };
  }
  tag(e) {
    if (e.charCodeAt(0) !== 60) return;
    let t = this.rules.inline.tag.exec(e);
    if (t) return !this.lexer.state.inLink && this.rules.other.startATag.test(t[0]) ? this.lexer.state.inLink = true : this.lexer.state.inLink && this.rules.other.endATag.test(t[0]) && (this.lexer.state.inLink = false), !this.lexer.state.inRawBlock && this.rules.other.startPreScriptTag.test(t[0]) ? this.lexer.state.inRawBlock = true : this.lexer.state.inRawBlock && this.rules.other.endPreScriptTag.test(t[0]) && (this.lexer.state.inRawBlock = false), { type: "html", raw: t[0], inLink: this.lexer.state.inLink, inRawBlock: this.lexer.state.inRawBlock, block: false, text: t[0] };
  }
  link(e) {
    if (this.lexer.state.linkParenPossible === false) return;
    let t = e.charCodeAt(0);
    if (t !== 91 && t !== 33) return;
    let n = this.rules.inline.link.exec(e);
    if (n) {
      let r = n[0].charAt(0) === "!" ? 2 : 1;
      if (!this.options.pedantic && Ve(e, n[1], r, this.rules)) return;
      let s = n[2].trim();
      if (!this.options.pedantic && this.rules.other.startAngleBracket.test(s)) {
        if (!this.rules.other.endAngleBracket.test(s)) return;
        let p = z(s.slice(0, -1), "\\");
        if ((s.length - p.length) % 2 === 0) return;
      } else {
        let p = ye(n[2], "()");
        if (p === -2) return;
        if (p > -1) {
          let d = (n[0].indexOf("!") === 0 ? 5 : 4) + n[1].length + p;
          n[2] = n[2].substring(0, p), n[0] = n[0].substring(0, d).trim(), n[3] = "";
        }
      }
      let o = z(n[0].slice(0, -1), "\\");
      if ((n[0].length - o.length) % 2 === 0) return;
      let i = n[2], a = "";
      if (this.options.pedantic) {
        let p = this.rules.other.pedanticHrefTitle.exec(i);
        p && (i = p[1], a = p[3]);
      } else a = n[3] ? n[3].slice(1, -1) : "";
      return this.options.pedantic && (i = i.trim()), this.rules.other.startAngleBracket.test(i) && (this.options.pedantic && !this.rules.other.endAngleBracket.test(s) ? i = i.slice(1) : i = i.slice(1, -1)), Xe(n, { href: i && i.replace(this.rules.inline.anyPunctuation, "$1"), title: a && a.replace(this.rules.inline.anyPunctuation, "$1") }, n[0], this.lexer, this.rules);
    }
  }
  reflink(e, t) {
    let n = e.charCodeAt(0);
    if (n !== 91 && n !== 33) return;
    let r;
    if ((r = this.rules.inline.reflink.exec(e)) || (r = this.rules.inline.nolink.exec(e))) {
      let s = r[0].charAt(0) === "!" ? 2 : 1;
      if (!this.options.pedantic && Ve(e, r[1], s, this.rules)) return;
      let o = t[K(r[2] || r[1], this.options.pedantic)];
      if (!o) {
        let i = r[0].charAt(0);
        return { type: "text", raw: i, text: i };
      }
      return Xe(r, o, r[0], this.lexer, this.rules);
    }
  }
  emStrong(e, t, n = "") {
    let r = this.rules.inline.emStrongLDelim.exec(e);
    if (!r || !r[1] && !r[2] && !r[3] && !r[4]) return;
    let s = r[0][0], o = n === s, i = t.length - e.length, a = i;
    for (; !this.options.pedantic && a > 0 && t[a - 1] === s; ) a--;
    let p = [...t.slice(Math.max(0, a - 2), a)].at(-1) ?? "", u = p === "*" || p === "_" || !!this.rules.inline.punctuation.exec(p);
    a < i && (n = p);
    let d = a < i ? u : n === "*" || n === "_" || !!this.rules.inline.punctuation.exec(n);
    if (r[4] && n.match(this.rules.other.unicodeAlphaNumeric)) return;
    let k = r[1] || r[3] || "";
    if (!k || !n || d) {
      let g = [...r[0]].length - 1, c, R, x = g, w = 0, f = i - a + g, m = !this.options.pedantic && !!p.trim() && (!!k || s === "*" && !u);
      if (s !== "*" && s !== "_") return;
      let _ = s === "*" ? this.rules.inline.emStrongRDelimAst : this.rules.inline.emStrongRDelimUnd, T = ce(this, t, s), H = t.length - e.length + g;
      if (T < H) return;
      t = t.slice(-1 * e.length + g);
      let D = T - H;
      for (_.lastIndex = 0; (r = _.exec(t)) !== null && !(r.index > D); ) {
        if (c = r[1] || r[2] || r[3] || r[4] || r[5] || r[6], !c) continue;
        R = [...c].length;
        let V = R > x - g;
        if (r[3] || r[4]) {
          x += R;
          continue;
        } else if ((r[5] || r[6] || m && V) && f % 3 && !((f + R) % 3)) {
          if (o && (r[5] || r[6])) break;
          w += R;
          continue;
        }
        if (x -= R, x > 0) continue;
        R = Math.min(R, R + x + w);
        let ie = [...r[0]][0].length, Z = e.slice(0, g + r.index + ie + R);
        if (Math.min(g, R) % 2) {
          let oe = Z.slice(1, -1);
          return { type: "em", raw: Z, text: oe, tokens: this.lexer.inlineTokens(oe) };
        }
        let J = Z.slice(2, -2);
        return { type: "strong", raw: Z, text: J, tokens: this.lexer.inlineTokens(J) };
      }
    }
  }
  codespan(e) {
    if (e.charCodeAt(0) !== 96) return;
    let t = this.rules.inline.code.exec(e);
    if (t) {
      let n = t[2].replace(this.rules.other.newLineCharGlobal, " "), r = this.rules.other.nonSpaceChar.test(n), s = this.rules.other.startingSpaceChar.test(n) && this.rules.other.endingSpaceChar.test(n);
      return r && s && (n = n.substring(1, n.length - 1)), { type: "codespan", raw: t[0], text: n };
    }
  }
  br(e) {
    let t = e.charCodeAt(0);
    if (t !== 32 && t !== 92 && t !== 10) return;
    let n = this.rules.inline.br.exec(e);
    if (n) return { type: "br", raw: n[0] };
  }
  del(e, t, n = "") {
    if (e.charCodeAt(0) !== 126) return;
    let r = this.rules.inline.delLDelim.exec(e);
    if (!r) return;
    if (!(r[1] || "") || !n || this.rules.inline.punctuation.exec(n)) {
      let o = [...r[0]].length - 1, i, a, p = o, u = this.rules.inline.delRDelim, d = he(this, t), k = t.length - e.length + o;
      if (d < k) return;
      t = t.slice(-1 * e.length + o);
      let g = d - k;
      for (u.lastIndex = 0; (r = u.exec(t)) !== null && !(r.index > g); ) {
        if (i = r[1] || r[2] || r[3] || r[4] || r[5] || r[6], !i || (a = [...i].length, a !== o)) continue;
        if (r[3] || r[4]) {
          p += a;
          continue;
        }
        if (p -= a, p > 0) continue;
        a = Math.min(a, a + p);
        let c = [...r[0]][0].length, R = e.slice(0, o + r.index + c + a), x = R.slice(o, -o);
        return { type: "del", raw: R, text: x, tokens: this.lexer.inlineTokens(x) };
      }
    }
  }
  autolink(e) {
    if (e.charCodeAt(0) !== 60) return;
    let t = this.rules.inline.autolink.exec(e);
    if (t) {
      let n, r;
      return t[2] === "@" ? (n = t[1], r = "mailto:" + n) : (n = t[1], r = n), { type: "link", raw: t[0], text: n, href: r, autolink: true, tokens: [{ type: "text", raw: n, text: n }] };
    }
  }
  url(e) {
    let t;
    if (t = this.rules.inline.url.exec(e)) {
      let n, r;
      if (t[2] === "@") n = t[0], r = "mailto:" + n;
      else {
        let s;
        do
          s = t[0], t[0] = this.rules.inline._backpedal.exec(t[0])?.[0] ?? "";
        while (s !== t[0]);
        n = t[0], t[1] === "www." ? r = "http://" + t[0] : r = t[0];
      }
      return { type: "link", raw: t[0], text: n, href: r, autolink: true, tokens: [{ type: "text", raw: n, text: n }] };
    }
  }
  inlineText(e) {
    let t = this.rules.inline.text.exec(e);
    if (t) {
      let n = this.lexer.state.inRawBlock;
      return { type: "text", raw: t[0], text: n ? t[0] : Qe(t[0]), escaped: n };
    }
  }
};
var y = class l {
  tokens;
  options;
  state;
  inlineQueue;
  tokenizer;
  constructor(e) {
    this.tokens = [], this.tokens.links = /* @__PURE__ */ Object.create(null), this.options = e || $, this.options.tokenizer = this.options.tokenizer || new C(), this.tokenizer = this.options.tokenizer, this.tokenizer.options = this.options, this.tokenizer.lexer = this, this.inlineQueue = [], this.state = { inLink: false, inRawBlock: false, linkEmitted: false, linkParenPossible: true, top: true, inBlockquote: false };
    let t = { other: b, block: re.normal, inline: W.normal };
    this.options.pedantic ? (t.block = re.pedantic, t.inline = W.pedantic) : this.options.gfm && (t.block = re.gfm, this.options.breaks ? t.inline = W.breaks : t.inline = W.gfm), this.tokenizer.rules = t;
  }
  static get rules() {
    return { block: re, inline: W };
  }
  static lex(e, t) {
    return new l(t).lex(e);
  }
  static lexInline(e, t) {
    let n = new l(t);
    return e.includes("\r") && (e = e.replace(b.carriageReturn, `
`)), n.inlineTokens(e);
  }
  lex(e) {
    e = e.replace(b.carriageReturn, `
`), this.blockTokens(e, this.tokens);
    for (let t = 0; t < this.inlineQueue.length; t++) {
      let n = this.inlineQueue[t];
      this.state.inRawBlock = false, this.inlineTokens(n.src, n.tokens);
    }
    return this.inlineQueue = [], this.tokens;
  }
  blockTokens(e, t = [], n = false) {
    this.tokenizer.lexer = this;
    let r = this.state.lastToken;
    this.options.pedantic && (e = e.replace(b.tabCharGlobal, "    ").replace(b.spaceLine, ""));
    let s = 1 / 0, o, i = this.options.gfm && !this.options.pedantic && this.tokenizer.paragraph === C.prototype.paragraph;
    for (; e; ) {
      if (e.length < s) s = e.length;
      else {
        this.infiniteLoopError(e.charCodeAt(0));
        break;
      }
      this.state.lastToken = t.at(-1);
      let a;
      if (this.options.extensions?.block?.some((u) => (a = u.call({ lexer: this }, e, t)) ? (e = e.substring(a.raw.length), t.push(a), true) : false)) continue;
      if (a = this.tokenizer.space(e)) {
        e = e.substring(a.raw.length);
        let u = t.at(-1);
        a.raw.length === 1 && u !== void 0 ? u.raw += `
` : t.push(a);
        continue;
      }
      if (a = this.tokenizer.code(e)) {
        e = e.substring(a.raw.length);
        let u = t.at(-1);
        u?.type === "paragraph" || u?.type === "text" ? (u.raw += (u.raw.endsWith(`
`) ? "" : `
`) + a.raw, u.text += `
` + a.text, this.inlineQueue.at(-1).src = u.text) : t.push(a);
        continue;
      }
      if (a = this.tokenizer.fences(e)) {
        e = e.substring(a.raw.length), t.push(a);
        continue;
      }
      if (a = this.tokenizer.heading(e)) {
        e = e.substring(a.raw.length), t.push(a);
        continue;
      }
      if (a = this.tokenizer.hr(e)) {
        e = e.substring(a.raw.length), t.push(a);
        continue;
      }
      if (a = this.tokenizer.blockquote(e)) {
        e = e.substring(a.raw.length), t.push(a);
        continue;
      }
      if (a = this.tokenizer.list(e)) {
        e = e.substring(a.raw.length), t.push(a);
        continue;
      }
      if (a = this.tokenizer.html(e)) {
        e = e.substring(a.raw.length), t.push(a);
        continue;
      }
      if (a = this.tokenizer.def(e)) {
        e = e.substring(a.raw.length);
        let u = t.at(-1);
        u?.type === "paragraph" || u?.type === "text" ? (u.raw += (u.raw.endsWith(`
`) ? "" : `
`) + a.raw, u.text += `
` + a.raw, this.inlineQueue.at(-1).src = u.text) : (this.tokens.links[a.tag] || (this.tokens.links[a.tag] = { href: a.href, title: a.title }), t.push(a));
        continue;
      }
      if (a = this.tokenizer.table(e)) {
        e = e.substring(a.raw.length), t.push(a);
        continue;
      }
      if (a = this.tokenizer.lheading(e)) {
        e = e.substring(a.raw.length), t.push(a);
        continue;
      }
      let p = e;
      if (this.options.extensions?.startBlock) {
        let u = 1 / 0, d = e.slice(1), k;
        this.options.extensions.startBlock.forEach((g) => {
          k = g.call({ lexer: this }, d), typeof k == "number" && k >= 0 && (u = Math.min(u, k));
        }), u < 1 / 0 && u >= 0 && (p = e.substring(0, u + 1));
      }
      if (this.state.top && (a = this.tokenizer.paragraph(p))) {
        let u = t.at(-1);
        (n || u === o && i) && u?.type === "paragraph" ? (u.raw += (u.raw.endsWith(`
`) ? "" : `
`) + a.raw, u.text += `
` + a.text, this.inlineQueue.pop(), this.inlineQueue.at(-1).src = u.text, o = u) : (t.push(a), o = a), n = p.length !== e.length, e = e.substring(a.raw.length);
        continue;
      }
      if (a = this.tokenizer.text(e)) {
        e = e.substring(a.raw.length);
        let u = t.at(-1);
        u?.type === "text" ? (u.raw += (u.raw.endsWith(`
`) ? "" : `
`) + a.raw, u.text += `
` + a.text, this.inlineQueue.pop(), this.inlineQueue.at(-1).src = u.text) : t.push(a);
        continue;
      }
      if (e) {
        this.infiniteLoopError(e.charCodeAt(0));
        break;
      }
    }
    return this.state.top = true, this.state.lastToken = r, t;
  }
  inline(e, t = []) {
    return this.inlineQueue.push({ src: e, tokens: t }), t;
  }
  linkInText(e) {
    if (!e.includes("[")) return false;
    let t = this.tokenizer.rules.inline.link;
    for (let n of e.matchAll(this.tokenizer.rules.inline.blockSkip)) if (t.test(n[0]) && e.charAt(n.index - 1) !== "!") return true;
    for (let n of e.matchAll(this.tokenizer.rules.inline.reflinkSearch)) {
      let r = n[0], s = r.lastIndexOf("[");
      if (!(r.charAt(0) === "!" || !Object.hasOwn(this.tokens.links, K(r.slice(s + 1, -1), this.options.pedantic))) && !(s > 1 && this.linkInText(r.slice(1, s - 1)))) return true;
    }
    return false;
  }
  inlineTokens(e, t = []) {
    this.tokenizer.lexer = this;
    let n = this.state.linkParenPossible;
    this.state.linkParenPossible = e.includes(")");
    try {
      return this.#t(e, t);
    } finally {
      this.state.linkParenPossible = n;
    }
  }
  #t(e, t) {
    let n = e.includes("*") || e.includes("_") || e.includes("~"), r = n || this.options.hooks?.emStrongMask || this.tokenizer.emStrong !== C.prototype.emStrong || this.tokenizer.del !== C.prototype.del ? this.#r(e) : e;
    if (!n) return this.#e(e, r, t);
    We(this.tokenizer, r);
    try {
      return this.#e(e, r, t);
    } finally {
      Ue(this.tokenizer);
    }
  }
  #e(e, t, n) {
    let r = false, s = "", o = 1 / 0;
    for (; e; ) {
      if (e.length < o) o = e.length;
      else {
        this.infiniteLoopError(e.charCodeAt(0));
        break;
      }
      r || (s = ""), r = false;
      let i;
      if (this.options.extensions?.inline?.some((u) => (i = u.call({ lexer: this }, e, n)) ? (e = e.substring(i.raw.length), n.push(i), true) : false)) continue;
      if (i = this.tokenizer.escape(e)) {
        e = e.substring(i.raw.length), n.push(i);
        continue;
      }
      if (i = this.tokenizer.tag(e)) {
        e = e.substring(i.raw.length), n.push(i);
        continue;
      }
      if (i = this.tokenizer.link(e)) {
        e = e.substring(i.raw.length), n.push(i);
        continue;
      }
      if (i = this.tokenizer.reflink(e, this.tokens.links)) {
        e = e.substring(i.raw.length);
        let u = n.at(-1);
        i.type === "text" && u?.type === "text" ? (u.raw += i.raw, u.text += i.text) : n.push(i);
        continue;
      }
      let a = e[0];
      if (a === "*" || a === "_") {
        let u = t.length - e.length;
        if (ce(this.tokenizer, t, a) <= u) {
          let k = 1;
          for (; k < e.length && e.charCodeAt(k) === a.charCodeAt(0); ) k++;
          let g = e.substring(0, k), c = n.at(-1);
          c?.type === "text" && !c.escaped ? (c.raw += g, c.text += g) : n.push({ type: "text", raw: g, text: g, escaped: false }), e = e.substring(k), s = a, r = true;
          continue;
        }
      } else if (a === "~") {
        let u = t.length - e.length;
        if (he(this.tokenizer, t) <= u) {
          let k = 1;
          for (; k < e.length && e.charCodeAt(k) === 126; ) k++;
          let g = e.substring(0, k), c = n.at(-1);
          c?.type === "text" && !c.escaped ? (c.raw += g, c.text += g) : n.push({ type: "text", raw: g, text: g, escaped: false }), e = e.substring(k), s = a, r = true;
          continue;
        }
      }
      if (i = this.tokenizer.emStrong(e, t, s)) {
        e = e.substring(i.raw.length), n.push(i);
        continue;
      }
      if (i = this.tokenizer.codespan(e)) {
        e = e.substring(i.raw.length), n.push(i);
        continue;
      }
      if (i = this.tokenizer.br(e)) {
        e = e.substring(i.raw.length), n.push(i);
        continue;
      }
      if (i = this.tokenizer.del(e, t, s)) {
        e = e.substring(i.raw.length), n.push(i);
        continue;
      }
      if (i = this.tokenizer.autolink(e)) {
        e = e.substring(i.raw.length), n.push(i);
        continue;
      }
      if (!this.state.inLink && (i = this.tokenizer.url(e))) {
        e = e.substring(i.raw.length), n.push(i);
        continue;
      }
      let p = e;
      if (this.options.extensions?.startInline) {
        let u = 1 / 0, d = e.slice(1), k;
        this.options.extensions.startInline.forEach((g) => {
          k = g.call({ lexer: this }, d), typeof k == "number" && k >= 0 && (u = Math.min(u, k));
        }), u < 1 / 0 && u >= 0 && (p = e.substring(0, u + 1));
      }
      if (i = this.tokenizer.inlineText(p)) {
        e = e.substring(i.raw.length), i.raw.slice(-1) !== "_" && (s = i.raw.slice(-1)), r = true;
        let u = n.at(-1);
        u?.type === "text" ? (u.raw += i.raw, u.text += i.text) : n.push(i);
        continue;
      }
      if (e) {
        this.infiniteLoopError(e.charCodeAt(0));
        break;
      }
    }
    return n;
  }
  #n(e) {
    let { blockSkip: t, tag: n, autolink: r } = this.tokenizer.rules.inline, s = "", o = 0, i;
    for (t.lastIndex = 0; i = t.exec(e); ) {
      let a = i.index + (i[2] ? i[2].length : 0), p = i.index + i[0].length;
      if (e.charAt(a) === "<") {
        let u = e.slice(a), d = n.exec(u) || r.exec(u);
        if (!d) {
          t.lastIndex = a + 1;
          continue;
        }
        p = a + d[0].length, t.lastIndex = p;
      }
      s += e.slice(o, a) + "[" + "a".repeat(p - a - 2) + "]", o = p;
    }
    return s + e.slice(o);
  }
  #r(e) {
    let t = e;
    if (this.tokens.links && e.includes("[")) {
      let n = this.tokenizer.rules.inline.reflinkSearch, r = (s) => {
        let o = s.lastIndexOf("[");
        if (!Object.hasOwn(this.tokens.links, K(s.slice(o + 1, -1), this.options.pedantic))) return s;
        if (o > 1 && s.charAt(0) !== "!") {
          let i = s.slice(1, o - 1);
          if (this.linkInText(i)) return "[" + i.replace(n, r) + "][" + "a".repeat(s.length - o - 2) + "]";
        }
        return "[" + "a".repeat(s.length - 2) + "]";
      };
      t = t.replace(n, r);
    }
    return t = t.replace(this.tokenizer.rules.inline.anyPunctuationOutsideCode, (n, r, s) => s ? "+".repeat(n.length) : r ? r + n.slice(r.length, -r.length).replace(/`/g, "+") + r : n), t = this.#n(t), t = this.options.hooks?.emStrongMask?.call({ lexer: this }, t) ?? t, t;
  }
  infiniteLoopError(e) {
    let t = "Infinite loop on byte: " + e;
    if (this.options.silent) console.error(t);
    else throw new Error(t);
  }
};
function _e(l3, e = false) {
  let t;
  for (let n = 0; n < l3.length; n++) {
    let r = l3[n], s = r;
    if (r.type === "codespan" || r.type === "escape" || e && r.type === "text") {
      let o = P(r.text, true);
      o !== r.text && (s = { ...r, text: o });
    } else if (r.type === "link" && r.autolink) {
      let o = P(r.text, true), i = r.tokens, a = i && (i.length === 1 && i[0].type === "text" && i[0].text === r.text ? o !== r.text ? [{ ...i[0], text: o }] : i : _e(i, true));
      (o !== r.text || a !== i) && (s = a !== i ? { ...r, text: o, tokens: a } : { ...r, text: o });
    } else if ("tokens" in r && r.tokens) {
      let o = _e(r.tokens, e);
      o !== r.tokens && (s = { ...r, tokens: o });
    }
    s !== r ? (t || (t = l3.slice(0, n)), t.push(s)) : t && t.push(r);
  }
  return t || l3;
}
var M = class {
  options;
  parser;
  constructor(e) {
    this.options = e || $;
  }
  space(e) {
    return "";
  }
  code({ text: e, lang: t, escaped: n }) {
    let r = (t || "").trim().match(b.notSpaceStart)?.[0], s = e ? e.replace(b.endingNewline, "") + `
` : "";
    return r ? '<pre><code class="language-' + P(r) + '">' + (n ? s : P(s, true)) + `</code></pre>
` : "<pre><code>" + (n ? s : P(s, true)) + `</code></pre>
`;
  }
  blockquote({ tokens: e }) {
    return `<blockquote>
${this.parser.parse(e)}</blockquote>
`;
  }
  html({ text: e }) {
    return e;
  }
  def(e) {
    return "";
  }
  heading({ tokens: e, depth: t }) {
    return `<h${t}>${this.parser.parseInline(e)}</h${t}>
`;
  }
  hr(e) {
    return `<hr>
`;
  }
  list(e) {
    let t = e.ordered, n = e.start, r = "";
    for (let i = 0; i < e.items.length; i++) {
      let a = e.items[i];
      r += this.listitem(a);
    }
    let s = t ? "ol" : "ul", o = t && n !== 1 ? ' start="' + n + '"' : "";
    return "<" + s + o + `>
` + r + "</" + s + `>
`;
  }
  listitem(e) {
    return `<li>${this.parser.parse(e.tokens)}</li>
`;
  }
  checkbox({ checked: e }) {
    return "<input " + (e ? 'checked="" ' : "") + 'disabled="" type="checkbox"> ';
  }
  paragraph({ tokens: e }) {
    return `<p>${this.parser.parseInline(e)}</p>
`;
  }
  table(e) {
    let t = "", n = "";
    for (let s = 0; s < e.header.length; s++) n += this.tablecell(e.header[s]);
    t += this.tablerow({ text: n });
    let r = "";
    for (let s = 0; s < e.rows.length; s++) {
      let o = e.rows[s];
      n = "";
      for (let i = 0; i < o.length; i++) n += this.tablecell(o[i]);
      r += this.tablerow({ text: n });
    }
    return r && (r = `<tbody>${r}</tbody>`), `<table>
<thead>
` + t + `</thead>
` + r + `</table>
`;
  }
  tablerow({ text: e }) {
    return `<tr>
${e}</tr>
`;
  }
  tablecell(e) {
    let t = this.parser.parseInline(e.tokens), n = e.header ? "th" : "td";
    return (e.align ? `<${n} align="${e.align}">` : `<${n}>`) + t + `</${n}>
`;
  }
  strong({ tokens: e }) {
    return `<strong>${this.parser.parseInline(e)}</strong>`;
  }
  em({ tokens: e }) {
    return `<em>${this.parser.parseInline(e)}</em>`;
  }
  codespan({ text: e }) {
    return `<code>${P(e, true)}</code>`;
  }
  br(e) {
    return "<br>";
  }
  del({ tokens: e }) {
    return `<del>${this.parser.parseInline(e)}</del>`;
  }
  link({ href: e, title: t, text: n, tokens: r, autolink: s }) {
    let o = s ? P(n, true) : this.parser.parseInline(r), i = we(e);
    if (i === null) return o;
    e = P(i, s);
    let a = '<a href="' + e + '"';
    return t && (a += ' title="' + P(t) + '"'), a += ">" + o + "</a>", a;
  }
  image({ href: e, title: t, text: n, tokens: r }) {
    r && (n = this.parser.parseInline(_e(r), this.parser.textRenderer));
    let s = we(e);
    if (s === null) return P(n);
    e = s;
    let o = `<img src="${P(e)}" alt="${P(n)}"`;
    return t && (o += ` title="${P(t)}"`), o += ">", o;
  }
  text(e) {
    return "tokens" in e && e.tokens ? this.parser.parseInline(e.tokens) : "escaped" in e && e.escaped ? e.text : P(e.text);
  }
};
var q = class {
  parser;
  strong({ text: e, tokens: t }) {
    return t ? this.parser.parseInline(t, this) : e;
  }
  em({ text: e, tokens: t }) {
    return t ? this.parser.parseInline(t, this) : e;
  }
  codespan({ text: e }) {
    return e;
  }
  del({ text: e, tokens: t }) {
    return t ? this.parser.parseInline(t, this) : e;
  }
  html({ text: e }) {
    return e;
  }
  text({ text: e }) {
    return e;
  }
  link({ text: e, tokens: t }) {
    return t ? this.parser.parseInline(t, this) : e;
  }
  image({ text: e, tokens: t }) {
    return t ? this.parser.parseInline(t, this) : e;
  }
  br() {
    return `
`;
  }
  checkbox({ raw: e }) {
    return e;
  }
};
var S = class l2 {
  options;
  renderer;
  textRenderer;
  constructor(e) {
    this.options = e || $, this.options.renderer = this.options.renderer || new M(), this.renderer = this.options.renderer, this.renderer.options = this.options, this.renderer.parser = this, this.textRenderer = new q(), this.textRenderer.parser = this;
  }
  static parse(e, t) {
    return new l2(t).parse(e);
  }
  static parseInline(e, t) {
    return new l2(t).parseInline(e);
  }
  parse(e) {
    this.renderer.parser = this;
    let t = "";
    for (let n = 0; n < e.length; n++) {
      let r = e[n], s = this.options.extensions?.renderers;
      if (s && Object.hasOwn(s, r.type) && s[r.type]) {
        let i = r, a = s[i.type].call({ parser: this }, i);
        if (a !== false || !["space", "hr", "heading", "code", "table", "blockquote", "list", "checkbox", "html", "def", "paragraph", "text"].includes(i.type)) {
          t += a === false ? "" : a ?? "";
          continue;
        }
      }
      let o = r;
      switch (o.type) {
        case "space": {
          t += this.renderer.space(o);
          break;
        }
        case "hr": {
          t += this.renderer.hr(o);
          break;
        }
        case "heading": {
          t += this.renderer.heading(o);
          break;
        }
        case "code": {
          t += this.renderer.code(o);
          break;
        }
        case "table": {
          t += this.renderer.table(o);
          break;
        }
        case "blockquote": {
          t += this.renderer.blockquote(o);
          break;
        }
        case "list": {
          t += this.renderer.list(o);
          break;
        }
        case "checkbox": {
          t += this.renderer.checkbox(o);
          break;
        }
        case "html": {
          t += this.renderer.html(o);
          break;
        }
        case "def": {
          t += this.renderer.def(o);
          break;
        }
        case "paragraph": {
          t += this.renderer.paragraph(o);
          break;
        }
        case "text": {
          t += this.renderer.text(o);
          break;
        }
        default: {
          let i = 'Token with "' + o.type + '" type was not found.';
          if (this.options.silent) return console.error(i), "";
          throw new Error(i);
        }
      }
    }
    return t;
  }
  parseInline(e, t = this.renderer) {
    this.renderer.parser = this;
    let n = "";
    for (let r = 0; r < e.length; r++) {
      let s = e[r], o = this.options.extensions?.renderers;
      if (o && Object.hasOwn(o, s.type) && o[s.type]) {
        let a = o[s.type].call({ parser: this }, s);
        if (a !== false || !["escape", "html", "link", "image", "checkbox", "strong", "em", "codespan", "br", "del", "text"].includes(s.type)) {
          n += a === false ? "" : a ?? "";
          continue;
        }
      }
      let i = s;
      switch (i.type) {
        case "escape": {
          n += t.text(i);
          break;
        }
        case "html": {
          n += t.html(i);
          break;
        }
        case "link": {
          n += t.link(i);
          break;
        }
        case "image": {
          n += t.image(i);
          break;
        }
        case "checkbox": {
          n += t.checkbox(i);
          break;
        }
        case "strong": {
          n += t.strong(i);
          break;
        }
        case "em": {
          n += t.em(i);
          break;
        }
        case "codespan": {
          n += t.codespan(i);
          break;
        }
        case "br": {
          n += t.br(i);
          break;
        }
        case "del": {
          n += t.del(i);
          break;
        }
        case "text": {
          n += t.text(i);
          break;
        }
        default: {
          let a = 'Token with "' + i.type + '" type was not found.';
          if (this.options.silent) return console.error(a), "";
          throw new Error(a);
        }
      }
    }
    return n;
  }
};
var B = class {
  options;
  block;
  constructor(e) {
    this.options = e || $;
  }
  static passThroughHooks = /* @__PURE__ */ new Set(["preprocess", "postprocess", "processAllTokens", "emStrongMask"]);
  static passThroughHooksRespectAsync = /* @__PURE__ */ new Set(["preprocess", "postprocess", "processAllTokens"]);
  preprocess(e) {
    return e;
  }
  postprocess(e) {
    return e;
  }
  processAllTokens(e) {
    return e;
  }
  emStrongMask(e) {
    return e;
  }
  provideLexer(e = this.block) {
    return e ? y.lex : y.lexInline;
  }
  provideParser(e = this.block) {
    return e ? S.parse : S.parseInline;
  }
};
function v3(l3, e) {
  if (Array.isArray(e)) for (let t = 0; t < e.length; t++) l3.push(e[t]);
  else l3.push(e);
}
var se = class {
  defaults = G();
  options = this.setOptions;
  parse = this.parseMarkdown(true);
  parseInline = this.parseMarkdown(false);
  Parser = S;
  Renderer = M;
  TextRenderer = q;
  Lexer = y;
  Tokenizer = C;
  Hooks = B;
  constructor(...e) {
    this.use(...e);
  }
  walkTokens(e, t) {
    let n = [];
    for (let r of e) switch (v3(n, t.call(this, r)), r.type) {
      case "table": {
        let s = r;
        for (let o of s.header) v3(n, this.walkTokens(o.tokens, t));
        for (let o of s.rows) for (let i of o) v3(n, this.walkTokens(i.tokens, t));
        break;
      }
      case "list": {
        let s = r;
        v3(n, this.walkTokens(s.items, t));
        break;
      }
      default: {
        let s = r;
        this.defaults.extensions?.childTokens?.[s.type] ? this.defaults.extensions.childTokens[s.type].forEach((o) => {
          if (s[o]) {
            let i = s[o].flat(1 / 0);
            v3(n, this.walkTokens(i, t));
          }
        }) : s.tokens && v3(n, this.walkTokens(s.tokens, t));
      }
    }
    return n;
  }
  use(...e) {
    let t = this.defaults.extensions || { renderers: /* @__PURE__ */ Object.create(null), childTokens: /* @__PURE__ */ Object.create(null) };
    return e.forEach((n) => {
      let r = { ...n };
      if (r.async = this.defaults.async || r.async || false, n.extensions && (n.extensions.forEach((s) => {
        if (!s.name) throw new Error("extension name required");
        if ("renderer" in s && s.renderer) {
          let o = s.renderer, i = t.renderers[s.name];
          i ? t.renderers[s.name] = function(...a) {
            let p = o.apply(this, a);
            return p === false && (p = i.apply(this, a)), p;
          } : t.renderers[s.name] = o;
        }
        if ("tokenizer" in s && s.tokenizer) {
          if (!s.level || s.level !== "block" && s.level !== "inline") throw new Error("extension level must be 'block' or 'inline'");
          let o = t[s.level];
          o ? o.unshift(s.tokenizer) : t[s.level] = [s.tokenizer], s.start && (s.level === "block" ? t.startBlock ? t.startBlock.push(s.start) : t.startBlock = [s.start] : s.level === "inline" && (t.startInline ? t.startInline.push(s.start) : t.startInline = [s.start]));
        }
        "childTokens" in s && s.childTokens && (t.childTokens[s.name] = s.childTokens);
      }), r.extensions = t), n.renderer) {
        let s = this.defaults.renderer || new M(this.defaults);
        for (let o in n.renderer) {
          if (!(o in s)) throw new Error(`renderer '${o}' does not exist`);
          if (["options", "parser"].includes(o)) continue;
          let i = o, a = n.renderer[i];
          if (a === void 0) continue;
          let p = s[i];
          s[i] = (...u) => {
            let d = a.apply(s, u);
            return d === false && (d = p.apply(s, u)), d === false ? "" : d ?? "";
          };
        }
        r.renderer = s;
      }
      if (n.tokenizer) {
        let s = this.defaults.tokenizer || new C(this.defaults);
        for (let o in n.tokenizer) {
          if (!(o in s)) throw new Error(`tokenizer '${o}' does not exist`);
          if (["options", "rules", "lexer"].includes(o)) continue;
          let i = o, a = n.tokenizer[i];
          if (a === void 0) continue;
          let p = s[i];
          s[i] = (...u) => {
            let d = a.apply(s, u);
            return d === false && (d = p.apply(s, u)), d;
          };
        }
        r.tokenizer = s;
      }
      if (n.hooks) {
        let s = this.defaults.hooks || new B();
        for (let o in n.hooks) {
          if (!(o in s)) throw new Error(`hook '${o}' does not exist`);
          if (["options", "block"].includes(o)) continue;
          let i = o, a = n.hooks[i];
          if (a === void 0) continue;
          let p = s[i];
          B.passThroughHooks.has(o) ? s[i] = (u) => {
            if (s.options.async && B.passThroughHooksRespectAsync.has(o)) return (async () => {
              let k = await a.call(s, u);
              return p.call(s, k);
            })();
            let d = a.call(s, u);
            return p.call(s, d);
          } : s[i] = (...u) => {
            if (s.options.async) return (async () => {
              let k = await a.apply(s, u);
              return k === false && (k = await p.apply(s, u)), k;
            })();
            let d = a.apply(s, u);
            return d === false && (d = p.apply(s, u)), d;
          };
        }
        r.hooks = s;
      }
      if (n.walkTokens) {
        let s = this.defaults.walkTokens, o = n.walkTokens;
        r.walkTokens = function(i) {
          let a = [];
          return v3(a, o.call(this, i)), s && v3(a, s.call(this, i)), a;
        };
      }
      this.defaults = { ...this.defaults, ...r };
    }), this;
  }
  setOptions(e) {
    return this.defaults = { ...this.defaults, ...e }, this;
  }
  lexer(e, t) {
    return y.lex(e, t ?? this.defaults);
  }
  parser(e, t) {
    return S.parse(e, t ?? this.defaults);
  }
  parseMarkdown(e) {
    return (n, r) => {
      let s = { ...r }, o = { ...this.defaults, ...s }, i = this.onError(!!o.silent, !!o.async);
      if (this.defaults.async === true && s.async === false) return i(new Error("marked(): The async option was set to true by an extension. Remove async: false from the parse options object to return a Promise."));
      if (typeof n > "u" || n === null) return i(new Error("marked(): input parameter is undefined or null"));
      if (typeof n != "string") return i(new Error("marked(): input parameter is of type " + Object.prototype.toString.call(n) + ", string expected"));
      if (o.hooks && (o.hooks.options = o, o.hooks.block = e), o.async) return (async () => {
        let a = o.hooks ? await o.hooks.preprocess(n) : n, u = await (o.hooks ? await o.hooks.provideLexer(e) : e ? y.lex : y.lexInline)(a, o), d = o.hooks ? await o.hooks.processAllTokens(u) : u;
        o.walkTokens && await Promise.all(this.walkTokens(d, o.walkTokens));
        let g = await (o.hooks ? await o.hooks.provideParser(e) : e ? S.parse : S.parseInline)(d, o);
        return o.hooks ? await o.hooks.postprocess(g) : g;
      })().catch(i);
      try {
        o.hooks && (n = o.hooks.preprocess(n));
        let p = (o.hooks ? o.hooks.provideLexer(e) : e ? y.lex : y.lexInline)(n, o);
        o.hooks && (p = o.hooks.processAllTokens(p)), o.walkTokens && this.walkTokens(p, o.walkTokens);
        let d = (o.hooks ? o.hooks.provideParser(e) : e ? S.parse : S.parseInline)(p, o);
        return o.hooks && (d = o.hooks.postprocess(d)), d;
      } catch (a) {
        return i(a);
      }
    };
  }
  onError(e, t) {
    return (n) => {
      let r = n instanceof Error ? n : new Error(String(n));
      if (r.message += `
Please report this to https://github.com/markedjs/marked.`, e) {
        let s = "<p>An error occurred:</p><pre>" + P(r.message + "", true) + "</pre>";
        return t ? Promise.resolve(s) : s;
      }
      if (t) return Promise.reject(r);
      throw r;
    };
  }
};
var F = new se();
function O(l3, e) {
  return F.parse(l3, e);
}
function sn(l3, e) {
  return F.parseInline(l3, e);
}
O.options = O.setOptions = function(l3) {
  return F.setOptions(l3), O.defaults = F.defaults, ge(O.defaults), O;
};
O.getDefaults = G;
O.defaults = $;
function on(...l3) {
  return F.use(...l3), O.defaults = F.defaults, ge(O.defaults), O;
}
O.use = on;
O.walkTokens = function(l3, e) {
  return F.walkTokens(l3, e);
};
O.parseInline = sn;
O.Parser = S;
O.parser = S.parse;
O.Renderer = M;
O.TextRenderer = q;
O.Lexer = y;
O.lexer = y.lex;
O.Tokenizer = C;
O.Hooks = B;
O.parse = O;
var Xn = O.options;
var Vn = O.setOptions;
var Jn = O.walkTokens;
var Yn = O.parseInline;
var tr = S.parse;
var nr = y.lex;

// ../../node_modules/.pnpm/entities@8.1.0/node_modules/entities/dist/decode-codepoint.js
var c1 = [
  8364,
  0,
  8218,
  402,
  8222,
  8230,
  8224,
  8225,
  710,
  8240,
  352,
  8249,
  338,
  0,
  381,
  0,
  0,
  8216,
  8217,
  8220,
  8221,
  8226,
  8211,
  8212,
  732,
  8482,
  353,
  8250,
  339,
  0,
  382,
  376
];
function isInvalidCodePoint(codePoint) {
  return codePoint === 0 || codePoint >= 55296 && codePoint <= 57343 || codePoint > 1114111;
}
function replaceCodePoint(codePoint) {
  if (isInvalidCodePoint(codePoint)) {
    return 65533;
  }
  if (codePoint >= 128 && codePoint <= 159) {
    return c1[codePoint - 128] || codePoint;
  }
  return codePoint;
}
function replaceCodePointXML(codePoint) {
  return isInvalidCodePoint(codePoint) ? 65533 : codePoint;
}

// ../../node_modules/.pnpm/entities@8.1.0/node_modules/entities/dist/internal/decode-shared.js
var BASE91_INVERSE = /* @__PURE__ */ (() => {
  const table = new Uint8Array(127);
  let code = 0;
  for (let char = 33; char <= 126; char++) {
    if (char !== 34 && char !== 36 && char !== 92) {
      table[char] = code++;
    }
  }
  return table;
})();
function decodeTrieDict(input, resultLength, atomCount, dict1AtomCount, ngramCount, dictSize) {
  const base = 91;
  const inputLength = input.length;
  const twoCharBias = dictSize * (base - 1);
  let pos = 0;
  const readSlotCode = () => {
    const c12 = BASE91_INVERSE[input.charCodeAt(pos++)];
    return c12 < dictSize ? c12 : c12 * base - twoCharBias + BASE91_INVERSE[input.charCodeAt(pos++)];
  };
  const dict2AtomCount = atomCount - dict1AtomCount;
  const slotCount = atomCount + ngramCount;
  const single = new Int32Array(slotCount);
  single.fill(-1, dict1AtomCount, dictSize);
  single.fill(-1, dictSize + dict2AtomCount, slotCount);
  const start = new Int32Array(slotCount);
  const length = new Int32Array(slotCount);
  function decodeDelta(count, off) {
    let previous = 0;
    let slot = off;
    const end = off + count;
    while (slot < end) {
      const code = BASE91_INVERSE[input.charCodeAt(pos++)];
      if (code < 89) {
        previous += code;
        single[slot++] = previous;
      } else if (code === 89) {
        let runLength = BASE91_INVERSE[input.charCodeAt(pos++)] + 2;
        while (runLength--)
          single[slot++] = ++previous;
      } else {
        const next = BASE91_INVERSE[input.charCodeAt(pos++)];
        previous += 89 + // eslint-disable-next-line unicorn/prefer-minimal-ternary -- branches read a different number of side-effecting input bytes
        (next < 90 ? next * base + BASE91_INVERSE[input.charCodeAt(pos++)] : BASE91_INVERSE[input.charCodeAt(pos++)] * 8281 + BASE91_INVERSE[input.charCodeAt(pos++)] * base + BASE91_INVERSE[input.charCodeAt(pos++)]);
        single[slot++] = previous;
      }
    }
  }
  decodeDelta(dict1AtomCount, 0);
  decodeDelta(dict2AtomCount, dictSize);
  const references = new Int32Array(ngramCount * 2);
  let poolSize = 0;
  let ngramIndex = 0;
  function readNgramReferences(count, startSlot) {
    for (let index = 0; index < count; index++) {
      const slot = startSlot + index;
      const a = readSlotCode();
      const b3 = readSlotCode();
      references[ngramIndex * 2] = a;
      references[ngramIndex * 2 + 1] = b3;
      ngramIndex += 1;
      start[slot] = poolSize;
      const entryLength = (single[a] < 0 ? length[a] : 1) + (single[b3] < 0 ? length[b3] : 1);
      length[slot] = entryLength;
      poolSize += entryLength;
    }
  }
  readNgramReferences(ngramCount - dictSize + dict1AtomCount, dictSize + dict2AtomCount);
  readNgramReferences(dictSize - dict1AtomCount, dict1AtomCount);
  const pool = new Uint16Array(poolSize);
  let write = 0;
  for (let index = 0; index < ngramIndex; index++) {
    for (let half = 0; half < 2; half++) {
      const source = references[index * 2 + half];
      const value = single[source];
      if (value < 0) {
        let read = start[source];
        const readEnd = read + length[source];
        while (read < readEnd)
          pool[write++] = pool[read++];
      } else {
        pool[write++] = value;
      }
    }
  }
  const out = new Uint16Array(resultLength);
  let outIndex = 0;
  while (pos < inputLength) {
    let slot = BASE91_INVERSE[input.charCodeAt(pos++)];
    if (slot >= dictSize) {
      slot = slot * base - twoCharBias + BASE91_INVERSE[input.charCodeAt(pos++)];
    }
    const value = single[slot];
    if (value < 0) {
      let read = start[slot];
      const readEnd = read + length[slot];
      while (read < readEnd)
        out[outIndex++] = pool[read++];
    } else {
      out[outIndex++] = value;
    }
  }
  return out;
}

// ../../node_modules/.pnpm/entities@8.1.0/node_modules/entities/dist/generated/decode-data-html.js
var htmlDecodeTree = /* @__PURE__ */ decodeTrieDict("!}.&u%}'&}*'~!6*)%&,~!J~!J~%L~y<~!R,~~%Lu~~#GD~~#|)1#%}^%}2%+#.##%##%}&%##%'#%##&%#%#'%#&#%#&#'#%%#&#%##%#)%''%&%#%#'%#%%#%%}%%%#%#&(23#%%#&-%0%('1#(##%#'##+%'*.:1}#%#6-+(%'%%#%%%}#L'2351&('%}&/N'(0(/*-%(%%}#'+&T%7.2}#&%&#%#36/5##%&%%#&#%%#))2%%##%&&'0~!#*+&'%1~!%).'3q?&%'1~!.##%6(~!+%%%(Gw'rT~!E#<nA%#jZ~!H%(~!42##~!*31&~!G%U~#)5~#`3~!J~!Z~%]~%Y~%C~!q~!u~#kz~%#~!6'~!D~!U~!?~#T~!c%~!G#'~%7|~!G~!J~!G&~#pb~(Df}#%}*&}#%##%##%##&#-}&'#'&%#.++}%mI,#,@&(}*%}*'%&##&#%##%}&0}#.},U},%}+%}&%}#%##&}B%(}(%}+%)})%##%#&}&%##%&}<%}>%#%&}*%}(%}9%}/%})%}*%}*%}?&}&%}3%}&*#%})%#%#)}#&#-#+*%E%%'%'#%}#*V##&##I}#&&##%&%#&&Qf%%))w/0+&%#(#.%-''''++++7}>%4'',##1,#%#&%##&#'##&#*#9)%&%}#*}%,#+P(%A&%#'&##wSD',9E00#y#@}(+}&%&>~!#~!X}#*}(&&}(&}(,%}%&#+&}#&}I%#%}%)#(},'%#*}4%%#%}(''}#/##(##),%-##%%)#&}(.}&%#&}%%}*&#%},&&}&%}#%*'#%})%}D&}&%}-&}6&#&}-,%}#%})-(~+`~,=?~I9'9%~!,#%})%})%}@%}?%}(~!?~#<~#pP~#BG~#=1#%K+~#?#~%;)~#A~#mF1~#A'~'X%'~#lR~#N~'N~#r~#m#-~#i'?%#'%~#B%##%,%#~#_%#0%~#]732~,w~2+#:&#%&'0%&>%}#>##F+)#%&&#(+_}4&}-%}(&}@&}O7Fdf0@+/v4}&WU##&/0#&'('B#%}.%}'+#%}#%%&#&%#%##+#&#)#6#'#.},%}c%},%#%##%&#&%#&~#>'*-.%##%##%}#%%}%'~#)D1}#%*&~#_%%'(~#S2%'.}#~#=##*'*-%}&'%'##&&~'E%.#&~#M4}%%##&'%#~#O1##%&#'+~#<B%##%%'%+~#;#@%}#&%#&&%#(~#H1}'%'##&&~#?A}&'~#D#%32}'&&&&~#[}'(#%}'~#;C})&}%%#%~#=&%,3}%'(#%%~#^'#&&)#%'~#Y%-~#d-%'~#^%%&#&&&}#~#b~2t*&'~&(~&@~0%~e~3}%*''0})&}+~!9##-}#%-hD*)1fC#%/&/fB#40~!+#)*4~!+~!K'&:~!/*7~!.#~!H~!L':~%x&~!H#~!*~%1~!I#~!+A~#p'~!F~~#-#~,,(~.Z~!V~%;'B'mq-W~!N~%I%#&&#&}#%},%%}'%}+X#%}#&}(%}'%}<%}#%}%%'}'%}:~![)9@~%>~#UA%-%##&~!C%~!-.9:~!1~!-^2/:a~!y,D*J#-5)/4~%23,~#G~!L1~!0X3`~!2+~!!0-~&E~!W~!o,>Y&]~%cZx_&~#O*9#A#'#+I'%#)~!0B*-5A+-((F&*M#)(-7-5+'-3a5Vi~!Y~!?+[)%3),ERHm~!+:D,VG.+)?fB%%*(%)'(#&80%1'8`K8?`+'Z#&O&'H5#*9)A%%5&3))0%39+.*7#()&&*=4@**L)<'_&*+..;(#*+)./&0#3)%')-8(4ixD(&.}%,('aI:,)%,k2231T)I'#/-W7,/'Q#.'Y24+h')37</31&83##&0#),H(?'&?/1##%#&&#%''-%&&&#(&''&#.-'%#%%(,')*'&#&#'##%(%(#%('#&##%%%%('%#%#%%#%#&%##h>w+v<ayvyvcg.uuhKr}g/v|g>u9i[~>g5uI~=RvdwEg;v/g;uk!!TTSx]@RT!U!#!@VBRUU!'UTe-d0c`e&gSdicedFcrdTaqb.kYcAohdYd@a3e+d}dMdtd.aJ#bqcK`dle/e.e'dwdPdodddjbEb}ogd^ofdpduc6j?l%d{drdqc)d7bacOdQ%T#Y)X.sR[yH>6Vyv3[xwLu>vo'!*.[yBacahoj>6Rew3[xqdZa#!a&#^(X-[yG>6Vyu3[xvg3sEr|g.u/Ri9db0T#^(Xa)!-[y;>6Vylg4wKs{JwNZt3@3r=c4Z([xlg;wKt!cpq's@v7A'*a(a+!-a#[y<3Dt?3Dt'>6Vym3[xmg9rxsNJwLZt4~?r?db1T#`-!(Xa,!0[yS>6Vz%NuQs.g4wKtnJwNZtS@3r>c4Z([y%g;wKtrdga8!a(!#&T*Y-Xa#!a0<or[yc3Dtq>6Vz43[y3JwNZtf@3s!Ju}!%Dti:pm3c_%X#tjB5pkd6q!r]u?voC'*-a.a2!0a&a+[yI3DtI3Ds~3DtH>6Vyw3[xx;:s#~<5pKJwNZtE@3r~d`a)!a2T#a.(!+U.X1[yT3Dt`3Dtv>6Vz&3[y&g9rxwzcxstPu.<rAJwLZtT~?r@dZa%!a.&^*Za(/Reu[ya>6Vz23[y1g3sEr}wkg{NuQRg{ci(U#5@b`~,cg#U(2WnH5wugcRh7dX#T(Y,a'Ta!!a,[yZ<]mj>6Vz,3[y+Pv#5ReZKu+=,%!H}7ABwkaS?Rh:BcW(X#<]mrj:ubv/ARekdg%!(!a.*Ta(Y.X1!#sP>Rl*Dt6[y>>6Vyo3Wf*jOvuumvuRgRJuq*!:9<B@bX~3jVv&v@s@5Re[d/rQt{uAvo&a&a*)a2!,0Wf!3Dt0=Bs'>6Re}3[xy~<5s%JwJZt1~Gs)c;&!#2sJkNuXvzq7rxu,Re8dka4!a8(aEZ+a@Y.X1Xa)[yd=Bs(3DtP>6Vz53[y4cX#X&Re:avRe9~<5s&JwJZtQ~Gs*i^rzvdRg+Jv{%!2sbB@bX}kdga,!Za?&^*T1/!a'Dt+[y6>6Vyf3Wf%g/u;s4hGu6?Rh-JvZ,!c%#&RoX54Rivj7uyvf8RgTKvZB%*!2sGh<vu5Rgq<=C::9bb~#dZ#T&Ta6Y.X*Dt>[y93Wf)coZ(T,6VyifluvRgC@95@B@bX~/hFu34cC#T,k/unq8w8Q5RkUklwQuzunq8w8Q5Rk8d/rJu?v8w9)-&!a0a;a&aIWejg3sEr/h1s<DtDJvyZqY5aws3Jvy!&Wei~Hr1:au5@Bag>23E~5c:Z&bX};kKv?w&unuVu5Rjc;>bs)#~@:Rh.=ay<a]C;b`}Vd6s/t{uAvoaxa()!a,a7%-a#a2Dt,[yF2Wo[>6Vyt3[xuNuPRi&NuPwpi#RoWh?vf8Ri%Jv]!%Ri:KvxD!.'2WeAjZu`q9rxu,Re7woeAg-unLq(qA_/*2Wg_g3u5q^9:4E}/jTrxrzv=Wkkd~0UX#^^Xa-a1a5T&a=U1a'*aEa]!a*aPaA-adok[y54Rn>;:p3~Dp5g9rpsFNvZqjg3uJp4~<5p0Pw;5qlJwNZt*@3p1Pw:5p/Ou!5p2JvG'!6Vye=<qnJvh_[xhg3v,Rh3kOwOw-sDuev/Re^dha[a%!%!a+#Ta7)-5TaCaO!aka!a)sf[yb2>Rl!9ARiq5E}Qg=ucRkBE|oJrJ_@Wk~@Wk{JrJ_@Wk|@WkyJrJ_@Wk}@WkzJvO_[y2g-vMRmiKuYC!)&>Ri;>Ri<@3RkNc](X#@9Rk=g5vuRmhKvDB!+'=]meg3u4Rmgd)#Y'Vz3CARmfd`a+!%T'!+#Ta1Ta6TaM-sTDt9[yA9sYd'%Y#s[[xpj:ueunaXRgEjRq,v-vuqdd2'`#6Rev<32@5>:2<E}5xIo9a*X#Y(;5RePJvD_g>vyRgNj8w)v8<wggs:RgXiZt|vjx,hSq3ah!-(~@:Ro/Ou!5RhWj^v(pyw8unRhUdx-UY#^Ua.a3a70!)%UX1TaDa)'omRiRRhE[y:3Dsz=Br,>6Vyj3[xkg6ruwjcqsrPw;5r*Ku]D'Zt-@3r(~?r.i[vwv]dU1a--U#`a4(g/vsRhPOu!5RhLj:rmu9Wo!~@:wdh@g/vsRiTjXuvvNr}:RhBj^v(pyw8unRn]dz1UYa'a+^Y(!aETZalaRY.Ta?a4[yDJw1!#qLsW>6Vyrfzq-pLflpwRe|Js>%!Dt@3Dt&Jvy_[xs~HrnjMuwpsw'RecKu+D#'!t<~Grl~?rjg5u-x,gwp{ah!-(~@:Rg~Ou!5Rh'jXuvvNr}:Rh#cW#X/c;&!#2sLi[v7u7RgpJv)(!iLrxu,Re6j7v@s@5Se[e7d`aW!Za(a`T.a#!a3!&aDa-!9)Dt_=6s+3[x~~DR|h~DS6avhGun5RkZj3w)v-]mkKunB!&*]kb97R|i<ARk<c:Z(6Vy}Juh'!wziMRoS:F|vkLuauJv5vtvQRh1d='T+Y#VyO~DR|jcF#T'7R|g97R|kJv3'!ay<Rj,Jvh&!:ReXcsa6*a+#a#_aIRf9aLRf?c,Z&Rf5Rf7c.Z&Rf;Rf>cQ#%T'p-Rf8Rf=ct#%'(*!,p,Rf4p+Rf6Rf:Rf<d~'Ua%U*^UYa(!a,-!#a4YaTalaEX0a8a<Weo3Dt/3Dsx=Br93Wen~Dr;~<5p<JwNZt2@3p=Pw:5p;Ou!5r3c7&!#:p>3Ds}KvGB)_6Vyk2sM=<r7x'eovA(!hFu1ARf}cV#X&@r5j6rvwQa^Rf3c=Za'wkghJv__g;unRggA53B9=b^}%j6uduo5Jq;!(hIv%2Re`Ou4ARe_e%a#^^^Xa&!a*a2!&a6YaP!*ad!#a:aE/5Rn?[y@>6Vyp;:pE~DrY~<5pBJwNZt8@3pCh=rt3rWPw:5pAJup_[xoNuPpF9c!#'45pD5ARn)d8#X'X*3@rU72s]h>v<<sSjJpqvewOJq/(!hNw'5ReBk0s2u3w/w'5ReE5@Jq.!a+JQ!&WeU23d(#Y&RjG5]jBk!u7w&u0udARjEe#+^^^Ub#!a2/a`Z(agT1!a-a;|@TaG!aS[yV=Re~fow'RguNuPRe?bz#'>RoUWeL>:Cbb|?JwPZtVg6ruRmzJvD'!6Vz(g/vmRh~Jvy_[y(g9voRgyx*cy(#2>Ri2B9b]~9kIw9u7rluJu3Rg]dI#a%UY'@=p%CAx.gQZ&RhwwygtRm{x5g_Z'+ABqR9Woa=Bp&dV#^*Xa'!&@o{g4v]Rk;Jv{!%Rk[wkkiA5RkiwwfUB=x,fUuqC&*!>RfTg8v0RfV~ARfSd;rJsAuAv9wR'ae+/aO!a@aza/a#[yQ@Wg!2Wemg3sEr0JvB_g>uvReWg2v+Re=KupB_+[y!2AbY~-~Hr2AJwD!(h<~El>h<~El?Kun@+_:9b`}Kg-v/Ri3g;vtwyk_9]k_d=&T#*U.6qh@Ab`|K9:H|CJv[!&3Dtex'fDwC%!Rf[9WlMd[(^X,!a%Z06Vz!@WgBg=v~Rgvg,QRe@awd,#Y+jTv|Q~EfWj]uNr|~FRfXdy#Y&^Ua%!aO.!(a)Ua;=!a@aKap!a-,a!Ta]a[rSa]p?[y82sK=Bq~;:p:~<5p8Pw:5p7d'#Y'Wf(;RnRi[u4w&RgJJvG'!6Vyh=<r#ijuuv/sIKuYD'ZtG@3p9~Gr&d2#`(g<vtRgFj`u5w&rqpxRf2CJuY!+:wfnTOu!5Rg}jNs1ucv&RfwJvA!&3@q|BDcC#T,k/unq8w8Q5RkTklwQuzunq8w8Q5Rk9dga#!a'!a=#a0!:+Tb*b@aO.a4!aba8aFJv^}?!VyR~Dr<g;u%Rn.~<5p[x'e`wNZtR@3p]Pw:5pZhNvjBp.woe_g5u-r4JwF!%DtO3:ooc7&!#:p^3DtpLuGw(!+%)Dtk6Vz#2sd=<r8d'#Y([y#<x3gJt`w@!)%}MRiowzikRij=]ilxAf3,U(#B2Rf#g0v-Rm[ck{`U#]giKv3>)!&6Ri154s,KuGB_%@r68r:dJ|t`#X(9<E|u2@H|rx3gJu?w'!+'1Nu7Reg4=H~+9<wxgY95Rm]xLggZ-`(X}U2:Ri4h<uOawRmsJv__5@bb{jbV~3dka#a'a]!,#a+U=a>b6a3b%!/aKa/)!arwve^VyJ;:pR~DpTg3uJpS~<5pOPw;5qmPw:5pNOu!5pQJvG'!6Vyx=<qoJvA!{~Jup!%@qk7Rn/KvyD!}''[xz;>wkh'?Rh,x8gyt`w5D!&),(SgyccRgztJ@3pPB5p#d'(Y#<]mmifubw&RgoJvE&!82s^JvF&!8Rf,ADb]~;x=h'rNu]vK!,%'*0RnORh)4Rh*AqQg-vaRnNg;wHwkh'ba~4cE#Ta*x3gctyw@'!+%RnFRnD<4Rn@hFvK5RnCxWg[#`&a0Ua()`1Rm75Rg[c]%X#qi8Rg^NvdRj>BwzgZauwji7Rm6A4wgg]d1#&(*,.0a#Rm;Rm<Rm=Rm>Rm?Rm@RmARmBe%#^^^Xaea?aC/b+(,!a+a#!a/!>a&Ta<aKbD!2wphBRnk[yPw}hE|.=Br-3Dtm>6Vy~g6urRf.x,hPrNav!%'RnqRo%Ro#Nu;q[Pw;5r+JwNZtM@3r)d'#Y'Weh;xChL#`&RnmRnoKu}>%(!Rne~Bs-;2wjcussJv+'!aYSO}6@B<5?ba~8LrNvj!.%*ROwungw~ng~:9;Ri^>wtnig;wHRnixDh@|(UZ.x1h@|)!#:2<H|*xHn]#-UX'3Ro)z=iT}6ARns=Bwsn_wpnaRncw]aR(#UXa&Ua*a/=]iPd'#Y&Ro'WnXf{QRm2hNvj]nZd`'T~&1`{|`#9b]{}c:'!#Wl{>@=be}]?cl{{U#:5Abb}Jds#^YaF!a*b4a#a3aPa>&Tb!bH!*a_!Eau?/a&RjY<]gj>6Vz*;:pe~DrZg,QRj1JwNZtX@wihspcJvZ&!VyX9WmOJu|!|N2WmHJvh&!]ht~Bpbcn&T(!#RmQ<s7Nu;padH#X'`+WmJ@>RmKCARhnKup=!)&Wf+:RhqNuPpf9c!#'45pd5AwghpARn(Ls@w!%,)!RmP@Wfe<E|IJva!&WmNg8vsRmLd`*.`#Y'Xa!axRn*]hrA8Rhug5s@rXg8u!RmMd8#X'X*3@rV72smdI*#UY&RmICARho~GsgxVgd)Ta'U-Y&Xa!T#RnEWnA@Wffg1uDRi0hFvK5RnBxGnG&#`%owp)@wsf+bX}Ze-*1!a*^^^Ua|!#a.aq&Ya2!a>.a6!a:aO`aJDtL[y`@Wg#>6Vz12@wzoYRoZNuPRi!NuPRhzg=ucRi,@=b`{Yg=ucRi-ACJvB!&Sh[ebSh]ebi`wUuFRm4Jw2_[y0JvB!.<Ju(!&SoG}6Shd}6<Ju(!&SoH}6She}6Kur@._g5vHRieJvx!{L2G{Kx6gd'T#?Rh82Wi5cZ#X(g1w)Rm5dW-Y(Ta#!a)!#aYa=wnfE=su2>>bU{0j9udv:<svj8uQv-7RgHdE%#^'sq9sp=>Bb_{TJv`!&g/r|snj6v(us5d,#Y(56H}[978H}]Jw5!&g1rushJvB!+j;v{u5?zDhd}6}bj;v{u5?zDhe}6}ce*#`(^^^a[aea!=!a6a*aoXb1a.!aAbL!b>,b'aL!aV@Wf|2Wlg3[y/JwNZt^@3piPw:5pgJunZou3@rsJva&!Vy_g<v~Rm#JvG'!6Vz0=<r{Ju{%!:pj@WfsiXuJu3Rm:JvZ&!WfA~Bph@c4Z&Dtwax5rubx(#:awRk1@d,#Y&RfjRfid1#,Y(@Wfp2Wlrg5s@ryKu[@!,'=]ig9wlk?Rk>g5u-rqJvy'!@9RkQcH(T#=>Ri~@<wkj(Wj(KuZB*!&<7rw@9RkRcH(T#=>Ri}@<wkj)Wj)dg(Ta2Xa9X#`-!a*CARhg@@=I}d9x;c~#X%so=<sj>2@@=aybb}XjWv0Q~EfEj3vLv;<d,#Y(56H}`978H}_dgaPaFa'a/!#a3Y0a_a;a|!1(a7-[yE3[xt;:pJNvZrrg3uJrvJwNZt=@3pIh=rt3rxPw:5pGOu!5rpJvG'!6Vys=<rz@c4Z&Dt(ax5rtJvZ!&~BpH@wsfNg-vaRlNci*U#=<wei<F}a5@Jq.!a*JQ!%@qZ23d(#Y&RjH5]jCk!u7w&u0udARjFd/prq=tyvpaEa(a:.!a1aZ(@@=I}:9wpd%=<sX55w_h}@@=I{t=ay<aU@@=I}T=ay<2@@=I})?C9:9au@9Cb]}DP~=x-fAZ(2Wl1=ay<aU@@=I}>5@d##Y+jTv|vV~EfFj]uNpn~FRfGdgaK!Z2&!a8a-Tb({E!acTbM*!a(DtY[yYd'%Y#sl[y*hHvh>Re5x2c{Z}.j4uCvcawRiMd+#X+_x&d!},<5RkX;2Hzw@x,gavfB-!{CcF&T#Roe;RodwWbBg5urRgaKvHC*_6Vz+<4opieuew&Rmq@d]&Y)X,T#X0Rh}<BqP=4qS9:ReMg/ujReNJw0!/<Jui%!bd{kawwnemRelAxUa?a3#*.&UX(Ya+a/RhvRnQ<o}9Wmtd-#Y&RgSRmw9;Rmxay=Rmyg-vaRmuxEhSrNu,v-voC!%(aR.a(a7+1Ro1>Ro5CE{A9b]{@;5x#eO{:g;urRi+KrNA!%(Ro3>Ro79;Ri_Ku@>{;&!x%gX|{KunA_+g5QRj/g3u5Rj#g>uERj%wio/xRhS&!,!#^1U}wba{8>>@=be}qC@:D5ba{7Ku+A&!}x?ba}t>>@=be}se(aA^^^Uat!b0#{pa+awUazbGa#aLb9bgaWac'a5TbS=Br!d1#`%scp_Jvl!#rT>Re0JvX&!VyN=H{Fcm#U&:pY=ReaJv2&!]h0=]nUJvG'!6Vy|=<r%JrM_=]h2@Wlud'#)U'Wf'b]{i=]h/Jvh!&~BpWg=v]RnMx+ny#'Nu;pVwjnu=]nwxJnx,T#`&Reqwjnt=]nvieu9vrRjLLuYwP(#+!th@wih5pX~Gr'g5v/Rh4KunA'!-CARnP@wwiN:Rm_9x'cvw>!|l=<saKvAA!0&3@q}>w^e1bp#&Re2Re3BDx7gH#T|f5H|eKuZ>!%(:qNAH{]Jv6!+3B2B9=b^{X<5<B92:E{ZLvhwA(a;a%!igQuyRmad+#Y}m@3Rh5d8#X'X*:AqUAHzmaxwbh<aXRnVcF}RT#Nw&cj#U(BWnug/vsRntdka)(a3+.Zb7aYYan1!bVa@Xa}[y^@b[{G=H{+hFu73Rj&Pv#5ReQcK%T#sig1v{Rj'Ku+D#'!t]~Grm~?rkKuMB!01d5#`'Vy.ta3Dtu~Hroc8#'{^45s85AwZbP&!#Rn!wghxWn#KvEA!)&2RlA2RlBx:h|#(T,=]j09Wobz>x]z/@awRoTd+#Y(az]hFhCrm4d,#Y+jTv|Q~EfMj]uNr|~FRfOdCa!Xa9_X#@<plJvf!%b`{(9;Rgwc;.!#2x7cw#T|UDb]|T5Ju={(!=@E{&Jv)&!Ab`{'awJvf!~*>>@=be{#KuY>!+&4Ezyi[ugv&RjIdea+T)#UXa&T-T&a!Rh9auRmW=]kLg5vuRn+g3u4Rn-Ow6ARn,hHus5xNk?#UX(U~)/g8v0RkD~AwkkF?Ri.OuNBwkkA?Ri/d|a2`a*^UYa.!aBTZaTa'Xa;!(!2!-a#b2[yC>6Vyq3[xr2Wi?g1rusVh%s?DtF~<5rbJs;%!DtBfswKtCj[uvuSsEu3RgVx3o:u+wN'*Zt;@3rd~Grh~?rfg8w)Lq)qE&-a%!>bI|`jWv0vV~EfCjTv|vV~Ef@j]uNpn~FRfBcK#T']gWNu7x,k7q4ai(0!hHv8<RhmkMu9vrsBuev/RhlCJvB!,g<v{wchh~@:Rhji[vrv{wchi~@:RhkdS&a5UY#Ta!RgPwwiI5BwciI~@:Rh`x'iJvj'!5]iJPu8Bwch]~@:Rhach)U#h3rp]gLh@t|Ax,hTq3ah!-(~@:Ro0Ou!5RhXj^v(pyw8unRhVd|)`,^UYas!a?/a2Z'a^Ta{Tb7Ta(a#!a,Wf&9sZ3DtAadamov=Bqt3[xig8vsRm~>waiL2b`{QJv*_Ouv2qgj<v]v2BqfdR'X*X#Y-@3qr~Gqv~?p6hHv-]glPup5Lq+q?_%*b_{qF{n9b^{rOu4ARhpKvCD!+&~Bqp:5Dbb}nwoiKl&unuTuBv]v+ueunaXRf0=Jvh!0nKufu8v1w&w7q%w&uHrz:Rgnj5w,uxDJq/(!hNw'5ReCk0s2u3w/w'5ReFd>Za&!*UaA=<wkgsRnSJv^!%Refifw3vyRgOKu_B'!,<]gkiiu:w&Rh<=C@a^<B57@2F{[<B5@aW:=3away9A5aW=<B=C@a^<B57@2F{Ie-#`(^^^bCara.b8aza6!/bZ,!adTbnTbOb+aFaS!aAT9@Wf~2Wli3Dtl2@d,#Y&RfnRfmJwJZtN~GqyJva&!VyMg<v~Rm%iXuJu3Rm9Jv[_=]ih9wlkDRkCd1#`(@Wg>2Wls3cH#T(@<Rj*=>Ri|b~'#23s9h<~El.d'#Y&Dtxi^rzvdRl#d*#U%(o|B2s`hJwSaxRmDKv4B&!1:Rmdd5#`'Vx}to~Hq{x'f1v3(!BA5ba|bJv_&!Wfug1v]ReIdO+U/Y#&G}-8wze=Rh{g1v]ReHg/uQRf/by#)ibQwERl/cH#T(@<Rj+=>Ri{cNu+vlax-!(#a0qa9<Rii2;;bU{H;x<i=&X#Rk`<4wwi=C9H~8xAI(Y#<azRi@45wXI<B9;5bb~7dL(X#Xa(+!aL6Vy{g5QqOau:5au2@ay547EzbxOcU(UX-T#Ta#:Cbb|A?wjh/b_|SOw6ARgtihr}u7Rhy<d1#T)X1@@=I|~=ay<2@@=aybb}Sj3vLv;<d,#Y(56H}A978H}@dGpvs@uAu`vcw9*!aFa+ai%(b!aXa8.a?a[ozWey=sU2@G}Nch&U#Rf_WexKu+D#'!t:~Gr`~?r^j]uNr|~FRg*j^psurwJt|RmcKv)@&!)7Rkv~Br[@wxfO:Rl3co#U'6Rezj_q#vIuavjRltwzeyh@vr5JqD0!>aY?C9:9au@9Cb]}9cl#U*5;5<H||jbuus1ucv&Rfvg1v~d/pppzqFr^a--a~!aMat1(hFv;Wiz@@=Izoj5uuv-7Rix~Cw`fk2WlVcZ#X,k)u3vWs@u2]ktg;wEx'fBq(_2Wg/jTv|vV~EfoJv]!15x'hzqG!(P~EfU~CRl_j6v(us5x4i-#T(2WmZ?C2F|d>Kq<aj1!*jTqIsBv=Wl`~Cw`fi2WlWj`v0u*~>RlR=c>Z,k#u3vWs@u2]kr<c1Z+jTqIsBv=Wla~Cw`fm2WlXdmb3!a{(arZa`bkTa%TbQTa-a9+c'!aM!/[yL=Bqug.w'RifhFvyDRj.g>vgwyk^9]k^Jv3_@WfbAARkhJw2_[x|JvB_wkoIRoKwkoJRoLd'(Y#<]gm=<9<H|yd'%_X#skDtb3awwqkgNulRkgdB#^',9:p'hJwSaxRmEBwVb8@4=H|qLu+w50&!)@3qs~?pU>Awwn;;Rn=c:Z'ARn<=<qwKvC@!/&~BqqJv6!&]eVb^z^xRge'/a%+^`#Sge}6<4Rn3=]n0Pw2>Rn8Jw0!&>Rn:>Rn6cY#a7+!a&=<wkaNw~h3z_c5Z{=wjh#=]nLKv^D!&)Vyz=bW|swYb<WetcG#T(2wxa@qVx@gD#Y&b^|V5JwG&!5bb|pg/w&RgD@x=kHs=uAvn!a%%/'+RmSRh694Ro`g-vaRmRhHv-]mlxCcS#`&ba~.5cD#Ta)P~=d,#Y(56H{>978H{Dd_#{2^Y%_+qbbb{6g3sERhsbU{?dfa.,`a(Xa<!aiX#(55RiG54RiHcI#T'WiU3RiVNvdwtfcRlKNvdd,#Y&RlHRlExQgf.1*^T'X#Sgf}6Wn4=]hfPrk>Rn7Jw0!&>Rn5>Rn9Lunw?&a2!,5<oq@@wqfdRlJj5Q~=d,#Y(~ARfcOuN]fdDKw;ay(}i!547E}j?cI#T(@5bV}iCbV}hdv(^^Tb?a40,b##Tbo!a*bR!a<b|a/!aKai!aU[yK=]o^g:v>ReGJwPZtK<7Rh+h<~El,Pv#5ReR@awwxjCg,ulRjDJv6&!]j!z?aQeeg>w=Sh<eeJw;!&axEzOg,Qosc!#*:wkeJ]eJ>x'h-u(!%Ro.w~h.zPdNZ(X,Ya![x{;9ReY;wkgxRiF:x?ap#Y&RmUg<s2Rkod]+UY0TZ'!a&A9sw<=bczLNvuw{gqzNhJwSaxRmCKuLay!#&s_Rf-55b^{uJvZa!!c%#(55Ri654wmiu5RiuawLu,vp!+}^%b_}Y9;wkgxba}o>A9:=b^}zKuh=a''!3awRk3c*'!#aHRk6c+Z&Rk5Rk4Jv)&!awRjSawd9*`#0?C2@EzMj8u<uJ5RmbjQrquJu3x,k>uq@_+=ayb^|W~ARkEOuN]k@7dhzV^X/X&a-#zRzSb`zXcJzTT#2WkVKvDBzW!%FzY9;5bbzWjQrquJu3Jw3%!b`zU=ayb^zQd:#X(T-a!6Vyywxh}=b]{Jg=u1RiAdGp~qHtzv!w(wA+a+a;<!aJaYai'anasb(=azRmV:Cbb{MLq2vb!%')RjuRjrRjtRjqx3jnqCw3!%')Rk(Rk+Rk&Rk)Lq2vb!%')Rj{RjxRjzRjwLq2vb!%')RjsRjpRjfRjex3jcqCw3!%')Rk'Rk*RjkRjl9<CbbzfOu4ARhxLq2vb!%')RjyRjvRjhRjgx=joq*uKvb!%')+-Rk.Rk%Rj~Rk-Rk#Rj}x=jdq*uKvb!%')+-Rk,Rk!Rj|RjmRjjRjidAq&qKs@uAv8Aa.'*-a@a&0!aM@a5[y73Dsy3Ds|3Dt):wxgI2sHJwJZt.~Gqxwsf0ikrzt}Rl0Jvy_[xj~HqzKv_A|D!&WfP8axRoVcf,U#k(v]v+ueunaXRf1Ju}'!g8u#Ri=jQw!sCunLprq>!,')~<5qeGzq9F{W=c##%s5au:5aU3CBE|;d4#X(D!a&6Vygx(b;#(=]ed?C2F{N<capoq2r[a&!aPa9,'Pw;5s:@@=I|,55w_h|@@=IzcP~=x'fCqB_2Wl2>aU@@=I|1OuNBc1Z+jTqIsBv=Wlc~Cw`fl2WlZ~AcTa%!Z+jTqIsBv=Wlb~Cw`fh2WlYk+uNqJsBv=WlSg,u3dca3#UXaMYa)TaB-=cM|7T#<bI}l5@B932:aV2G{BOuNBJq:|M!5Ezt=<B=C@a^<B57@2F{v>cB{/T#=ay<bI{3Jv6!a.6BKq0ah&+!5E}HP~Ef{978BaU@@=Iza<7d#.Y#978BaU@@=IzH~AJq0!(@@=IzG978BaU@@=IzFe,aU*Y&^^^bvJb,b:bFad!a,c2Ta>aL.bo6!a#CbTa'T#Re{2Wlh2@G{yg6t~Ro_NvdRfticuRQRllJv3&!x&c|zs@Jw3!%RflwpfkRlpKuL;%(!Re<@G|C2GzdhIvuBwgjAg-u0RjAKQB%!(GzZ@G|5NuuRl7d='T+Y#Vy[g<v~Rm!==G|>JvA!)@wma=]m1ifuaw&RmnLs@vT'!|/+[y,g:v>ReTJw1!#qX=x!eC{bLu+wT&)ZtZauq_~Graci&U#F|89:r_Lupvq!.)&2RlG8RfaC=x!eF{_h?rpWlmd&'!#X|&]k::xJey#`'T|+<E|&2@H|%dE#(^,g;u.RiEg6vjRiC9xCkA{O|zY#g=ucRmXKs0@!&*@G|m@awRknJuh!,3d(}gY}eJvj!%Rm):Jw3!%Rm+Rm-Ls0w(&!a(a#@b[|6cZ#X'7RkxWgAOu4ARn'dH'U#Y*Vz-Wm'CARm}d]*#a%^a*T'aK!a<9bV{PC=p*Jw4!&SgxcbB5r]idw(wBRmF7xFkt#&`(Rm/Rm8E|!JuY_9:Rl5=wrgr2:bbxd@xXfB(a*#T+!.X0X1Ta/a'T&RlDRfL>RlyARl9b[z[>RfZ:RlL:RfRwlg/ARl;9;RlxKv,A/!%7s69<74=BA5ba{-8Bde#`a<XaKYa1,a'P~=wxfB2bZ}}?C972@@=I}r8@55B9;5bb}G978B2@@=aybb}3j3vLv;<Jw3&!>Rfk=ayb^}4~Ad1#`*@@=aybb{w2@>==<bbz]dx+UY#^UaF!a9!bB'Ya1.!ajXa#%olRhD[y=3Dt#Ov5BrHKuMB%!(Rf^Wep~HrJwkiQjKr|~FRg)Ku+D#'!t5~GrF~?rDdV)UY,Z/_7RkuG{<~BrBg,rlsO:235B@bX}|d?a1!#`(6Vyn5@d##Y+jTv|vV~EfIj]uNpn~FRfH7Lq2vb1!a9-978BaU@@=Iz9978BbU}#~AJq0!(@@=Iz8978BaU@@=Iz7~AJQ|}!978BbU}!JvkaK!AdUa21-U#`a+(g/vsRn~Ou!5RPj:rmu9WhOjXuvvNr}:RhAj^v(pyw8unRn[kPr}p|u7vwv]RiSBd;pppzq@qHQa?(b.!a.a`@.|xa(hFv;Wiyj5uuv-7Riw~Cw`fg2WlU978BbU|wOuNBJqG!(P~EfD~CRlQcZ#X,k)u3vWs@u2]ksg;wEx'f@q1_2Wg.j]uNpn~FRfqJv]!15x'h{qG!(@@=IzK~CRl^j6v(us5x4i,#T(2WmY?C2F{1>Kq<aj1!*jTqIsBv=Wld~Cw`fj2Wl[j`v0u*~>RlT=c>Z,k#u3vWs@u2]kq<c1Z+jTqIsBv=Wle~Cw`fn2Wl]dn1#c(a(b^a2!b/bAT(bj!aDa7bu,a_a{c0!2T0g:v>ReD2@G{42@G{5~DpM~<5rc=Bx6i>{RT#RnI@zCx]y]z:2Jv[!zr5Awyk]9]k]dD(Y+X#6Vz.g=wKtgwhaCwgmTWj2Lu,w%_+/[y-B;b^xeg3u3Rj-2@bX{*KrJ<!+'@Wg(g?QRlC@Jv`!%b[zIwsfII}8JQ_@w|kW|=Jv(%!AqcOuNBJvEzh!bYzjLs@wP#(0!oy@>RkdJwMZtc3Dtd@BcG#T'9bWxg2@2Fznd*#Y+;2x'c}w<zizixNgwa#Z'U+!/!a'!a+w~g~z6wcn{Rn}wcnzRn|5Rh%=]nJg5vuRmvNvdRlvcprJu}w*az*a#!%.a.'Bot9qT]kj@Wg'ay2Gzv@Jv`!%b[zEwsfHI}1;ck#Ux`<Cbbx_Lu+w!a&0*!wko*wwo,So,}6Juqxf!E}PigQuyRm`d3(`#8>Rn%:A5B;bZ~%KvhCa!a2!x>k7#Uxb@b{#xaRk7Jw0!)>wwhlShl}6>wwhmShm}6CJvB!.x'hhvj{!!5Bwkhhbaz}x'hivjz~!5Bwkhibaz|xEhTrNu,v-vpD!a%&/)a3a.,%Ro2t[CE{)@3re9b]{%wjo09:rgc:Z&Ro6=<riifuaw&RmoKrNA!%(Ro4>Ro89;Ri`dSaL'UYzxZb)7Rka3xRhT&!,!#^1U}vbaz{>>@=be}yC@:D5bazzKu+A&!}{?ba}y>>@=be}wxBh[t`u~vJvr!%a!a()a,a0a4RoC=]o;Ju(!%RoGRhdwjh`=]oAg>w#Ro?g5vuRo=NvdRl|Ku]C.!&;RoEJvB!%RoORoMBx'h[v+_?w~h`}~5?w~hd~!xKh]oiptu-utv.vp!#%&a30a@a'a+(a/aOp(o~p!RoDJu(!%RoHRhewjha=]oBNvdRl}g>w#Ro@g5vuRo>c[#X']o<CauRoRAd-#Y':RkpauRoQKu]C.!&;RoFJvB!%RoNRoPBx'h]v+_?w~ha}t5?w~he}ue!/UbhYacXaW^Tc&a;b:a-c/#b&aja1(!cL+!bKbt!bmcRc9aIc?8[yW3Dtt94Rg`Jv}!&SiRMzBhEebShEMNuPRe>x7gL#TzuwjirRipc<Z&>on;>z=h-MSh.Mwqczx'a7vj&!>Re4@=ResJt__NuPRi*NuPRi)j]uNr|~FRfzKrJ>_+@Wfy@Wf]2WocKrJ<!+'@Wg%g/QRl@@Jv`!&awRl<wsfFIzgLu(w*!.*&ShBMwvhIRhI9;RhNx1hK'!#Sn]Mx1hK~0!#:2<H~7cNu+w7D*'1ZtW>Rn1~?rOc:Z&Rn2=<rQ<7wjh&=BSnLMc]#X(6Vz)w[b=a!U#9wzgMc3#&(RgMRitRis<x,gKt`ax!&+SioM=BSilMc3#&(RgKRinRimKurB,!&SiQMzBhDebShDM6BJQ!(P~Efx978B2@@=I}WLrJw!!,a*&@G}O@9wkibRid@@x'fKwC!&SlDMSfLMjUv~Q~EfKKv3@a+!(hFv-]mpx/hYZ(C5RiWz<o/MwkhY?So/M@x,gbvfB*&!SgEM:SoeeehFu3:Rgbda(,^TZa)X/7Sg[eb:2RgI~BrMC@wgkc:wwkcRerx3h(uUvK!&*,SnOM4Sh*MArRg;wHRh(x=h;rJvPwI!a4',a'0@Wg&=BSh/Mg>w=Rh=g3w*wwgGRgGcW(X#;Sg}M2Gzk@Jv`!&awRl=wsfGIz`dKZ*T'Y-:RhR7RhQg5u-p`j6v(us5d,#Y+~Awkia?RicOuNBwkibba}Ld6p~tyu_vbAa'a+!a/'a3aEa8a!>Sh,ebJv{!&Sh@ebSaReb9;SgwebNuPRi(NvdRl)NuPRi'hHu^<Rm^Jvv_@Wl(g;u1Si/ebKu'B&!*Sh?eb@Wl'z@aPeb95Si.ebcpputyvjB)!,&a+0a%ShAMWeK@G}C@WfJ9;RhMwvhH9w{ia}ix,hJvRA1(!zAn[MRhHx1hJ~*!#hFv(BSn[MBJQ!(@@=I~'978B2@@=I}2db.Ua<'X}+T#a0XaG2G}E;wkg|wuh!Rh!x,hZu,@)!&So0MVy)C5RiXACJvB!&5RiY5RiZg8w)cG}*T#2@bU}=KsA>(!a.3wkhZba~(x,h^u(A!&(SoCMRhb5Bz=h[eb?w~hb~6x,h_u(A!&(SoDMRhc5Bz=h]eb?w~hc~6e)aA1T#T,^^^c-bMb&blcPaP(a/!0!bA=b5c@a(!bfbrc#2afwmhARnjwchORnp2Wlf3DtsNvdRl-2@wpa<]m0bx(#:awRk2@Jw3!%RfhwpfgRlnKQB%!(G{V@G|'NuuRl6d='T+Y#VyUg<v~Rl~==G|<Jv+'!aYShC}6@B<5?ba~8@Jw3'!g2QRljhLrpWlOd+#Y'g.w'rIg>w*wgj@g-u0Rj@Lu+wT&)ZtUauq]~GrGci&U#F|39:rELrNvj!.%*RhCwunfw~nf~:9;Ri]>wtnhg;wHRnhx3hDs@v~!/+'@Wfr@9RkSNu&Rlo=@<5GzoKs0@_+@Wl+@awRkmJuh!-3d(}pY#qWJvj!%Rm(:Jw3!%Rm,Rm*de&!1U-U#`)Re;@G|.@9Ri82@wjfvRlq=@<5GzpLvOvr!).&2RlF8Rf`C=x!eE{.Jw3_g2QRlkhLrpWlPde(!#U{s,UXa*Ta'[y'g:v>ReS;x0PZ&RnlRnn~HrKJw1}f!=x!eB|2w]aP(#Xa&a*Ta.Ua2a7=]iOd'#Y&Ro&WnWg;u.RiDg6vjRiBNvdRlzhNvj]nYJuW_2Wm3x)kFze{9d])!a.!,Y01!#&aC!a3RndC=ox~BrC@2b^{pg,rlse7x'ksuq!%Rm.E{xidw(wBRmGx9o+)X#wwo-So-}69:Rl4@xSf@a#XZ'X)X,Ta(/ARl8b[xc>RfY:RlI:RfQwlg.ARl:9;Rlwdn'#^XafaQa1X1TaHTa)@b[{zcZ#X'7RkwWg@Ou4ARn&x)kG#{,g7u/RkGdH'U#Y*Vz'Wm&CARm|bx#(A]gUbUzJj9Q~=d,#Y(56H}l978H{U7d,0#U*2>ABb_xZ978BbU{e~AJQ{g!978BbU{hxMh?ad{oUYZ.x1h?{l!#:2<H{mx3n[t{vl!,&a%3Ro(z=iS}6ARnr=Bwsn^wvn`Rnbd`*T}B0!#^X'BG{c9b]{a>>@=be}F?JvS!&BG{d7BG}(Bde#`a1X,Ya@!a'P~=wxf@2bZ}I56B2@@=aybb}08@55B9;5bb}<j3vLv;<Jw3&!>Rfg=ayb^}&OuNBKuLA!)a!P~=x#fD{f2@>==<bbzl?C972@@=Ix^d6rSu,v7w*C(0a)a6#B+a%!sQ[y?3Dt%3[xn~<5rLOu!5p@Ku+D#'!t7~GrP~?rNKvlaya7'!h+v-5qMg=t|cd,U#5AAaa5Abb{S@52B5@a[@52B5Gx[iXueu;d<#`a(!/549C;ag>23ExY5@Dah89b^~689Jv)!~2b[~1Lv'w(%*!a#bX|aPrmawRe]keu7uhv-q6rxu,q`xTo]/a5aU!bNaDXbi!b-!ao!b<bwA!#5@B932:aV2G|:d-)Y#hJrL>RhG<7@C5<H|_=Cau:5aj5@B932:bJ|ng>vIbs)#?C2F|9jPv0w.vISh-MKvUaz(.!9ABbb|[5;5<H|Eg>unwfh;9:4E|YjQsBt|vjx'hYq3!(?C2F|J:2<BaY?C2F|GOu!5x,g|p{ah!-(?C2F|c9:4E|OjXuvvNr}:Rh&i[w*t|cd+U#jJvsu)vsSn~Mkfrmu9p}u7vwv]So!McW#Xa!ax5@A5aY:5;5<H|>kJv~vYrquJu3x4ib#T)2@SmZM?C2F|Bj:rmu9@xPhI(a*a#U#`a3-5Abb|L~@:RhK9:4E|0@52B5G|#C::aY?C2F|-:2<BaY?C2F|.5Jvk!a)javYrquJu3x4ia#T)2@SmYM?C2F|HAxPhH(!a#U#`a*-5Abb|4~@:RhJ9:4E|R@52B5G|F:2<BaY?C2F|Sc^#Xa2j=Qq5CJvB!-g<v{z;hhM?C2F|Zi[vrv{z;hiM?C2F|XKsA>!a)-g<v{z;h[eb?C2F|]i[vrv{z;h]eb?C2F|^iZu.vix,hZq3ah!.(?C2F|QOu!5ShXM:2<BaY?C2F|P", 13494, 2713, 49, 25, 61);

// ../../node_modules/.pnpm/entities@8.1.0/node_modules/entities/dist/generated/decode-data-xml.js
var xmlDecodeTree = /* @__PURE__ */ new Uint16Array([
  512,
  26465,
  29036,
  7,
  0,
  2,
  4,
  116,
  24638,
  116,
  24636,
  8693,
  29807,
  24610,
  621,
  1,
  0,
  0,
  3,
  112,
  24614,
  111,
  115,
  24615
]);

// ../../node_modules/.pnpm/entities@8.1.0/node_modules/entities/dist/internal/bin-trie-flags.js
var BinTrieFlags;
(function(BinTrieFlags2) {
  BinTrieFlags2[BinTrieFlags2["VALUE_LENGTH"] = 49152] = "VALUE_LENGTH";
  BinTrieFlags2[BinTrieFlags2["FLAG13"] = 8192] = "FLAG13";
  BinTrieFlags2[BinTrieFlags2["BRANCH_LENGTH"] = 8064] = "BRANCH_LENGTH";
  BinTrieFlags2[BinTrieFlags2["JUMP_TABLE"] = 127] = "JUMP_TABLE";
  BinTrieFlags2[BinTrieFlags2["VALUE_MASK"] = 8191] = "VALUE_MASK";
})(BinTrieFlags || (BinTrieFlags = {}));

// ../../node_modules/.pnpm/entities@8.1.0/node_modules/entities/dist/decode.js
var CharCodes;
(function(CharCodes3) {
  CharCodes3[CharCodes3["AMP"] = 38] = "AMP";
  CharCodes3[CharCodes3["NUM"] = 35] = "NUM";
  CharCodes3[CharCodes3["SEMI"] = 59] = "SEMI";
  CharCodes3[CharCodes3["EQUALS"] = 61] = "EQUALS";
  CharCodes3[CharCodes3["ZERO"] = 48] = "ZERO";
  CharCodes3[CharCodes3["NINE"] = 57] = "NINE";
  CharCodes3[CharCodes3["LOWER_A"] = 97] = "LOWER_A";
  CharCodes3[CharCodes3["LOWER_X"] = 120] = "LOWER_X";
})(CharCodes || (CharCodes = {}));
var TO_LOWER_BIT = 32;
function isNumber(code) {
  return code - CharCodes.ZERO >>> 0 <= 9;
}
function isHexadecimalCharacter(code) {
  return (code | TO_LOWER_BIT) - CharCodes.LOWER_A >>> 0 <= 5;
}
function isAlpha(code) {
  return (code | TO_LOWER_BIT) - CharCodes.LOWER_A >>> 0 <= 25;
}
function isEntityInAttributeInvalidEnd(code) {
  return code === CharCodes.EQUALS || isAlpha(code) || isNumber(code);
}
var EntityDecoderState;
(function(EntityDecoderState2) {
  EntityDecoderState2[EntityDecoderState2["EntityStart"] = 0] = "EntityStart";
  EntityDecoderState2[EntityDecoderState2["NumericStart"] = 1] = "NumericStart";
  EntityDecoderState2[EntityDecoderState2["NumericDecimal"] = 2] = "NumericDecimal";
  EntityDecoderState2[EntityDecoderState2["NumericHex"] = 3] = "NumericHex";
  EntityDecoderState2[EntityDecoderState2["NamedEntity"] = 4] = "NamedEntity";
})(EntityDecoderState || (EntityDecoderState = {}));
var DecodingMode;
(function(DecodingMode2) {
  DecodingMode2[DecodingMode2["Legacy"] = 0] = "Legacy";
  DecodingMode2[DecodingMode2["Strict"] = 1] = "Strict";
  DecodingMode2[DecodingMode2["Attribute"] = 2] = "Attribute";
})(DecodingMode || (DecodingMode = {}));
var EntityDecoder = class {
  decodeTree;
  emitCodePoint;
  errors;
  /** The current state of the decoder. */
  state = EntityDecoderState.EntityStart;
  /** Characters that were consumed while parsing an entity. */
  consumed = 1;
  /**
   * The result of the entity.
   *
   * For named entities: the trie index of the best legacy match so far
   * (0 = none). For numeric entities: the accumulated code point.
   */
  result = 0;
  /** The current index in the decode tree. */
  treeIndex = 0;
  /**
   * Characters consumed since the last recorded legacy match, plus one.
   * Invariant at the top of the `stateNamedEntity` loop: `excess` equals
   * the number of unrecorded consumed characters + 1.
   */
  // biome-ignore lint/correctness/noUnusedPrivateClassMembers: False positive (read via destructuring)
  excess = 1;
  /** The mode in which the decoder is operating. */
  decodeMode = DecodingMode.Strict;
  /** The number of characters that have been consumed in the current run. */
  // biome-ignore lint/correctness/noUnusedPrivateClassMembers: False positive
  runConsumed = 0;
  constructor(decodeTree, emitCodePoint, errors) {
    this.decodeTree = decodeTree;
    this.emitCodePoint = emitCodePoint;
    this.errors = errors;
  }
  /**
   * Resets the instance to make it reusable.
   * @param decodeMode Entity decoding mode to use.
   */
  startEntity(decodeMode) {
    this.decodeMode = decodeMode;
    this.state = EntityDecoderState.EntityStart;
    this.result = 0;
    this.treeIndex = 0;
    this.excess = 1;
    this.consumed = 1;
    this.runConsumed = 0;
  }
  /**
   * Write an entity to the decoder. This can be called multiple times with partial entities.
   * If the entity is incomplete, the decoder will return -1.
   *
   * Mirrors the non-streaming `decodeWithTrie`, but with the ability to stop decoding if the
   * entity is incomplete, and resume when the next string is written.
   * @param input The string containing the entity (or a continuation of the entity).
   * @param offset The offset at which the entity begins. Should be 0 if this is not the first call.
   * @returns The number of characters that were consumed, or -1 if the entity is incomplete.
   */
  write(input, offset) {
    switch (this.state) {
      case EntityDecoderState.EntityStart: {
        if (input.charCodeAt(offset) === CharCodes.NUM) {
          this.state = EntityDecoderState.NumericStart;
          this.consumed += 1;
          return this.stateNumericStart(input, offset + 1);
        }
        this.state = EntityDecoderState.NamedEntity;
        return this.stateNamedEntity(input, offset);
      }
      case EntityDecoderState.NumericStart: {
        return this.stateNumericStart(input, offset);
      }
      case EntityDecoderState.NumericDecimal: {
        return this.stateNumericDecimal(input, offset);
      }
      case EntityDecoderState.NumericHex: {
        return this.stateNumericHex(input, offset);
      }
      default: {
        return this.stateNamedEntity(input, offset);
      }
    }
  }
  /**
   * Switches between the numeric decimal and hexadecimal states.
   *
   * Equivalent to the `Numeric character reference state` in the HTML spec.
   * @param input The string containing the entity (or a continuation of the entity).
   * @param offset The current offset.
   * @returns The number of characters that were consumed, or -1 if the entity is incomplete.
   */
  // eslint-disable-next-line unicorn/consistent-class-member-order
  stateNumericStart(input, offset) {
    if (offset >= input.length) {
      return -1;
    }
    if ((input.charCodeAt(offset) | TO_LOWER_BIT) === CharCodes.LOWER_X) {
      this.state = EntityDecoderState.NumericHex;
      this.consumed += 1;
      return this.stateNumericHex(input, offset + 1);
    }
    this.state = EntityDecoderState.NumericDecimal;
    return this.stateNumericDecimal(input, offset);
  }
  /**
   * Parses a hexadecimal numeric entity.
   *
   * Equivalent to the `Hexademical character reference state` in the HTML
   * spec. Digit parsing matches the hex loop in `parseNumericEntity`.
   * The accumulated value is preserved for numeric validation callbacks.
   * @param input The string containing the entity (or a continuation of the entity).
   * @param offset The current offset.
   * @returns The number of characters that were consumed, or -1 if the entity is incomplete.
   */
  stateNumericHex(input, offset) {
    const inputLength = input.length;
    let { result } = this;
    let { consumed } = this;
    while (offset < inputLength) {
      const char = input.charCodeAt(offset);
      if (isNumber(char) || isHexadecimalCharacter(char)) {
        const digit = char <= CharCodes.NINE ? char - CharCodes.ZERO : (char | TO_LOWER_BIT) - CharCodes.LOWER_A + 10;
        result = result * 16 + digit;
        consumed += 1;
        offset += 1;
      } else {
        this.result = result;
        this.consumed = consumed;
        return this.emitNumericEntity(char, 3);
      }
    }
    this.result = result;
    this.consumed = consumed;
    return -1;
  }
  /**
   * Parses a decimal numeric entity.
   *
   * Equivalent to the `Decimal character reference state` in the HTML
   * spec. Digit parsing matches the decimal loop in `parseNumericEntity`.
   * The accumulated value is preserved for numeric validation callbacks.
   * @param input The string containing the entity (or a continuation of the entity).
   * @param offset The current offset.
   * @returns The number of characters that were consumed, or -1 if the entity is incomplete.
   */
  stateNumericDecimal(input, offset) {
    const inputLength = input.length;
    let { result } = this;
    let { consumed } = this;
    while (offset < inputLength) {
      const digit = input.charCodeAt(offset) - CharCodes.ZERO;
      if (digit >>> 0 > 9) {
        this.result = result;
        this.consumed = consumed;
        return this.emitNumericEntity(digit + CharCodes.ZERO, 2);
      }
      result = result * 10 + digit;
      consumed += 1;
      offset += 1;
    }
    this.result = result;
    this.consumed = consumed;
    return -1;
  }
  /**
   * Validate and emit a numeric entity.
   *
   * Implements the logic from the `Hexademical character reference start
   * state` and `Numeric character reference end state` in the HTML spec.
   * @param lastCp The last code point of the entity. Used to see if the
   *               entity was terminated with a semicolon.
   * @param expectedLength The minimum number of characters that should be
   *                       consumed. Used to validate that at least one digit
   *                       was consumed.
   * @returns The number of characters that were consumed.
   */
  emitNumericEntity(lastCp, expectedLength) {
    if (this.consumed <= expectedLength) {
      this.errors?.absenceOfDigitsInNumericCharacterReference(this.consumed);
      return 0;
    }
    if (lastCp === CharCodes.SEMI) {
      this.consumed += 1;
    } else if (this.decodeMode === DecodingMode.Strict) {
      return 0;
    }
    this.emitCodePoint((this.decodeTree === xmlDecodeTree ? replaceCodePointXML : replaceCodePoint)(this.result), this.consumed);
    if (this.errors) {
      if (lastCp !== CharCodes.SEMI) {
        this.errors.missingSemicolonAfterCharacterReference();
      }
      this.errors.validateNumericCharacterReference(this.result);
    }
    return this.consumed;
  }
  /**
   * Flush locally-tracked walk state back to the fields, then emit the
   * recorded legacy match or reject (cold path — at most once per
   * entity). Called after failed navigation (leaf node, branch miss, or
   * compact-run mismatch). In attribute mode, reject if no legacy was
   * recorded at the current node, if we descended past it, or if the
   * pending input character is an invalid attribute terminator.
   * @param consumed Locally-tracked consumed count.
   * @param excess Locally-tracked excess count.
   * @param char Pending input character (may be the mismatching char).
   * @param valueLength Value length at the current trie node.
   */
  flushAndEmitLegacyOrReject(consumed, excess, char, valueLength) {
    this.consumed = consumed;
    this.excess = excess;
    return this.result === 0 || this.decodeMode === DecodingMode.Attribute && (valueLength === 0 || excess > 1 || isEntityInAttributeInvalidEnd(char)) ? 0 : this.emitNotTerminatedNamedEntity();
  }
  /**
   * Parses a named entity.
   *
   * Equivalent to the `Named character reference state` in the HTML spec.
   * @param input The string containing the entity (or a continuation of the entity).
   * @param offset The current offset.
   * @returns The number of characters that were consumed, or -1 if the entity is incomplete.
   */
  stateNamedEntity(input, offset) {
    const { decodeTree } = this;
    const inputLength = input.length;
    const isStrict = this.decodeMode === DecodingMode.Strict;
    let { treeIndex } = this;
    let { excess } = this;
    let { consumed } = this;
    let current = decodeTree[treeIndex];
    while (offset < inputLength) {
      while ((current & (BinTrieFlags.VALUE_LENGTH | BinTrieFlags.FLAG13)) === 0 && (current & BinTrieFlags.JUMP_TABLE) !== 0) {
        const char2 = input.charCodeAt(offset);
        const jumpOffset = current & BinTrieFlags.JUMP_TABLE;
        const branchCount = (current & BinTrieFlags.BRANCH_LENGTH) >> 7;
        if (branchCount === 0) {
          if (char2 !== jumpOffset) {
            return this.flushAndEmitLegacyOrReject(consumed, excess, char2, 0);
          }
          treeIndex += 1;
        } else {
          const slot = char2 - jumpOffset;
          if (slot >>> 0 >= branchCount) {
            return this.flushAndEmitLegacyOrReject(consumed, excess, char2, 0);
          }
          const stored = decodeTree[treeIndex + 1 + slot];
          if (stored === 0) {
            return this.flushAndEmitLegacyOrReject(consumed, excess, char2, 0);
          }
          treeIndex = treeIndex + branchCount + stored & 65535;
        }
        current = decodeTree[treeIndex];
        offset += 1;
        excess += 1;
        if (offset >= inputLength)
          break;
      }
      if (offset >= inputLength)
        break;
      if ((current & (BinTrieFlags.VALUE_LENGTH | BinTrieFlags.FLAG13)) === BinTrieFlags.FLAG13) {
        const runLength = (current & BinTrieFlags.BRANCH_LENGTH) >> 7;
        let { runConsumed } = this;
        if (runConsumed === 0) {
          const char2 = input.charCodeAt(offset);
          if (char2 !== (current & BinTrieFlags.JUMP_TABLE)) {
            return this.flushAndEmitLegacyOrReject(consumed, excess, char2, 0);
          }
          offset += 1;
          excess += 1;
          runConsumed = 1;
        }
        while (runConsumed < runLength) {
          if (offset >= inputLength) {
            this.treeIndex = treeIndex;
            this.excess = excess;
            this.consumed = consumed;
            this.runConsumed = runConsumed;
            return -1;
          }
          const charIndexInPacked = runConsumed - 1;
          const packedWord = decodeTree[treeIndex + 1 + (charIndexInPacked >> 1)];
          const expectedChar = packedWord >> ((charIndexInPacked & 1) << 3) & 255;
          const char2 = input.charCodeAt(offset);
          if (char2 !== expectedChar) {
            this.runConsumed = 0;
            return this.flushAndEmitLegacyOrReject(consumed, excess, char2, 0);
          }
          offset += 1;
          excess += 1;
          runConsumed += 1;
        }
        this.runConsumed = 0;
        treeIndex += 1 + (runLength >> 1);
        current = decodeTree[treeIndex];
        continue;
      }
      const valueLength = current >>> 14;
      const char = input.charCodeAt(offset);
      if (valueLength !== 0) {
        if (!isStrict && (current & BinTrieFlags.FLAG13) === 0) {
          this.result = treeIndex;
          consumed += excess - 1;
          excess = 1;
        }
        if (char === CharCodes.SEMI) {
          return this.emitNamedEntityData(treeIndex, valueLength, consumed + excess);
        }
        if (valueLength === 1) {
          return this.flushAndEmitLegacyOrReject(consumed, excess, char, valueLength);
        }
      }
      const next = determineBranch(decodeTree, current, treeIndex + (valueLength || 1), char);
      if (next < 0) {
        return this.flushAndEmitLegacyOrReject(consumed, excess, char, valueLength);
      }
      treeIndex = next;
      current = decodeTree[treeIndex];
      offset += 1;
      excess += 1;
    }
    if (!isStrict && current >>> 14 !== 0 && (current & BinTrieFlags.FLAG13) === 0) {
      this.result = treeIndex;
      consumed += excess - 1;
      excess = 1;
    }
    this.treeIndex = treeIndex;
    this.excess = excess;
    this.consumed = consumed;
    return -1;
  }
  /**
   * Emit a named entity that was not terminated with a semicolon.
   * @returns The number of characters consumed.
   */
  emitNotTerminatedNamedEntity() {
    const { result, decodeTree } = this;
    const valueLength = decodeTree[result] >>> 14;
    this.emitNamedEntityData(result, valueLength, this.consumed);
    this.errors?.missingSemicolonAfterCharacterReference();
    return this.consumed;
  }
  /**
   * Emit a named entity.
   * @param result The index of the entity in the decode tree.
   * @param valueLength Encoded value length (header plus any value words).
   * @param consumed The number of characters consumed.
   * @returns The number of characters consumed.
   */
  emitNamedEntityData(result, valueLength, consumed) {
    const { decodeTree } = this;
    this.emitCodePoint(valueLength === 1 ? decodeTree[result] & BinTrieFlags.VALUE_MASK : decodeTree[result + 1], consumed);
    if (valueLength === 3) {
      this.emitCodePoint(decodeTree[result + 2], consumed);
    }
    return consumed;
  }
  /**
   * Signal to the parser that the end of the input was reached.
   *
   * Remaining data will be emitted and relevant errors will be produced.
   * @returns The number of characters consumed.
   */
  end() {
    switch (this.state) {
      case EntityDecoderState.NamedEntity: {
        return this.result !== 0 && (this.decodeMode !== DecodingMode.Attribute || this.result === this.treeIndex) ? this.emitNotTerminatedNamedEntity() : 0;
      }
      // Otherwise, emit a numeric entity if we have one.
      case EntityDecoderState.NumericDecimal: {
        return this.emitNumericEntity(0, 2);
      }
      case EntityDecoderState.NumericHex: {
        return this.emitNumericEntity(0, 3);
      }
      case EntityDecoderState.NumericStart: {
        this.errors?.absenceOfDigitsInNumericCharacterReference(this.consumed);
        return 0;
      }
      default: {
        return 0;
      }
    }
  }
};
function determineBranch(decodeTree, current, nodeIndex, char) {
  const branchCount = (current & BinTrieFlags.BRANCH_LENGTH) >> 7;
  const jumpOffset = current & BinTrieFlags.JUMP_TABLE;
  if (jumpOffset) {
    if (branchCount === 0) {
      return char === jumpOffset ? nodeIndex : -1;
    }
    const slot = char - jumpOffset;
    if (slot >>> 0 >= branchCount)
      return -1;
    const stored = decodeTree[nodeIndex + slot];
    return stored === 0 ? -1 : nodeIndex + branchCount + stored - 1 & 65535;
  }
  if (branchCount === 0)
    return -1;
  const packedKeySlots = branchCount + 1 >> 1;
  const branchEnd = nodeIndex + packedKeySlots + branchCount;
  for (let index = 0; index < branchCount; index++) {
    const packed = decodeTree[nodeIndex + (index >> 1)];
    const key = packed >> ((index & 1) << 3) & 255;
    if (key === char) {
      const pointerIndex = nodeIndex + packedKeySlots + index;
      return branchEnd + decodeTree[pointerIndex] & 65535;
    }
    if (key > char)
      return -1;
  }
  return -1;
}

// ../../node_modules/.pnpm/htmlparser2@12.0.0/node_modules/htmlparser2/dist/Tokenizer.js
var CharCodes2;
(function(CharCodes3) {
  CharCodes3[CharCodes3["Tab"] = 9] = "Tab";
  CharCodes3[CharCodes3["NewLine"] = 10] = "NewLine";
  CharCodes3[CharCodes3["FormFeed"] = 12] = "FormFeed";
  CharCodes3[CharCodes3["CarriageReturn"] = 13] = "CarriageReturn";
  CharCodes3[CharCodes3["Space"] = 32] = "Space";
  CharCodes3[CharCodes3["ExclamationMark"] = 33] = "ExclamationMark";
  CharCodes3[CharCodes3["Number"] = 35] = "Number";
  CharCodes3[CharCodes3["Amp"] = 38] = "Amp";
  CharCodes3[CharCodes3["SingleQuote"] = 39] = "SingleQuote";
  CharCodes3[CharCodes3["DoubleQuote"] = 34] = "DoubleQuote";
  CharCodes3[CharCodes3["Dash"] = 45] = "Dash";
  CharCodes3[CharCodes3["Slash"] = 47] = "Slash";
  CharCodes3[CharCodes3["Zero"] = 48] = "Zero";
  CharCodes3[CharCodes3["Nine"] = 57] = "Nine";
  CharCodes3[CharCodes3["Semi"] = 59] = "Semi";
  CharCodes3[CharCodes3["Lt"] = 60] = "Lt";
  CharCodes3[CharCodes3["Eq"] = 61] = "Eq";
  CharCodes3[CharCodes3["Gt"] = 62] = "Gt";
  CharCodes3[CharCodes3["Questionmark"] = 63] = "Questionmark";
  CharCodes3[CharCodes3["UpperA"] = 65] = "UpperA";
  CharCodes3[CharCodes3["LowerA"] = 97] = "LowerA";
  CharCodes3[CharCodes3["UpperF"] = 70] = "UpperF";
  CharCodes3[CharCodes3["LowerF"] = 102] = "LowerF";
  CharCodes3[CharCodes3["UpperZ"] = 90] = "UpperZ";
  CharCodes3[CharCodes3["LowerZ"] = 122] = "LowerZ";
  CharCodes3[CharCodes3["LowerX"] = 120] = "LowerX";
  CharCodes3[CharCodes3["OpeningSquareBracket"] = 91] = "OpeningSquareBracket";
})(CharCodes2 || (CharCodes2 = {}));
var State;
(function(State2) {
  State2[State2["Text"] = 1] = "Text";
  State2[State2["BeforeTagName"] = 2] = "BeforeTagName";
  State2[State2["InTagName"] = 3] = "InTagName";
  State2[State2["InSelfClosingTag"] = 4] = "InSelfClosingTag";
  State2[State2["BeforeClosingTagName"] = 5] = "BeforeClosingTagName";
  State2[State2["InClosingTagName"] = 6] = "InClosingTagName";
  State2[State2["AfterClosingTagName"] = 7] = "AfterClosingTagName";
  State2[State2["BeforeAttributeName"] = 8] = "BeforeAttributeName";
  State2[State2["InAttributeName"] = 9] = "InAttributeName";
  State2[State2["AfterAttributeName"] = 10] = "AfterAttributeName";
  State2[State2["BeforeAttributeValue"] = 11] = "BeforeAttributeValue";
  State2[State2["InAttributeValueDq"] = 12] = "InAttributeValueDq";
  State2[State2["InAttributeValueSq"] = 13] = "InAttributeValueSq";
  State2[State2["InAttributeValueNq"] = 14] = "InAttributeValueNq";
  State2[State2["BeforeDeclaration"] = 15] = "BeforeDeclaration";
  State2[State2["InDeclaration"] = 16] = "InDeclaration";
  State2[State2["InProcessingInstruction"] = 17] = "InProcessingInstruction";
  State2[State2["BeforeComment"] = 18] = "BeforeComment";
  State2[State2["CDATASequence"] = 19] = "CDATASequence";
  State2[State2["DeclarationSequence"] = 20] = "DeclarationSequence";
  State2[State2["InSpecialComment"] = 21] = "InSpecialComment";
  State2[State2["InCommentLike"] = 22] = "InCommentLike";
  State2[State2["SpecialStartSequence"] = 23] = "SpecialStartSequence";
  State2[State2["InSpecialTag"] = 24] = "InSpecialTag";
  State2[State2["InPlainText"] = 25] = "InPlainText";
  State2[State2["InEntity"] = 26] = "InEntity";
})(State || (State = {}));
function isWhitespace(c) {
  return c === CharCodes2.Space || c === CharCodes2.NewLine || c === CharCodes2.Tab || c === CharCodes2.FormFeed || c === CharCodes2.CarriageReturn;
}
function isEndOfTagSection(c) {
  return c === CharCodes2.Slash || c === CharCodes2.Gt || isWhitespace(c);
}
function isASCIIAlpha(c) {
  return c >= CharCodes2.LowerA && c <= CharCodes2.LowerZ || c >= CharCodes2.UpperA && c <= CharCodes2.UpperZ;
}
var QuoteType;
(function(QuoteType2) {
  QuoteType2[QuoteType2["NoValue"] = 0] = "NoValue";
  QuoteType2[QuoteType2["Unquoted"] = 1] = "Unquoted";
  QuoteType2[QuoteType2["Single"] = 2] = "Single";
  QuoteType2[QuoteType2["Double"] = 3] = "Double";
})(QuoteType || (QuoteType = {}));
var Sequences = {
  Empty: new Uint8Array(0),
  Cdata: new Uint8Array([67, 68, 65, 84, 65, 91]),
  // CDATA[
  CdataEnd: new Uint8Array([93, 93, 62]),
  // ]]>
  CommentEnd: new Uint8Array([45, 45, 33, 62]),
  // `--!>`
  Doctype: new Uint8Array([100, 111, 99, 116, 121, 112, 101]),
  // `doctype`
  IframeEnd: new Uint8Array([60, 47, 105, 102, 114, 97, 109, 101]),
  // `</iframe`
  NoembedEnd: new Uint8Array([
    60,
    47,
    110,
    111,
    101,
    109,
    98,
    101,
    100
  ]),
  // `</noembed`
  NoframesEnd: new Uint8Array([
    60,
    47,
    110,
    111,
    102,
    114,
    97,
    109,
    101,
    115
  ]),
  // `</noframes`
  Plaintext: new Uint8Array([
    60,
    47,
    112,
    108,
    97,
    105,
    110,
    116,
    101,
    120,
    116
  ]),
  // `</plaintext`
  ScriptEnd: new Uint8Array([60, 47, 115, 99, 114, 105, 112, 116]),
  // `</script`
  StyleEnd: new Uint8Array([60, 47, 115, 116, 121, 108, 101]),
  // `</style`
  TitleEnd: new Uint8Array([60, 47, 116, 105, 116, 108, 101]),
  // `</title`
  TextareaEnd: new Uint8Array([
    60,
    47,
    116,
    101,
    120,
    116,
    97,
    114,
    101,
    97
  ]),
  // `</textarea`
  XmpEnd: new Uint8Array([60, 47, 120, 109, 112])
  // `</xmp`
};
var specialStartSequences = /* @__PURE__ */ new Map([
  [Sequences.IframeEnd[2], Sequences.IframeEnd],
  [Sequences.NoembedEnd[2], Sequences.NoembedEnd],
  [Sequences.Plaintext[2], Sequences.Plaintext],
  [Sequences.ScriptEnd[2], Sequences.ScriptEnd],
  [Sequences.TitleEnd[2], Sequences.TitleEnd],
  [Sequences.XmpEnd[2], Sequences.XmpEnd]
]);
var Tokenizer = class {
  cbs;
  /** The current state the tokenizer is in. */
  state = State.Text;
  /** The read buffer. */
  buffer = "";
  /** The beginning of the section that is currently being read. */
  sectionStart = 0;
  /** The index within the buffer that we are currently looking at. */
  index = 0;
  /** The start of the last entity. */
  entityStart = 0;
  /** Some behavior, eg. when decoding entities, is done while we are in another state. This keeps track of the other state type. */
  baseState = State.Text;
  /** For special parsing behavior inside of script and style tags. */
  isSpecial = false;
  /** Indicates whether the tokenizer has been paused. */
  running = true;
  /** The offset of the current buffer. */
  offset = 0;
  xmlMode;
  decodeEntities;
  recognizeSelfClosing;
  entityDecoder;
  constructor({ xmlMode = false, decodeEntities = true, recognizeSelfClosing = xmlMode }, cbs) {
    this.cbs = cbs;
    this.xmlMode = xmlMode;
    this.decodeEntities = decodeEntities;
    this.recognizeSelfClosing = recognizeSelfClosing;
    this.entityDecoder = new EntityDecoder(xmlMode ? xmlDecodeTree : htmlDecodeTree, (cp, consumed) => this.emitCodePoint(cp, consumed));
  }
  reset() {
    this.state = State.Text;
    this.buffer = "";
    this.sectionStart = 0;
    this.index = 0;
    this.baseState = State.Text;
    this.isSpecial = false;
    this.currentSequence = Sequences.Empty;
    this.sequenceIndex = 0;
    this.running = true;
    this.offset = 0;
  }
  write(chunk) {
    this.offset += this.buffer.length;
    this.buffer = chunk;
    this.parse();
  }
  end() {
    if (this.running)
      this.finish();
  }
  pause() {
    this.running = false;
  }
  resume() {
    this.running = true;
    if (this.index < this.buffer.length + this.offset) {
      this.parse();
    }
  }
  stateText(c) {
    if (c === CharCodes2.Lt || !this.decodeEntities && this.fastForwardTo(CharCodes2.Lt)) {
      if (this.index > this.sectionStart) {
        this.cbs.ontext(this.sectionStart, this.index);
      }
      this.state = State.BeforeTagName;
      this.sectionStart = this.index;
    } else if (this.decodeEntities && c === CharCodes2.Amp) {
      this.startEntity();
    }
  }
  currentSequence = Sequences.Empty;
  sequenceIndex = 0;
  enterTagBody() {
    if (this.currentSequence === Sequences.Plaintext) {
      this.currentSequence = Sequences.Empty;
      this.state = State.InPlainText;
    } else if (this.isSpecial) {
      this.state = State.InSpecialTag;
      this.sequenceIndex = 0;
    } else {
      this.state = State.Text;
    }
  }
  /**
   * Match the opening tag name against an HTML text-only tag sequence.
   *
   * Some tags share an initial prefix (`script`/`style`, `title`/`textarea`,
   * `noembed`/`noframes`), so we may switch to an alternate sequence at the
   * first distinguishing byte.  On a successful full match we fall back to
   * the normal tag-name state; a later `>` will enter raw-text, RCDATA, or
   * plaintext mode based on `currentSequence` / `isSpecial`.
   * @param c Current character code point.
   */
  stateSpecialStartSequence(c) {
    const lower = c | 32;
    if (this.sequenceIndex < this.currentSequence.length) {
      if (lower === this.currentSequence[this.sequenceIndex]) {
        this.sequenceIndex++;
        return;
      }
      if (this.sequenceIndex === 3) {
        if (this.currentSequence === Sequences.ScriptEnd && lower === Sequences.StyleEnd[3]) {
          this.currentSequence = Sequences.StyleEnd;
          this.sequenceIndex = 4;
          return;
        }
        if (this.currentSequence === Sequences.TitleEnd && lower === Sequences.TextareaEnd[3]) {
          this.currentSequence = Sequences.TextareaEnd;
          this.sequenceIndex = 4;
          return;
        }
      } else if (this.sequenceIndex === 4 && this.currentSequence === Sequences.NoembedEnd && lower === Sequences.NoframesEnd[4]) {
        this.currentSequence = Sequences.NoframesEnd;
        this.sequenceIndex = 5;
        return;
      }
    } else if (isEndOfTagSection(c)) {
      this.sequenceIndex = 0;
      this.state = State.InTagName;
      this.stateInTagName(c);
      return;
    }
    this.isSpecial = false;
    this.currentSequence = Sequences.Empty;
    this.sequenceIndex = 0;
    this.state = State.InTagName;
    this.stateInTagName(c);
  }
  stateCDATASequence(c) {
    if (c === Sequences.Cdata[this.sequenceIndex]) {
      if (++this.sequenceIndex === Sequences.Cdata.length) {
        this.state = State.InCommentLike;
        this.currentSequence = Sequences.CdataEnd;
        this.sequenceIndex = 0;
        this.sectionStart = this.index + 1;
      }
    } else {
      this.sequenceIndex = 0;
      if (this.xmlMode) {
        this.state = State.InDeclaration;
        this.stateInDeclaration(c);
      } else {
        this.state = State.InSpecialComment;
        this.stateInSpecialComment(c);
      }
    }
  }
  /**
   * When we wait for one specific character, we can speed things up
   * by skipping through the buffer until we find it.
   * @param c Current character code point.
   * @returns Whether the character was found.
   */
  fastForwardTo(c) {
    while (++this.index < this.buffer.length + this.offset) {
      if (this.buffer.charCodeAt(this.index - this.offset) === c) {
        return true;
      }
    }
    this.index = this.buffer.length + this.offset - 1;
    return false;
  }
  /**
   * Emit a comment token and return to the text state.
   * @param offset Number of characters in the end sequence that have already been matched.
   */
  emitComment(offset) {
    this.cbs.oncomment(this.sectionStart, this.index, offset);
    this.sequenceIndex = 0;
    this.sectionStart = this.index + 1;
    this.state = State.Text;
  }
  /**
   * Comments and CDATA end with `-->` and `]]>`.
   *
   * Their common qualities are:
   * - Their end sequences have a distinct character they start with.
   * - That character is then repeated, so we have to check multiple repeats.
   * - All characters but the start character of the sequence can be skipped.
   * @param c Current character code point.
   */
  stateInCommentLike(c) {
    if (!this.xmlMode && this.currentSequence === Sequences.CommentEnd && this.sequenceIndex <= 1 && /*
     * We're still at the very start of the comment: the only
     * characters consumed since `<!--` are the dashes that
     * advanced sequenceIndex (0 for `<!-->`, 1 for `<!--->`).
     */
    this.index === this.sectionStart + this.sequenceIndex && c === CharCodes2.Gt) {
      this.emitComment(this.sequenceIndex);
    } else if (this.currentSequence === Sequences.CommentEnd && this.sequenceIndex === 2 && c === CharCodes2.Gt) {
      this.emitComment(2);
    } else if (this.currentSequence === Sequences.CommentEnd && this.sequenceIndex === this.currentSequence.length - 1 && c !== CharCodes2.Gt) {
      this.sequenceIndex = Number(c === CharCodes2.Dash);
    } else if (c === this.currentSequence[this.sequenceIndex]) {
      if (++this.sequenceIndex === this.currentSequence.length) {
        if (this.currentSequence === Sequences.CdataEnd) {
          this.cbs.oncdata(this.sectionStart, this.index, 2);
        } else {
          this.cbs.oncomment(this.sectionStart, this.index, 3);
        }
        this.sequenceIndex = 0;
        this.sectionStart = this.index + 1;
        this.state = State.Text;
      }
    } else if (this.sequenceIndex === 0) {
      if (this.fastForwardTo(this.currentSequence[0])) {
        this.sequenceIndex = 1;
      }
    } else if (c !== this.currentSequence[this.sequenceIndex - 1]) {
      this.sequenceIndex = 0;
    }
  }
  /**
   * HTML only allows ASCII alpha characters (a-z and A-Z) at the beginning of a tag name.
   *
   * XML allows a lot more characters here (@see https://www.w3.org/TR/REC-xml/#NT-NameStartChar).
   * We allow anything that wouldn't end the tag.
   * @param c Current character code point.
   */
  isTagStartChar(c) {
    return this.xmlMode ? !isEndOfTagSection(c) : isASCIIAlpha(c);
  }
  /**
   * Scan raw-text / RCDATA content for the matching end tag.
   *
   * For RCDATA tags (`<title>`, `<textarea>`) entities are decoded inline.
   * For raw-text tags (`<script>`, `<style>`, etc.) we fast-forward to `<`.
   * @param c Current character code point.
   */
  stateInSpecialTag(c) {
    if (this.sequenceIndex === this.currentSequence.length) {
      if (isEndOfTagSection(c)) {
        const endOfText = this.index - this.currentSequence.length;
        if (this.sectionStart < endOfText) {
          const actualIndex = this.index;
          this.index = endOfText;
          this.cbs.ontext(this.sectionStart, endOfText);
          this.index = actualIndex;
        }
        this.isSpecial = false;
        this.sectionStart = endOfText + 2;
        this.stateInClosingTagName(c);
        return;
      }
      this.sequenceIndex = 0;
    }
    if ((c | 32) === this.currentSequence[this.sequenceIndex]) {
      this.sequenceIndex += 1;
    } else if (this.sequenceIndex === 0) {
      if (this.currentSequence === Sequences.TitleEnd || this.currentSequence === Sequences.TextareaEnd) {
        if (this.decodeEntities && c === CharCodes2.Amp) {
          this.startEntity();
        }
      } else if (this.fastForwardTo(CharCodes2.Lt)) {
        this.sequenceIndex = 1;
      }
    } else {
      this.sequenceIndex = Number(c === CharCodes2.Lt);
    }
  }
  stateBeforeTagName(c) {
    if (c === CharCodes2.ExclamationMark) {
      this.state = State.BeforeDeclaration;
      this.sectionStart = this.index + 1;
    } else if (c === CharCodes2.Questionmark) {
      if (this.xmlMode) {
        this.state = State.InProcessingInstruction;
        this.sequenceIndex = 0;
        this.sectionStart = this.index + 1;
      } else {
        this.state = State.InSpecialComment;
        this.sectionStart = this.index;
      }
    } else if (this.isTagStartChar(c)) {
      this.sectionStart = this.index;
      const special = this.xmlMode || this.cbs.isInForeignContext?.() ? void 0 : specialStartSequences.get(c | 32);
      if (special === void 0) {
        this.state = State.InTagName;
      } else {
        this.isSpecial = true;
        this.currentSequence = special;
        this.sequenceIndex = 3;
        this.state = State.SpecialStartSequence;
      }
    } else if (c === CharCodes2.Slash) {
      this.state = State.BeforeClosingTagName;
    } else {
      this.state = State.Text;
      this.stateText(c);
    }
  }
  stateInTagName(c) {
    if (isEndOfTagSection(c)) {
      this.cbs.onopentagname(this.sectionStart, this.index);
      this.sectionStart = -1;
      this.state = State.BeforeAttributeName;
      this.stateBeforeAttributeName(c);
    }
  }
  stateBeforeClosingTagName(c) {
    if (isWhitespace(c)) {
      if (this.xmlMode) {
      } else {
        this.state = State.InSpecialComment;
        this.sectionStart = this.index;
      }
    } else if (c === CharCodes2.Gt) {
      this.state = State.Text;
      if (!this.xmlMode) {
        this.sectionStart = this.index + 1;
      }
    } else {
      this.state = this.isTagStartChar(c) ? State.InClosingTagName : State.InSpecialComment;
      this.sectionStart = this.index;
    }
  }
  stateInClosingTagName(c) {
    if (isEndOfTagSection(c)) {
      this.cbs.onclosetag(this.sectionStart, this.index);
      this.sectionStart = -1;
      this.state = State.AfterClosingTagName;
      this.stateAfterClosingTagName(c);
    }
  }
  stateAfterClosingTagName(c) {
    if (c === CharCodes2.Gt || this.fastForwardTo(CharCodes2.Gt)) {
      this.state = State.Text;
      this.sectionStart = this.index + 1;
    }
  }
  stateBeforeAttributeName(c) {
    if (c === CharCodes2.Gt) {
      this.cbs.onopentagend(this.index);
      this.enterTagBody();
      this.sectionStart = this.index + 1;
    } else if (c === CharCodes2.Slash) {
      this.state = State.InSelfClosingTag;
    } else if (!isWhitespace(c)) {
      this.state = State.InAttributeName;
      this.sectionStart = this.index;
    }
  }
  /**
   * Handle `/` before `>` in an opening tag.
   *
   * In HTML mode, text-only tags ignore the self-closing flag and still enter
   * their raw-text/RCDATA/plaintext state unless self-closing tags are being
   * recognized. In XML mode, or for ordinary tags, the tokenizer returns to
   * regular text parsing after emitting the self-closing callback.
   * @param c Current character code point.
   */
  stateInSelfClosingTag(c) {
    if (c === CharCodes2.Gt) {
      this.cbs.onselfclosingtag(this.index);
      this.sectionStart = this.index + 1;
      if (!this.recognizeSelfClosing) {
        this.enterTagBody();
        return;
      }
      this.state = State.Text;
      this.isSpecial = false;
      this.currentSequence = Sequences.Empty;
    } else if (!isWhitespace(c)) {
      this.state = State.BeforeAttributeName;
      this.stateBeforeAttributeName(c);
    }
  }
  stateInAttributeName(c) {
    if (c === CharCodes2.Eq || isEndOfTagSection(c)) {
      this.cbs.onattribname(this.sectionStart, this.index);
      this.sectionStart = this.index;
      this.state = State.AfterAttributeName;
      this.stateAfterAttributeName(c);
    }
  }
  stateAfterAttributeName(c) {
    if (c === CharCodes2.Eq) {
      this.state = State.BeforeAttributeValue;
    } else if (c === CharCodes2.Slash || c === CharCodes2.Gt) {
      this.cbs.onattribend(QuoteType.NoValue, this.sectionStart);
      this.sectionStart = -1;
      this.state = State.BeforeAttributeName;
      this.stateBeforeAttributeName(c);
    } else if (!isWhitespace(c)) {
      this.cbs.onattribend(QuoteType.NoValue, this.sectionStart);
      this.state = State.InAttributeName;
      this.sectionStart = this.index;
    }
  }
  stateBeforeAttributeValue(c) {
    if (c === CharCodes2.DoubleQuote) {
      this.state = State.InAttributeValueDq;
      this.sectionStart = this.index + 1;
    } else if (c === CharCodes2.SingleQuote) {
      this.state = State.InAttributeValueSq;
      this.sectionStart = this.index + 1;
    } else if (!isWhitespace(c)) {
      this.sectionStart = this.index;
      this.state = State.InAttributeValueNq;
      this.stateInAttributeValueNoQuotes(c);
    }
  }
  handleInAttributeValue(c, quote2) {
    if (c === quote2 || !this.decodeEntities && this.fastForwardTo(quote2)) {
      this.cbs.onattribdata(this.sectionStart, this.index);
      this.sectionStart = -1;
      this.cbs.onattribend(quote2 === CharCodes2.DoubleQuote ? QuoteType.Double : QuoteType.Single, this.index + 1);
      this.state = State.BeforeAttributeName;
    } else if (this.decodeEntities && c === CharCodes2.Amp) {
      this.startEntity();
    }
  }
  stateInAttributeValueDoubleQuotes(c) {
    this.handleInAttributeValue(c, CharCodes2.DoubleQuote);
  }
  stateInAttributeValueSingleQuotes(c) {
    this.handleInAttributeValue(c, CharCodes2.SingleQuote);
  }
  stateInAttributeValueNoQuotes(c) {
    if (isWhitespace(c) || c === CharCodes2.Gt) {
      this.cbs.onattribdata(this.sectionStart, this.index);
      this.sectionStart = -1;
      this.cbs.onattribend(QuoteType.Unquoted, this.index);
      this.state = State.BeforeAttributeName;
      this.stateBeforeAttributeName(c);
    } else if (this.decodeEntities && c === CharCodes2.Amp) {
      this.startEntity();
    }
  }
  /**
   * Distinguish between CDATA, declarations, HTML comments, and HTML bogus
   * comments after `<!`.
   *
   * In HTML mode, only real comments and doctypes stay on declaration paths;
   * everything else becomes a bogus comment terminated by the next `>`.
   * @param c Current character code point.
   */
  stateBeforeDeclaration(c) {
    if (c === CharCodes2.OpeningSquareBracket) {
      this.state = State.CDATASequence;
      this.sequenceIndex = 0;
    } else if (this.xmlMode) {
      this.state = c === CharCodes2.Dash ? State.BeforeComment : State.InDeclaration;
    } else if ((c | 32) === Sequences.Doctype[0]) {
      this.state = State.DeclarationSequence;
      this.currentSequence = Sequences.Doctype;
      this.sequenceIndex = 1;
    } else if (c === CharCodes2.Gt) {
      this.cbs.oncomment(this.sectionStart, this.index, 0);
      this.state = State.Text;
      this.sectionStart = this.index + 1;
    } else if (c === CharCodes2.Dash) {
      this.state = State.BeforeComment;
    } else {
      this.state = State.InSpecialComment;
    }
  }
  /**
   * Continue matching `doctype` after `<!d`.
   *
   * A full `doctype` match stays on the declaration path; any other name falls
   * back to an HTML bogus comment, which matches browser behavior for
   * non-doctype `<!...>` constructs.
   * @param c Current character code point.
   */
  stateDeclarationSequence(c) {
    if (this.sequenceIndex === this.currentSequence.length) {
      this.state = State.InDeclaration;
      this.stateInDeclaration(c);
    } else if ((c | 32) === this.currentSequence[this.sequenceIndex]) {
      this.sequenceIndex += 1;
    } else if (c === CharCodes2.Gt) {
      this.cbs.oncomment(this.sectionStart, this.index, 0);
      this.state = State.Text;
      this.sectionStart = this.index + 1;
    } else {
      this.state = State.InSpecialComment;
    }
  }
  stateInDeclaration(c) {
    if (c === CharCodes2.Gt || this.fastForwardTo(CharCodes2.Gt)) {
      this.cbs.ondeclaration(this.sectionStart, this.index);
      this.state = State.Text;
      this.sectionStart = this.index + 1;
    }
  }
  /**
   * XML processing instructions (`<?...?>`).
   *
   * In HTML mode `<?` is routed to `InSpecialComment` instead, so this
   * state is only reachable in XML mode.
   * @param c Current character code point.
   */
  stateInProcessingInstruction(c) {
    if (c === CharCodes2.Questionmark) {
      this.sequenceIndex = 1;
    } else if (c === CharCodes2.Gt && this.sequenceIndex === 1) {
      this.cbs.onprocessinginstruction(this.sectionStart, this.index - 1);
      this.sequenceIndex = 0;
      this.state = State.Text;
      this.sectionStart = this.index + 1;
    } else {
      this.sequenceIndex = Number(this.fastForwardTo(CharCodes2.Questionmark));
    }
  }
  stateBeforeComment(c) {
    if (c === CharCodes2.Dash) {
      this.state = State.InCommentLike;
      this.currentSequence = Sequences.CommentEnd;
      this.sequenceIndex = 0;
      this.sectionStart = this.index + 1;
    } else if (this.xmlMode) {
      this.state = State.InDeclaration;
    } else if (c === CharCodes2.Gt) {
      this.cbs.oncomment(this.sectionStart, this.index, 0);
      this.state = State.Text;
      this.sectionStart = this.index + 1;
    } else {
      this.state = State.InSpecialComment;
    }
  }
  stateInSpecialComment(c) {
    if (c === CharCodes2.Gt || this.fastForwardTo(CharCodes2.Gt)) {
      this.cbs.oncomment(this.sectionStart, this.index, 0);
      this.state = State.Text;
      this.sectionStart = this.index + 1;
    }
  }
  startEntity() {
    this.baseState = this.state;
    this.state = State.InEntity;
    this.entityStart = this.index;
    this.entityDecoder.startEntity(this.xmlMode ? DecodingMode.Strict : this.baseState === State.Text || this.baseState === State.InSpecialTag ? DecodingMode.Legacy : DecodingMode.Attribute);
  }
  stateInEntity() {
    const indexInBuffer = this.index - this.offset;
    const length = this.entityDecoder.write(this.buffer, indexInBuffer);
    if (length >= 0) {
      this.state = this.baseState;
      if (length === 0) {
        this.index -= 1;
      }
    } else {
      if (indexInBuffer < this.buffer.length && this.buffer.charCodeAt(indexInBuffer) === CharCodes2.Amp) {
        this.state = this.baseState;
        this.index -= 1;
        return;
      }
      this.index = this.offset + this.buffer.length - 1;
    }
  }
  /**
   * Remove data that has already been consumed from the buffer.
   */
  cleanup() {
    if (this.running && this.sectionStart !== this.index) {
      if (this.state === State.Text || this.state === State.InPlainText || this.state === State.InSpecialTag && this.sequenceIndex === 0) {
        this.cbs.ontext(this.sectionStart, this.index);
        this.sectionStart = this.index;
      } else if (this.state === State.InAttributeValueDq || this.state === State.InAttributeValueSq || this.state === State.InAttributeValueNq) {
        this.cbs.onattribdata(this.sectionStart, this.index);
        this.sectionStart = this.index;
      }
    }
  }
  shouldContinue() {
    return this.index < this.buffer.length + this.offset && this.running;
  }
  /**
   * Iterates through the buffer, calling the function corresponding to the current state.
   *
   * States that are more likely to be hit are higher up, as a performance improvement.
   */
  parse() {
    while (this.shouldContinue()) {
      const c = this.buffer.charCodeAt(this.index - this.offset);
      switch (this.state) {
        case State.Text: {
          this.stateText(c);
          break;
        }
        case State.InPlainText: {
          this.index = this.buffer.length + this.offset - 1;
          break;
        }
        case State.SpecialStartSequence: {
          this.stateSpecialStartSequence(c);
          break;
        }
        case State.InSpecialTag: {
          this.stateInSpecialTag(c);
          break;
        }
        case State.CDATASequence: {
          this.stateCDATASequence(c);
          break;
        }
        case State.DeclarationSequence: {
          this.stateDeclarationSequence(c);
          break;
        }
        case State.InAttributeValueDq: {
          this.stateInAttributeValueDoubleQuotes(c);
          break;
        }
        case State.InAttributeName: {
          this.stateInAttributeName(c);
          break;
        }
        case State.InCommentLike: {
          this.stateInCommentLike(c);
          break;
        }
        case State.InSpecialComment: {
          this.stateInSpecialComment(c);
          break;
        }
        case State.BeforeAttributeName: {
          this.stateBeforeAttributeName(c);
          break;
        }
        case State.InTagName: {
          this.stateInTagName(c);
          break;
        }
        case State.InClosingTagName: {
          this.stateInClosingTagName(c);
          break;
        }
        case State.BeforeTagName: {
          this.stateBeforeTagName(c);
          break;
        }
        case State.AfterAttributeName: {
          this.stateAfterAttributeName(c);
          break;
        }
        case State.InAttributeValueSq: {
          this.stateInAttributeValueSingleQuotes(c);
          break;
        }
        case State.BeforeAttributeValue: {
          this.stateBeforeAttributeValue(c);
          break;
        }
        case State.BeforeClosingTagName: {
          this.stateBeforeClosingTagName(c);
          break;
        }
        case State.AfterClosingTagName: {
          this.stateAfterClosingTagName(c);
          break;
        }
        case State.InAttributeValueNq: {
          this.stateInAttributeValueNoQuotes(c);
          break;
        }
        case State.InSelfClosingTag: {
          this.stateInSelfClosingTag(c);
          break;
        }
        case State.InDeclaration: {
          this.stateInDeclaration(c);
          break;
        }
        case State.BeforeDeclaration: {
          this.stateBeforeDeclaration(c);
          break;
        }
        case State.BeforeComment: {
          this.stateBeforeComment(c);
          break;
        }
        case State.InProcessingInstruction: {
          this.stateInProcessingInstruction(c);
          break;
        }
        case State.InEntity: {
          this.stateInEntity();
          break;
        }
      }
      this.index++;
    }
    this.cleanup();
  }
  finish() {
    if (this.state === State.InEntity) {
      this.entityDecoder.end();
      this.state = this.baseState;
    }
    this.handleTrailingData();
    this.cbs.onend();
  }
  handleTrailingCommentLikeData(endIndex) {
    if (this.state !== State.InCommentLike) {
      return false;
    }
    if (this.currentSequence === Sequences.CdataEnd) {
      if (this.xmlMode) {
        if (this.sectionStart < endIndex) {
          this.cbs.oncdata(this.sectionStart, endIndex, 0);
        }
      } else {
        const cdataStart = this.sectionStart - Sequences.Cdata.length - 1;
        this.cbs.oncomment(cdataStart, endIndex, 0);
      }
    } else {
      const offset = this.xmlMode ? 0 : Math.min(this.sequenceIndex, Sequences.CommentEnd.length - 1);
      this.cbs.oncomment(this.sectionStart, endIndex, offset);
    }
    return true;
  }
  handleTrailingMarkupDeclaration(endIndex) {
    if (this.xmlMode) {
      switch (this.state) {
        case State.InSpecialComment:
        case State.BeforeComment:
        case State.CDATASequence:
        case State.DeclarationSequence:
        case State.InDeclaration: {
          this.cbs.ontext(this.sectionStart, endIndex);
          return true;
        }
        default: {
          return false;
        }
      }
    }
    switch (this.state) {
      case State.BeforeDeclaration:
      case State.InSpecialComment:
      case State.BeforeComment:
      case State.CDATASequence: {
        this.cbs.oncomment(this.sectionStart, endIndex, 0);
        return true;
      }
      case State.DeclarationSequence: {
        if (this.sequenceIndex !== Sequences.Doctype.length) {
          this.cbs.oncomment(this.sectionStart, endIndex, 0);
        }
        return true;
      }
      case State.InDeclaration: {
        return true;
      }
      default: {
        return false;
      }
    }
  }
  /** Handle any trailing data. */
  handleTrailingData() {
    const endIndex = this.buffer.length + this.offset;
    if (this.handleTrailingCommentLikeData(endIndex) || this.handleTrailingMarkupDeclaration(endIndex)) {
      return;
    }
    if (this.sectionStart >= endIndex) {
      return;
    }
    switch (this.state) {
      case State.InTagName:
      case State.BeforeAttributeName:
      case State.BeforeAttributeValue:
      case State.AfterAttributeName:
      case State.InAttributeName:
      case State.InAttributeValueSq:
      case State.InAttributeValueDq:
      case State.InAttributeValueNq:
      case State.InClosingTagName: {
        break;
      }
      default: {
        this.cbs.ontext(this.sectionStart, endIndex);
      }
    }
  }
  emitCodePoint(cp, consumed) {
    if (this.baseState !== State.Text && this.baseState !== State.InSpecialTag) {
      if (this.sectionStart < this.entityStart) {
        this.cbs.onattribdata(this.sectionStart, this.entityStart);
      }
      this.sectionStart = this.entityStart + consumed;
      this.index = this.sectionStart - 1;
      this.cbs.onattribentity(cp);
    } else {
      if (this.sectionStart < this.entityStart) {
        this.cbs.ontext(this.sectionStart, this.entityStart);
      }
      this.sectionStart = this.entityStart + consumed;
      this.index = this.sectionStart - 1;
      this.cbs.ontextentity(cp, this.sectionStart);
    }
  }
};

// ../../node_modules/.pnpm/htmlparser2@12.0.0/node_modules/htmlparser2/dist/Parser.js
var { fromCodePoint } = String;
var formTags = /* @__PURE__ */ new Set([
  "input",
  "option",
  "optgroup",
  "select",
  "button",
  "datalist",
  "textarea"
]);
var pTag = /* @__PURE__ */ new Set(["p"]);
var headingTags = /* @__PURE__ */ new Set(["h1", "h2", "h3", "h4", "h5", "h6", "p"]);
var tableSectionTags = /* @__PURE__ */ new Set(["thead", "tbody"]);
var ddtTags = /* @__PURE__ */ new Set(["dd", "dt"]);
var rtpTags = /* @__PURE__ */ new Set(["rt", "rp"]);
var openImpliesClose = /* @__PURE__ */ new Map([
  ["tr", /* @__PURE__ */ new Set(["tr", "th", "td"])],
  ["th", /* @__PURE__ */ new Set(["th"])],
  ["td", /* @__PURE__ */ new Set(["thead", "th", "td"])],
  ["body", /* @__PURE__ */ new Set(["head", "link", "script"])],
  ["a", /* @__PURE__ */ new Set(["a"])],
  ["li", /* @__PURE__ */ new Set(["li"])],
  ["p", pTag],
  ["h1", headingTags],
  ["h2", headingTags],
  ["h3", headingTags],
  ["h4", headingTags],
  ["h5", headingTags],
  ["h6", headingTags],
  ["select", formTags],
  ["input", formTags],
  ["output", formTags],
  ["button", formTags],
  ["datalist", formTags],
  ["textarea", formTags],
  ["option", /* @__PURE__ */ new Set(["option"])],
  ["optgroup", /* @__PURE__ */ new Set(["optgroup", "option"])],
  ["dd", ddtTags],
  ["dt", ddtTags],
  ["address", pTag],
  ["article", pTag],
  ["aside", pTag],
  ["blockquote", pTag],
  ["details", pTag],
  ["div", pTag],
  ["dl", pTag],
  ["fieldset", pTag],
  ["figcaption", pTag],
  ["figure", pTag],
  ["footer", pTag],
  ["form", pTag],
  ["header", pTag],
  ["hr", pTag],
  ["main", pTag],
  ["nav", pTag],
  ["ol", pTag],
  ["pre", pTag],
  ["section", pTag],
  ["table", pTag],
  ["ul", pTag],
  ["rt", rtpTags],
  ["rp", rtpTags],
  ["tbody", tableSectionTags],
  ["tfoot", tableSectionTags]
]);
var DOCUMENT_TYPE = "doctype";
var voidElements = /* @__PURE__ */ new Set([
  "area",
  "base",
  "basefont",
  "br",
  "col",
  "command",
  "embed",
  "frame",
  "hr",
  "img",
  "input",
  "isindex",
  "keygen",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr"
]);
var foreignContextElements = /* @__PURE__ */ new Set(["math", "svg"]);
var htmlIntegrationElements = /* @__PURE__ */ new Set([
  "mi",
  "mo",
  "mn",
  "ms",
  "mtext",
  "annotation-xml",
  "foreignObject",
  "desc",
  "title"
]);
var svgTagNameAdjustments = /* @__PURE__ */ new Map([
  ["altglyph", "altGlyph"],
  ["altglyphdef", "altGlyphDef"],
  ["altglyphitem", "altGlyphItem"],
  ["animatecolor", "animateColor"],
  ["animatemotion", "animateMotion"],
  ["animatetransform", "animateTransform"],
  ["clippath", "clipPath"],
  ["feblend", "feBlend"],
  ["fecolormatrix", "feColorMatrix"],
  ["fecomponenttransfer", "feComponentTransfer"],
  ["fecomposite", "feComposite"],
  ["feconvolvematrix", "feConvolveMatrix"],
  ["fediffuselighting", "feDiffuseLighting"],
  ["fedisplacementmap", "feDisplacementMap"],
  ["fedistantlight", "feDistantLight"],
  ["fedropshadow", "feDropShadow"],
  ["feflood", "feFlood"],
  ["fefunca", "feFuncA"],
  ["fefuncb", "feFuncB"],
  ["fefuncg", "feFuncG"],
  ["fefuncr", "feFuncR"],
  ["fegaussianblur", "feGaussianBlur"],
  ["feimage", "feImage"],
  ["femerge", "feMerge"],
  ["femergenode", "feMergeNode"],
  ["femorphology", "feMorphology"],
  ["feoffset", "feOffset"],
  ["fepointlight", "fePointLight"],
  ["fespecularlighting", "feSpecularLighting"],
  ["fespotlight", "feSpotLight"],
  ["fetile", "feTile"],
  ["feturbulence", "feTurbulence"],
  ["foreignobject", "foreignObject"],
  ["glyphref", "glyphRef"],
  ["lineargradient", "linearGradient"],
  ["radialgradient", "radialGradient"],
  ["textpath", "textPath"]
]);
var ForeignContext;
(function(ForeignContext2) {
  ForeignContext2[ForeignContext2["None"] = 0] = "None";
  ForeignContext2[ForeignContext2["Svg"] = 1] = "Svg";
  ForeignContext2[ForeignContext2["MathML"] = 2] = "MathML";
})(ForeignContext || (ForeignContext = {}));
var reNameEnd = /\s|\//;
var Parser = class {
  options;
  /** The start index of the last event. */
  startIndex = 0;
  /** The end index of the last event. */
  endIndex = 0;
  /**
   * Store the start index of the current open tag,
   * so we can update the start index for attributes.
   */
  openTagStart = 0;
  tagname = "";
  attribname = "";
  attribvalue = "";
  attribs = null;
  stack = [];
  foreignContext;
  cbs;
  lowerCaseTagNames;
  lowerCaseAttributeNames;
  recognizeSelfClosing;
  /** We are parsing HTML. Inverse of the `xmlMode` option. */
  htmlMode;
  tokenizer;
  buffers = [];
  bufferOffset = 0;
  /** The index of the last written buffer. Used when resuming after a `pause()`. */
  writeIndex = 0;
  /** Indicates whether the parser has finished running / `.end` has been called. */
  ended = false;
  constructor(cbs, options = {}) {
    this.options = options;
    this.cbs = cbs ?? {};
    this.htmlMode = !this.options.xmlMode;
    this.lowerCaseTagNames = options.lowerCaseTags ?? this.htmlMode;
    this.lowerCaseAttributeNames = options.lowerCaseAttributeNames ?? this.htmlMode;
    this.recognizeSelfClosing = options.recognizeSelfClosing ?? !this.htmlMode;
    this.tokenizer = new (options.Tokenizer ?? Tokenizer)(this.options, this);
    this.foreignContext = [ForeignContext.None];
    this.cbs.onparserinit?.(this);
  }
  // Tokenizer event handlers
  /**
   * @param start Start index for the current parser event.
   * @param endIndex End index for the current parser event.
   * @internal
   */
  ontext(start, endIndex) {
    const data = this.getSlice(start, endIndex);
    this.endIndex = endIndex - 1;
    this.cbs.ontext?.(data);
    this.startIndex = endIndex;
  }
  /**
   * @param cp Current Unicode code point.
   * @param endIndex End index for the current parser event.
   * @internal
   */
  ontextentity(cp, endIndex) {
    this.endIndex = endIndex - 1;
    this.cbs.ontext?.(fromCodePoint(cp));
    this.startIndex = endIndex;
  }
  /** @internal */
  isInForeignContext() {
    return this.foreignContext[0] !== ForeignContext.None;
  }
  /**
   * Checks if the current tag is a void element. Override this if you want
   * to specify your own additional void elements.
   * @param name Name of the pseudo selector.
   */
  isVoidElement(name) {
    return this.htmlMode && voidElements.has(name);
  }
  /**
   * Read a tag name from the buffer.
   *
   * When `lowerCaseTagNames` is enabled (the default in HTML mode), the name
   * is lowercased and may be adjusted for SVG casing or the `image` → `img`
   * alias.
   * @param start Start index of the tag name in the buffer.
   * @param endIndex End index of the tag name in the buffer.
   */
  readTagName(start, endIndex) {
    const name = this.lowerCaseTagNames ? this.getSlice(start, endIndex).toLowerCase() : this.getSlice(start, endIndex);
    if (!(this.lowerCaseTagNames && this.htmlMode)) {
      return name;
    }
    if (this.foreignContext[0] === ForeignContext.Svg) {
      return svgTagNameAdjustments.get(name) ?? name;
    }
    if (this.foreignContext.length > 1) {
      const adjusted = svgTagNameAdjustments.get(name);
      if (adjusted !== void 0 && this.stack.includes(adjusted)) {
        return adjusted;
      }
    }
    if (!this.isInForeignContext()) {
      return name === "image" ? "img" : name;
    }
    return name;
  }
  /**
   * @param start Start index for the current parser event.
   * @param endIndex End index for the current parser event.
   * @internal
   */
  onopentagname(start, endIndex) {
    this.endIndex = endIndex;
    this.emitOpenTag(this.readTagName(start, endIndex));
  }
  emitOpenTag(name) {
    this.openTagStart = this.startIndex;
    this.tagname = name;
    if (this.htmlMode && name === "form" && this.stack.includes("form")) {
      this.tagname = "";
      return;
    }
    const impliesClose = this.htmlMode && openImpliesClose.get(name);
    if (impliesClose) {
      while (this.stack.length > 0 && impliesClose.has(this.stack[0])) {
        this.popElement(true);
      }
    }
    if (!this.isVoidElement(name)) {
      this.stack.unshift(name);
      if (this.htmlMode) {
        if (name === "svg") {
          this.foreignContext.unshift(ForeignContext.Svg);
        } else if (name === "math") {
          this.foreignContext.unshift(ForeignContext.MathML);
        } else if (htmlIntegrationElements.has(name)) {
          this.foreignContext.unshift(ForeignContext.None);
        }
      }
    }
    this.cbs.onopentagname?.(name);
    if (this.cbs.onopentag)
      this.attribs = {};
  }
  endOpenTag(isImplied) {
    this.startIndex = this.openTagStart;
    if (this.attribs) {
      this.cbs.onopentag?.(this.tagname, this.attribs, isImplied);
      this.attribs = null;
    }
    if (this.cbs.onclosetag && this.isVoidElement(this.tagname)) {
      this.cbs.onclosetag(this.tagname, true);
    }
    this.tagname = "";
  }
  /**
   * @param endIndex End index for the current parser event.
   * @internal
   */
  onopentagend(endIndex) {
    this.endIndex = endIndex;
    this.endOpenTag(false);
    this.startIndex = endIndex + 1;
  }
  /**
   * @param start Start index for the current parser event.
   * @param endIndex End index for the current parser event.
   * @internal
   */
  onclosetag(start, endIndex) {
    this.endIndex = endIndex;
    const name = this.readTagName(start, endIndex);
    if (!this.isVoidElement(name)) {
      const pos = this.stack.indexOf(name);
      if (pos !== -1) {
        for (let index = 0; index < pos; index++) {
          this.popElement(true);
        }
        this.popElement(false);
      } else if (this.htmlMode && name === "p") {
        this.emitOpenTag("p");
        this.closeCurrentTag(true);
      }
    } else if (this.htmlMode && name === "br") {
      this.cbs.onopentagname?.("br");
      this.cbs.onopentag?.("br", {}, true);
      this.cbs.onclosetag?.("br", false);
    }
    this.startIndex = endIndex + 1;
  }
  /**
   * @param endIndex End index for the current parser event.
   * @internal
   */
  onselfclosingtag(endIndex) {
    this.endIndex = endIndex;
    if (this.recognizeSelfClosing || this.isInForeignContext()) {
      this.closeCurrentTag(false);
      this.startIndex = endIndex + 1;
    } else {
      this.onopentagend(endIndex);
    }
  }
  /**
   * Pop the top element off the stack, emit a close event, and maintain
   * the foreign context stack.
   * @param implied Whether this close is implied (not from an explicit end tag).
   */
  popElement(implied) {
    const element = this.stack.shift();
    if (this.htmlMode && (foreignContextElements.has(element) || htmlIntegrationElements.has(element))) {
      this.foreignContext.shift();
    }
    this.cbs.onclosetag?.(element, implied);
  }
  closeCurrentTag(isOpenImplied) {
    const name = this.tagname;
    this.endOpenTag(isOpenImplied);
    if (this.stack[0] === name) {
      this.popElement(!isOpenImplied);
    }
  }
  /**
   * @param start Start index for the current parser event.
   * @param endIndex End index for the current parser event.
   * @internal
   */
  onattribname(start, endIndex) {
    this.startIndex = start;
    const name = this.getSlice(start, endIndex);
    this.attribname = this.lowerCaseAttributeNames ? name.toLowerCase() : name;
  }
  /**
   * @param start Start index for the current parser event.
   * @param endIndex End index for the current parser event.
   * @internal
   */
  onattribdata(start, endIndex) {
    this.attribvalue += this.getSlice(start, endIndex);
  }
  /**
   * @param cp Current Unicode code point.
   * @internal
   */
  onattribentity(cp) {
    this.attribvalue += fromCodePoint(cp);
  }
  /**
   * @param quote Quote type used for the current attribute.
   * @param endIndex End index for the current parser event.
   * @internal
   */
  onattribend(quote2, endIndex) {
    this.endIndex = endIndex;
    this.cbs.onattribute?.(this.attribname, this.attribvalue, quote2 === QuoteType.Double ? '"' : quote2 === QuoteType.Single ? "'" : quote2 === QuoteType.NoValue ? void 0 : null);
    if (this.attribs && !Object.hasOwn(this.attribs, this.attribname)) {
      this.attribs[this.attribname] = this.attribvalue;
    }
    this.attribvalue = "";
  }
  getInstructionName(value) {
    const index = value.search(reNameEnd);
    let name = index < 0 ? value : value.substr(0, index);
    if (this.lowerCaseTagNames) {
      name = name.toLowerCase();
    }
    return name;
  }
  /**
   * @param start Start index for the current parser event.
   * @param endIndex End index for the current parser event.
   * @internal
   */
  ondeclaration(start, endIndex) {
    this.endIndex = endIndex;
    const value = this.getSlice(start, endIndex);
    if (this.cbs.onprocessinginstruction) {
      const name = this.htmlMode ? this.lowerCaseTagNames ? DOCUMENT_TYPE : value.slice(0, DOCUMENT_TYPE.length) : this.getInstructionName(value);
      this.cbs.onprocessinginstruction(`!${name}`, `!${value}`);
    }
    this.startIndex = endIndex + 1;
  }
  /**
   * @param start Start index for the current parser event.
   * @param endIndex End index for the current parser event.
   * @internal
   */
  onprocessinginstruction(start, endIndex) {
    this.endIndex = endIndex;
    const value = this.getSlice(start, endIndex);
    if (this.cbs.onprocessinginstruction) {
      const name = this.getInstructionName(value);
      this.cbs.onprocessinginstruction(`?${name}`, `?${value}`);
    }
    this.startIndex = endIndex + 1;
  }
  /**
   * @param start Start index for the current parser event.
   * @param endIndex End index for the current parser event.
   * @param offset Offset applied when computing parser indices.
   * @internal
   */
  oncomment(start, endIndex, offset) {
    this.endIndex = endIndex;
    this.cbs.oncomment?.(this.getSlice(start, endIndex - offset));
    this.cbs.oncommentend?.();
    this.startIndex = endIndex + 1;
  }
  /**
   * @param start Start index for the current parser event.
   * @param endIndex End index for the current parser event.
   * @param offset Offset applied when computing parser indices.
   * @internal
   */
  oncdata(start, endIndex, offset) {
    this.endIndex = endIndex;
    const value = this.getSlice(start, endIndex - offset);
    if (!this.htmlMode || this.options.recognizeCDATA) {
      this.cbs.oncdatastart?.();
      this.cbs.ontext?.(value);
      this.cbs.oncdataend?.();
    } else if (this.isInForeignContext()) {
      this.cbs.ontext?.(value);
    } else {
      this.cbs.oncomment?.(`[CDATA[${value}]]`);
      this.cbs.oncommentend?.();
    }
    this.startIndex = endIndex + 1;
  }
  /** @internal */
  onend() {
    if (this.cbs.onclosetag) {
      this.endIndex = this.startIndex;
      for (let index = 0; index < this.stack.length; index++) {
        this.cbs.onclosetag(this.stack[index], true);
      }
    }
    this.cbs.onend?.();
  }
  /**
   * Resets the parser to a blank state, ready to parse a new HTML document
   */
  reset() {
    this.cbs.onreset?.();
    this.tokenizer.reset();
    this.tagname = "";
    this.attribname = "";
    this.attribvalue = "";
    this.attribs = null;
    this.stack.length = 0;
    this.startIndex = 0;
    this.endIndex = 0;
    this.cbs.onparserinit?.(this);
    this.buffers.length = 0;
    this.foreignContext.length = 0;
    this.foreignContext.unshift(ForeignContext.None);
    this.bufferOffset = 0;
    this.writeIndex = 0;
    this.ended = false;
  }
  /**
   * Resets the parser, then parses a complete document and
   * pushes it to the handler.
   * @param data Document to parse.
   */
  parseComplete(data) {
    this.reset();
    this.end(data);
  }
  getSlice(start, end) {
    if (start === end) {
      return "";
    }
    while (start - this.bufferOffset >= this.buffers[0].length) {
      this.shiftBuffer();
    }
    let slice = this.buffers[0].slice(start - this.bufferOffset, end - this.bufferOffset);
    while (end - this.bufferOffset > this.buffers[0].length) {
      this.shiftBuffer();
      slice += this.buffers[0].slice(0, end - this.bufferOffset);
    }
    return slice;
  }
  shiftBuffer() {
    this.bufferOffset += this.buffers[0].length;
    this.writeIndex--;
    this.buffers.shift();
  }
  /**
   * Parses a chunk of data and calls the corresponding callbacks.
   * @param chunk Chunk to parse.
   */
  write(chunk) {
    if (this.ended) {
      this.cbs.onerror?.(new Error(".write() after done!"));
      return;
    }
    this.buffers.push(chunk);
    if (this.tokenizer.running) {
      this.tokenizer.write(chunk);
      this.writeIndex++;
    }
  }
  /**
   * Parses the end of the buffer and clears the stack, calls onend.
   * @param chunk Optional final chunk to parse.
   */
  end(chunk) {
    if (this.ended) {
      this.cbs.onerror?.(new Error(".end() after done!"));
      return;
    }
    if (chunk)
      this.write(chunk);
    this.ended = true;
    this.tokenizer.end();
  }
  /**
   * Pauses parsing. The parser won't emit events until `resume` is called.
   */
  pause() {
    this.tokenizer.pause();
  }
  /**
   * Resumes parsing after `pause` was called.
   */
  resume() {
    this.tokenizer.resume();
    while (this.tokenizer.running && this.writeIndex < this.buffers.length) {
      this.tokenizer.write(this.buffers[this.writeIndex++]);
    }
    if (this.ended)
      this.tokenizer.end();
  }
};

// ../importers/src/markup.ts
function parseMarkup(source, options) {
  const root = { name: "#root", attrs: {}, children: [] };
  const stack = [root];
  const parser = new Parser(
    {
      onopentag(name, attrs) {
        const element = { name, attrs, children: [] };
        stack.at(-1)?.children.push(element);
        stack.push(element);
      },
      ontext(text2) {
        const parent = stack.at(-1);
        if (!parent) return;
        const last = parent.children.at(-1);
        if (typeof last === "string") parent.children[parent.children.length - 1] = last + text2;
        else parent.children.push(text2);
      },
      onclosetag() {
        if (stack.length > 1) stack.pop();
      }
    },
    { xmlMode: options.xml, recognizeCDATA: true, decodeEntities: true }
  );
  parser.write(source);
  parser.end();
  return root;
}
function textOf(node) {
  if (node === void 0) return "";
  return typeof node === "string" ? node : node.children.map(textOf).join("");
}
var childrenNamed = (element, name) => element.children.filter(
  (child) => typeof child !== "string" && child.name === name
);

// ../importers/src/richText.ts
var INLINE = { text: true, hardBreak: true };
function textNodes(text2, marks = []) {
  const nodes = [];
  text2.split("\n").forEach((line, index) => {
    if (index > 0) nodes.push({ type: "hardBreak" });
    if (line)
      nodes.push({ type: "text", text: line, ...marks.length ? { marks: [...marks] } : {} });
  });
  return nodes;
}
function linkMark(href) {
  return typeof href === "string" && isSafeLinkHref(href.trim()) ? { type: "link", attrs: { href: href.trim() } } : void 0;
}
var embed = (entryId) => ({ type: "embed", attrs: { entryId } });
function trimInline(nodes) {
  const result = [];
  for (const node of nodes) {
    if (node.type === "text" && !node.text) continue;
    if (node.type === "hardBreak" && result.length === 0) continue;
    const previous = result.at(-1);
    if (node.type === "text" && previous?.type === "text" && JSON.stringify(previous.marks ?? []) === JSON.stringify(node.marks ?? [])) {
      result[result.length - 1] = { ...previous, text: `${previous.text}${node.text}` };
    } else result.push({ ...node });
  }
  while (result.at(-1)?.type === "hardBreak") result.pop();
  const first2 = result[0];
  if (first2?.type === "text") {
    first2.text = first2.text?.trimStart();
    if (!first2.text) return trimInline(result.slice(1));
  }
  const last = result.at(-1);
  if (last?.type === "text") {
    last.text = last.text?.trimEnd();
    if (!last.text) return trimInline(result.slice(0, -1));
  }
  return result;
}
function inlineOf(nodes) {
  const result = [];
  for (const node of nodes) {
    if (INLINE[node.type]) result.push(node);
    else if (node.type !== "embed") {
      if (result.length > 0) result.push({ type: "hardBreak" });
      result.push(...inlineOf(node.content ?? []));
    }
  }
  return result;
}
var hasBlocks = (nodes) => (nodes ?? []).some((node) => !INLINE[node.type]);
function blocks(nodes) {
  const result = [];
  let inline = [];
  const flush = () => {
    const content = trimInline(inline);
    inline = [];
    if (content.length > 0) result.push({ type: "paragraph", content });
  };
  for (const node of nodes) {
    if (INLINE[node.type]) {
      inline.push(node);
      continue;
    }
    flush();
    result.push(...block(node));
  }
  flush();
  return result;
}
var someBlocks = (nodes) => {
  const result = blocks(nodes);
  return result.length > 0 ? result : [{ type: "paragraph" }];
};
var positiveInt = (value) => Number.isInteger(Number(value)) && Number(value) >= 1 ? Number(value) : void 0;
function listItems(children) {
  const items = [];
  for (const child of children) {
    if (child.type === "text" && !child.text?.trim()) continue;
    if (child.type === "bulletList" || child.type === "orderedList") {
      const previous = items.at(-1);
      if (previous) previous.content = [...previous.content ?? [], ...block(child)];
      else items.push({ type: "listItem", content: [{ type: "paragraph" }, ...block(child)] });
      continue;
    }
    const content = blocks(child.type === "listItem" ? child.content ?? [] : [child]);
    if (content[0]?.type !== "paragraph") content.unshift({ type: "paragraph" });
    items.push({ type: "listItem", content });
  }
  return items;
}
function block(node) {
  const children = node.content ?? [];
  switch (node.type) {
    case "paragraph": {
      if (hasBlocks(children)) return blocks(children);
      const content = trimInline(children);
      return content.length > 0 ? [{ type: "paragraph", content }] : [];
    }
    case "heading": {
      const content = trimInline(inlineOf(children));
      const level = Math.min(6, Math.max(1, Math.round(Number(node.attrs?.level) || 1)));
      return content.length > 0 ? [{ type: "heading", attrs: { level }, content }] : [];
    }
    case "codeBlock": {
      const text2 = plainText(children);
      if (!text2) return [];
      const language = node.attrs?.language;
      return [
        {
          type: "codeBlock",
          ...typeof language === "string" && language ? { attrs: { language } } : {},
          content: [{ type: "text", text: text2 }]
        }
      ];
    }
    case "blockquote": {
      const content = blocks(children);
      return content.length > 0 ? [{ type: "blockquote", content }] : [];
    }
    case "bulletList":
    case "orderedList": {
      const content = listItems(children);
      if (content.length === 0) return [];
      const start = Number(node.attrs?.start);
      return [
        {
          type: node.type,
          ...node.type === "orderedList" && Number.isInteger(start) && start >= 0 && start !== 1 ? { attrs: { start } } : {},
          content
        }
      ];
    }
    case "listItem":
      return block({ type: "bulletList", content: [node] });
    case "horizontalRule":
      return [{ type: "horizontalRule" }];
    case "embed":
      return typeof node.attrs?.entryId === "string" && node.attrs.entryId ? [embed(node.attrs.entryId)] : [];
    case "table": {
      const rows = children.flatMap((row) => {
        if (row.type !== "tableRow") return [];
        const cells = (row.content ?? []).filter((cell) => cell.type === "tableCell" || cell.type === "tableHeader").map((cell) => {
          const colspan = positiveInt(cell.attrs?.colspan);
          const rowspan = positiveInt(cell.attrs?.rowspan);
          const attrs = {
            ...colspan && colspan > 1 ? { colspan } : {},
            ...rowspan && rowspan > 1 ? { rowspan } : {}
          };
          return {
            type: cell.type,
            ...Object.keys(attrs).length > 0 ? { attrs } : {},
            content: someBlocks(cell.content ?? [])
          };
        });
        return cells.length > 0 ? [{ type: "tableRow", content: cells }] : [];
      });
      return rows.length > 0 ? [{ type: "table", content: rows }] : [];
    }
    default:
      return blocks(children);
  }
}
function plainText(nodes) {
  return nodes.map(
    (node) => node.type === "text" ? node.text ?? "" : node.type === "hardBreak" ? "\n" : plainText(node.content ?? [])
  ).join("");
}
function toDocument(nodes) {
  const content = blocks(nodes);
  return content.length > 0 ? { type: "doc", content } : void 0;
}
var HTML_MARKS = {
  strong: { type: "bold" },
  b: { type: "bold" },
  em: { type: "italic" },
  i: { type: "italic" },
  u: { type: "underline" },
  s: { type: "strike" },
  del: { type: "strike" },
  strike: { type: "strike" },
  code: { type: "code" }
};
var HTML_SKIP = {
  script: true,
  style: true,
  iframe: true,
  object: true,
  noscript: true,
  template: true,
  head: true
};
function fromHtml(node, marks, warnings) {
  if (typeof node === "string") return textNodes(node.replace(/\s+/g, " "), marks);
  const children = (nextMarks = marks) => node.children.flatMap((child) => fromHtml(child, nextMarks, warnings));
  const name = node.name;
  const heading = /^h([1-6])$/.exec(name);
  if (heading)
    return [{ type: "heading", attrs: { level: Number(heading[1]) }, content: children() }];
  if (HTML_SKIP[name]) return [];
  const mark = HTML_MARKS[name];
  if (mark) return children([...marks, mark]);
  switch (name) {
    case "p":
    case "figcaption":
      return [{ type: "paragraph", content: children() }];
    case "br":
      return [{ type: "hardBreak" }];
    case "hr":
      return [{ type: "horizontalRule" }];
    case "a": {
      const link = linkMark(node.attrs.href);
      return children(link ? [...marks, link] : marks);
    }
    case "ul":
      return [{ type: "bulletList", content: children() }];
    case "ol":
      return [
        {
          type: "orderedList",
          ...node.attrs.start ? { attrs: { start: Number(node.attrs.start) } } : {},
          content: children()
        }
      ];
    case "li":
      return [{ type: "listItem", content: children() }];
    case "blockquote":
      return [{ type: "blockquote", content: children() }];
    case "pre": {
      const code = node.children.find(
        (child) => typeof child !== "string" && child.name === "code"
      );
      const language = /language-([\w-]+)/.exec(code?.attrs.class ?? node.attrs.class ?? "")?.[1];
      const text2 = textOf(node).replace(/\n$/, "");
      return text2 ? [
        {
          type: "codeBlock",
          ...language ? { attrs: { language } } : {},
          content: [{ type: "text", text: text2 }]
        }
      ] : [];
    }
    case "table":
      return [{ type: "table", content: children() }];
    case "thead":
    case "tbody":
    case "tfoot":
      return children();
    case "tr":
      return [{ type: "tableRow", content: children() }];
    case "td":
    case "th":
      return [
        {
          type: name === "th" ? "tableHeader" : "tableCell",
          attrs: { colspan: node.attrs.colspan, rowspan: node.attrs.rowspan },
          content: children()
        }
      ];
    case "img":
    case "video":
    case "audio":
    case "picture":
      warnings?.add(
        `Dropped ${name === "img" || name === "picture" ? "an image" : `a ${name}`} in rich text`
      );
      return [];
    case "div":
    case "section":
    case "article":
    case "figure":
    case "header":
    case "footer":
    case "main":
    case "aside":
    case "nav":
      return blocks(children());
    default:
      return children();
  }
}
function htmlToRichText(html, warnings) {
  return toDocument(
    parseMarkup(html, { xml: false }).children.flatMap((node) => fromHtml(node, [], warnings))
  );
}
var PORTABLE_MARKS = {
  strong: { type: "bold" },
  em: { type: "italic" },
  underline: { type: "underline" },
  "strike-through": { type: "strike" },
  code: { type: "code" }
};
function portableTextToRichText(value, warnings) {
  const output = [];
  let lists = [];
  for (const item of arrayOf(value)) {
    if (!isRecord(item)) continue;
    if (item._type !== "block") {
      lists = [];
      const ref = isRecord(item.reference) ? item.reference._ref : item._ref;
      if (typeof ref === "string") output.push(embed(ref));
      else warnings?.add(`Dropped a "${String(item._type)}" object in rich text`);
      continue;
    }
    const markDefs = new Map(
      arrayOf(item.markDefs).flatMap(
        (def) => isRecord(def) && typeof def._key === "string" ? [[def._key, def]] : []
      )
    );
    const inline = arrayOf(item.children).flatMap((span) => {
      if (!isRecord(span) || typeof span.text !== "string") return [];
      const marks = arrayOf(span.marks).flatMap((name) => {
        if (typeof name !== "string") return [];
        const known = PORTABLE_MARKS[name];
        if (known) return [known];
        const def = markDefs.get(name);
        const link = def?._type === "link" ? linkMark(def.href) : void 0;
        return link ? [link] : [];
      });
      return textNodes(span.text, marks);
    });
    const style = stringOf(item.style) ?? "normal";
    const heading = /^h([1-6])$/.exec(style);
    const node = heading ? { type: "heading", attrs: { level: Number(heading[1]) }, content: inline } : style === "blockquote" ? { type: "blockquote", content: [{ type: "paragraph", content: inline }] } : { type: "paragraph", content: inline };
    const listItem = stringOf(item.listItem);
    if (!listItem) {
      lists = [];
      output.push(node);
      continue;
    }
    const level = typeof item.level === "number" ? item.level : 1;
    const type = listItem === "number" ? "orderedList" : "bulletList";
    while (lists.length > 0 && (lists.at(-1)?.level ?? 0) > level) lists.pop();
    const top = lists.at(-1);
    if (top && top.level === level && top.node.type !== type) lists.pop();
    let list = lists.at(-1);
    if (!list || list.level < level) {
      const created = { level, node: { type, content: [] } };
      const parentItem = list?.node.content?.at(-1);
      if (parentItem) parentItem.content = [...parentItem.content ?? [], created.node];
      else output.push(created.node);
      lists.push(created);
      list = created;
    }
    list.node.content?.push({ type: "listItem", content: [node] });
  }
  return toDocument(output);
}
var CONTENTFUL_MARKS = {
  bold: { type: "bold" },
  italic: { type: "italic" },
  underline: { type: "underline" },
  code: { type: "code" },
  strikethrough: { type: "strike" }
};
var CONTENTFUL_BLOCKS = {
  paragraph: "paragraph",
  "unordered-list": "bulletList",
  "ordered-list": "orderedList",
  "list-item": "listItem",
  blockquote: "blockquote",
  table: "table",
  "table-row": "tableRow",
  "table-cell": "tableCell",
  "table-header-cell": "tableHeader"
};
function fromContentful(node, marks, warnings) {
  if (!isRecord(node)) return [];
  const type = stringOf(node.nodeType) ?? "";
  const children = (nextMarks = marks) => arrayOf(node.content).flatMap((child) => fromContentful(child, nextMarks, warnings));
  if (type === "text") {
    const own = arrayOf(node.marks).flatMap((mark) => {
      const known = isRecord(mark) ? CONTENTFUL_MARKS[String(mark.type)] : void 0;
      return known ? [known] : [];
    });
    return textNodes(stringOf(node.value) ?? "", [...marks, ...own]);
  }
  const heading = /^heading-([1-6])$/.exec(type);
  if (heading)
    return [{ type: "heading", attrs: { level: Number(heading[1]) }, content: children() }];
  const mapped = CONTENTFUL_BLOCKS[type];
  if (mapped) return [{ type: mapped, content: children() }];
  const data = isRecord(node.data) ? node.data : {};
  const target = isRecord(data.target) && isRecord(data.target.sys) ? data.target.sys : {};
  switch (type) {
    case "document":
      return children();
    case "hr":
      return [{ type: "horizontalRule" }];
    case "hyperlink": {
      const link = linkMark(data.uri);
      return children(link ? [...marks, link] : marks);
    }
    case "embedded-entry-block":
      return typeof target.id === "string" ? [embed(target.id)] : [];
    case "embedded-asset-block":
      warnings?.add("Dropped an embedded asset in rich text");
      return [];
    case "embedded-entry-inline":
      warnings?.add("Dropped an inline entry in rich text");
      return [];
    default:
      return children();
  }
}
function contentfulToRichText(value, warnings) {
  return toDocument(fromContentful(value, [], warnings));
}
var SLATE_BLOCKS = {
  paragraph: "paragraph",
  "block-quote": "blockquote",
  "bulleted-list": "bulletList",
  "numbered-list": "orderedList",
  "list-item": "listItem",
  "list-item-child": "paragraph",
  "code-block": "codeBlock",
  table: "table",
  table_head: "table",
  table_body: "table",
  table_row: "tableRow",
  table_header_cell: "tableHeader",
  table_cell: "tableCell"
};
var SLATE_HEADINGS = {
  "heading-one": 1,
  "heading-two": 2,
  "heading-three": 3,
  "heading-four": 4,
  "heading-five": 5,
  "heading-six": 6
};
var LEAF_MARKS = [
  ["bold", { type: "bold" }],
  ["italic", { type: "italic" }],
  ["underline", { type: "underline" }],
  ["strikethrough", { type: "strike" }],
  ["code", { type: "code" }]
];
function fromSlate(node, marks, warnings) {
  if (!isRecord(node)) return [];
  if (typeof node.text === "string") {
    const own = LEAF_MARKS.filter(([key]) => node[key] === true).map(([, mark]) => mark);
    return textNodes(node.text, [...marks, ...own]);
  }
  const type = stringOf(node.type) ?? "";
  const children = (nextMarks = marks) => arrayOf(node.children).flatMap((child) => fromSlate(child, nextMarks, warnings));
  const level = SLATE_HEADINGS[type];
  if (level) return [{ type: "heading", attrs: { level }, content: children() }];
  if (type === "table_head" || type === "table_body") return children();
  const mapped = SLATE_BLOCKS[type];
  if (mapped) return [{ type: mapped, content: children() }];
  switch (type) {
    case "link": {
      const link = linkMark(node.href);
      return children(link ? [...marks, link] : marks);
    }
    case "embed":
      return typeof node.nodeId === "string" && node.nodeType !== "Asset" ? [embed(node.nodeId)] : [];
    case "image":
    case "video":
    case "iframe":
      warnings?.add(`Dropped ${type === "image" ? "an image" : `a ${type}`} in rich text`);
      return [];
    default:
      return children();
  }
}
function slateToRichText(value, warnings) {
  const root = isRecord(value) ? value.children : value;
  return toDocument(arrayOf(root).flatMap((node) => fromSlate(node, [], warnings)));
}
function fromStrapi(node, marks, warnings) {
  if (!isRecord(node)) return [];
  const children = (nextMarks = marks) => arrayOf(node.children).flatMap((child) => fromStrapi(child, nextMarks, warnings));
  switch (node.type) {
    case "text": {
      const own = LEAF_MARKS.filter(([key]) => node[key] === true).map(([, mark]) => mark);
      return textNodes(stringOf(node.text) ?? "", [...marks, ...own]);
    }
    case "link": {
      const link = linkMark(node.url);
      return children(link ? [...marks, link] : marks);
    }
    case "paragraph":
      return [{ type: "paragraph", content: children() }];
    case "heading":
      return [{ type: "heading", attrs: { level: node.level }, content: children() }];
    case "quote":
      return [{ type: "blockquote", content: children() }];
    case "code":
      return [{ type: "codeBlock", content: children() }];
    case "list":
      return [
        { type: node.format === "ordered" ? "orderedList" : "bulletList", content: children() }
      ];
    case "list-item":
      return [{ type: "listItem", content: children() }];
    case "image":
      warnings?.add("Dropped an image in rich text");
      return [];
    default:
      return children();
  }
}
function strapiBlocksToRichText(value, warnings) {
  return toDocument(arrayOf(value).flatMap((node) => fromStrapi(node, [], warnings)));
}
var LEXICAL_FORMATS = [
  [1, { type: "bold" }],
  [2, { type: "italic" }],
  [4, { type: "strike" }],
  [8, { type: "underline" }],
  [16, { type: "code" }]
];
function fromLexical(node, marks, warnings) {
  if (!isRecord(node)) return [];
  const children = (nextMarks = marks) => arrayOf(node.children).flatMap((child) => fromLexical(child, nextMarks, warnings));
  switch (node.type) {
    case "text": {
      const format = typeof node.format === "number" ? node.format : 0;
      const own = LEXICAL_FORMATS.filter(([bit]) => (format & bit) !== 0).map(([, mark]) => mark);
      return textNodes(stringOf(node.text) ?? "", [...marks, ...own]);
    }
    case "linebreak":
      return [{ type: "hardBreak" }];
    case "link":
    case "autolink": {
      const fields = isRecord(node.fields) ? node.fields : {};
      const link = linkMark(fields.url ?? node.url);
      return children(link ? [...marks, link] : marks);
    }
    case "paragraph":
      return [{ type: "paragraph", content: children() }];
    case "heading":
      return [
        {
          type: "heading",
          attrs: { level: Number(String(node.tag).slice(1)) },
          content: children()
        }
      ];
    case "quote":
      return [{ type: "blockquote", content: children() }];
    case "code":
      return [{ type: "codeBlock", content: children() }];
    case "list":
      return [
        { type: node.listType === "number" ? "orderedList" : "bulletList", content: children() }
      ];
    case "listitem":
      return [{ type: "listItem", content: children() }];
    case "horizontalrule":
      return [{ type: "horizontalRule" }];
    case "relationship": {
      const value = node.value;
      const id = isRecord(value) ? value.id : value;
      return typeof id === "string" || typeof id === "number" ? [embed(`${String(node.relationTo)}:${id}`)] : [];
    }
    case "upload":
      warnings?.add("Dropped an upload in rich text");
      return [];
    case "block":
    case "inlineBlock":
      warnings?.add("Dropped a block in rich text");
      return [];
    default:
      return children();
  }
}
function lexicalToRichText(value, warnings) {
  const root = isRecord(value) && isRecord(value.root) ? value.root : value;
  return toDocument(fromLexical(root, [], warnings));
}

// ../importers/src/schemaBuilder.ts
var MAX_FILTERABLE = 64;
var SchemaBuilder = class {
  models = [];
  enumerations = [];
  typeNames = /* @__PURE__ */ new Set();
  anyTargets = /* @__PURE__ */ new Set();
  /** A model apiId (PascalCase) for a source name, unique among type names. */
  typeName(name, fallback) {
    let base = API_ID_PATTERN.test(name) && /^[A-Z]/.test(name) ? name : toModelApiId(name);
    if (!base) base = fallback;
    if (!/^[A-Za-z]/.test(base)) base = `${fallback}${base}`;
    base = base.slice(0, 56);
    if (RESERVED_MODEL_API_IDS.includes(base)) base = `${base}${fallback}`;
    let candidate = base;
    for (let index = 2; this.typeNames.has(candidate); index++) candidate = `${base}${index}`;
    this.typeNames.add(candidate);
    return candidate;
  }
  model(name, options = {}) {
    const kind = options.kind ?? "model";
    const apiId = this.typeName(name, kind === "component" ? "Component" : "Model");
    let pluralApiId = pluralize(apiId);
    for (let index = 2; this.typeNames.has(pluralApiId); index++) {
      pluralApiId = `${pluralize(apiId)}${index}`;
    }
    this.typeNames.add(pluralApiId);
    const model = {
      id: newId("mdl"),
      apiId,
      pluralApiId,
      displayName: options.displayName?.trim() || name,
      kind,
      fields: []
    };
    this.models.push(model);
    return model;
  }
  /** A field apiId (camelCase) for a source name, unique in the model and not reserved. */
  fieldApiId(model, name) {
    let base = API_ID_PATTERN.test(name) ? name : toFieldApiId(name);
    if (!base) base = "field";
    if (!/^[A-Za-z]/.test(base)) base = `f${base}`;
    base = base.slice(0, 56);
    if (RESERVED_FIELD_API_IDS.includes(base)) {
      base = `source${base.charAt(0).toUpperCase()}${base.slice(1)}`;
    }
    let candidate = base;
    for (let index = 2; model.fields.some((field) => field.apiId === candidate); index++) {
      candidate = `${base}${index}`;
    }
    return candidate;
  }
  field(model, name, type, options = {}) {
    const list = options.list ?? false;
    const unique = (options.unique ?? false) && !list && UNIQUE_CAPABLE_TYPES[type] === true;
    const filterableCount = model.fields.filter((field2) => field2.filterable).length;
    const filterable = (unique || (options.filterable ?? false)) && INDEXABLE_TYPES[type] === true && filterableCount < MAX_FILTERABLE;
    const config = {};
    if (type === "reference" && options.targets !== "any") {
      config.allowedModelIds = (options.targets ?? []).map((target) => target.id);
    }
    if (type === "component") {
      config.allowedComponentIds = (options.components ?? []).map((component) => component.id);
    }
    if (type === "enum" && options.enumeration) config.enumerationId = options.enumeration.id;
    if (type === "slug" && options.slugSource?.type === "string") {
      config.slugSourceFieldId = options.slugSource.id;
    }
    if (type === "asset" && options.mimeTypes?.length) config.allowedMimeTypes = options.mimeTypes;
    const field = {
      id: newId("fld"),
      apiId: this.fieldApiId(model, name),
      displayName: options.displayName?.trim() || name,
      ...options.description ? { description: options.description } : {},
      type,
      list,
      required: options.required ?? false,
      unique: unique && filterable,
      localized: (options.localized ?? false) && NON_LOCALIZABLE_TYPES[type] !== true,
      visibility: "readWrite",
      filterable,
      searchable: (options.searchable ?? SEARCHABLE_TYPES[type] === true) && !!SEARCHABLE_TYPES[type],
      ...options.validations && Object.keys(options.validations).length > 0 ? { validations: options.validations } : {},
      ...Object.keys(config).length > 0 ? { config } : {}
    };
    if (type === "reference" && options.targets === "any" || type === "richText" && options.embeds) {
      this.anyTargets.add(field);
    }
    model.fields.push(field);
    return field;
  }
  /** An enumeration of `values` (source strings), with apiIds made valid and unique. */
  enumeration(name, values) {
    const apiId = this.typeName(name, "Enum");
    const enumeration = {
      id: newId("enm"),
      apiId,
      displayName: name,
      values: []
    };
    const mapped = /* @__PURE__ */ new Map();
    for (const { value, label } of values) {
      if (mapped.has(value)) continue;
      let base = API_ID_PATTERN.test(value) ? value : slugify(value).replace(/-/g, "_") || "value";
      if (!/^[A-Za-z]/.test(base)) base = `v_${base}`;
      base = base.slice(0, 60);
      let candidate = base;
      for (let index = 2; enumeration.values.some((v4) => v4.apiId === candidate); index++) {
        candidate = `${base}_${index}`;
      }
      enumeration.values.push({ id: newId("val"), apiId: candidate, displayName: label ?? value });
      mapped.set(value, candidate);
    }
    if (enumeration.values.length === 0) {
      enumeration.values.push({ id: newId("val"), apiId: "none", displayName: "None" });
    }
    this.enumerations.push(enumeration);
    return { enumeration, values: mapped };
  }
  /** Sets the model's title field to `field` when it is a single string. */
  title(model, field) {
    if (field?.type === "string" && !field.list) model.titleFieldId = field.id;
  }
  /**
   * The schema. References to "any model" get every model that isn't a component; rich text
   * fields that embed entries the same. Models without a title get their first `title`, `name`
   * or string field as one.
   */
  build() {
    const entryModels = this.models.filter((model) => model.kind !== "component");
    for (const field of this.anyTargets) {
      field.config = { ...field.config, allowedModelIds: entryModels.map((model) => model.id) };
    }
    for (const model of this.models) {
      if (model.titleFieldId || model.kind === "component") continue;
      const strings = model.fields.filter((field) => field.type === "string" && !field.list);
      const title = strings.find((field) => /^(title|name|headline|label)$/i.test(field.apiId)) ?? strings[0];
      if (title) model.titleFieldId = title.id;
    }
    return { models: this.models, enumerations: this.enumerations };
  }
};

// ../importers/src/values.ts
var Warnings = class {
  counts = /* @__PURE__ */ new Map();
  add(message) {
    this.counts.set(message, (this.counts.get(message) ?? 0) + 1);
  }
  list() {
    return [...this.counts].map(
      ([message, count]) => count > 1 ? `${message} (\xD7${count})` : message
    );
  }
};
var DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
var SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
var EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
var HEX_COLOR = /^#([0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
var SHORT_HEX_COLOR = /^#([0-9a-fA-F])([0-9a-fA-F])([0-9a-fA-F])$/;
function toLocation(value) {
  if (!isRecord(value)) return void 0;
  const lat = value.lat ?? value.latitude;
  const lng = value.lng ?? value.lon ?? value.longitude;
  if (typeof lat !== "number" || typeof lng !== "number") return void 0;
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return void 0;
  return { lat, lng };
}
function coerceScalar(type, value) {
  if (value === null || value === void 0) return void 0;
  switch (type) {
    case "string":
    case "text":
    case "markdown":
      if (typeof value === "string") return value;
      if (typeof value === "number" || typeof value === "boolean") return String(value);
      return void 0;
    case "slug": {
      if (typeof value !== "string") return void 0;
      const slug = SLUG_PATTERN.test(value) ? value : slugify(value);
      return slug || void 0;
    }
    case "email":
      return typeof value === "string" && EMAIL_PATTERN.test(value.trim()) ? value.trim() : void 0;
    case "url": {
      if (typeof value !== "string") return void 0;
      const candidate = value.startsWith("//") ? `https:${value}` : value.trim();
      try {
        const { protocol } = new URL(candidate);
        return protocol === "http:" || protocol === "https:" ? candidate : void 0;
      } catch {
        return void 0;
      }
    }
    case "color": {
      if (typeof value !== "string") return void 0;
      if (HEX_COLOR.test(value)) return value;
      const short2 = SHORT_HEX_COLOR.exec(value);
      return short2 ? `#${short2[1]}${short2[1]}${short2[2]}${short2[2]}${short2[3]}${short2[3]}` : void 0;
    }
    case "date": {
      if (typeof value !== "string" && typeof value !== "number") return void 0;
      if (typeof value === "string" && DATE_PATTERN.test(value)) return value;
      const time = typeof value === "number" ? value : Date.parse(value);
      return Number.isFinite(time) ? new Date(time).toISOString().slice(0, 10) : void 0;
    }
    case "datetime": {
      if (typeof value !== "string" && typeof value !== "number") return void 0;
      const time = typeof value === "number" ? value : Date.parse(value);
      return Number.isFinite(time) ? new Date(time).toISOString() : void 0;
    }
    case "int":
    case "float": {
      const number = typeof value === "string" && value.trim() ? Number(value) : value;
      if (typeof number !== "number" || !Number.isFinite(number)) return void 0;
      return type === "int" ? Math.round(number) : number;
    }
    case "boolean":
      if (typeof value === "boolean") return value;
      if (value === "true" || value === 1 || value === "1") return true;
      if (value === "false" || value === 0 || value === "0") return false;
      return void 0;
    case "json":
      return jsonValue(value);
    case "location":
      return toLocation(value);
    default:
      return value;
  }
}
function jsonValue(value) {
  if (Array.isArray(value)) return value.map(jsonValue);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => !key.startsWith("_") && !key.startsWith("$")).map(([key, item]) => [key, jsonValue(item)])
  );
}

// ../importers/src/contentful.ts
var sysOf = (value) => isRecord(value) && isRecord(value.sys) ? value.sys : {};
var linkId = (value) => stringOf(sysOf(value).id);
function validationsOf(source) {
  return Object.assign({}, ...arrayOf(source).filter(isRecord));
}
var PRIMITIVES = {
  Symbol: "string",
  Text: "text",
  RichText: "richText",
  Integer: "int",
  Number: "float",
  Date: "datetime",
  Boolean: "boolean",
  Object: "json",
  Location: "location"
};
var WIDGET_TYPES = {
  slugEditor: "slug",
  markdown: "markdown",
  urlEditor: "url"
};
function mapSchema(data, warnings) {
  const builder = new SchemaBuilder();
  const widgets = /* @__PURE__ */ new Map();
  for (const editor of arrayOf(data.editorInterfaces)) {
    const typeId = stringOf(sysOf(sysOf(editor).contentType).id);
    if (!typeId || !isRecord(editor)) continue;
    for (const control of arrayOf(editor.controls)) {
      if (isRecord(control) && typeof control.widgetId === "string") {
        widgets.set(`${typeId}.${String(control.fieldId)}`, control.widgetId);
      }
    }
  }
  const contentTypes = arrayOf(data.contentTypes).filter(isRecord);
  const types = /* @__PURE__ */ new Map();
  for (const contentType of contentTypes) {
    const id = stringOf(sysOf(contentType).id);
    if (!id) continue;
    const model = builder.model(id, { displayName: stringOf(contentType.name) ?? id });
    const description = stringOf(contentType.description);
    if (description) model.description = description;
    types.set(id, { model, fields: /* @__PURE__ */ new Map() });
  }
  for (const contentType of contentTypes) {
    const typeId = stringOf(sysOf(contentType).id) ?? "";
    const mapped = types.get(typeId);
    if (!mapped) continue;
    for (const source of arrayOf(contentType.fields)) {
      if (!isRecord(source) || source.omitted === true || typeof source.id !== "string") continue;
      const isArray = source.type === "Array";
      const item = isArray && isRecord(source.items) ? source.items : source;
      const itemType = stringOf(item.type) ?? "";
      const validations = validationsOf(item.validations);
      const fieldValidations = validationsOf(source.validations);
      const options = {
        displayName: stringOf(source.name) ?? source.id,
        list: isArray,
        required: source.required === true,
        localized: source.localized === true
      };
      let type = PRIMITIVES[itemType];
      let values;
      if (itemType === "Link") {
        if (item.linkType === "Asset") {
          type = "asset";
          const groups = arrayOf(validations.linkMimetypeGroup).filter(
            (group) => group === "image"
          );
          if (groups.length > 0) options.mimeTypes = ["image/*"];
        } else {
          type = "reference";
          const targets = arrayOf(validations.linkContentType).flatMap((target) => {
            const model = typeof target === "string" ? types.get(target)?.model : void 0;
            return model ? [model] : [];
          });
          options.targets = targets.length > 0 ? targets : "any";
        }
      } else if (itemType === "Symbol" && Array.isArray(validations.in)) {
        type = "enum";
        const built = builder.enumeration(
          `${mapped.model.apiId}${source.id.charAt(0).toUpperCase()}${source.id.slice(1)}`,
          validations.in.map((value) => ({ value: String(value) }))
        );
        options.enumeration = built.enumeration;
        values = built.values;
      } else if (itemType === "Symbol" || itemType === "Text") {
        type = WIDGET_TYPES[widgets.get(`${typeId}.${source.id}`) ?? ""] ?? type;
      }
      if (!type) {
        warnings.add(`Skipped field ${typeId}.${source.id} of unsupported type ${itemType}`);
        continue;
      }
      if (type === "richText") options.embeds = true;
      if (validations.unique === true) options.unique = true;
      const size = isRecord(validations.size) ? validations.size : void 0;
      const range = isRecord(validations.range) ? validations.range : void 0;
      const regexp = isRecord(validations.regexp) ? validations.regexp : void 0;
      const listSize = isArray && isRecord(fieldValidations.size) ? fieldValidations.size : void 0;
      options.validations = {
        ...!isArray && typeof size?.min === "number" ? { minLength: size.min } : {},
        ...!isArray && typeof size?.max === "number" ? { maxLength: size.max } : {},
        ...typeof range?.min === "number" ? { min: range.min } : {},
        ...typeof range?.max === "number" ? { max: range.max } : {},
        ...typeof listSize?.min === "number" ? { minItems: listSize.min } : {},
        ...typeof listSize?.max === "number" ? { maxItems: listSize.max } : {},
        ...typeof regexp?.pattern === "string" && type === "string" ? {
          pattern: {
            regex: regexp.pattern,
            ...typeof regexp.flags === "string" && regexp.flags ? { flags: regexp.flags } : {}
          }
        } : {}
      };
      const field = builder.field(mapped.model, source.id, type, options);
      mapped.fields.set(source.id, {
        field,
        type: itemType,
        ...values ? { values } : {}
      });
    }
    const display = stringOf(contentType.displayField);
    builder.title(mapped.model, display ? mapped.fields.get(display)?.field : void 0);
  }
  return { schema: builder.build(), types };
}
function convertValue(mapped, value, warnings) {
  const { field } = mapped;
  const one = (item) => {
    switch (field.type) {
      case "reference":
      case "asset":
        return linkId(item);
      case "richText":
        return contentfulToRichText(item, warnings);
      case "enum": {
        const apiId = typeof item === "string" ? mapped.values?.get(item) : void 0;
        if (!apiId) warnings.add(`Dropped a value that isn't in the enumeration of ${field.apiId}`);
        return apiId;
      }
      default:
        return coerceScalar(field.type, item);
    }
  };
  if (field.list) {
    const items = arrayOf(value).map(one).filter((item) => item !== void 0);
    return items.length > 0 ? items : void 0;
  }
  return one(value);
}
function importContentful(data, options = {}) {
  if (!isRecord(data)) throw new Error("A Contentful export is a JSON object");
  const warnings = new Warnings();
  const { schema, types } = mapSchema(data, warnings);
  const sourceLocales = arrayOf(data.locales).filter(isRecord);
  const locales = sourceLocales.flatMap(
    (locale) => typeof locale.code === "string" ? [
      {
        code: locale.code,
        displayName: stringOf(locale.name) ?? locale.code,
        fallbacks: typeof locale.fallbackCode === "string" ? [locale.fallbackCode] : []
      }
    ] : []
  );
  const defaultLocale = stringOf(sourceLocales.find((locale) => locale.default === true)?.code) ?? locales[0]?.code ?? "en-US";
  if (locales.length === 0)
    locales.push({ code: defaultLocale, displayName: defaultLocale, fallbacks: [] });
  const entries = [];
  let spaceId;
  for (const source of arrayOf(data.entries)) {
    const sys = sysOf(source);
    spaceId ??= stringOf(sysOf(sys.space).id);
    const id = stringOf(sys.id);
    const typeId = stringOf(sysOf(sys.contentType).id);
    const mapped = typeId ? types.get(typeId) : void 0;
    if (!id || !mapped || !isRecord(source)) {
      warnings.add("Skipped an entry without a known content type");
      continue;
    }
    if (typeof sys.archivedVersion === "number") {
      warnings.add("Skipped an archived entry");
      continue;
    }
    const entry = {
      id,
      model: mapped.model.apiId,
      ...typeof sys.createdAt === "string" ? { createdAt: sys.createdAt } : {},
      ...typeof sys.updatedAt === "string" ? { updatedAt: sys.updatedAt } : {},
      documents: { [DRAFT]: { "*": {} } }
    };
    const fields = isRecord(source.fields) ? source.fields : {};
    for (const [fieldId, byLocale] of Object.entries(fields)) {
      const field = mapped.fields.get(fieldId);
      if (!field || !isRecord(byLocale)) continue;
      const localeValues = field.field.localized ? Object.entries(byLocale) : [[defaultLocale, byLocale[defaultLocale]]];
      for (const [locale, value] of localeValues) {
        const converted = convertValue(field, value, warnings);
        if (converted !== void 0) setValue(entry, DRAFT, field.field, locale, converted);
      }
    }
    if (typeof sys.publishedVersion === "number") copyStage(entry, DRAFT, PUBLISHED);
    entries.push(entry);
  }
  const assets = [];
  for (const source of arrayOf(data.assets)) {
    const id = stringOf(sysOf(source).id);
    const fields = isRecord(source) && isRecord(source.fields) ? source.fields : {};
    const files = isRecord(fields.file) ? fields.file : {};
    const file = files[defaultLocale] ?? Object.values(files)[0];
    if (!id || !isRecord(file) || typeof file.url !== "string") {
      warnings.add("Skipped an asset without a file");
      continue;
    }
    const details = isRecord(file.details) ? file.details : {};
    const image = isRecord(details.image) ? details.image : {};
    const texts = (value) => Object.fromEntries(
      Object.entries(isRecord(value) ? value : {}).filter(
        (pair) => typeof pair[1] === "string" && pair[1] !== ""
      )
    );
    assets.push({
      id,
      fileName: stringOf(file.fileName) ?? id,
      mimeType: stringOf(file.contentType) ?? "application/octet-stream",
      url: file.url.startsWith("//") ? `https:${file.url}` : file.url,
      ...typeof details.size === "number" ? { size: details.size } : {},
      ...typeof image.width === "number" ? { width: image.width } : {},
      ...typeof image.height === "number" ? { height: image.height } : {},
      title: texts(fields.title),
      alt: texts(fields.description)
    });
  }
  const sourceId = options.sourceId ?? spaceId ?? "space";
  return {
    bundle: makeBundle({
      source: { kind: "contentful", id: `contentful:${sourceId}` },
      schema,
      environment: { defaultLocale, locales, stages: DEFAULT_STAGES },
      entries,
      assets
    }),
    warnings: warnings.list()
  };
}

// ../importers/src/localizedDocuments.ts
function derivedItemId(seed) {
  let a = 2166136261;
  let b3 = 2538058380;
  for (let index = 0; index < seed.length; index++) {
    const code = seed.charCodeAt(index);
    a = Math.imul(a ^ code, 16777619);
    b3 = Math.imul(b3 ^ code, 1540483477);
    b3 ^= b3 >>> 13;
  }
  const part = (value) => (value >>> 0).toString(36).padStart(7, "0");
  return `cmp_${`${part(a)}${part(b3)}`.slice(0, 12)}`;
}
function itemIds(snapshot, model, data, seed, path) {
  let result = data;
  for (const field of model.fields) {
    const value = data[field.apiId];
    if (field.type !== "component" || value === null || value === void 0) continue;
    const at2 = `${path}${field.apiId}`;
    const withId = (item, index) => {
      if (!isComponentValue(item)) return item;
      const itemPath = index === void 0 ? at2 : `${at2}[${index}]`;
      const component = snapshot.models.find(
        (candidate) => candidate.kind === "component" && candidate.apiId === item.component
      );
      return {
        ...item,
        id: typeof item.id === "string" ? item.id : derivedItemId(`${seed}/${itemPath}`),
        data: component ? itemIds(snapshot, component, item.data, seed, `${itemPath}.`) : item.data
      };
    };
    result = {
      ...result,
      [field.apiId]: field.list && Array.isArray(value) ? value.map((item, index) => withId(item, index)) : withId(value)
    };
  }
  return result;
}
function withBundleItemIds(snapshot, entry) {
  const model = snapshot.models.find(
    (candidate) => candidate.apiId === entry.model && candidate.kind !== "component"
  );
  if (!model) return entry;
  const documents = {};
  for (const [stage, locales] of Object.entries(entry.documents)) {
    documents[stage] = Object.fromEntries(
      Object.entries(locales).map(([locale, data]) => [
        locale,
        itemIds(snapshot, model, data, entry.id, "")
      ])
    );
  }
  return { ...entry, documents };
}
function bundleLocaleView(snapshot, model, documents, locale, legacyLocale) {
  const neutralData = documents[NEUTRAL_LOCALE] ?? {};
  const localeData = documents[locale] ?? {};
  const { neutral, localized: legacy } = splitLocalized(
    model,
    snapshot,
    toStored(model, snapshot, neutralData)
  );
  const layers = [
    {
      locale,
      data: splitLocalized(model, snapshot, toStored(model, snapshot, localeData)).localized
    }
  ];
  if (locale === legacyLocale) layers.push({ locale: NEUTRAL_LOCALE, data: legacy });
  const view = toApi(model, snapshot, mergeLocalized(model, snapshot, neutral, layers));
  const known = new Set(model.fields.map((field) => field.apiId));
  for (const data of [neutralData, localeData]) {
    for (const [key, value] of Object.entries(data)) if (!known.has(key)) view[key] = value;
  }
  return view;
}
function bundleLocaleDocument(snapshot, model, neutral, localeData) {
  const values = localeDocumentValues(model, snapshot, neutral, localeData);
  const own = splitLocalized(model, snapshot, values).localized;
  for (const field of model.fields) {
    if (isSharedComponentField(field) && !(field.id in own)) delete values[field.id];
  }
  return toApi(model, snapshot, values);
}
function bundleStageDocuments(snapshot, model, views, defaultLocale, seed) {
  const stored = (view) => toStored(model, snapshot, itemIds(snapshot, model, view, seed, ""));
  const base = views[defaultLocale] ?? Object.values(views)[0] ?? {};
  const { neutral } = splitLocalized(model, snapshot, stored(base));
  const documents = {
    [NEUTRAL_LOCALE]: toApi(model, snapshot, neutral)
  };
  for (const [locale, view] of Object.entries(views)) {
    const { localized } = splitLocalized(model, snapshot, stored(view));
    if (Object.keys(localized).length > 0) {
      documents[locale] = bundleLocaleDocument(snapshot, model, neutral, localized);
    }
  }
  return documents;
}

// ../importers/src/hygraph.ts
var INTROSPECTION_QUERY = `query Introspection {
  __schema {
    queryType { name }
    types {
      kind name
      fields { name args { name } type { ...TypeRef } }
      inputFields { name type { ...TypeRef } }
      interfaces { name }
      enumValues { name }
      possibleTypes { name }
    }
  }
}
fragment TypeRef on __Type {
  kind name ofType { kind name ofType { kind name ofType { kind name ofType { kind name } } } }
}`;
var SYSTEM_FIELDS = {
  id: true,
  createdAt: true,
  updatedAt: true,
  publishedAt: true,
  createdBy: true,
  updatedBy: true,
  publishedBy: true,
  stage: true,
  locale: true,
  localizations: true,
  documentInStages: true,
  history: true,
  scheduledIn: true,
  __typename: true
};
var SYSTEM_MODELS = {
  Asset: true,
  User: true,
  ScheduledOperation: true,
  ScheduledRelease: true
};
var SCALARS = {
  String: "string",
  ID: "string",
  Int: "int",
  Long: "int",
  Float: "float",
  Boolean: "boolean",
  Date: "date",
  DateTime: "datetime",
  Json: "json",
  RichText: "richText",
  Color: "color",
  Location: "location"
};
var SELECTIONS = {
  RichText: "{ raw }",
  Color: "{ hex }",
  Location: "{ latitude longitude }",
  Asset: "{ id }"
};
function parseTypeRef(value) {
  const record = isRecord(value) ? value : {};
  return {
    kind: stringOf(record.kind) ?? "SCALAR",
    name: stringOf(record.name) ?? null,
    ofType: isRecord(record.ofType) ? parseTypeRef(record.ofType) : null
  };
}
function unwrap(ref) {
  const required = ref.kind === "NON_NULL";
  let current = ref;
  let list = false;
  while (current && (current.kind === "NON_NULL" || current.kind === "LIST")) {
    if (current.kind === "LIST") list = true;
    current = current.ofType;
  }
  return {
    name: current?.name ?? "",
    kind: current?.kind ?? "SCALAR",
    list,
    required: required && !list
  };
}
function parseTypes(introspection) {
  const data = isRecord(introspection) && isRecord(introspection.data) ? introspection.data : introspection;
  const schema = isRecord(data) && isRecord(data.__schema) ? data.__schema : void 0;
  if (!schema) throw new Error("Pass the result of the introspection query (`__schema`)");
  const fieldsOf = (value) => arrayOf(value).filter(isRecord).map((field) => ({ name: String(field.name), type: parseTypeRef(field.type) }));
  const names = (value) => arrayOf(value).flatMap(
    (item) => isRecord(item) && typeof item.name === "string" ? [item.name] : []
  );
  return new Map(
    arrayOf(schema.types).filter(isRecord).map((type) => [
      String(type.name),
      {
        kind: String(type.kind),
        name: String(type.name),
        fields: fieldsOf(type.fields),
        inputFields: fieldsOf(type.inputFields),
        interfaces: names(type.interfaces),
        enumValues: names(type.enumValues),
        possibleTypes: names(type.possibleTypes)
      }
    ])
  );
}
function mapSchema2(introspection, warnings) {
  const gql = parseTypes(introspection);
  const builder = new SchemaBuilder();
  const types = /* @__PURE__ */ new Map();
  const isModel = (type) => type?.kind === "OBJECT" && type.interfaces.includes("Node") && !SYSTEM_MODELS[type.name];
  const memberTypes = (name) => {
    const type = gql.get(name);
    if (!type) return [];
    return type.kind === "UNION" ? type.possibleTypes.flatMap((member) => gql.get(member) ?? []) : [type];
  };
  const queue = [...gql.values()].filter(isModel);
  for (const type of queue) types.set(type.name, { model: builder.model(type.name), fields: [] });
  const enumerations = /* @__PURE__ */ new Map();
  for (let index = 0; index < queue.length; index++) {
    const type = queue[index];
    if (!type) continue;
    for (const field of type.fields) {
      const { name, kind } = unwrap(field.type);
      if (SYSTEM_FIELDS[field.name] || kind !== "OBJECT" && kind !== "UNION") continue;
      for (const member of memberTypes(name)) {
        if (isModel(member) || SCALARS[member.name] || SYSTEM_MODELS[member.name] || types.has(member.name))
          continue;
        if (member.name.endsWith("Connection") || !member.fields.some((candidate) => candidate.name === "id"))
          continue;
        types.set(member.name, {
          model: builder.model(member.name, { kind: "component" }),
          fields: []
        });
        queue.push(member);
      }
    }
  }
  for (const type of queue) {
    const mapped = types.get(type.name);
    if (!mapped) continue;
    const localizedInput = gql.get(`${type.name}CreateLocalizationDataInput`);
    const localized = new Set(localizedInput?.inputFields.map((field) => field.name) ?? []);
    for (const source of type.fields) {
      if (SYSTEM_FIELDS[source.name]) continue;
      const { name, kind, list, required } = unwrap(source.type);
      const options = { list, required, localized: localized.has(source.name) };
      let fieldType = SCALARS[name];
      let values;
      if (kind === "ENUM") {
        let built = enumerations.get(name);
        if (!built) {
          built = builder.enumeration(
            name,
            (gql.get(name)?.enumValues ?? []).map((value) => ({ value }))
          );
          enumerations.set(name, built);
        }
        fieldType = "enum";
        options.enumeration = built.enumeration;
        values = built.values;
      } else if (name === "Asset") {
        fieldType = "asset";
      } else if (kind === "OBJECT" || kind === "UNION") {
        const members = memberTypes(name);
        if (members.length > 0 && members.every(isModel)) {
          fieldType = "reference";
          options.targets = members.flatMap((member) => types.get(member.name)?.model ?? []);
        } else if (members.length > 0 && members.every((member) => types.get(member.name)?.model.kind === "component")) {
          fieldType = "component";
          options.components = members.flatMap((member) => types.get(member.name)?.model ?? []);
        }
      }
      if (fieldType === "string" && source.name === "slug") fieldType = "slug";
      if (fieldType === "richText") options.embeds = true;
      if (!fieldType) {
        warnings.add(`Skipped ${type.name}.${source.name} of type ${name}`);
        continue;
      }
      mapped.fields.push({
        field: builder.field(mapped.model, source.name, fieldType, options),
        name: source.name,
        typeName: name,
        ...values ? { values } : {}
      });
    }
  }
  const locales = (gql.get("Locale")?.enumValues ?? ["en"]).map((code) => ({
    code: code.replace(/_/g, "-"),
    displayName: code,
    fallbacks: []
  }));
  return { schema: builder.build(), types, gql, locales };
}
async function importHygraph(options) {
  const fetchImpl = options.fetch ?? fetch;
  const pageSize = options.pageSize ?? 100;
  const query = async (text2) => {
    const response = await fetchImpl(options.endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...options.token ? { Authorization: `Bearer ${options.token}` } : {}
      },
      body: JSON.stringify({ query: text2 })
    });
    const body = await response.json().catch(() => void 0);
    const errors = isRecord(body) ? arrayOf(body.errors) : [];
    if (!response.ok || errors.length > 0 || !isRecord(body) || !isRecord(body.data)) {
      const message = errors.map((error) => isRecord(error) ? String(error.message) : "").join("; ");
      throw new Error(`Hygraph answered ${response.status}${message ? `: ${message}` : ""}`);
    }
    return body.data;
  };
  const warnings = new Warnings();
  const { schema, types, gql, locales } = mapSchema2(
    { data: await query(INTROSPECTION_QUERY) },
    warnings
  );
  const defaultLocale = locales[0]?.code ?? "en";
  const localeEnum = new Map(
    locales.map((locale, index) => [
      locale.code,
      gql.get("Locale")?.enumValues[index] ?? locale.code
    ])
  );
  const selection = (fields, depth) => fields.map(({ name, typeName, field }) => {
    if (SELECTIONS[typeName]) return `${name} ${SELECTIONS[typeName]}`;
    if (field.type === "reference") {
      const members = gql.get(typeName)?.kind === "UNION" ? gql.get(typeName)?.possibleTypes ?? [] : [typeName];
      return `${name} { __typename ${members.map((member) => `... on ${member} { id }`).join(" ")} }`;
    }
    if (field.type === "component") {
      if (depth <= 0) return "";
      const members = gql.get(typeName)?.kind === "UNION" ? gql.get(typeName)?.possibleTypes ?? [] : [typeName];
      return `${name} { __typename ${members.map(
        (member) => `... on ${member} { ${`id ${selection(types.get(member)?.fields ?? [], depth - 1)}`.trim()} }`
      ).join(" ")} }`;
    }
    return name;
  }).filter(Boolean).join(" ");
  const convert2 = (mapped, row, localizedOnly) => {
    const data = {};
    for (const { field, name, values } of mapped.fields) {
      if (localizedOnly !== void 0 && field.localized !== localizedOnly) continue;
      const value = row[name];
      if (value === null || value === void 0) continue;
      const one = (item) => {
        switch (field.type) {
          case "reference":
          case "asset":
            return isRecord(item) ? stringOf(item.id) : void 0;
          case "richText":
            return isRecord(item) ? slateToRichText(item.raw, warnings) : void 0;
          case "color":
            return isRecord(item) ? coerceScalar("color", item.hex) : void 0;
          case "location":
            return coerceScalar("location", item);
          case "enum":
            return typeof item === "string" ? values?.get(item) : void 0;
          case "component": {
            const component = isRecord(item) ? types.get(String(item.__typename)) : void 0;
            if (!component || !isRecord(item)) return void 0;
            const id = typeof item.id === "string" && ITEM_ID_PATTERN.test(item.id) ? item.id : "";
            return {
              ...id ? { id } : {},
              component: component.model.apiId,
              data: convert2(component, item)
            };
          }
          default:
            return coerceScalar(field.type, item);
        }
      };
      const converted = field.list ? arrayOf(value).map(one).filter((item) => item !== void 0) : one(value);
      if (converted !== void 0 && !(Array.isArray(converted) && converted.length === 0)) {
        data[field.apiId] = converted;
      }
    }
    return data;
  };
  const translatedInside = (field, seen) => field.type === "component" && !field.localized && (field.config?.allowedComponentIds ?? []).some((id) => {
    if (seen.has(id)) return false;
    seen.add(id);
    const component = schema.models.find((model) => model.id === id);
    return component?.fields.some((inner) => inner.localized || translatedInside(inner, seen)) ?? false;
  });
  const queryType = gql.get("Query");
  const entries = /* @__PURE__ */ new Map();
  for (const [typeName, mapped] of types) {
    if (mapped.model.kind === "component") continue;
    const root = queryType?.fields.find((field) => {
      const target = unwrap(field.type);
      return target.list && target.name === typeName;
    });
    if (!root) {
      warnings.add(`Skipped ${typeName}: the API has no list query for it`);
      continue;
    }
    const neutralFields = mapped.fields.filter(({ field }) => !field.localized);
    const localizedFields = mapped.fields.filter(({ field }) => field.localized);
    const localizations = localizedFields.length > 0 ? `localizations(includeCurrent: true) { locale ${selection(localizedFields, 3)} }` : "";
    const translated = neutralFields.filter(({ field }) => translatedInside(field, /* @__PURE__ */ new Set()));
    const pages = async function* (stage, locale, fields) {
      for (let skip = 0; ; skip += pageSize) {
        const data = await query(
          `{ items: ${root.name}(stage: ${stage}, first: ${pageSize}, skip: ${skip}, locales: [${localeEnum.get(locale)}]) { id ${fields} } }`
        );
        const items = arrayOf(data.items).filter(isRecord);
        yield items;
        if (items.length < pageSize) break;
      }
    };
    for (const stage of [DRAFT, PUBLISHED]) {
      const otherLocales = /* @__PURE__ */ new Map();
      if (translated.length > 0) {
        for (const { code } of locales.filter((locale) => locale.code !== defaultLocale)) {
          const rows = /* @__PURE__ */ new Map();
          for await (const items of pages(stage, code, selection(translated, 3))) {
            for (const item of items) if (typeof item.id === "string") rows.set(item.id, item);
          }
          otherLocales.set(code, rows);
        }
      }
      for await (const items of pages(
        stage,
        defaultLocale,
        `createdAt updatedAt ${selection(neutralFields, 3)} ${localizations}`
      )) {
        for (const item of items) {
          if (typeof item.id !== "string") continue;
          let entry = entries.get(item.id);
          if (!entry) {
            entry = {
              id: item.id,
              model: mapped.model.apiId,
              ...typeof item.createdAt === "string" ? { createdAt: item.createdAt } : {},
              ...typeof item.updatedAt === "string" ? { updatedAt: item.updatedAt } : {},
              documents: {}
            };
            entries.set(item.id, entry);
          }
          const views = {
            [defaultLocale]: convert2(mapped, item, false)
          };
          for (const localization of arrayOf(item.localizations).filter(isRecord)) {
            const locale = String(localization.locale).replace(/_/g, "-");
            views[locale] = { ...views[locale], ...convert2(mapped, localization, true) };
          }
          for (const [locale, rows] of otherLocales) {
            const row = rows.get(item.id);
            if (row) views[locale] = { ...views[locale], ...convert2(mapped, row, false) };
          }
          entry.documents[stage] = bundleStageDocuments(
            schema,
            mapped.model,
            views,
            defaultLocale,
            item.id
          );
        }
      }
    }
  }
  const assets = [];
  for (let skip = 0; ; skip += pageSize) {
    const data = await query(
      `{ items: assets(stage: DRAFT, first: ${pageSize}, skip: ${skip}) { id fileName mimeType size width height url } }`
    );
    const items = arrayOf(data.items).filter(isRecord);
    for (const item of items) {
      if (typeof item.id !== "string" || typeof item.url !== "string") continue;
      assets.push({
        id: item.id,
        fileName: stringOf(item.fileName) ?? item.id,
        mimeType: stringOf(item.mimeType) ?? "application/octet-stream",
        url: item.url,
        ...typeof item.size === "number" ? { size: item.size } : {},
        ...typeof item.width === "number" ? { width: item.width } : {},
        ...typeof item.height === "number" ? { height: item.height } : {},
        alt: {},
        title: {}
      });
    }
    if (items.length < pageSize) break;
  }
  return {
    bundle: makeBundle({
      source: { kind: "hygraph", id: `hygraph:${options.endpoint}` },
      schema,
      environment: { defaultLocale, locales, stages: DEFAULT_STAGES },
      entries: [...entries.values()],
      assets
    }),
    warnings: warnings.list()
  };
}

// ../importers/src/infer.ts
var DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;
var DATE = /^\d{4}-\d{2}-\d{2}$/;
var EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
var URL_PATTERN = /^https?:\/\/\S+$/;
var COLOR = /^#([0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
var SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
function stringType(key, values) {
  if (values.length === 0) return "string";
  const all = (pattern) => values.every((value) => pattern.test(value));
  if (all(DATETIME)) return "datetime";
  if (all(DATE)) return "date";
  if (all(EMAIL)) return "email";
  if (all(URL_PATTERN)) return "url";
  if (all(COLOR)) return "color";
  if (/slug/i.test(key) && all(SLUG)) return "slug";
  if (values.some((value) => value.length > 200 || value.includes("\n"))) return "text";
  return "string";
}
function mergeShapes(shapes) {
  const [first2, ...rest] = shapes;
  if (!first2) return { kind: "json" };
  let merged = first2;
  for (const shape of rest) {
    if (merged.kind !== shape.kind) return { kind: "json" };
    if (merged.kind === "scalar" && shape.kind === "scalar" && merged.type !== shape.type) {
      const numbers = /* @__PURE__ */ new Set([merged.type, shape.type]);
      if (numbers.has("int") && numbers.has("float") && numbers.size === 2) {
        merged = { kind: "scalar", type: "float" };
      } else return { kind: "json" };
    }
    if (merged.kind === "reference" && shape.kind === "reference") {
      merged = { kind: "reference", targets: /* @__PURE__ */ new Set([...merged.targets, ...shape.targets]) };
    }
    if (merged.kind === "component" && shape.kind === "component") {
      merged = { kind: "component", names: /* @__PURE__ */ new Set([...merged.names, ...shape.names]) };
    }
    if (merged.kind === "asset" && shape.kind === "asset") {
      merged = { kind: "asset", image: merged.image && shape.image };
    }
  }
  return merged;
}
var Inference = class {
  constructor(rules) {
    this.rules = rules;
  }
  /** Samples by type name; models first, then components as they're found. */
  samples = /* @__PURE__ */ new Map();
  /** Adds a document of model `name`. */
  addDocument(name, document) {
    this.addSample(name, "model", document);
  }
  addSample(name, kind, row) {
    let entry = this.samples.get(name);
    if (!entry) {
      entry = { kind, rows: [] };
      this.samples.set(name, entry);
    }
    entry.rows.push(row);
    for (const [key, value] of Object.entries(row)) {
      if (this.rules.skipKey?.(key)) continue;
      const perLocale = this.rules.localizedValues?.(value);
      for (const one of perLocale ? Object.values(perLocale) : [value]) {
        const items = Array.isArray(one) ? this.rules.isRichText?.(one) ? [] : one : [one];
        for (const item of items) {
          if (isRecord(item) && !this.rules.objectShape?.(item)) {
            this.addSample(this.rules.componentName(name, key, item), "component", item);
          }
        }
      }
    }
  }
  /** The shape of one value; undefined for null. */
  shapeOf(parent, key, value) {
    if (value === null || value === void 0) return void 0;
    if (typeof value === "string") return { kind: "scalar", type: "string" };
    if (typeof value === "number")
      return { kind: "scalar", type: Number.isInteger(value) ? "int" : "float" };
    if (typeof value === "boolean") return { kind: "scalar", type: "boolean" };
    if (!isRecord(value)) return { kind: "json" };
    const special = this.rules.objectShape?.(value);
    if (special) return special;
    return { kind: "component", names: /* @__PURE__ */ new Set([this.rules.componentName(parent, key, value)]) };
  }
  /** Builds the schema, with each sampled type's model and its fields by source key. */
  build(builder = new SchemaBuilder()) {
    const types = /* @__PURE__ */ new Map();
    for (const [name, { kind }] of this.samples) {
      types.set(name, { model: builder.model(name, { kind }), fields: /* @__PURE__ */ new Map() });
    }
    for (const [name, { rows }] of this.samples) {
      const type = types.get(name);
      if (!type) continue;
      const keys = [...new Set(rows.flatMap((row) => Object.keys(row)))].filter(
        (key) => !this.rules.skipKey?.(key)
      );
      for (const key of keys) {
        const raw = rows.map((row) => row[key]).filter((value) => value !== null && value !== void 0);
        const localized = raw.length > 0 && raw.every((value) => this.rules.localizedValues?.(value) !== void 0);
        const values = localized ? raw.flatMap((value) => Object.values(this.rules.localizedValues?.(value) ?? {})).filter((value) => value !== null && value !== void 0) : raw;
        const list = values.some(Array.isArray);
        let shape;
        let isList = list;
        if (list && values.every((value) => Array.isArray(value) && this.rules.isRichText?.(value))) {
          shape = { kind: "richText" };
          isList = false;
        } else {
          const items = values.flatMap((value) => Array.isArray(value) ? value : [value]);
          const shapes = items.flatMap((item) => {
            const itemShape = Array.isArray(item) ? { kind: "json" } : this.shapeOf(name, key, item);
            return itemShape ? [itemShape] : [];
          });
          shape = shapes.length > 0 ? mergeShapes(shapes) : { kind: "scalar", type: "string" };
          if (shape.kind === "scalar" && shape.type === "string") {
            shape = {
              kind: "scalar",
              type: stringType(
                key,
                items.filter((item) => typeof item === "string")
              )
            };
          }
          if (shape.kind === "json") isList = false;
        }
        const displayName = key.replace(/^_+/, "") || key;
        let field;
        switch (shape.kind) {
          case "scalar":
            field = builder.field(type.model, key, shape.type, {
              list: isList,
              displayName,
              localized
            });
            break;
          case "richText":
            field = builder.field(type.model, key, "richText", {
              displayName,
              embeds: true,
              localized
            });
            break;
          case "asset":
            field = builder.field(type.model, key, "asset", {
              list: isList,
              displayName,
              localized,
              ...shape.image ? { mimeTypes: ["image/*"] } : {}
            });
            break;
          case "reference": {
            const targets = [...shape.targets].flatMap((target) => {
              const model = types.get(target)?.model;
              return model && model.kind !== "component" ? [model] : [];
            });
            field = builder.field(type.model, key, "reference", {
              list: isList,
              displayName,
              localized,
              targets: targets.length > 0 ? targets : "any"
            });
            break;
          }
          case "component": {
            const components = [...shape.names].flatMap((component) => {
              const model = types.get(component)?.model;
              return model ? [model] : [];
            });
            field = components.some((component) => component === type.model) ? builder.field(type.model, key, "json", { displayName, localized }) : builder.field(type.model, key, "component", {
              list: isList,
              displayName,
              localized,
              components
            });
            if (field.type === "json") shape = { kind: "json" };
            break;
          }
          case "json":
            field = builder.field(type.model, key, "json", { displayName, localized });
            break;
        }
        type.fields.set(key, { field, shape });
      }
    }
    return { types, builder };
  }
};

// ../importers/src/mergeSchema.ts
function mergeSchemas(live, incoming) {
  const desired = structuredClone(live);
  const conflicts = [];
  const usedIds = /* @__PURE__ */ new Set([
    ...live.models.flatMap((model) => [model.id, ...model.fields.map((field) => field.id)]),
    ...live.enumerations.flatMap((enumeration) => [
      enumeration.id,
      ...enumeration.values.map((value) => value.id)
    ]),
    ...(live.taxonomies ?? []).map((taxonomy) => taxonomy.id)
  ]);
  const freshId = (id, prefix) => {
    const result = usedIds.has(id) ? newId(prefix) : id;
    usedIds.add(result);
    return result;
  };
  const enumerationIds = /* @__PURE__ */ new Map();
  for (const enumeration of incoming.enumerations) {
    if (live.models.some((model) => model.apiId === enumeration.apiId)) {
      conflicts.push(`"${enumeration.apiId}" is a model here, but an enumeration in the import`);
      continue;
    }
    const existing = desired.enumerations.find(
      (candidate) => candidate.apiId === enumeration.apiId
    );
    if (!existing) {
      const added = {
        ...structuredClone(enumeration),
        id: freshId(enumeration.id, "enm"),
        values: enumeration.values.map((value) => ({ ...value, id: freshId(value.id, "val") }))
      };
      desired.enumerations.push(added);
      enumerationIds.set(enumeration.id, added.id);
      continue;
    }
    enumerationIds.set(enumeration.id, existing.id);
    for (const value of enumeration.values) {
      if (existing.values.some((candidate) => candidate.apiId === value.apiId)) continue;
      existing.values.push({ ...value, id: freshId(value.id, "val") });
    }
  }
  const taxonomyIds = /* @__PURE__ */ new Map();
  for (const taxonomy of incoming.taxonomies ?? []) {
    const existing = desired.taxonomies?.find((candidate) => candidate.apiId === taxonomy.apiId);
    if (existing) {
      taxonomyIds.set(taxonomy.id, existing.id);
      continue;
    }
    const added = { ...structuredClone(taxonomy), id: freshId(taxonomy.id, "tax") };
    desired.taxonomies = [...desired.taxonomies ?? [], added];
    taxonomyIds.set(taxonomy.id, added.id);
  }
  const modelIds = /* @__PURE__ */ new Map();
  const matched = /* @__PURE__ */ new Map();
  for (const model of incoming.models) {
    if (live.enumerations.some((enumeration) => enumeration.apiId === model.apiId)) {
      conflicts.push(`"${model.apiId}" is an enumeration here, but a model in the import`);
      continue;
    }
    const existing = desired.models.find((candidate) => candidate.apiId === model.apiId);
    if (existing && existing.kind !== model.kind) {
      conflicts.push(
        `"${model.apiId}" is a ${existing.kind} here, but a ${model.kind} in the import`
      );
      continue;
    }
    modelIds.set(model.id, existing ? existing.id : freshId(model.id, "mdl"));
    if (existing) matched.set(model, existing);
  }
  const mapConfig = (field, fieldIds) => {
    if (!field.config) return field;
    const { allowedModelIds, allowedComponentIds, enumerationId, slugSourceFieldId, taxonomyId } = field.config;
    const mapModels = (ids) => ids?.flatMap((id) => {
      const mapped = modelIds.get(id);
      return mapped ? [mapped] : [];
    });
    const config = {
      ...field.config,
      ...allowedModelIds ? { allowedModelIds: mapModels(allowedModelIds) } : {},
      ...allowedComponentIds ? { allowedComponentIds: mapModels(allowedComponentIds) } : {},
      ...enumerationId ? { enumerationId: enumerationIds.get(enumerationId) ?? enumerationId } : {},
      ...slugSourceFieldId ? { slugSourceFieldId: fieldIds.get(slugSourceFieldId) ?? slugSourceFieldId } : {},
      // A subtree (`rootTermId`) keeps its term id: imported terms keep theirs when free.
      ...taxonomyId ? { taxonomyId: taxonomyIds.get(taxonomyId) ?? taxonomyId } : {}
    };
    return { ...field, config };
  };
  const fieldIdsByModel = /* @__PURE__ */ new Map();
  const addedInverses = [];
  for (const model of incoming.models) {
    const id = modelIds.get(model.id);
    if (!id) continue;
    const existing = matched.get(model);
    const target = existing ?? {
      ...structuredClone(model),
      id,
      fields: [],
      titleFieldId: void 0
    };
    const fieldIds = /* @__PURE__ */ new Map();
    const added = [];
    for (const field of model.fields) {
      const current = target.fields.find((candidate) => candidate.apiId === field.apiId);
      if (current) {
        fieldIds.set(field.id, current.id);
        if (current.type !== field.type || current.list !== field.list) {
          conflicts.push(
            `${model.apiId}.${field.apiId} is a ${current.list ? "list of " : ""}${current.type} here, but a ${field.list ? "list of " : ""}${field.type} in the import`
          );
        }
        continue;
      }
      const newField = { ...structuredClone(field), id: freshId(field.id, "fld") };
      fieldIds.set(field.id, newField.id);
      added.push(newField);
    }
    const mapped = added.map((field) => mapConfig(field, fieldIds));
    target.fields.push(...mapped);
    for (const [incomingId, fieldId] of fieldIds) {
      fieldIdsByModel.set(`${model.id}.${incomingId}`, fieldId);
    }
    for (const field of mapped) {
      if (field.config?.inverseOf) addedInverses.push({ model: target, field });
    }
    if (!existing) {
      const titleFieldId = model.titleFieldId ? fieldIds.get(model.titleFieldId) : void 0;
      if (titleFieldId) target.titleFieldId = titleFieldId;
      else delete target.titleFieldId;
      desired.models.push(target);
    }
  }
  for (const { model, field } of addedInverses) {
    const inverseOf = field.config?.inverseOf;
    if (!field.config || !inverseOf) continue;
    const modelId = modelIds.get(inverseOf.modelId);
    const fieldId = fieldIdsByModel.get(`${inverseOf.modelId}.${inverseOf.fieldId}`);
    if (modelId && fieldId) field.config.inverseOf = { modelId, fieldId };
    else model.fields = model.fields.filter((candidate) => candidate !== field);
  }
  return { desired, ops: conflicts.length > 0 ? [] : diffSchemas(live, desired), conflicts };
}

// ../importers/src/payload.ts
var SCALARS2 = {
  text: "string",
  textarea: "text",
  email: "email",
  number: "float",
  checkbox: "boolean",
  date: "datetime",
  code: "text",
  json: "json",
  richText: "richText",
  point: "location"
};
var labelOf = (value, fallback) => {
  const label = value.label ?? (isRecord(value.labels) ? value.labels.singular : void 0);
  if (typeof label === "string") return label;
  if (isRecord(label)) return stringOf(Object.values(label)[0]) ?? fallback;
  return fallback;
};
function mapSchema3(config, warnings) {
  if (!isRecord(config)) throw new Error("The Payload config must be a JSON object");
  const builder = new SchemaBuilder();
  const sources = [
    ...arrayOf(config.collections).filter(isRecord).map((source) => ({ source, global: false })),
    ...arrayOf(config.globals).filter(isRecord).map((source) => ({ source, global: true }))
  ];
  const uploads = new Set(
    sources.filter(({ source }) => source.upload && source.upload !== false).map(({ source }) => String(source.slug))
  );
  const collections = [];
  for (const { source, global } of sources) {
    const slug = stringOf(source.slug);
    if (!slug || uploads.has(slug)) continue;
    if (source.auth && source.auth !== false) {
      warnings.add(`Skipped auth collection "${slug}"`);
      continue;
    }
    const versions = isRecord(source.versions) ? source.versions : {};
    collections.push({
      slug,
      global,
      drafts: !!versions.drafts,
      model: builder.model(slug, {
        kind: global ? "singleton" : "model",
        displayName: labelOf(source, slug)
      }),
      fields: /* @__PURE__ */ new Map()
    });
  }
  const bySlug = new Map(collections.map((collection) => [collection.slug, collection]));
  const mapFields = (target, fields) => {
    for (const source of fields) {
      if (!isRecord(source)) continue;
      const kind = stringOf(source.type) ?? "";
      if (kind === "row" || kind === "collapsible") {
        mapFields(target, arrayOf(source.fields));
        continue;
      }
      if (kind === "tabs") {
        for (const tab of arrayOf(source.tabs).filter(isRecord)) {
          if (typeof tab.name === "string") mapFields(target, [{ ...tab, type: "group" }]);
          else mapFields(target, arrayOf(tab.fields));
        }
        continue;
      }
      const name = stringOf(source.name);
      if (!name || kind === "ui" || kind === "join") continue;
      const relationTo = (Array.isArray(source.relationTo) ? source.relationTo : [source.relationTo]).filter((value) => typeof value === "string");
      const options = {
        displayName: labelOf(source, name),
        required: source.required === true,
        unique: source.unique === true,
        localized: source.localized === true,
        list: source.hasMany === true,
        validations: {
          ...typeof source.minLength === "number" ? { minLength: source.minLength } : {},
          ...typeof source.maxLength === "number" ? { maxLength: source.maxLength } : {},
          ...typeof source.min === "number" ? { min: source.min } : {},
          ...typeof source.max === "number" ? { max: source.max } : {},
          ...typeof source.minRows === "number" ? { minItems: source.minRows } : {},
          ...typeof source.maxRows === "number" ? { maxItems: source.maxRows } : {}
        }
      };
      const mapped = {
        type: kind,
        localized: options.localized ?? false,
        relationTo
      };
      let type = SCALARS2[kind];
      if (kind === "text" && name === "slug") type = "slug";
      if (kind === "richText") options.embeds = true;
      switch (kind) {
        case "select":
        case "radio": {
          type = "enum";
          const built = builder.enumeration(
            `${target.model.apiId}${name.charAt(0).toUpperCase()}${name.slice(1)}`,
            arrayOf(source.options).map(
              (option) => isRecord(option) ? { value: String(option.value), label: labelOf(option, String(option.value)) } : { value: String(option) }
            )
          );
          options.enumeration = built.enumeration;
          mapped.values = built.values;
          break;
        }
        case "relationship": {
          const targets = relationTo.flatMap((slug) => {
            const model = bySlug.get(slug)?.model;
            return model && model.kind !== "component" ? [model] : [];
          });
          if (targets.length === 0) {
            warnings.add(
              `Skipped relationship ${target.model.apiId}.${name} to ${relationTo.join(", ")}`
            );
            continue;
          }
          type = "reference";
          options.targets = targets;
          break;
        }
        case "upload":
          type = "asset";
          break;
        case "group":
        case "array": {
          const component = {
            model: builder.model(
              `${target.model.apiId}${name.charAt(0).toUpperCase()}${name.slice(1)}`,
              {
                kind: "component",
                displayName: labelOf(source, name)
              }
            ),
            fields: /* @__PURE__ */ new Map()
          };
          mapFields(component, arrayOf(source.fields));
          type = "component";
          options.components = [component.model];
          options.list = kind === "array";
          mapped.component = component;
          break;
        }
        case "blocks": {
          const blocks2 = /* @__PURE__ */ new Map();
          for (const block2 of arrayOf(source.blocks).filter(isRecord)) {
            const slug = stringOf(block2.slug);
            if (!slug) continue;
            const component = {
              model: builder.model(slug, { kind: "component", displayName: labelOf(block2, slug) }),
              fields: /* @__PURE__ */ new Map()
            };
            mapFields(component, arrayOf(block2.fields));
            blocks2.set(slug, component);
          }
          type = "component";
          options.list = true;
          options.components = [...blocks2.values()].map((block2) => block2.model);
          mapped.blocks = blocks2;
          break;
        }
      }
      if (!type) {
        warnings.add(`Skipped ${target.model.apiId}.${name} of unsupported type ${kind}`);
        continue;
      }
      target.fields.set(name, {
        ...mapped,
        field: builder.field(target.model, name, type, options)
      });
    }
  };
  for (const { source } of sources) {
    const collection = bySlug.get(String(source.slug));
    if (collection) mapFields(collection, arrayOf(source.fields));
  }
  const localization = isRecord(config.localization) ? config.localization : {};
  const locales = arrayOf(localization.locales).flatMap((locale) => {
    const code = isRecord(locale) ? stringOf(locale.code) : stringOf(locale);
    if (!code) return [];
    const label = isRecord(locale) ? labelOf(locale, code) : code;
    const fallback = isRecord(locale) ? stringOf(locale.fallbackLocale) : void 0;
    return [{ code, displayName: label, fallbacks: fallback ? [fallback] : [] }];
  });
  const defaultLocale = stringOf(localization.defaultLocale) ?? locales[0]?.code ?? "en";
  if (locales.length === 0)
    locales.push({ code: defaultLocale, displayName: defaultLocale, fallbacks: [] });
  return { schema: builder.build(), collections, uploads, locales, defaultLocale };
}
async function importPayload(options) {
  const warnings = new Warnings();
  const { schema, collections, uploads, locales, defaultLocale } = mapSchema3(
    options.config,
    warnings
  );
  const localized = isRecord(options.config) && isRecord(options.config.localization);
  const base = options.url?.replace(/\/+$/, "") ?? "";
  const fetchImpl = options.fetch ?? fetch;
  const get2 = async (path) => {
    const token = options.token ?? "";
    const response = await fetchImpl(`${base}${path}`, {
      headers: {
        Accept: "application/json",
        ...token ? { Authorization: token.includes(" ") ? token : `Bearer ${token}` } : {}
      }
    });
    if (!response.ok) throw new Error(`Payload answered ${response.status} for ${path}`);
    return await response.json();
  };
  const dump = isRecord(options.dump) ? options.dump : void 0;
  if (!dump && !options.url) throw new Error("Give the Payload server's URL or a JSON dump");
  const read = async (slug, global, draft) => {
    if (dump) {
      const source = global ? [isRecord(dump.globals) ? dump.globals[slug] : void 0] : arrayOf(isRecord(dump.collections) ? dump.collections[slug] : void 0);
      return source.filter(isRecord);
    }
    const params = new URLSearchParams({
      depth: "0",
      ...localized ? { locale: "all" } : {},
      ...draft ? { draft: "true" } : {}
    });
    if (global) {
      const doc = await get2(`/api/globals/${slug}?${params}`);
      return isRecord(doc) ? [doc] : [];
    }
    const docs = [];
    for (let page = 1; ; page++) {
      params.set("limit", String(options.pageSize ?? 100));
      params.set("page", String(page));
      const body = await get2(`/api/${slug}?${params}`);
      docs.push(...arrayOf(isRecord(body) ? body.docs : void 0).filter(isRecord));
      if (!isRecord(body) || body.hasNextPage !== true) break;
    }
    return docs;
  };
  const idOf = (relationTo, value) => {
    if (isRecord(value)) {
      if (typeof value.relationTo === "string") return idOf(value.relationTo, value.value);
      return idOf(relationTo, value.id);
    }
    return typeof value === "string" || typeof value === "number" ? `${relationTo}:${value}` : void 0;
  };
  const convertFields = (component, row, locale, inLocalized) => {
    const data = {};
    for (const [name, mapped] of component.fields) {
      const value = row[name];
      const perLocale = localized && mapped.localized && !inLocalized && isRecord(value);
      const converted = convertValue2(
        mapped,
        perLocale ? value[locale] : value,
        locale,
        inLocalized || mapped.localized
      );
      if (converted !== void 0) data[mapped.field.apiId] = converted;
    }
    return data;
  };
  const convertValue2 = (mapped, value, locale, inLocalized) => {
    if (value === null || value === void 0) return void 0;
    const { field } = mapped;
    const one = (item) => {
      switch (field.type) {
        case "reference":
        case "asset":
          return idOf(mapped.relationTo[0] ?? "", item);
        case "richText":
          return lexicalToRichText(item, warnings);
        case "enum":
          return mapped.values?.get(String(item));
        case "location":
          return Array.isArray(item) && typeof item[0] === "number" && typeof item[1] === "number" ? coerceScalar("location", { lat: item[1], lng: item[0] }) : coerceScalar("location", item);
        case "component": {
          if (!isRecord(item)) return void 0;
          const component = mapped.blocks ? mapped.blocks.get(String(item.blockType)) : mapped.component;
          const id = typeof item.id === "string" && ITEM_ID_PATTERN.test(item.id) ? item.id : "";
          return component ? {
            ...id ? { id } : {},
            component: component.model.apiId,
            data: convertFields(component, item, locale, inLocalized)
          } : void 0;
        }
        default:
          return coerceScalar(field.type, item);
      }
    };
    if (field.list) {
      const items = arrayOf(value).map(one).filter((item) => item !== void 0);
      return items.length > 0 ? items : void 0;
    }
    return one(value);
  };
  const entries = [];
  for (const collection of collections) {
    const passes = dump ? [{ draft: true, stages: (doc) => doc._status === "draft" ? [DRAFT] : [DRAFT, PUBLISHED] }] : collection.drafts ? [
      { draft: true, stages: () => [DRAFT] },
      { draft: false, stages: (doc) => doc._status === "draft" ? [] : [PUBLISHED] }
    ] : [{ draft: false, stages: () => [DRAFT, PUBLISHED] }];
    const byId = /* @__PURE__ */ new Map();
    for (const pass of passes) {
      for (const doc of await read(collection.slug, collection.global, pass.draft)) {
        const id = collection.global ? `global:${collection.slug}` : idOf(collection.slug, doc.id);
        if (!id) continue;
        let entry = byId.get(id);
        if (!entry) {
          entry = {
            id,
            model: collection.model.apiId,
            ...typeof doc.createdAt === "string" ? { createdAt: doc.createdAt } : {},
            ...typeof doc.updatedAt === "string" ? { updatedAt: doc.updatedAt } : {},
            documents: {}
          };
          byId.set(id, entry);
          entries.push(entry);
        }
        for (const stage of pass.stages(doc)) {
          const views = Object.fromEntries(
            (localized ? locales.map((locale) => locale.code) : [defaultLocale]).map((locale) => [
              locale,
              convertFields(collection, doc, locale, false)
            ])
          );
          entry.documents[stage] = bundleStageDocuments(
            schema,
            collection.model,
            views,
            defaultLocale,
            entry.id
          );
        }
      }
    }
  }
  const assets = [];
  for (const slug of uploads) {
    for (const doc of await read(slug, false, false)) {
      const id = idOf(slug, doc.id);
      const url = stringOf(doc.url);
      if (!id || !url) continue;
      const alt = isRecord(doc.alt) ? stringOf(doc.alt[defaultLocale]) : stringOf(doc.alt);
      assets.push({
        id,
        fileName: stringOf(doc.filename) ?? id,
        mimeType: stringOf(doc.mimeType) ?? "application/octet-stream",
        url: url.startsWith("/") ? `${base}${url}` : url,
        ...typeof doc.filesize === "number" ? { size: doc.filesize } : {},
        ...typeof doc.width === "number" ? { width: doc.width } : {},
        ...typeof doc.height === "number" ? { height: doc.height } : {},
        alt: alt ? { [defaultLocale]: alt } : {},
        title: {}
      });
    }
  }
  return {
    bundle: makeBundle({
      source: { kind: "payload", id: `payload:${base || "dump"}` },
      schema,
      environment: { defaultLocale, locales, stages: DEFAULT_STAGES },
      entries,
      assets
    }),
    warnings: warnings.list()
  };
}

// ../importers/src/sanity.ts
function localizedValues(value) {
  if (!Array.isArray(value) || value.length === 0) return void 0;
  const byLocale = {};
  for (const item of value) {
    if (!isRecord(item) || typeof item._key !== "string" || typeof item._type !== "string" || !/^internationalizedArray\w*Value$/.test(item._type)) {
      return void 0;
    }
    byLocale[item._key] = item.value;
  }
  return byLocale;
}
var ASSET_TYPES = { "sanity.imageAsset": true, "sanity.fileAsset": true };
var isSystem = (document) => {
  const type = stringOf(document._type) ?? "";
  const id = stringOf(document._id) ?? "";
  return type.startsWith("sanity.") || type.startsWith("system.") || id.startsWith("_.");
};
var publishedId = (id) => id.replace(/^drafts\./, "");
function assetIdOf(value) {
  if (typeof value._sanityAsset === "string")
    return value._sanityAsset.replace(/^\w+@file:\/\/\.\//, "");
  return isRecord(value.asset) ? stringOf(value.asset._ref) : void 0;
}
function rulesFor(typeOfId) {
  return {
    skipKey: (key) => key.startsWith("_"),
    localizedValues,
    isRichText: (value) => value.some((item) => isRecord(item) && item._type === "block"),
    objectShape: (value) => {
      switch (value._type) {
        case "slug":
          return { kind: "scalar", type: "slug" };
        case "geopoint":
          return { kind: "scalar", type: "location" };
        case "reference": {
          const target = typeof value._ref === "string" ? typeOfId.get(publishedId(value._ref)) : void 0;
          return { kind: "reference", targets: new Set(target ? [target] : []) };
        }
        case "image":
        case "file":
          return { kind: "asset", image: value._type === "image" };
      }
      if (typeof value._sanityAsset === "string") {
        return { kind: "asset", image: value._sanityAsset.startsWith("image@") };
      }
      return void 0;
    },
    componentName: (parent, key, value) => typeof value._type === "string" && value._type !== "object" ? value._type : `${parent}${key.charAt(0).toUpperCase()}${key.slice(1)}`
  };
}
function parse(ndjson) {
  const all = ndjson.split("\n").filter((line) => line.trim()).map((line, index) => {
    try {
      return JSON.parse(line);
    } catch {
      throw new Error(`Line ${index + 1} of the Sanity export isn't JSON`);
    }
  }).filter(isRecord);
  const assets = all.filter((document) => ASSET_TYPES[String(document._type)]);
  const documents = all.filter(
    (document) => !isSystem(document) && typeof document._id === "string" && typeof document._type === "string" && !document._id.startsWith("versions.")
  );
  const typeOfId = new Map(
    documents.map((document) => [publishedId(String(document._id)), String(document._type)])
  );
  const inference = new Inference(rulesFor(typeOfId));
  for (const document of documents) inference.addDocument(String(document._type), document);
  return { documents, assets, inference };
}
function importSanity(ndjson, options = {}) {
  const warnings = new Warnings();
  const { documents, assets: assetDocuments, inference } = parse(ndjson);
  const { types, builder } = inference.build();
  const schema = builder.build();
  const seen = /* @__PURE__ */ new Set();
  (function collect(value) {
    const perLocale = localizedValues(value);
    for (const code of Object.keys(perLocale ?? {})) seen.add(code);
    if (Array.isArray(value)) value.forEach(collect);
    else if (isRecord(value)) Object.values(value).forEach(collect);
  })(documents);
  const locale = options.locale ?? (seen.has("en") || seen.size === 0 ? "en" : [...seen][0]) ?? "en";
  const locales = [locale, ...[...seen].filter((code) => code !== locale).sort()];
  const convert2 = (type, row, inLocale) => {
    const data = {};
    for (const [key, { field, shape }] of type.fields) {
      const value = field.localized ? localizedValues(row[key])?.[inLocale] : row[key];
      if (value === null || value === void 0) continue;
      const one = (item) => {
        switch (shape.kind) {
          case "scalar":
            return coerceScalar(
              field.type,
              field.type === "slug" && isRecord(item) ? item.current : item
            );
          case "reference":
            return isRecord(item) && typeof item._ref === "string" ? publishedId(item._ref) : void 0;
          case "asset":
            return isRecord(item) ? assetIdOf(item) : void 0;
          case "component": {
            if (!isRecord(item)) return void 0;
            const name = typeof item._type === "string" && types.has(item._type) ? item._type : `${type.model.apiId}${key.charAt(0).toUpperCase()}${key.slice(1)}`;
            const component = types.get(name);
            const id = typeof item._key === "string" && ITEM_ID_PATTERN.test(item._key) ? item._key : "";
            return component ? {
              ...id ? { id } : {},
              component: component.model.apiId,
              data: convert2(component, item, inLocale)
            } : void 0;
          }
          case "richText":
            return portableTextToRichText(item, warnings);
          case "json":
            return jsonValue(item);
        }
      };
      const converted = field.list && Array.isArray(value) ? value.map(one).filter((item) => item !== void 0) : shape.kind === "richText" || shape.kind === "json" || !Array.isArray(value) ? one(value) : void 0;
      if (converted !== void 0) data[field.apiId] = converted;
    }
    return data;
  };
  const entries = /* @__PURE__ */ new Map();
  const ordered = [...documents].sort(
    (a, b3) => Number(String(a._id).startsWith("drafts.")) - Number(String(b3._id).startsWith("drafts."))
  );
  for (const document of ordered) {
    const rawId = String(document._id);
    const id = publishedId(rawId);
    const type = types.get(String(document._type));
    if (!type) continue;
    let entry = entries.get(id);
    if (!entry) {
      entry = {
        id,
        model: type.model.apiId,
        ...typeof document._createdAt === "string" ? { createdAt: document._createdAt } : {},
        ...typeof document._updatedAt === "string" ? { updatedAt: document._updatedAt } : {},
        documents: {}
      };
      entries.set(id, entry);
    }
    const stages = rawId.startsWith("drafts.") ? [DRAFT] : [PUBLISHED, DRAFT];
    const views = Object.fromEntries(locales.map((code) => [code, convert2(type, document, code)]));
    const stageDocuments = bundleStageDocuments(schema, type.model, views, locale, id);
    for (const stage of stages) entry.documents[stage] = structuredClone(stageDocuments);
  }
  const assets = [];
  const files = {};
  for (const asset of assetDocuments) {
    const id = stringOf(asset._id);
    const url = stringOf(asset.url);
    if (!id || !url) continue;
    const metadata = isRecord(asset.metadata) ? asset.metadata : {};
    const dimensions = isRecord(metadata.dimensions) ? metadata.dimensions : {};
    const title = stringOf(asset.title);
    const alt = stringOf(asset.altText);
    assets.push({
      id,
      fileName: stringOf(asset.originalFilename) ?? id,
      mimeType: stringOf(asset.mimeType) ?? "application/octet-stream",
      url,
      ...typeof asset.size === "number" ? { size: asset.size } : {},
      ...typeof dimensions.width === "number" ? { width: dimensions.width } : {},
      ...typeof dimensions.height === "number" ? { height: dimensions.height } : {},
      title: title ? { [locale]: title } : {},
      alt: alt ? { [locale]: alt } : {}
    });
  }
  const tarballPaths = new Set(
    documents.flatMap(function collect(value) {
      if (Array.isArray(value)) return value.flatMap(collect);
      if (!isRecord(value)) return [];
      const path = typeof value._sanityAsset === "string" ? assetIdOf(value) : void 0;
      return [...path ? [path] : [], ...Object.values(value).flatMap(collect)];
    })
  );
  for (const path of tarballPaths) {
    const bytes = options.files?.[path];
    if (!bytes) {
      warnings.add("An asset file referenced by the export isn't in it");
      continue;
    }
    const fileName = path.split("/").at(-1) ?? path;
    const extension = fileName.split(".").at(-1)?.toLowerCase() ?? "";
    files[`assets/sanity/${path}`] = bytes;
    assets.push({
      id: path,
      fileName,
      mimeType: path.startsWith("images/") ? `image/${extension === "jpg" ? "jpeg" : extension}` : "application/octet-stream",
      file: `assets/sanity/${path}`,
      size: bytes.byteLength,
      title: {},
      alt: {}
    });
  }
  const bundle = makeBundle({
    source: { kind: "sanity", id: options.sourceId ?? "sanity:dataset" },
    schema,
    environment: {
      defaultLocale: locale,
      locales: locales.map((code) => ({
        code,
        displayName: code,
        fallbacks: code === locale ? [] : [locale]
      })),
      stages: DEFAULT_STAGES
    },
    entries: [...entries.values()],
    assets
  });
  Object.assign(bundle.files, files);
  return { bundle, warnings: warnings.list() };
}

// ../importers/src/strapi.ts
var SCALARS3 = {
  string: "string",
  text: "text",
  richtext: "markdown",
  blocks: "richText",
  email: "email",
  uid: "slug",
  integer: "int",
  biginteger: "int",
  decimal: "float",
  float: "float",
  date: "date",
  datetime: "datetime",
  timestamp: "datetime",
  time: "string",
  boolean: "boolean",
  json: "json"
};
function mapSchema4(contentTypes, components, warnings) {
  const builder = new SchemaBuilder();
  const types = /* @__PURE__ */ new Map();
  const sources = [];
  for (const item of arrayOf(isRecord(contentTypes) ? contentTypes.data : contentTypes)) {
    if (!isRecord(item) || !isRecord(item.schema) || typeof item.uid !== "string") continue;
    if (!item.uid.startsWith("api::")) continue;
    sources.push({ uid: item.uid, schema: item.schema, kind: "model" });
  }
  for (const item of arrayOf(isRecord(components) ? components.data : components)) {
    if (!isRecord(item) || !isRecord(item.schema) || typeof item.uid !== "string") continue;
    sources.push({ uid: item.uid, schema: item.schema, kind: "component" });
  }
  for (const { uid, schema, kind } of sources) {
    const singleton = schema.kind === "singleType";
    const name = stringOf(schema.singularName) ?? stringOf(schema.displayName) ?? uid.split(".").at(-1) ?? uid;
    const model = builder.model(
      kind === "component" ? stringOf(schema.displayName) ?? name : name,
      {
        kind: kind === "component" ? "component" : singleton ? "singleton" : "model",
        displayName: stringOf(schema.displayName) ?? name
      }
    );
    const description = stringOf(schema.description);
    if (description) model.description = description;
    const options = isRecord(schema.options) ? schema.options : {};
    const plugin = isRecord(schema.pluginOptions) && isRecord(schema.pluginOptions.i18n) ? schema.pluginOptions.i18n : {};
    types.set(uid, {
      uid,
      model,
      path: `/api/${singleton ? name : stringOf(schema.pluralName) ?? name}`,
      localized: plugin.localized === true,
      draftAndPublish: options.draftAndPublish === true,
      attributes: /* @__PURE__ */ new Map()
    });
  }
  for (const { uid, schema } of sources) {
    const type = types.get(uid);
    if (!type) continue;
    const attributes = isRecord(schema.attributes) ? schema.attributes : {};
    for (const [name, attribute] of Object.entries(attributes)) {
      if (!isRecord(attribute)) continue;
      const kind = stringOf(attribute.type) ?? "";
      const i18n = isRecord(attribute.pluginOptions) && isRecord(attribute.pluginOptions.i18n) ? attribute.pluginOptions.i18n : {};
      const options = {
        required: attribute.required === true,
        unique: attribute.unique === true || kind === "uid",
        localized: typeof i18n.localized === "boolean" ? i18n.localized : type.localized,
        validations: {
          ...typeof attribute.minLength === "number" ? { minLength: attribute.minLength } : {},
          ...typeof attribute.maxLength === "number" ? { maxLength: attribute.maxLength } : {},
          ...typeof attribute.min === "number" ? { min: attribute.min } : {},
          ...typeof attribute.max === "number" ? { max: attribute.max } : {},
          ...typeof attribute.regex === "string" ? { pattern: { regex: attribute.regex } } : {}
        }
      };
      let fieldType = SCALARS3[kind];
      let values;
      switch (kind) {
        case "password":
          continue;
        case "enumeration": {
          fieldType = "enum";
          const built = builder.enumeration(
            `${type.model.apiId}${name.charAt(0).toUpperCase()}${name.slice(1)}`,
            arrayOf(attribute.enum).map((value) => ({ value: String(value) }))
          );
          options.enumeration = built.enumeration;
          values = built.values;
          break;
        }
        case "media":
          fieldType = "asset";
          options.list = attribute.multiple === true;
          if (arrayOf(attribute.allowedTypes).length > 0 && arrayOf(attribute.allowedTypes).every((allowed) => allowed === "images")) {
            options.mimeTypes = ["image/*"];
          }
          break;
        case "relation": {
          const target = types.get(String(attribute.target));
          if (!target || target.model.kind === "component") {
            warnings.add(
              `Skipped relation ${type.model.apiId}.${name} to ${String(attribute.target)}`
            );
            continue;
          }
          fieldType = "reference";
          options.targets = [target.model];
          options.list = /ToMany$|^manyWay$/.test(String(attribute.relation));
          break;
        }
        case "component": {
          const component = types.get(String(attribute.component))?.model;
          if (!component) continue;
          fieldType = "component";
          options.components = [component];
          options.list = attribute.repeatable === true;
          break;
        }
        case "dynamiczone":
          fieldType = "component";
          options.list = true;
          options.components = arrayOf(attribute.components).flatMap((component) => {
            const model = types.get(String(component))?.model;
            return model ? [model] : [];
          });
          break;
        case "customField":
          fieldType = "string";
          break;
      }
      if (!fieldType) {
        warnings.add(`Skipped ${type.model.apiId}.${name} of unsupported type ${kind}`);
        continue;
      }
      const targetField = kind === "uid" ? type.attributes.get(String(attribute.targetField))?.field : void 0;
      if (targetField) options.slugSource = targetField;
      const field = builder.field(type.model, name, fieldType, options);
      type.attributes.set(name, { field, attribute, ...values ? { values } : {} });
    }
  }
  return { schema: builder.build(), types };
}
async function importStrapi(options) {
  const fetchImpl = options.fetch ?? fetch;
  const base = options.url.replace(/\/+$/, "");
  const pageSize = options.pageSize ?? 100;
  const get2 = async (path) => {
    const response = await fetchImpl(`${base}${path}`, {
      headers: { Authorization: `Bearer ${options.token}`, Accept: "application/json" }
    });
    if (!response.ok) throw new Error(`Strapi answered ${response.status} for ${path}`);
    return await response.json();
  };
  const warnings = new Warnings();
  const { schema, types } = mapSchema4(
    await get2("/api/content-type-builder/content-types"),
    await get2("/api/content-type-builder/components"),
    warnings
  );
  let locales = [];
  let defaultLocale = "en";
  try {
    const sourceLocales = arrayOf(await get2("/api/i18n/locales")).filter(isRecord);
    locales = sourceLocales.flatMap(
      (locale) => typeof locale.code === "string" ? [{ code: locale.code, displayName: stringOf(locale.name) ?? locale.code, fallbacks: [] }] : []
    );
    defaultLocale = stringOf(sourceLocales.find((locale) => locale.isDefault === true)?.code) ?? locales[0]?.code ?? "en";
  } catch {
  }
  if (locales.length === 0)
    locales = [{ code: defaultLocale, displayName: defaultLocale, fallbacks: [] }];
  const assets = /* @__PURE__ */ new Map();
  const mediaId = (media) => {
    if (!isRecord(media) || typeof media.url !== "string") return void 0;
    const id = `media:${String(media.documentId ?? media.id)}`;
    if (!assets.has(id)) {
      const alt = stringOf(media.alternativeText);
      const caption = stringOf(media.caption);
      assets.set(id, {
        id,
        fileName: stringOf(media.name) ?? id,
        mimeType: stringOf(media.mime) ?? "application/octet-stream",
        url: media.url.startsWith("/") ? `${base}${media.url}` : media.url,
        // Strapi reports sizes in kB.
        ...typeof media.size === "number" ? { size: Math.round(media.size * 1024) } : {},
        ...typeof media.width === "number" ? { width: media.width } : {},
        ...typeof media.height === "number" ? { height: media.height } : {},
        alt: alt ? { [defaultLocale]: alt } : {},
        title: caption ? { [defaultLocale]: caption } : {}
      });
    }
    return id;
  };
  const byModelId = new Map([...types.values()].map((type) => [type.model.id, type]));
  const convert2 = (type, row) => {
    const data = {};
    for (const [name, { field, values }] of type.attributes) {
      const value = row[name];
      if (value === null || value === void 0) continue;
      const one = (item) => {
        switch (field.type) {
          case "reference":
            return isRecord(item) ? stringOf(item.documentId) : void 0;
          case "asset":
            return mediaId(item);
          case "richText":
            return strapiBlocksToRichText(item, warnings);
          case "enum":
            return typeof item === "string" ? values?.get(item) : void 0;
          case "component": {
            if (!isRecord(item)) return void 0;
            const component = typeof item.__component === "string" ? types.get(item.__component) : byModelId.get(field.config?.allowedComponentIds?.[0] ?? "");
            return component ? { component: component.model.apiId, data: convert2(component, item) } : void 0;
          }
          default:
            return coerceScalar(field.type, item);
        }
      };
      const converted = field.list ? arrayOf(value).map(one).filter((item) => item !== void 0) : one(value);
      if (converted !== void 0 && !(Array.isArray(converted) && converted.length === 0)) {
        data[field.apiId] = converted;
      }
    }
    return data;
  };
  const entries = /* @__PURE__ */ new Map();
  for (const type of types.values()) {
    if (type.model.kind === "component") continue;
    const singleton = type.model.kind === "singleton";
    for (const status of type.draftAndPublish ? ["draft", "published"] : ["published"]) {
      for (const locale of type.localized ? locales.map((candidate) => candidate.code) : [defaultLocale]) {
        for (let page = 1; ; page++) {
          const query = new URLSearchParams({
            status,
            populate: "*",
            ...type.localized ? { locale } : {},
            ...singleton ? {} : { "pagination[page]": String(page), "pagination[pageSize]": String(pageSize) }
          });
          let body;
          try {
            body = await get2(`${type.path}?${query}`);
          } catch (error) {
            if (singleton) break;
            throw error;
          }
          const rows = isRecord(body) ? singleton ? [body.data] : arrayOf(body.data) : [];
          for (const row of rows) {
            if (!isRecord(row) || typeof row.documentId !== "string") continue;
            let entry = entries.get(row.documentId);
            if (!entry) {
              entry = {
                id: row.documentId,
                model: type.model.apiId,
                ...typeof row.createdAt === "string" ? { createdAt: row.createdAt } : {},
                ...typeof row.updatedAt === "string" ? { updatedAt: row.updatedAt } : {},
                documents: {}
              };
              entries.set(row.documentId, entry);
            }
            const data = convert2(type, row);
            const stages = status === "draft" ? [DRAFT] : type.draftAndPublish ? [PUBLISHED] : [DRAFT, PUBLISHED];
            for (const stage of stages) {
              entry.documents[stage] ??= { "*": {} };
              const neutral = entry.documents[stage]["*"] ?? {};
              for (const { field } of type.attributes.values()) {
                if (!(field.apiId in data)) continue;
                if (!field.localized && field.apiId in neutral && locale !== defaultLocale)
                  continue;
                setValue(entry, stage, field, locale, data[field.apiId]);
              }
            }
          }
          const pagination = isRecord(body) && isRecord(body.meta) && isRecord(body.meta.pagination) ? body.meta.pagination : {};
          if (singleton || typeof pagination.pageCount !== "number" || page >= pagination.pageCount)
            break;
        }
      }
    }
  }
  return {
    bundle: makeBundle({
      source: { kind: "strapi", id: `strapi:${base}` },
      schema,
      environment: { defaultLocale, locales, stages: DEFAULT_STAGES },
      entries: [...entries.values()],
      assets: [...assets.values()]
    }),
    warnings: warnings.list()
  };
}

// ../importers/src/wordpress.ts
var first = (element, name) => element ? childrenNamed(element, name)[0] : void 0;
var text = (element, name) => textOf(first(element, name)).trim();
var MIME_TYPES = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  zip: "application/zip",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
};
function autoParagraphs(html) {
  if (/<(p|div|h[1-6]|ul|ol|blockquote|pre|table|figure)\b/i.test(html)) return html;
  return html.split(/\n\s*\n/).map((paragraph) => paragraph.trim()).filter(Boolean).map((paragraph) => `<p>${paragraph.replace(/\n/g, "<br>")}</p>`).join("");
}
function gmtDate(value) {
  if (!value || value.startsWith("0000")) return void 0;
  const iso = coerceScalar("datetime", `${value.replace(" ", "T")}Z`);
  return typeof iso === "string" ? iso : void 0;
}
function mapSchema5(channel, options) {
  const builder = new SchemaBuilder();
  const authorModel = builder.model("Author");
  const name = builder.field(authorModel, "name", "string", { required: true });
  const author = {
    model: authorModel,
    fields: {
      name,
      login: builder.field(authorModel, "login", "string", { unique: true }),
      email: builder.field(authorModel, "email", "email")
    }
  };
  builder.title(authorModel, name);
  const taxonomy = (domain, label) => {
    if (options.taxonomies === "enum") {
      const values = domain === "category" ? childrenNamed(channel, "wp:category").map((category) => ({
        value: text(category, "wp:category_nicename"),
        label: text(category, "wp:cat_name")
      })) : childrenNamed(channel, "wp:tag").map((tag) => ({
        value: text(tag, "wp:tag_slug"),
        label: text(tag, "wp:tag_name")
      }));
      return { kind: "enum", built: builder.enumeration(label, values) };
    }
    const model = builder.model(label);
    const termName = builder.field(model, "name", "string", { required: true });
    builder.title(model, termName);
    return {
      kind: "model",
      model,
      fields: {
        name: termName,
        slug: builder.field(model, "slug", "slug", { unique: true, slugSource: termName }),
        description: builder.field(model, "description", "text"),
        parent: builder.field(model, "parent", "reference", { targets: [model] })
      }
    };
  };
  const terms = {
    category: taxonomy("category", "Category"),
    post_tag: taxonomy("post_tag", "Tag")
  };
  const contentModel = (label, kind) => {
    const model = builder.model(label);
    const title = builder.field(model, "title", "string", { required: true });
    builder.title(model, title);
    const fields = {
      title,
      slug: builder.field(model, "slug", "slug", { unique: true, slugSource: title }),
      content: builder.field(model, "content", "richText"),
      excerpt: builder.field(model, "excerpt", "text"),
      date: builder.field(model, "date", "datetime", { filterable: true }),
      author: builder.field(model, "author", "reference", { targets: [author.model] }),
      featuredImage: builder.field(model, "featuredImage", "asset", { mimeTypes: ["image/*"] })
    };
    if (kind === "post") {
      for (const [key, label2] of [
        ["category", "categories"],
        ["post_tag", "tags"]
      ]) {
        const term = terms[key];
        fields[label2] = term.kind === "model" ? builder.field(model, label2, "reference", { list: true, targets: [term.model] }) : builder.field(model, label2, "enum", {
          list: true,
          enumeration: term.built.enumeration
        });
      }
      fields.sticky = builder.field(model, "sticky", "boolean");
    } else {
      fields.parent = builder.field(model, "parent", "reference", { targets: [model] });
      fields.menuOrder = builder.field(model, "menuOrder", "int");
    }
    return { model, fields };
  };
  const post4 = contentModel("Post", "post");
  const page = contentModel("Page", "page");
  return { schema: builder.build(), author, terms, post: post4, page };
}
function channelOf(xml) {
  const root = parseMarkup(xml, { xml: true });
  const channel = first(first(root, "rss"), "channel");
  if (!channel) throw new Error("This isn't a WordPress export (WXR): it has no <rss><channel>");
  return channel;
}
function importWordPress(xml, options = {}) {
  const channel = channelOf(xml);
  const locale = options.locale ?? "en";
  const warnings = new Warnings();
  const mapped = mapSchema5(channel, options);
  const entries = [];
  const published = (entry) => copyStage(entry, DRAFT, PUBLISHED);
  const newEntry = (id, model) => {
    const entry = { id, model: model.apiId, documents: { [DRAFT]: { "*": {} } } };
    entries.push(entry);
    return entry;
  };
  const set = (entry, field, value) => {
    if (field && value !== void 0 && value !== "") setValue(entry, DRAFT, field, locale, value);
  };
  const authorIds = /* @__PURE__ */ new Map();
  for (const author of childrenNamed(channel, "wp:author")) {
    const login = text(author, "wp:author_login");
    if (!login) continue;
    const id = `author:${login}`;
    authorIds.set(login, id);
    const entry = newEntry(id, mapped.author.model);
    const { fields } = mapped.author;
    set(entry, fields.name, text(author, "wp:author_display_name") || login);
    set(entry, fields.login, login);
    set(entry, fields.email, coerceScalar("email", text(author, "wp:author_email")));
    published(entry);
  }
  const termIds = {
    category: /* @__PURE__ */ new Map(),
    post_tag: /* @__PURE__ */ new Map()
  };
  const termSources = [
    ...childrenNamed(channel, "wp:category").map((term) => ({
      domain: "category",
      slug: text(term, "wp:category_nicename"),
      name: text(term, "wp:cat_name"),
      description: text(term, "wp:category_description"),
      parent: text(term, "wp:category_parent")
    })),
    ...childrenNamed(channel, "wp:tag").map((term) => ({
      domain: "post_tag",
      slug: text(term, "wp:tag_slug"),
      name: text(term, "wp:tag_name"),
      description: text(term, "wp:tag_description"),
      parent: ""
    }))
  ];
  for (const term of termSources) {
    const target = mapped.terms[term.domain];
    if (!term.slug) continue;
    if (target.kind === "enum") {
      const apiId = target.built.values.get(term.slug);
      if (apiId) termIds[term.domain].set(term.slug, apiId);
      continue;
    }
    const id = `${term.domain === "category" ? "category" : "tag"}:${term.slug}`;
    termIds[term.domain].set(term.slug, id);
    const entry = newEntry(id, target.model);
    set(entry, target.fields.name, term.name || term.slug);
    set(entry, target.fields.slug, coerceScalar("slug", term.slug));
    set(entry, target.fields.description, term.description);
    if (term.parent) set(entry, target.fields.parent, `category:${term.parent}`);
    published(entry);
  }
  const items = childrenNamed(channel, "item");
  const assets = [];
  const assetIds = /* @__PURE__ */ new Set();
  for (const item of items) {
    if (text(item, "wp:post_type") !== "attachment") continue;
    const url = text(item, "wp:attachment_url") || text(item, "guid");
    const id = text(item, "wp:post_id");
    if (!url || !id) continue;
    const meta = postMeta(item);
    const fileName = decodeURIComponent(url.split("?")[0]?.split("/").at(-1) ?? id);
    const extension = fileName.split(".").at(-1)?.toLowerCase() ?? "";
    const title = text(item, "title");
    const alt = meta.get("_wp_attachment_image_alt");
    assets.push({
      id,
      fileName,
      mimeType: MIME_TYPES[extension] ?? "application/octet-stream",
      url,
      title: title ? { [locale]: title } : {},
      alt: alt ? { [locale]: alt } : {}
    });
    assetIds.add(id);
  }
  const skippedTypes = /* @__PURE__ */ new Map();
  for (const item of items) {
    const type = text(item, "wp:post_type");
    if (type === "attachment") continue;
    const target = type === "post" ? mapped.post : type === "page" ? mapped.page : void 0;
    if (!target) {
      skippedTypes.set(type, (skippedTypes.get(type) ?? 0) + 1);
      continue;
    }
    const status = text(item, "wp:status");
    if (status === "trash" || status === "auto-draft" || status === "inherit") continue;
    const id = `${type}:${text(item, "wp:post_id")}`;
    const entry = newEntry(id, target.model);
    const { fields } = target;
    const meta = postMeta(item);
    set(entry, fields.title, text(item, "title") || "(untitled)");
    set(entry, fields.slug, coerceScalar("slug", text(item, "wp:post_name")));
    const html = textOf(first(item, "content:encoded"));
    set(
      entry,
      fields.content,
      html.trim() ? htmlToRichText(autoParagraphs(html), warnings) : void 0
    );
    set(entry, fields.excerpt, text(item, "excerpt:encoded"));
    set(entry, fields.date, gmtDate(text(item, "wp:post_date_gmt")));
    set(entry, fields.author, authorIds.get(text(item, "dc:creator")));
    const thumbnail = meta.get("_thumbnail_id");
    set(entry, fields.featuredImage, thumbnail && assetIds.has(thumbnail) ? thumbnail : void 0);
    if (type === "post") {
      for (const [domain, field] of [
        ["category", "categories"],
        ["post_tag", "tags"]
      ]) {
        const values = childrenNamed(item, "category").filter((category) => category.attrs.domain === domain).flatMap((category) => {
          const value = termIds[domain].get(category.attrs.nicename ?? "");
          return value ? [value] : [];
        });
        set(entry, fields[field], values.length > 0 ? values : void 0);
      }
      set(entry, fields.sticky, text(item, "wp:is_sticky") === "1");
    } else {
      const parent = text(item, "wp:post_parent");
      set(entry, fields.parent, parent && parent !== "0" ? `page:${parent}` : void 0);
      set(entry, fields.menuOrder, coerceScalar("int", text(item, "wp:menu_order")));
    }
    if (status === "publish") published(entry);
  }
  for (const [type, count] of skippedTypes) {
    warnings.add(`Skipped ${count} item(s) of post type "${type}"`);
  }
  const site = text(channel, "wp:base_blog_url") || text(channel, "link") || text(channel, "title");
  return {
    bundle: makeBundle({
      source: { kind: "wordpress", id: `wordpress:${site}` },
      schema: mapped.schema,
      environment: {
        defaultLocale: locale,
        locales: [{ code: locale, displayName: locale, fallbacks: [] }],
        stages: DEFAULT_STAGES
      },
      entries,
      assets
    }),
    warnings: warnings.list()
  };
}
function postMeta(item) {
  return new Map(
    childrenNamed(item, "wp:postmeta").map((meta) => [
      text(meta, "wp:meta_key"),
      text(meta, "wp:meta_value")
    ])
  );
}

// ../importers/src/sources.ts
var IMPORT_SOURCES = {
  contentful: "the JSON of `contentful space export`",
  sanity: "a dataset export's data.ndjson",
  wordpress: "a WXR file (Tools \u2192 Export)",
  strapi: "the content-type builder's /api/content-type-builder/content-types response",
  payload: "the config's collections and globals as JSON",
  hygraph: "the result of the introspection query",
  json: "any JSON sample of the content"
};
var isImportSource = (value) => value in IMPORT_SOURCES;

// ../../node_modules/.pnpm/fflate@0.8.3/node_modules/fflate/esm/index.mjs
import { createRequire } from "module";
var require2 = createRequire("/");
var _a;
var Worker;
var isMarkedAsUntransferable;
try {
  _a = require2("worker_threads"), Worker = _a.Worker, isMarkedAsUntransferable = _a.isMarkedAsUntransferable;
} catch (e) {
}
var u8 = Uint8Array;
var u16 = Uint16Array;
var i32 = Int32Array;
var fleb = new u8([
  0,
  0,
  0,
  0,
  0,
  0,
  0,
  0,
  1,
  1,
  1,
  1,
  2,
  2,
  2,
  2,
  3,
  3,
  3,
  3,
  4,
  4,
  4,
  4,
  5,
  5,
  5,
  5,
  0,
  /* unused */
  0,
  0,
  /* impossible */
  0
]);
var fdeb = new u8([
  0,
  0,
  0,
  0,
  1,
  1,
  2,
  2,
  3,
  3,
  4,
  4,
  5,
  5,
  6,
  6,
  7,
  7,
  8,
  8,
  9,
  9,
  10,
  10,
  11,
  11,
  12,
  12,
  13,
  13,
  /* unused */
  0,
  0
]);
var clim = new u8([16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]);
var freb = function(eb, start) {
  var b3 = new u16(31);
  for (var i = 0; i < 31; ++i) {
    b3[i] = start += 1 << eb[i - 1];
  }
  var r = new i32(b3[30]);
  for (var i = 1; i < 30; ++i) {
    for (var j2 = b3[i]; j2 < b3[i + 1]; ++j2) {
      r[j2] = j2 - b3[i] << 5 | i;
    }
  }
  return { b: b3, r };
};
var _a = freb(fleb, 2);
var fl = _a.b;
var revfl = _a.r;
fl[28] = 258, revfl[258] = 28;
var _b = freb(fdeb, 0);
var fd = _b.b;
var revfd = _b.r;
var rev = new u16(32768);
for (i = 0; i < 32768; ++i) {
  x = (i & 43690) >> 1 | (i & 21845) << 1;
  x = (x & 52428) >> 2 | (x & 13107) << 2;
  x = (x & 61680) >> 4 | (x & 3855) << 4;
  rev[i] = ((x & 65280) >> 8 | (x & 255) << 8) >> 1;
}
var x;
var i;
var hMap = (function(cd, mb, r) {
  var s = cd.length;
  var i = 0;
  var l3 = new u16(mb);
  for (; i < s; ++i) {
    if (cd[i])
      ++l3[cd[i] - 1];
  }
  var le2 = new u16(mb);
  for (i = 1; i < mb; ++i) {
    le2[i] = le2[i - 1] + l3[i - 1] << 1;
  }
  var co;
  if (r) {
    co = new u16(1 << mb);
    var rvb = 15 - mb;
    for (i = 0; i < s; ++i) {
      if (cd[i]) {
        var sv = i << 4 | cd[i];
        var r_1 = mb - cd[i];
        var v4 = le2[cd[i] - 1]++ << r_1;
        for (var m = v4 | (1 << r_1) - 1; v4 <= m; ++v4) {
          co[rev[v4] >> rvb] = sv;
        }
      }
    }
  } else {
    co = new u16(s);
    for (i = 0; i < s; ++i) {
      if (cd[i]) {
        co[i] = rev[le2[cd[i] - 1]++] >> 15 - cd[i];
      }
    }
  }
  return co;
});
var flt = new u8(288);
for (i = 0; i < 144; ++i)
  flt[i] = 8;
var i;
for (i = 144; i < 256; ++i)
  flt[i] = 9;
var i;
for (i = 256; i < 280; ++i)
  flt[i] = 7;
var i;
for (i = 280; i < 288; ++i)
  flt[i] = 8;
var i;
var fdt = new u8(32);
for (i = 0; i < 32; ++i)
  fdt[i] = 5;
var i;
var flm = /* @__PURE__ */ hMap(flt, 9, 0);
var flrm = /* @__PURE__ */ hMap(flt, 9, 1);
var fdm = /* @__PURE__ */ hMap(fdt, 5, 0);
var fdrm = /* @__PURE__ */ hMap(fdt, 5, 1);
var max = function(a) {
  var m = a[0];
  for (var i = 1; i < a.length; ++i) {
    if (a[i] > m)
      m = a[i];
  }
  return m;
};
var bits = function(d, p, m) {
  var o = p / 8 | 0;
  return (d[o] | d[o + 1] << 8) >> (p & 7) & m;
};
var bits16 = function(d, p) {
  var o = p / 8 | 0;
  return (d[o] | d[o + 1] << 8 | d[o + 2] << 16) >> (p & 7);
};
var shft = function(p) {
  return (p + 7) / 8 | 0;
};
var slc = function(v4, s, e) {
  if (s == null || s < 0)
    s = 0;
  if (e == null || e > v4.length)
    e = v4.length;
  return new u8(v4.subarray(s, e));
};
var ec = [
  "unexpected EOF",
  "invalid block type",
  "invalid length/literal",
  "invalid distance",
  "stream finished",
  "no stream handler",
  ,
  // determined by compression function
  "no callback",
  "invalid UTF-8 data",
  "extra field too long",
  "date not in range 1980-2099",
  "filename too long",
  "stream finishing",
  "invalid zip data"
  // determined by unknown compression method
];
var err = function(ind, msg, nt2) {
  var e = new Error(msg || ec[ind]);
  e.code = ind;
  if (Error.captureStackTrace)
    Error.captureStackTrace(e, err);
  if (!nt2)
    throw e;
  return e;
};
var inflt = function(dat, st2, buf, dict) {
  var sl = dat.length, dl = dict ? dict.length : 0;
  if (!sl || st2.f && !st2.l)
    return buf || new u8(0);
  var noBuf = !buf;
  var resize = noBuf || st2.i != 2;
  var noSt = st2.i;
  if (noBuf)
    buf = new u8(sl * 3);
  var cbuf = function(l4) {
    var bl = buf.length;
    if (l4 > bl) {
      var nbuf = new u8(Math.max(bl * 2, l4));
      nbuf.set(buf);
      buf = nbuf;
    }
  };
  var final = st2.f || 0, pos = st2.p || 0, bt2 = st2.b || 0, lm = st2.l, dm = st2.d, lbt = st2.m, dbt = st2.n;
  var tbts = sl * 8;
  do {
    if (!lm) {
      final = bits(dat, pos, 1);
      var type = bits(dat, pos + 1, 3);
      pos += 3;
      if (!type) {
        var s = shft(pos) + 4, l3 = dat[s - 4] | dat[s - 3] << 8, t = s + l3;
        if (t > sl) {
          if (noSt)
            err(0);
          break;
        }
        if (resize)
          cbuf(bt2 + l3);
        buf.set(dat.subarray(s, t), bt2);
        st2.b = bt2 += l3, st2.p = pos = t * 8, st2.f = final;
        continue;
      } else if (type == 1)
        lm = flrm, dm = fdrm, lbt = 9, dbt = 5;
      else if (type == 2) {
        var hLit = bits(dat, pos, 31) + 257, hcLen = bits(dat, pos + 10, 15) + 4;
        var tl = hLit + bits(dat, pos + 5, 31) + 1;
        pos += 14;
        var ldt = new u8(tl);
        var clt = new u8(19);
        for (var i = 0; i < hcLen; ++i) {
          clt[clim[i]] = bits(dat, pos + i * 3, 7);
        }
        pos += hcLen * 3;
        var clb = max(clt), clbmsk = (1 << clb) - 1;
        var clm = hMap(clt, clb, 1);
        for (var i = 0; i < tl; ) {
          var r = clm[bits(dat, pos, clbmsk)];
          pos += r & 15;
          var s = r >> 4;
          if (s < 16) {
            ldt[i++] = s;
          } else {
            var c = 0, n = 0;
            if (s == 16)
              n = 3 + bits(dat, pos, 3), pos += 2, c = ldt[i - 1];
            else if (s == 17)
              n = 3 + bits(dat, pos, 7), pos += 3;
            else if (s == 18)
              n = 11 + bits(dat, pos, 127), pos += 7;
            while (n--)
              ldt[i++] = c;
          }
        }
        var lt2 = ldt.subarray(0, hLit), dt2 = ldt.subarray(hLit);
        lbt = max(lt2);
        dbt = max(dt2);
        lm = hMap(lt2, lbt, 1);
        dm = hMap(dt2, dbt, 1);
      } else
        err(1);
      if (pos > tbts) {
        if (noSt)
          err(0);
        break;
      }
    }
    if (resize)
      cbuf(bt2 + 131072);
    var lms = (1 << lbt) - 1, dms = (1 << dbt) - 1;
    var lpos = pos;
    for (; ; lpos = pos) {
      var c = lm[bits16(dat, pos) & lms], sym = c >> 4;
      pos += c & 15;
      if (pos > tbts) {
        if (noSt)
          err(0);
        break;
      }
      if (!c)
        err(2);
      if (sym < 256)
        buf[bt2++] = sym;
      else if (sym == 256) {
        lpos = pos, lm = null;
        break;
      } else {
        var add = sym - 254;
        if (sym > 264) {
          var i = sym - 257, b3 = fleb[i];
          add = bits(dat, pos, (1 << b3) - 1) + fl[i];
          pos += b3;
        }
        var d = dm[bits16(dat, pos) & dms], dsym = d >> 4;
        if (!d)
          err(3);
        pos += d & 15;
        var dt2 = fd[dsym];
        if (dsym > 3) {
          var b3 = fdeb[dsym];
          dt2 += bits16(dat, pos) & (1 << b3) - 1, pos += b3;
        }
        if (pos > tbts) {
          if (noSt)
            err(0);
          break;
        }
        if (resize)
          cbuf(bt2 + 131072);
        var end = bt2 + add;
        if (bt2 < dt2) {
          var shift = dl - dt2, dend = Math.min(dt2, end);
          if (shift + bt2 < 0)
            err(3);
          for (; bt2 < dend; ++bt2)
            buf[bt2] = dict[shift + bt2];
        }
        for (; bt2 < end; ++bt2)
          buf[bt2] = buf[bt2 - dt2];
      }
    }
    st2.l = lm, st2.p = lpos, st2.b = bt2, st2.f = final;
    if (lm)
      final = 1, st2.m = lbt, st2.d = dm, st2.n = dbt;
  } while (!final);
  return bt2 != buf.length && noBuf ? slc(buf, 0, bt2) : buf.subarray(0, bt2);
};
var wbits = function(d, p, v4) {
  v4 <<= p & 7;
  var o = p / 8 | 0;
  d[o] |= v4;
  d[o + 1] |= v4 >> 8;
};
var wbits16 = function(d, p, v4) {
  v4 <<= p & 7;
  var o = p / 8 | 0;
  d[o] |= v4;
  d[o + 1] |= v4 >> 8;
  d[o + 2] |= v4 >> 16;
};
var hTree = function(d, mb) {
  var t = [];
  for (var i = 0; i < d.length; ++i) {
    if (d[i])
      t.push({ s: i, f: d[i] });
  }
  var s = t.length;
  var t2 = t.slice();
  if (!s)
    return { t: et2, l: 0 };
  if (s == 1) {
    var v4 = new u8(t[0].s + 1);
    v4[t[0].s] = 1;
    return { t: v4, l: 1 };
  }
  t.sort(function(a, b3) {
    return a.f - b3.f;
  });
  t.push({ s: -1, f: 25001 });
  var l3 = t[0], r = t[1], i0 = 0, i1 = 1, i2 = 2;
  t[0] = { s: -1, f: l3.f + r.f, l: l3, r };
  while (i1 != s - 1) {
    l3 = t[t[i0].f < t[i2].f ? i0++ : i2++];
    r = t[i0 != i1 && t[i0].f < t[i2].f ? i0++ : i2++];
    t[i1++] = { s: -1, f: l3.f + r.f, l: l3, r };
  }
  var maxSym = t2[0].s;
  for (var i = 1; i < s; ++i) {
    if (t2[i].s > maxSym)
      maxSym = t2[i].s;
  }
  var tr2 = new u16(maxSym + 1);
  var mbt = ln(t[i1 - 1], tr2, 0);
  if (mbt > mb) {
    var i = 0, dt2 = 0;
    var lft = mbt - mb, cst = 1 << lft;
    t2.sort(function(a, b3) {
      return tr2[b3.s] - tr2[a.s] || a.f - b3.f;
    });
    for (; i < s; ++i) {
      var i2_1 = t2[i].s;
      if (tr2[i2_1] > mb) {
        dt2 += cst - (1 << mbt - tr2[i2_1]);
        tr2[i2_1] = mb;
      } else
        break;
    }
    dt2 >>= lft;
    while (dt2 > 0) {
      var i2_2 = t2[i].s;
      if (tr2[i2_2] < mb)
        dt2 -= 1 << mb - tr2[i2_2]++ - 1;
      else
        ++i;
    }
    for (; i >= 0 && dt2; --i) {
      var i2_3 = t2[i].s;
      if (tr2[i2_3] == mb) {
        --tr2[i2_3];
        ++dt2;
      }
    }
    mbt = mb;
  }
  return { t: new u8(tr2), l: mbt };
};
var ln = function(n, l3, d) {
  return n.s == -1 ? Math.max(ln(n.l, l3, d + 1), ln(n.r, l3, d + 1)) : l3[n.s] = d;
};
var lc = function(c) {
  var s = c.length;
  while (s && !c[--s])
    ;
  var cl = new u16(++s);
  var cli = 0, cln = c[0], cls = 1;
  var w = function(v4) {
    cl[cli++] = v4;
  };
  for (var i = 1; i <= s; ++i) {
    if (c[i] == cln && i != s)
      ++cls;
    else {
      if (!cln && cls > 2) {
        for (; cls > 138; cls -= 138)
          w(32754);
        if (cls > 2) {
          w(cls > 10 ? cls - 11 << 5 | 28690 : cls - 3 << 5 | 12305);
          cls = 0;
        }
      } else if (cls > 3) {
        w(cln), --cls;
        for (; cls > 6; cls -= 6)
          w(8304);
        if (cls > 2)
          w(cls - 3 << 5 | 8208), cls = 0;
      }
      while (cls--)
        w(cln);
      cls = 1;
      cln = c[i];
    }
  }
  return { c: cl.subarray(0, cli), n: s };
};
var clen = function(cf, cl) {
  var l3 = 0;
  for (var i = 0; i < cl.length; ++i)
    l3 += cf[i] * cl[i];
  return l3;
};
var wfblk = function(out, pos, dat) {
  var s = dat.length;
  var o = shft(pos + 2);
  out[o] = s & 255;
  out[o + 1] = s >> 8;
  out[o + 2] = out[o] ^ 255;
  out[o + 3] = out[o + 1] ^ 255;
  for (var i = 0; i < s; ++i)
    out[o + i + 4] = dat[i];
  return (o + 4 + s) * 8;
};
var wblk = function(dat, out, final, syms, lf, df, eb, li, bs, bl, p) {
  wbits(out, p++, final);
  ++lf[256];
  var _a2 = hTree(lf, 15), dlt = _a2.t, mlb = _a2.l;
  var _b2 = hTree(df, 15), ddt = _b2.t, mdb = _b2.l;
  var _c = lc(dlt), lclt = _c.c, nlc = _c.n;
  var _d = lc(ddt), lcdt = _d.c, ndc = _d.n;
  var lcfreq = new u16(19);
  for (var i = 0; i < lclt.length; ++i)
    ++lcfreq[lclt[i] & 31];
  for (var i = 0; i < lcdt.length; ++i)
    ++lcfreq[lcdt[i] & 31];
  var _e2 = hTree(lcfreq, 7), lct = _e2.t, mlcb = _e2.l;
  var nlcc = 19;
  for (; nlcc > 4 && !lct[clim[nlcc - 1]]; --nlcc)
    ;
  var flen = bl + 5 << 3;
  var ftlen = clen(lf, flt) + clen(df, fdt) + eb;
  var dtlen = clen(lf, dlt) + clen(df, ddt) + eb + 14 + 3 * nlcc + clen(lcfreq, lct) + 2 * lcfreq[16] + 3 * lcfreq[17] + 7 * lcfreq[18];
  if (bs >= 0 && flen <= ftlen && flen <= dtlen)
    return wfblk(out, p, dat.subarray(bs, bs + bl));
  var lm, ll, dm, dl;
  wbits(out, p, 1 + (dtlen < ftlen)), p += 2;
  if (dtlen < ftlen) {
    lm = hMap(dlt, mlb, 0), ll = dlt, dm = hMap(ddt, mdb, 0), dl = ddt;
    var llm = hMap(lct, mlcb, 0);
    wbits(out, p, nlc - 257);
    wbits(out, p + 5, ndc - 1);
    wbits(out, p + 10, nlcc - 4);
    p += 14;
    for (var i = 0; i < nlcc; ++i)
      wbits(out, p + 3 * i, lct[clim[i]]);
    p += 3 * nlcc;
    var lcts = [lclt, lcdt];
    for (var it2 = 0; it2 < 2; ++it2) {
      var clct = lcts[it2];
      for (var i = 0; i < clct.length; ++i) {
        var len = clct[i] & 31;
        wbits(out, p, llm[len]), p += lct[len];
        if (len > 15)
          wbits(out, p, clct[i] >> 5 & 127), p += clct[i] >> 12;
      }
    }
  } else {
    lm = flm, ll = flt, dm = fdm, dl = fdt;
  }
  for (var i = 0; i < li; ++i) {
    var sym = syms[i];
    if (sym > 255) {
      var len = sym >> 18 & 31;
      wbits16(out, p, lm[len + 257]), p += ll[len + 257];
      if (len > 7)
        wbits(out, p, sym >> 23 & 31), p += fleb[len];
      var dst = sym & 31;
      wbits16(out, p, dm[dst]), p += dl[dst];
      if (dst > 3)
        wbits16(out, p, sym >> 5 & 8191), p += fdeb[dst];
    } else {
      wbits16(out, p, lm[sym]), p += ll[sym];
    }
  }
  wbits16(out, p, lm[256]);
  return p + ll[256];
};
var deo = /* @__PURE__ */ new i32([65540, 131080, 131088, 131104, 262176, 1048704, 1048832, 2114560, 2117632]);
var et2 = /* @__PURE__ */ new u8(0);
var dflt = function(dat, lvl, plvl, pre, post4, st2) {
  var s = st2.z || dat.length;
  var o = new u8(pre + s + 5 * (1 + Math.ceil(s / 7e3)) + post4);
  var w = o.subarray(pre, o.length - post4);
  var lst = st2.l;
  var pos = (st2.r || 0) & 7;
  if (lvl) {
    if (pos)
      w[0] = st2.r >> 3;
    var opt = deo[lvl - 1];
    var n = opt >> 13, c = opt & 8191;
    var msk_1 = (1 << plvl) - 1;
    var prev = st2.p || new u16(32768), head = st2.h || new u16(msk_1 + 1);
    var bs1_1 = Math.ceil(plvl / 3), bs2_1 = 2 * bs1_1;
    var hsh = function(i2) {
      return (dat[i2] ^ dat[i2 + 1] << bs1_1 ^ dat[i2 + 2] << bs2_1) & msk_1;
    };
    var syms = new i32(25e3);
    var lf = new u16(288), df = new u16(32);
    var lc_1 = 0, eb = 0, i = st2.i || 0, li = 0, wi = st2.w || 0, bs = 0;
    for (; i + 2 < s; ++i) {
      var hv = hsh(i);
      var imod = i & 32767, pimod = head[hv];
      prev[imod] = pimod;
      head[hv] = imod;
      if (wi <= i) {
        var rem = s - i;
        if ((lc_1 > 7e3 || li > 24576) && (rem > 423 || !lst)) {
          pos = wblk(dat, w, 0, syms, lf, df, eb, li, bs, i - bs, pos);
          li = lc_1 = eb = 0, bs = i;
          for (var j2 = 0; j2 < 286; ++j2)
            lf[j2] = 0;
          for (var j2 = 0; j2 < 30; ++j2)
            df[j2] = 0;
        }
        var l3 = 2, d = 0, ch_1 = c, dif = imod - pimod & 32767;
        if (rem > 2 && hv == hsh(i - dif)) {
          var maxn = Math.min(n, rem) - 1;
          var maxd = Math.min(32767, i);
          var ml = Math.min(258, rem);
          while (dif <= maxd && --ch_1 && imod != pimod) {
            if (dat[i + l3] == dat[i + l3 - dif]) {
              var nl = 0;
              for (; nl < ml && dat[i + nl] == dat[i + nl - dif]; ++nl)
                ;
              if (nl > l3) {
                l3 = nl, d = dif;
                if (nl > maxn)
                  break;
                var mmd = Math.min(dif, nl - 2);
                var md = 0;
                for (var j2 = 0; j2 < mmd; ++j2) {
                  var ti = i - dif + j2 & 32767;
                  var pti = prev[ti];
                  var cd = ti - pti & 32767;
                  if (cd > md)
                    md = cd, pimod = ti;
                }
              }
            }
            imod = pimod, pimod = prev[imod];
            dif += imod - pimod & 32767;
          }
        }
        if (d) {
          syms[li++] = 268435456 | revfl[l3] << 18 | revfd[d];
          var lin = revfl[l3] & 31, din = revfd[d] & 31;
          eb += fleb[lin] + fdeb[din];
          ++lf[257 + lin];
          ++df[din];
          wi = i + l3;
          ++lc_1;
        } else {
          syms[li++] = dat[i];
          ++lf[dat[i]];
        }
      }
    }
    for (i = Math.max(i, wi); i < s; ++i) {
      syms[li++] = dat[i];
      ++lf[dat[i]];
    }
    pos = wblk(dat, w, lst, syms, lf, df, eb, li, bs, i - bs, pos);
    if (!lst) {
      st2.r = pos & 7 | w[pos / 8 | 0] << 3;
      pos -= 7;
      st2.h = head, st2.p = prev, st2.i = i, st2.w = wi;
    }
  } else {
    for (var i = st2.w || 0; i < s + lst; i += 65535) {
      var e = i + 65535;
      if (e >= s) {
        w[pos / 8 | 0] = lst;
        e = s;
      }
      pos = wfblk(w, pos + 1, dat.subarray(i, e));
    }
    st2.i = s;
  }
  return slc(o, 0, pre + shft(pos) + post4);
};
var crct = /* @__PURE__ */ (function() {
  var t = new Int32Array(256);
  for (var i = 0; i < 256; ++i) {
    var c = i, k = 9;
    while (--k)
      c = (c & 1 && -306674912) ^ c >>> 1;
    t[i] = c;
  }
  return t;
})();
var crc = function() {
  var c = -1;
  return {
    p: function(d) {
      var cr = c;
      for (var i = 0; i < d.length; ++i)
        cr = crct[cr & 255 ^ d[i]] ^ cr >>> 8;
      c = cr;
    },
    d: function() {
      return ~c;
    }
  };
};
var dopt = function(dat, opt, pre, post4, st2) {
  if (!st2) {
    st2 = { l: 1 };
    if (opt.dictionary) {
      var dict = opt.dictionary.subarray(-32768);
      var newDat = new u8(dict.length + dat.length);
      newDat.set(dict);
      newDat.set(dat, dict.length);
      dat = newDat;
      st2.w = dict.length;
    }
  }
  return dflt(dat, opt.level == null ? 6 : opt.level, opt.mem == null ? st2.l ? Math.ceil(Math.max(8, Math.min(13, Math.log(dat.length))) * 1.5) : 20 : 12 + opt.mem, pre, post4, st2);
};
var mrg = function(a, b3) {
  var o = {};
  for (var k in a)
    o[k] = a[k];
  for (var k in b3)
    o[k] = b3[k];
  return o;
};
var b2 = function(d, b3) {
  return d[b3] | d[b3 + 1] << 8;
};
var b4 = function(d, b3) {
  return (d[b3] | d[b3 + 1] << 8 | d[b3 + 2] << 16 | d[b3 + 3] << 24) >>> 0;
};
var b8 = function(d, b3) {
  return b4(d, b3) + b4(d, b3 + 4) * 4294967296;
};
var wbytes = function(d, b3, v4) {
  for (; v4; ++b3)
    d[b3] = v4, v4 >>>= 8;
};
function deflateSync(data, opts) {
  return dopt(data, opts || {}, 0, 0);
}
function inflateSync(data, opts) {
  return inflt(data, { i: 2 }, opts && opts.out, opts && opts.dictionary);
}
var fltn = function(d, p, t, o) {
  for (var k in d) {
    var val = d[k], n = p + k, op = o;
    if (Array.isArray(val))
      op = mrg(o, val[1]), val = val[0];
    if (ArrayBuffer.isView(val))
      t[n] = [val, op];
    else {
      t[n += "/"] = [new u8(0), op];
      fltn(val, n, t, o);
    }
  }
};
var te2 = typeof TextEncoder != "undefined" && /* @__PURE__ */ new TextEncoder();
var td = typeof TextDecoder != "undefined" && /* @__PURE__ */ new TextDecoder();
var tds = 0;
try {
  td.decode(et2, { stream: true });
  tds = 1;
} catch (e) {
}
var dutf8 = function(d) {
  for (var r = "", i = 0; ; ) {
    var c = d[i++];
    var eb = (c > 127) + (c > 223) + (c > 239);
    if (i + eb > d.length)
      return { s: r, r: slc(d, i - 1) };
    if (!eb)
      r += String.fromCharCode(c);
    else if (eb == 3) {
      c = ((c & 15) << 18 | (d[i++] & 63) << 12 | (d[i++] & 63) << 6 | d[i++] & 63) - 65536, r += String.fromCharCode(55296 | c >> 10, 56320 | c & 1023);
    } else if (eb & 1)
      r += String.fromCharCode((c & 31) << 6 | d[i++] & 63);
    else
      r += String.fromCharCode((c & 15) << 12 | (d[i++] & 63) << 6 | d[i++] & 63);
  }
};
function strToU8(str, latin1) {
  if (latin1) {
    var ar_1 = new u8(str.length);
    for (var i = 0; i < str.length; ++i)
      ar_1[i] = str.charCodeAt(i);
    return ar_1;
  }
  if (te2)
    return te2.encode(str);
  var l3 = str.length;
  var ar = new u8(str.length + (str.length >> 1));
  var ai = 0;
  var w = function(v4) {
    ar[ai++] = v4;
  };
  for (var i = 0; i < l3; ++i) {
    if (ai + 5 > ar.length) {
      var n = new u8(ai + 8 + (l3 - i << 1));
      n.set(ar);
      ar = n;
    }
    var c = str.charCodeAt(i);
    if (c < 128 || latin1)
      w(c);
    else if (c < 2048)
      w(192 | c >> 6), w(128 | c & 63);
    else if (c > 55295 && c < 57344)
      c = 65536 + (c & 1023 << 10) | str.charCodeAt(++i) & 1023, w(240 | c >> 18), w(128 | c >> 12 & 63), w(128 | c >> 6 & 63), w(128 | c & 63);
    else
      w(224 | c >> 12), w(128 | c >> 6 & 63), w(128 | c & 63);
  }
  return slc(ar, 0, ai);
}
function strFromU8(dat, latin1) {
  if (latin1) {
    var r = "";
    for (var i = 0; i < dat.length; i += 16384)
      r += String.fromCharCode.apply(null, dat.subarray(i, i + 16384));
    return r;
  } else if (td) {
    return td.decode(dat);
  } else {
    var _a2 = dutf8(dat), s = _a2.s, r = _a2.r;
    if (r.length)
      err(8);
    return s;
  }
}
var slzh = function(d, b3) {
  return b3 + 30 + b2(d, b3 + 26) + b2(d, b3 + 28);
};
var zh = function(d, b3, z2) {
  var fnl = b2(d, b3 + 28), efl = b2(d, b3 + 30), fn = strFromU8(d.subarray(b3 + 46, b3 + 46 + fnl), !(b2(d, b3 + 8) & 2048)), es = b3 + 46 + fnl;
  var _a2 = z64hs(d, es, efl, z2, b4(d, b3 + 20), b4(d, b3 + 24), b4(d, b3 + 42)), sc = _a2[0], su = _a2[1], off = _a2[2];
  return [b2(d, b3 + 10), sc, su, fn, es + efl + b2(d, b3 + 32), off];
};
var z64hs = function(d, b3, l3, z2, sc, su, off) {
  var nsc = sc == 4294967295, nsu = su == 4294967295, noff = off == 4294967295, e = b3 + l3;
  var nf = nsc + nsu + noff;
  if (z2 && nf) {
    for (; b3 + 4 < e; b3 += 4 + b2(d, b3 + 2)) {
      if (b2(d, b3) == 1) {
        return [
          nsc ? b8(d, b3 + 4 + 8 * nsu) : sc,
          nsu ? b8(d, b3 + 4) : su,
          noff ? b8(d, b3 + 4 + 8 * (nsu + nsc)) : off,
          1
        ];
      }
    }
    if (z2 < 2)
      err(13);
  }
  return [sc, su, off, 0];
};
var exfl = function(ex) {
  var le2 = 0;
  if (ex) {
    for (var k in ex) {
      var l3 = ex[k].length;
      if (l3 > 65535)
        err(9);
      le2 += l3 + 4;
    }
  }
  return le2;
};
var wzh = function(d, b3, f, fn, u, c, ce2, co) {
  var fl2 = fn.length, ex = f.extra, col = co && co.length;
  var exl = exfl(ex);
  wbytes(d, b3, ce2 != null ? 33639248 : 67324752), b3 += 4;
  if (ce2 != null)
    d[b3++] = 20, d[b3++] = f.os;
  d[b3] = 20, b3 += 2;
  d[b3++] = f.flag << 1 | (c < 0 && 8), d[b3++] = u && 8;
  d[b3++] = f.compression & 255, d[b3++] = f.compression >> 8;
  var dt2 = new Date(f.mtime == null ? Date.now() : f.mtime), y2 = dt2.getFullYear() - 1980;
  if (y2 < 0 || y2 > 119)
    err(10);
  wbytes(d, b3, y2 << 25 | dt2.getMonth() + 1 << 21 | dt2.getDate() << 16 | dt2.getHours() << 11 | dt2.getMinutes() << 5 | dt2.getSeconds() >> 1), b3 += 4;
  if (c != -1) {
    wbytes(d, b3, f.crc);
    wbytes(d, b3 + 4, c < 0 ? -c - 2 : c);
    wbytes(d, b3 + 8, f.size);
  }
  wbytes(d, b3 + 12, fl2);
  wbytes(d, b3 + 14, exl), b3 += 16;
  if (ce2 != null) {
    wbytes(d, b3, col);
    wbytes(d, b3 + 6, f.attrs);
    wbytes(d, b3 + 10, ce2), b3 += 14;
  }
  d.set(fn, b3);
  b3 += fl2;
  if (exl) {
    for (var k in ex) {
      var exf = ex[k], l3 = exf.length;
      wbytes(d, b3, +k);
      wbytes(d, b3 + 2, l3);
      d.set(exf, b3 + 4), b3 += 4 + l3;
    }
  }
  if (col)
    d.set(co, b3), b3 += col;
  return b3;
};
var wzf = function(o, b3, c, d, e) {
  wbytes(o, b3, 101010256);
  wbytes(o, b3 + 8, c);
  wbytes(o, b3 + 10, c);
  wbytes(o, b3 + 12, d);
  wbytes(o, b3 + 16, e);
};
function zipSync(data, opts) {
  if (!opts)
    opts = {};
  var r = {};
  var files = [];
  fltn(data, "", r, opts);
  var o = 0;
  var tot = 0;
  for (var fn in r) {
    var _a2 = r[fn], file = _a2[0], p = _a2[1];
    var compression = p.level == 0 ? 0 : 8;
    var f = strToU8(fn), s = f.length;
    var com = p.comment, m = com && strToU8(com), ms = m && m.length;
    var exl = exfl(p.extra);
    if (s > 65535)
      err(11);
    var d = compression ? deflateSync(file, p) : file, l3 = d.length;
    var c = crc();
    c.p(file);
    files.push(mrg(p, {
      size: file.length,
      crc: c.d(),
      c: d,
      f,
      m,
      u: s != fn.length || m && com.length != ms,
      o,
      compression
    }));
    o += 30 + s + exl + l3;
    tot += 76 + 2 * (s + exl) + (ms || 0) + l3;
  }
  var out = new u8(tot + 22), oe = o, cdl = tot - o;
  for (var i = 0; i < files.length; ++i) {
    var f = files[i];
    wzh(out, f.o, f, f.f, f.u, f.c.length);
    var badd = 30 + f.f.length + exfl(f.extra);
    out.set(f.c, f.o + badd);
    wzh(out, o, f, f.f, f.u, f.c.length, f.o, f.m), o += 16 + badd + (f.m ? f.m.length : 0);
  }
  wzf(out, o, files.length, cdl, oe);
  return out;
}
function unzipSync(data, opts) {
  var files = {};
  var e = data.length - 22;
  for (; b4(data, e) != 101010256; --e) {
    if (!e || data.length - e > 65558)
      err(13);
  }
  ;
  var c = b2(data, e + 8);
  if (!c)
    return {};
  var o = b4(data, e + 16);
  var z2 = b4(data, e - 20) == 117853008;
  if (z2) {
    var ze2 = b4(data, e - 12);
    z2 = b4(data, ze2) == 101075792;
    if (z2) {
      c = b4(data, ze2 + 32);
      o = b4(data, ze2 + 48);
    }
  }
  var fltr = opts && opts.filter;
  for (var i = 0; i < c; ++i) {
    var _a2 = zh(data, o, z2), c_2 = _a2[0], sc = _a2[1], su = _a2[2], fn = _a2[3], no = _a2[4], off = _a2[5], b3 = slzh(data, off);
    o = no;
    if (!fltr || fltr({
      name: fn,
      size: sc,
      originalSize: su,
      compression: c_2
    })) {
      if (!c_2)
        files[fn] = slc(data, b3, b3 + sc);
      else if (c_2 == 8)
        files[fn] = inflateSync(data.subarray(b3, b3 + sc), { out: new u8(su) });
      else
        err(14, "unknown compression type " + c_2);
    }
  }
  return files;
}

// ../importers/src/zip.ts
function zipFiles(files) {
  return zipSync(
    Object.fromEntries(
      Object.entries(files).map(([path, bytes]) => [
        path,
        [bytes, { level: path.startsWith("assets/") ? 0 : 6 }]
      ])
    )
  );
}
function unzipFiles(bytes) {
  const files = Object.fromEntries(
    Object.entries(unzipSync(bytes)).filter(([path]) => !path.endsWith("/"))
  );
  if (files["manifest.json"]) return files;
  const nested = Object.keys(files).find((path) => path.endsWith("/manifest.json"));
  if (!nested) return files;
  const root = nested.slice(0, -"manifest.json".length);
  return Object.fromEntries(
    Object.entries(files).filter(([path]) => path.startsWith(root)).map(([path, file]) => [path.slice(root.length), file])
  );
}

// src/bundleIo.ts
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { gunzipSync } from "node:zlib";
async function readDirectory(root) {
  const files = {};
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    files[relative(root, path).split(sep).join("/")] = await readFile(path);
  }
  return files;
}
async function readBundlePath(path) {
  const info = await stat(path);
  return readBundle(
    info.isDirectory() ? await readDirectory(path) : unzipFiles(await readFile(path))
  );
}
async function writeBundlePath(path, bundle) {
  const files = bundleFiles(bundle);
  if (path.endsWith(".zip")) {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, zipFiles(files));
    return;
  }
  for (const [name, bytes] of Object.entries(files)) {
    const target = join(path, ...name.split("/"));
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes);
  }
}
function untarGz(bytes) {
  const tar = gunzipSync(bytes);
  const decoder2 = new TextDecoder();
  const text2 = (start, length) => decoder2.decode(tar.subarray(start, start + length)).replace(/\0.*$/s, "");
  const files = {};
  let longName;
  for (let offset = 0; offset + 512 <= tar.length; ) {
    const name = text2(offset, 100);
    if (!name) break;
    const size = Number.parseInt(text2(offset + 124, 12).trim() || "0", 8);
    const type = text2(offset + 156, 1);
    const prefix = text2(offset + 345, 155);
    const body = tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      longName = /\d+ path=([^\n]*)\n/.exec(decoder2.decode(body))?.[1];
      continue;
    }
    const path = longName ?? (prefix ? `${prefix}/${name}` : name);
    longName = void 0;
    if (type !== "0" && type !== "") continue;
    files[path.split("/").slice(1).join("/")] = body;
  }
  return files;
}

// src/download.ts
import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import zlib from "node:zlib";
var DownloadError = class extends Error {
  constructor(message, refused = false) {
    super(message);
    this.refused = refused;
  }
};
var TIMEOUT_MS = 6e4;
var MAX_REDIRECTS = 5;
var systemResolver = (hostname) => lookup(hostname, { all: true, verbatim: true });
var DECODERS = {
  gzip: zlib.createGunzip,
  "x-gzip": zlib.createGunzip,
  deflate: zlib.createInflate,
  br: zlib.createBrotliDecompress
};
function checkedUrl(text2, base, allowPrivate) {
  if (!URL.canParse(text2, base)) throw new DownloadError(`"${text2}" isn't a URL`);
  const url = new URL(text2, base);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new DownloadError(`${url.protocol} addresses aren't downloaded, only http and https`);
  }
  if (url.username || url.password) {
    throw new DownloadError("the address has a user name or password in it");
  }
  const reason = allowPrivate ? void 0 : blockedHostReason(url.hostname);
  if (reason) throw new DownloadError(reason, true);
  return url;
}
function get(url, options, signal) {
  const resolve4 = options.resolve ?? systemResolver;
  const checkedLookup = (hostname, { all }, callback) => {
    resolve4(hostname).then(
      (answers) => {
        const [first2] = answers;
        const blocked = options.allowPrivate ? void 0 : answers.find(({ address }) => blockedHostReason(address));
        if (blocked) {
          const message = `${hostname} resolves to ${blocked.address}, a private address`;
          callback(new DownloadError(message, true), "", 0);
        } else if (!first2) callback(new DownloadError(`${hostname} has no address`), "", 0);
        else if (all) callback(null, answers);
        else callback(null, first2.address, first2.family);
      },
      (error) => callback(error, "", 0)
    );
  };
  return new Promise((resolveResponse, reject) => {
    (url.protocol === "https:" ? https : http).get(
      url,
      { lookup: checkedLookup, signal, headers: { "Accept-Encoding": "identity" } },
      resolveResponse
    ).on("error", reject);
  });
}
async function readBody(response, maxBytes) {
  const tooLarge = () => new DownloadError(`the file is over ${maxBytes / 1024 / 1024} MB`);
  if (Number(response.headers["content-length"] ?? 0) > maxBytes) throw tooLarge();
  const decoder2 = DECODERS[response.headers["content-encoding"]?.trim().toLowerCase() ?? ""]?.();
  if (decoder2) response.on("error", (error) => decoder2.destroy(error));
  const body = decoder2 ? response.pipe(decoder2) : response;
  const chunks = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.byteLength;
    if (size > maxBytes) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}
async function download(address, options) {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  try {
    let url = checkedUrl(address, void 0, options.allowPrivate);
    for (let redirects = 0; ; redirects++) {
      const response = await get(url, options, signal);
      try {
        const status = response.statusCode ?? 0;
        const { location } = response.headers;
        if (status >= 300 && status < 400 && location) {
          if (redirects === MAX_REDIRECTS) throw new DownloadError("too many redirects");
          url = checkedUrl(location, url, options.allowPrivate);
          continue;
        }
        if (status < 200 || status >= 300) throw new DownloadError(`the server answered ${status}`);
        return await readBody(response, options.maxBytes ?? Number.POSITIVE_INFINITY);
      } finally {
        if (!response.complete) response.destroy();
      }
    }
  } catch (error) {
    if (error instanceof DownloadError) throw error;
    if (signal.aborted) throw new DownloadError(`no answer within ${TIMEOUT_MS / 1e3} seconds`);
    throw new DownloadError(error instanceof Error ? error.message : String(error));
  }
}

// src/transferApi.ts
var fetchExportHeader = (remote) => call(remote, "/management/v1/export");
async function pageThrough(remote, path, key, onPage) {
  const items = [];
  let cursor = null;
  for (; ; ) {
    const query = new URLSearchParams({ limit: "100", ...cursor ? { cursor } : {} });
    const page = await call(remote, `${path}?${query}`);
    items.push(...page[key] ?? []);
    onPage?.(items.length);
    if (page.isDone) return items;
    cursor = page.continueCursor;
  }
}
var exportEntries = (remote, onPage) => pageThrough(remote, "/management/v1/export/entries", "entries", onPage);
var exportAssets = (remote) => pageThrough(remote, "/management/v1/export/assets", "assets");
var exportTerms = (remote) => pageThrough(remote, "/management/v1/export/terms", "terms");
var importTerms = (remote, source, terms) => call(remote, "/management/v1/import/terms", {
  method: "POST",
  body: JSON.stringify({ source, terms })
});
var importSegments = (remote, body) => call(remote, "/management/v1/import/segments", {
  method: "POST",
  body: JSON.stringify(body)
});
var importEntries = (remote, body) => call(remote, "/management/v1/import/entries", {
  method: "POST",
  body: JSON.stringify(body)
});
var lookupAssets = (remote, source, assets) => call(remote, "/management/v1/import/assets/lookup", {
  method: "POST",
  body: JSON.stringify({ source, assets })
});
async function uploadAsset(remote, source, asset, bytes) {
  const { url } = await call(remote, "/management/v1/import/assets/upload-url", {
    method: "POST"
  });
  const upload = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": asset.mimeType },
    body: bytes
  });
  if (!upload.ok)
    throw new ApiError(upload.status, "UPLOAD_FAILED", `Uploading ${asset.fileName} failed`);
  const { storageId } = await upload.json();
  return await call(remote, "/management/v1/import/assets", {
    method: "POST",
    body: JSON.stringify({
      source,
      storageId,
      asset: {
        id: asset.id,
        fileName: asset.fileName,
        alt: asset.alt,
        title: asset.title,
        ...asset.focalPoint ? { focalPoint: asset.focalPoint } : {},
        ...asset.visibility ? { visibility: asset.visibility } : {}
      }
    })
  });
}

// src/transfer.ts
var TRANSFER_USAGE = `Export and import:
  zelto export --out <bundle.zip|dir> [--no-assets]
      Writes the token's environment (schema, locales, taxonomy terms, entries in the token's
      stages with their place in hierarchies, assets) as a bundle. The token needs content:read.
  zelto import <bundle.zip|dir> [--project <slug>] [--env <apiId>] [--dry-run] [--yes]
      Adds the bundle's models, fields and taxonomies to the token's environment, then its
      assets, taxonomy terms (matched by apiId) and entries. Importing the same bundle again
      resumes: what was imported is skipped. The token needs schema:write and every content
      permission.
  zelto import --from <source> [<file>] [options]
      Converts another CMS's export and imports it; with --out, only writes the bundle.
      Sources: ${Object.entries(IMPORT_SOURCES).filter(([source]) => source !== "json").map(([source]) => source).join(", ")}.

Import options:
  --project, --env       Refuse unless the token's environment is this project/environment
  --dry-run              Show the changes and check the entries; change nothing
  --yes                  Import without asking
  --locale <from=to>     Import the bundle's locale <from> as <to> (repeatable)
  --batch <n>            Entries per request (default 25)
  --out <path>           With --from: write the converted bundle instead of importing
  --allow-private-assets Also download asset files from this machine or a private network;
                         without it, only from public addresses
  --source-url <url>     strapi, hygraph, payload: the source's server or Content API endpoint
  --source-token <t>     Its token (payload: the Authorization value, e.g. "users API-Key \u2026")
  --payload-config <f>   payload: the config's collections and globals as JSON
  --source-locale <code> wordpress, sanity: the locale the content is in (default en)
  --taxonomies enum      wordpress: categories and tags as enumerations instead of models`;
var encoder2 = new TextEncoder();
function remoteOf(values) {
  const url = values.url ?? process.env.ZELTO_URL;
  const token = values.token ?? process.env.ZELTO_TOKEN;
  if (!url || !token) {
    throw new Error(
      "Set the deployment URL and a token: --url and --token, or ZELTO_URL and ZELTO_TOKEN."
    );
  }
  return { url, token };
}
var MAX_ASSET_BYTES = 100 * 1024 * 1024;
function assetDownloads(options) {
  const failures = [];
  let refused = false;
  return {
    /** The asset's file; null when it can't be had. */
    async fetch(asset, url) {
      try {
        return await download(url, options);
      } catch (error) {
        if (!(error instanceof DownloadError)) throw error;
        failures.push(`${asset.fileName}: ${error.message}`);
        refused ||= error.refused;
        return null;
      }
    },
    report(log) {
      for (const failure of failures.slice(0, 20)) log(`  ${failure}`);
      if (failures.length > 20) log(`  \u2026 and ${failures.length - 20} more`);
      if (refused) {
        log(
          "Asset files aren't downloaded from this machine or a private network. If you trust where this export comes from, run it again with --allow-private-assets."
        );
      }
    }
  };
}
async function embedAssetFiles(bundle, options, log) {
  await finalizeAssetFiles(bundle);
  const downloads = assetDownloads(options);
  let missing = 0;
  for (const asset of bundle.assets) {
    if (asset.file || !asset.url) continue;
    const bytes = await downloads.fetch(asset, asset.url);
    if (!bytes) {
      missing++;
      continue;
    }
    await addAssetFile(bundle, asset, bytes);
    delete asset.url;
  }
  if (missing > 0)
    log(`${missing} asset file(s) couldn't be downloaded; their URLs stay in the bundle.`);
  downloads.report(log);
}
async function runExport(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      out: { type: "string" },
      "no-assets": { type: "boolean", default: false },
      url: { type: "string" },
      token: { type: "string" }
    }
  });
  if (!values.out) {
    console.error("Say where to write the bundle: --out ./bundle.zip");
    return 1;
  }
  const remote = remoteOf(values);
  const header = await fetchExportHeader(remote);
  const where = `${header.project ?? "project"}/${header.environment}`;
  console.log(
    `Exporting ${where} (schema version ${header.schemaVersion}, stages ${header.stages.join(", ")})\u2026`
  );
  const entries = await exportEntries(
    remote,
    (count) => process.stdout.write(`\r  ${count} entries`)
  );
  process.stdout.write("\n");
  const assets = await exportAssets(remote);
  const terms = await exportTerms(remote);
  const bundle = {
    manifest: makeManifest(
      {
        kind: "zelto",
        id: `zelto:${where}`,
        ...header.project ? { project: header.project } : {},
        environment: header.environment,
        schemaVersion: header.schemaVersion
      },
      { schema: header.snapshot, entries, assets, terms }
    ),
    schema: header.snapshot,
    environment: header.settings,
    entries,
    assets,
    terms,
    files: {}
  };
  if (!values["no-assets"]) {
    await embedAssetFiles(bundle, { allowPrivate: true }, (line) => console.log(line));
  }
  await writeBundlePath(values.out, bundle);
  console.log(
    `Wrote ${entries.length} entries, ${assets.length} assets, ${terms.length} taxonomy terms and ${header.snapshot.models.length} models to ${values.out}.`
  );
  return 0;
}
async function convert(source, file, values) {
  const text2 = async () => {
    if (!file)
      throw new Error(`Give the ${source} export's file: zelto import --from ${source} <file>`);
    return await readFile2(file, "utf8");
  };
  const sourceUrl = typeof values["source-url"] === "string" ? values["source-url"] : void 0;
  const sourceToken = typeof values["source-token"] === "string" ? values["source-token"] : void 0;
  const sourceLocale = typeof values["source-locale"] === "string" ? values["source-locale"] : void 0;
  const needUrl = () => {
    if (!sourceUrl) throw new Error(`Give the ${source} server: --source-url`);
    return sourceUrl;
  };
  switch (source) {
    case "contentful":
      return importContentful(JSON.parse(await text2()));
    case "wordpress":
      return importWordPress(await text2(), {
        ...sourceLocale ? { locale: sourceLocale } : {},
        ...values.taxonomies === "enum" ? { taxonomies: "enum" } : {}
      });
    case "sanity": {
      if (file?.endsWith(".tar.gz") || file?.endsWith(".tgz")) {
        const files = untarGz(await readFile2(file));
        const ndjson = files["data.ndjson"];
        if (!ndjson) throw new Error("The Sanity export has no data.ndjson");
        return importSanity(new TextDecoder().decode(ndjson), {
          files,
          ...sourceLocale ? { locale: sourceLocale } : {}
        });
      }
      return importSanity(await text2(), sourceLocale ? { locale: sourceLocale } : {});
    }
    case "strapi":
      return await importStrapi({ url: needUrl(), token: sourceToken ?? "" });
    case "hygraph":
      return await importHygraph({
        endpoint: needUrl(),
        ...sourceToken ? { token: sourceToken } : {}
      });
    case "payload": {
      const configPath = values["payload-config"];
      if (typeof configPath !== "string")
        throw new Error("Give the Payload config as JSON: --payload-config");
      const config = JSON.parse(await readFile2(configPath, "utf8"));
      return await importPayload({
        config,
        ...file ? { dump: JSON.parse(await text2()) } : { url: needUrl() },
        ...sourceToken ? { token: sourceToken } : {}
      });
    }
    default:
      throw new Error(`Unknown source "${source}"`);
  }
}
function batches(entries, size) {
  const result = [];
  let current = [];
  let bytes = 0;
  for (const entry of entries) {
    const entryBytes = encoder2.encode(JSON.stringify(entry)).byteLength;
    if (current.length > 0 && (current.length >= size || bytes + entryBytes > 15e5)) {
      result.push(current);
      current = [];
      bytes = 0;
    }
    current.push(entry);
    bytes += entryBytes;
  }
  if (current.length > 0) result.push(current);
  return result;
}
async function sha256Base64(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Buffer.from(digest).toString("base64");
}
function checkEntries(bundle, snapshot) {
  const problems = [];
  for (const entry of bundle.entries) {
    const model = snapshot.models.find(
      (candidate) => candidate.apiId === entry.model && candidate.kind !== "component"
    );
    if (!model) {
      problems.push(`${entry.id}: there's no model "${entry.model}"`);
      continue;
    }
    for (const [stage, documents] of Object.entries(withBundleItemIds(snapshot, entry).documents)) {
      const codes = Object.keys(documents).filter((locale) => locale !== NEUTRAL_LOCALE);
      const defaultLocale = bundle.environment.defaultLocale;
      const primary = codes.includes(defaultLocale) ? defaultLocale : codes[0] ?? defaultLocale;
      for (const locale of codes.length > 0 ? codes : [primary]) {
        const result = validateEntryData(
          model,
          snapshot,
          bundleLocaleView(snapshot, model, documents, locale, primary),
          { mode: stage === "DRAFT" ? "draft" : "publish" }
        );
        if (!result.ok) {
          const [first2] = result.errors;
          problems.push(
            `${entry.id} (${stage}${codes.length > 0 ? `, ${locale}` : ""}): ${first2?.path}: ${first2?.message}`
          );
        }
      }
    }
  }
  return problems;
}
async function runImport(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      from: { type: "string" },
      out: { type: "string" },
      project: { type: "string" },
      env: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      yes: { type: "boolean", default: false },
      locale: { type: "string", multiple: true, default: [] },
      batch: { type: "string", default: "25" },
      "allow-private-assets": { type: "boolean", default: false },
      "source-url": { type: "string" },
      "source-token": { type: "string" },
      "source-locale": { type: "string" },
      "payload-config": { type: "string" },
      taxonomies: { type: "string" },
      url: { type: "string" },
      token: { type: "string" }
    }
  });
  const log = (line) => console.log(line);
  const downloadOptions = {
    allowPrivate: values["allow-private-assets"],
    maxBytes: MAX_ASSET_BYTES
  };
  const [path] = positionals;
  let bundle;
  if (values.from) {
    if (!isImportSource(values.from) || values.from === "json") {
      console.error(
        `Unknown source "${values.from}". Sources: ${Object.keys(IMPORT_SOURCES).filter((source2) => source2 !== "json").join(", ")}.`
      );
      return 1;
    }
    const result = await convert(values.from, path, values);
    bundle = result.bundle;
    log(
      `Converted the ${values.from} export: ${bundle.schema.models.length} models, ${bundle.entries.length} entries, ${bundle.assets.length} assets.`
    );
    for (const warning of result.warnings) log(`  ! ${warning}`);
    if (values.out) {
      await embedAssetFiles(bundle, downloadOptions, log);
      await writeBundlePath(values.out, bundle);
      log(`Wrote the bundle to ${values.out}.`);
      return 0;
    }
  } else {
    if (!path) {
      console.error(`Give the bundle to import.

${TRANSFER_USAGE}`);
      return 1;
    }
    bundle = await readBundlePath(path);
  }
  const remote = remoteOf(values);
  const [live, target] = await Promise.all([fetchSchema(remote), fetchExportHeader(remote)]);
  const where = `${live.project ?? "project"}/${live.environment}`;
  if (values.project && values.project !== live.project || values.env && values.env !== live.environment) {
    console.error(
      `The token is for ${where}, not ${values.project ?? live.project}/${values.env ?? live.environment}.`
    );
    return 1;
  }
  const merge = mergeSchemas(live.snapshot, bundle.schema);
  if (merge.conflicts.length > 0) {
    console.error(`The bundle's schema doesn't fit ${where}:`);
    for (const conflict of merge.conflicts) console.error(`  ${conflict}`);
    return 1;
  }
  const localeMap = {};
  for (const pair of values.locale) {
    const [from, to] = pair.split("=");
    if (!from || !to) {
      console.error(`--locale takes <from>=<to>, like en-US=en; got "${pair}"`);
      return 1;
    }
    localeMap[from] = to;
  }
  const targetLocales = new Set(target.settings.locales.map((locale) => locale.code));
  const missingLocales = bundle.environment.locales.map((locale) => locale.code).filter((code) => !targetLocales.has(localeMap[code] ?? code));
  const targetStages = new Set(target.settings.stages.map((stage) => stage.apiId));
  const missingStages = [
    ...new Set(bundle.entries.flatMap((entry) => Object.keys(entry.documents)))
  ].filter((stage) => !targetStages.has(stage));
  log(
    `Import of ${bundle.manifest.source.kind} bundle "${bundle.manifest.source.id}" into ${where}:`
  );
  if (merge.ops.length === 0) log("  The schema already has every model and field.");
  else {
    log(`  Schema changes (schema version ${live.schemaVersion}):`);
    for (const op of merge.ops) log(`    ${describeOp(op, live.snapshot, merge.desired)}`);
  }
  const byModel = /* @__PURE__ */ new Map();
  for (const entry of bundle.entries) byModel.set(entry.model, (byModel.get(entry.model) ?? 0) + 1);
  log(
    `  Entries: ${[...byModel].map(([model, count]) => `${count} ${model}`).join(", ") || "none"}`
  );
  log(
    `  Published: ${bundle.entries.filter((entry) => Object.keys(entry.documents).some((stage) => stage !== "DRAFT")).length}`
  );
  log(`  Assets: ${bundle.assets.length}`);
  if (bundle.terms?.length) log(`  Taxonomy terms: ${bundle.terms.length}`);
  if (missingLocales.length > 0) {
    log(
      `  ! ${where} has no locale ${missingLocales.join(", ")}: content in it is left out. Add the locale under Settings \u2192 Locales, or map it with --locale ${missingLocales[0]}=${target.settings.defaultLocale}.`
    );
  }
  if (missingStages.length > 0)
    log(`  ! ${where} has no stage ${missingStages.join(", ")}: content in it is left out.`);
  if (values["dry-run"]) {
    const problems = checkEntries(bundle, merge.desired);
    if (problems.length === 0) log("Every entry is valid. Nothing was changed (dry run).");
    else {
      log(`${problems.length} problem(s) the import would run into:`);
      for (const problem of problems.slice(0, 20)) log(`  ${problem}`);
      if (problems.length > 20) log(`  \u2026 and ${problems.length - 20} more`);
      log("Nothing was changed (dry run).");
    }
    return 0;
  }
  if (!values.yes) {
    if (!process.stdin.isTTY) {
      console.error("Refusing to import without --yes.");
      return 1;
    }
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await prompt.question(`Type "${live.environment}" to import: `);
    prompt.close();
    if (answer.trim() !== live.environment) {
      console.error("Not imported.");
      return 1;
    }
  }
  if (merge.ops.length > 0) {
    const applied = await applyPlan(remote, {
      baseSchemaVersion: live.schemaVersion,
      ops: merge.ops,
      title: `Import from ${bundle.manifest.source.kind}: ${merge.ops.length} change(s)`,
      confirmDestructive: false
    });
    log(`Applied the schema changes (schema version ${applied.schemaVersion}).`);
  }
  const source = bundle.manifest.source.id;
  const known = /* @__PURE__ */ new Map();
  for (let index = 0; index < bundle.assets.length; index += 100) {
    const found = await lookupAssets(
      remote,
      source,
      bundle.assets.slice(index, index + 100).map((asset) => ({ id: asset.id }))
    );
    for (const [id, assetId] of Object.entries(found)) known.set(id, assetId);
  }
  const downloads = assetDownloads(downloadOptions);
  let uploaded = 0;
  let failedAssets = 0;
  for (const asset of bundle.assets) {
    if (known.has(asset.id)) continue;
    const bytes = (asset.file ? bundle.files[asset.file] : void 0) ?? (asset.url ? await downloads.fetch(asset, asset.url) : null);
    if (!bytes) {
      failedAssets++;
      continue;
    }
    const same = await lookupAssets(remote, source, [
      { id: asset.id, sha256: await sha256Base64(bytes) }
    ]);
    if (!same[asset.id]) {
      await uploadAsset(remote, source, asset, bytes);
      uploaded++;
    }
  }
  log(
    `Assets: ${uploaded} uploaded, ${bundle.assets.length - uploaded - failedAssets} already there${failedAssets ? `, ${failedAssets} without a file` : ""}.`
  );
  downloads.report(log);
  const segments = bundle.environment.segments ?? [];
  if (segments.length > 0 || bundle.environment.maxVariantsPerEntry !== void 0) {
    const counts = await importSegments(remote, {
      segments,
      ...bundle.environment.maxVariantsPerEntry !== void 0 ? { maxVariantsPerEntry: bundle.environment.maxVariantsPerEntry } : {}
    });
    log(`Segments: ${counts.created} created, ${counts.matched} already there.`);
  }
  const terms = orderTerms(bundle.terms ?? []);
  if (terms.length > 0) {
    const counts = { created: 0, matched: 0, skipped: 0, failed: 0 };
    const failedTerms = [];
    for (let index = 0; index < terms.length; index += 200) {
      for (const result of await importTerms(remote, source, terms.slice(index, index + 200))) {
        counts[result.status]++;
        if (result.status === "failed") failedTerms.push(`${result.id}: ${result.error}`);
      }
    }
    log(
      `Taxonomy terms: ${counts.created} created, ${counts.matched} matched by apiId, ${counts.skipped} already there, ${counts.failed} failed.`
    );
    for (const failure of failedTerms.slice(0, 20)) log(`  ${failure}`);
  }
  const size = Math.min(Math.max(Number(values.batch) || 25, 1), 50);
  const failures = [];
  for (const pass of ["create", "link"]) {
    const counts = { created: 0, linked: 0, skipped: 0, failed: 0 };
    const failed = new Set(failures.map((failure) => failure.id));
    const entries = bundle.entries.filter((entry) => !failed.has(entry.id));
    let done = 0;
    for (const batch of batches(entries, pass === "link" ? Math.ceil(size / 2) : size)) {
      const results = await importEntries(remote, {
        source,
        pass,
        entries: batch,
        locales: localeMap
      });
      for (const result of results) {
        counts[result.status]++;
        if (result.status === "failed") failures.push(result);
      }
      done += batch.length;
      process.stdout.write(
        `\r  ${pass === "create" ? "Creating" : "Linking and publishing"}: ${done}/${entries.length}`
      );
    }
    process.stdout.write("\n");
    log(
      pass === "create" ? `Entries: ${counts.created} created, ${counts.skipped} already there, ${counts.failed} failed.` : `Links and publishing: ${counts.linked} done, ${counts.skipped} with nothing to do, ${counts.failed} failed.`
    );
  }
  if (failures.length > 0) {
    log("Failed:");
    for (const failure of failures.slice(0, 20)) log(`  ${failure.id}: ${failure.error}`);
    if (failures.length > 20) log(`  \u2026 and ${failures.length - 20} more`);
    log("Fix them and run the same import again: what was imported is skipped.");
    return 1;
  }
  log(`Imported into ${where}.`);
  return 0;
}

// src/environments.ts
var ENV_USAGE = `Environments:
  zelto env list
      The project's environments and aliases. Needs content:read.
  zelto env clone <from> <apiId> [--display-name <name>] [--content] [--versions] [--no-wait]
      Copies an environment's schema and settings (with --content its entries and assets, with
      --versions their history) into a new environment, and waits for the copy. Needs
      settings:write; cloning another environment than the token's needs environments:manage.
  zelto env promote <alias> <environment>
      Points an alias (e.g. production) at an environment; creates the alias when it's new.
      Needs settings:write, plus environments:manage unless the alias and the environment are
      both the token's own environment.
  zelto env rollback <alias>
      Points an alias back at the environment it pointed at before. Needs settings:write, plus
      environments:manage (the previous environment is another one).
  zelto env diff <from> <to> [--changeset]
      What would change in <to>'s schema to match <from>'s; with --changeset, saves that as a
      draft changeset in <to> to review and apply in the Studio (needs schema:write).

Persisted queries:
  zelto queries push <file.graphql|dir>... [--prune] [--manifest <out.json>]
      Registers each file's query under the SHA-256 of its text, named after the file. --prune
      deletes registered queries that aren't pushed; --manifest writes { name: hash }. Needs
      settings:write.
  zelto queries list`;
var post2 = (remote, path, body) => call(remote, `/management/v1/${path}`, { method: "POST", body: JSON.stringify(body) });
async function runEnv(argv) {
  const { values, positionals } = parseArgs2({
    args: argv,
    allowPositionals: true,
    options: {
      url: { type: "string" },
      token: { type: "string" },
      "display-name": { type: "string" },
      content: { type: "boolean", default: false },
      versions: { type: "boolean", default: false },
      "no-wait": { type: "boolean", default: false },
      changeset: { type: "boolean", default: false }
    }
  });
  const remote = remoteOf(values);
  const [command, first2, second] = positionals;
  if (command === "list") {
    const { environments, aliases } = await listEnvironments(remote);
    for (const environment of environments) {
      const tags = [
        ...environment.isPrimary ? ["primary"] : [],
        ...environment.aliases.map((alias) => `alias ${alias}`)
      ];
      console.log(
        `${environment.apiId.padEnd(20)} ${environment.displayName.padEnd(24)} schema v${environment.schemaVersion}${tags.length > 0 ? `  (${tags.join(", ")})` : ""}`
      );
    }
    for (const alias of aliases) {
      console.log(
        `alias ${alias.name} \u2192 ${alias.environment}${alias.previousEnvironment ? ` (before: ${alias.previousEnvironment})` : ""}`
      );
    }
    return 0;
  }
  if (command === "clone" && first2 && second) {
    const started = await cloneEnvironment(remote, {
      from: first2,
      apiId: second,
      ...values["display-name"] ? { displayName: values["display-name"] } : {},
      includeContent: values.content,
      includeVersions: values.versions
    });
    console.log(`Cloning ${first2} into ${started.environment.apiId}\u2026`);
    let clone = started.clone;
    while (clone.status === "running" && !values["no-wait"]) {
      await sleep(2e3);
      clone = await cloneStatus(remote, clone.id);
      const copied = Object.entries(clone.copied).map(([kind, count]) => `${count} ${kind}`).join(", ");
      console.log(`  ${clone.phase}${copied ? `: ${copied}` : ""}`);
    }
    if (clone.status === "failed") {
      console.error(`The clone failed: ${clone.error ?? "unknown error"}`);
      return 1;
    }
    console.log(
      clone.status === "done" ? `${started.environment.apiId} is ready.` : `Still copying; check with \`zelto env list\`.`
    );
    return 0;
  }
  if (command === "promote" && first2 && second || command === "rollback" && first2) {
    const result = command === "promote" && second ? await promoteAlias(remote, first2, second) : await rollbackAlias(remote, first2);
    console.log(
      `${result.alias} \u2192 ${result.environment}${result.previousEnvironment ? ` (was ${result.previousEnvironment}; \`zelto env rollback ${result.alias}\` undoes it)` : ""}`
    );
    return 0;
  }
  if (command === "diff" && first2 && second) {
    if (values.changeset) {
      const result = await proposeSchemaDiff(remote, {
        from: first2,
        to: second,
        title: `Match ${first2}`
      });
      console.log(
        result.changesetId ? `Saved ${result.ops} change(s) as a draft changeset in ${second} (${result.changesetId})${result.destructive ? "; some delete or move content" : ""}. Review and apply it in the Studio.` : `${second}'s schema already matches ${first2}'s.`
      );
      return 0;
    }
    const diff = await schemaDiff(remote, first2, second);
    if (diff.ops.length === 0) {
      console.log(`${second}'s schema already matches ${first2}'s.`);
      return 0;
    }
    console.log(`To match ${first2}, ${second}'s schema would change:`);
    for (const line of diff.changes) console.log(`  ${line}`);
    if (diff.destructive) console.log("\nSome of these delete or move content.");
    return 0;
  }
  console.error(ENV_USAGE);
  return 1;
}
async function graphqlFiles(paths) {
  const files = [];
  for (const path of paths) {
    if ((await stat2(path)).isDirectory()) {
      const names = (await readdir2(path)).filter((name) => extname(name) === ".graphql").sort();
      files.push(...names.map((name) => join2(path, name)));
    } else files.push(path);
  }
  return files;
}
async function runQueries(argv) {
  const { values, positionals } = parseArgs2({
    args: argv,
    allowPositionals: true,
    options: {
      url: { type: "string" },
      token: { type: "string" },
      prune: { type: "boolean", default: false },
      manifest: { type: "string" }
    }
  });
  const remote = remoteOf(values);
  const [command, ...paths] = positionals;
  if (command === "list") {
    const { queries: queries2, lockdown } = await call(remote, "/management/v1/persisted-queries");
    for (const query of queries2) console.log(`${query.name ?? "(unnamed)"}	${query.hash}`);
    console.log(`${queries2.length} persisted queries; lockdown ${lockdown ? "on" : "off"}.`);
    return 0;
  }
  if (command !== "push" || paths.length === 0) {
    console.error(ENV_USAGE);
    return 1;
  }
  const files = await graphqlFiles(paths);
  if (files.length === 0) {
    console.error("No .graphql files to push.");
    return 1;
  }
  if (files.length > 200) {
    console.error("Push at most 200 queries at once.");
    return 1;
  }
  const queries = await Promise.all(
    files.map(async (file) => {
      const query = await readFile3(file, "utf8");
      return {
        query,
        name: basename(file, extname(file)),
        hash: createHash("sha256").update(query, "utf8").digest("hex")
      };
    })
  );
  const result = await post2(remote, "persisted-queries", { queries, prune: values.prune });
  for (const query of result.registered) {
    console.log(`${query.created ? "+" : "="} ${query.name ?? "(unnamed)"}	${query.hash}`);
  }
  for (const hash of result.pruned) console.log(`- ${hash}`);
  if (values.manifest) {
    const manifest = Object.fromEntries(queries.map((query) => [query.name, query.hash]));
    await writeFile2(values.manifest, `${JSON.stringify(manifest, null, 2)}
`);
    console.log(`Wrote ${values.manifest}.`);
  }
  return 0;
}

// src/listen.ts
import { parseArgs as parseArgs3 } from "node:util";
import { ConvexClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
var LISTEN_USAGE = `Local webhooks:
  zelto listen --forward <url> [--events <a,b>] [--models <A,B>] [--webhook <name>]
      Receives the environment's webhook events while it runs and POSTs each, signed, to <url>
      (e.g. http://localhost:3001/api/webhook), with no public tunnel. --events and --models
      narrow what's sent (default: every event and model); --webhook copies an existing
      webhook's filters and payload template, to try them locally. Verify requests with the
      signing secret it prints. Deliveries show in the Studio's delivery log. The token needs
      settings:write and content:read, must read every stage, and can't follow a role limited
      to some content. --convex-url (or $ZELTO_CONVEX_URL) overrides where it subscribes, when
      the deployment's own URL isn't reachable from here.`;
var HEARTBEAT_MS = 3e4;
var STOP_TIMEOUT_MS = 3e3;
var TIMEOUT_MS2 = 1e4;
var pendingRef = makeFunctionReference("webhookListeners:pending");
var reportRef = makeFunctionReference("webhookListeners:report");
var heartbeatRef = makeFunctionReference("webhookListeners:heartbeat");
var stopRef = makeFunctionReference(
  "webhookListeners:stop"
);
async function forwardDelivery(forward, secret, delivery, fetchImpl = fetch) {
  const started = Date.now();
  try {
    const response = await fetchImpl(forward, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS2),
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "Zelto-Webhooks/1 (zelto listen)",
        "Zelto-Event": delivery.event,
        "Zelto-Delivery": delivery._id,
        [SIGNATURE_HEADER]: await signWebhook(secret, Math.floor(Date.now() / 1e3), delivery.body)
      },
      body: delivery.body
    });
    const text2 = await response.text().catch(() => "");
    return {
      ok: response.status >= 200 && response.status < 300,
      responseStatus: response.status,
      responseText: text2.slice(0, 2048),
      durationMs: Date.now() - started
    };
  } catch (error) {
    return {
      ok: false,
      responseText: `Couldn't reach ${forward}: ${error instanceof Error ? error.message : String(error)}`,
      durationMs: Date.now() - started
    };
  }
}
async function runListen(argv) {
  const { values } = parseArgs3({
    args: argv,
    options: {
      forward: { type: "string" },
      events: { type: "string" },
      models: { type: "string" },
      webhook: { type: "string" },
      url: { type: "string" },
      token: { type: "string" },
      "convex-url": { type: "string" }
    }
  });
  if (!values.forward) {
    console.error(`Pass --forward <url>.

${LISTEN_USAGE}`);
    return 1;
  }
  const forward = values.forward;
  const remote = remoteOf(values);
  const list = (text2) => text2?.split(",").map((item) => item.trim()).filter(Boolean);
  const session = await call(remote, "/management/v1/webhooks/listen", {
    method: "POST",
    body: JSON.stringify({
      forward,
      events: list(values.events),
      models: list(values.models),
      webhook: values.webhook
    })
  });
  const convexUrl = values["convex-url"] ?? process.env.ZELTO_CONVEX_URL ?? session.convexUrl;
  if (!convexUrl) {
    console.error("The deployment didn't say where to subscribe; pass --convex-url.");
    return 1;
  }
  const args = { token: remote.token, webhookId: session.webhookId };
  console.log(
    `Forwarding ${session.events.join(", ")} in ${session.environment} to ${forward}.
Signing secret: ${session.secret}
Press Ctrl+C to stop.`
  );
  const client = new ConvexClient(convexUrl);
  const seen = /* @__PURE__ */ new Set();
  let resolve4 = () => void 0;
  const promise = new Promise((done) => {
    resolve4 = done;
  });
  let stopped = false;
  const finish = async (code, end) => {
    if (stopped) return;
    stopped = true;
    clearInterval(heartbeat);
    subscription();
    if (end) {
      let timer;
      const ended = await Promise.race([
        client.mutation(stopRef, args).then(
          () => true,
          () => false
        ),
        new Promise((done) => {
          timer = setTimeout(() => done(false), STOP_TIMEOUT_MS);
        })
      ]);
      clearTimeout(timer);
      console.log(
        ended ? "Session ended." : "Couldn't end the session; it ends on its own within 90 seconds."
      );
    }
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await client.close();
    resolve4(code);
  };
  let signals = 0;
  const onSignal = () => {
    signals += 1;
    if (signals > 1) {
      console.error("Forced exit; the session ends on its own within 90 seconds.");
      process.exit(130);
    }
    console.log("Stopping\u2026");
    void finish(0, true);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  const subscription = client.onUpdate(
    pendingRef,
    args,
    (result) => {
      if (result === null) {
        console.error("The listen session ended.");
        void finish(1, false);
        return;
      }
      for (const delivery of result.deliveries) {
        if (seen.has(delivery._id)) continue;
        seen.add(delivery._id);
        void forwardDelivery(forward, session.secret, delivery).then(async (outcome) => {
          console.log(
            `${(/* @__PURE__ */ new Date()).toLocaleTimeString()}  ${delivery.event.padEnd(20)} ${outcome.responseStatus ?? "---"}  ${outcome.durationMs} ms${outcome.ok ? "" : `  ${outcome.responseText ?? ""}`}`
          );
          await client.mutation(reportRef, { ...args, deliveryId: delivery._id, ...outcome }).catch(
            (error) => console.error(error instanceof Error ? error.message : error)
          );
        });
      }
    },
    (error) => {
      console.error(error.message);
      void finish(1, true);
    }
  );
  const heartbeat = setInterval(() => {
    void client.mutation(heartbeatRef, args).then((expiresAt) => {
      if (expiresAt === null) {
        console.error("The listen session ended.");
        void finish(1, false);
      }
    }).catch((error) => console.error(error instanceof Error ? error.message : error));
  }, HEARTBEAT_MS);
  return await promise;
}

// src/load.ts
import { build } from "esbuild";
var DSL_MODULE = `
export const defineConfig = (config) => config;
export const defineModel = (model) => model;
export const defineField = (field) => field;
export const defineGroup = (group) => group;
export const defineEnumeration = (enumeration) => enumeration;
export const defineTaxonomy = (taxonomy) => taxonomy;
export const defineMigration = (migration) => migration;
`;
async function importDefault(path) {
  const result = await build({
    entryPoints: [path],
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
    logLevel: "silent",
    plugins: [
      {
        name: "zelto-dsl",
        setup(plugin) {
          plugin.onResolve({ filter: /^@zelto\/cli$/ }, () => ({
            path: "dsl",
            namespace: "zelto"
          }));
          plugin.onLoad({ filter: /.*/, namespace: "zelto" }, () => ({
            contents: DSL_MODULE,
            loader: "js"
          }));
        }
      }
    ]
  });
  const code = result.outputFiles[0]?.text ?? "";
  const module = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
  return module.default;
}
async function loadConfig(path) {
  const config = await importDefault(path);
  if (typeof config !== "object" || config === null || "models" in config && !Array.isArray(config.models)) {
    throw new Error(`${path} must \`export default defineConfig({ models: [...], ... })\``);
  }
  if ("taxonomies" in config && !Array.isArray(config.taxonomies)) {
    throw new Error(`${path}: \`taxonomies\` must be a list of defineTaxonomy({ apiId, ... })`);
  }
  return config;
}
async function loadMigration(path) {
  const migration = await importDefault(path);
  if (typeof migration !== "object" || migration === null || !("transform" in migration && typeof migration.transform === "function" && "model" in migration && typeof migration.model === "string" || "run" in migration && typeof migration.run === "function")) {
    throw new Error(
      `${path} must \`export default defineMigration({ model, transform })\` or \`defineMigration({ run })\``
    );
  }
  return migration;
}

// src/migrate.ts
var post3 = (remote, path, body) => call(remote, `/management/v1/migrations/${path}`, {
  method: "POST",
  body: JSON.stringify(body)
});
function httpMigrationApi(remote) {
  return {
    schema: () => call(remote, "/management/v1/schema"),
    runs: () => call(remote, "/management/v1/migrations"),
    start: (body) => post3(remote, "start", body),
    checkpoint: (body) => post3(remote, "checkpoint", body),
    finish: (body) => post3(remote, "finish", body),
    entries: (model, cursor, limit) => call(
      remote,
      `/management/v1/migrations/entries?${new URLSearchParams({
        model,
        limit: String(limit),
        ...cursor ? { cursor } : {}
      })}`
    ),
    write: (writes) => post3(remote, "write", { writes }),
    create: (creates) => post3(remote, "create", { creates })
  };
}
var short = (text2) => text2.length > 80 ? `${text2.slice(0, 77)}\u2026` : text2;
function effectivePatch(data, patch) {
  return Object.fromEntries(
    Object.entries(patch).filter(([key, value]) => !isDeepEqual(data[key] ?? null, value ?? null))
  );
}
async function runMigration(api, migration, options) {
  const { print, dryRun } = options;
  const batchSize = Math.min(Math.max(options.batchSize, 1), 50);
  const republish = options.republish ?? migration.republish ?? false;
  const counts = { seen: 0, changed: 0, created: 0, failed: 0, republished: 0 };
  let state = { step: 0, cursor: null, created: {} };
  let runId = null;
  if (!dryRun) {
    const started = await api.start({
      name: options.name,
      checksum: options.checksum,
      force: options.force
    });
    if (started.action === "skip") {
      print(
        `${options.name}: applied ${started.run.appliedAt ?? ""}; skipped (--force runs it again).`
      );
      return { status: "skipped", counts: started.run.counts };
    }
    runId = started.run.id;
    if (started.action === "resume" && started.run.checkpoint) {
      state = JSON.parse(started.run.checkpoint);
      Object.assign(counts, started.run.counts);
      print(`${options.name}: resuming an interrupted run.`);
    }
  }
  const save = async () => {
    if (runId) {
      await api.checkpoint({ runId, checkpoint: JSON.stringify(state), counts: { ...counts } });
    }
  };
  const { snapshot } = await api.schema();
  const modelOf = (apiId) => {
    const model = snapshot.models.find((candidate) => candidate.apiId === apiId);
    if (!model) throw new Error(`There's no model "${apiId}"`);
    return model;
  };
  const titleOf = (model, data) => {
    const field = model.fields.find((candidate) => candidate.id === model.titleFieldId);
    const value = field ? data[field.apiId] : void 0;
    return typeof value === "string" && value ? ` ${JSON.stringify(short(value))}` : "";
  };
  let step = 0;
  const helpers = {
    dryRun,
    log: print,
    async forEachEntry(modelApiId, fn, entryOptions = {}) {
      const index = step++;
      if (index < state.step) return;
      const model = modelOf(modelApiId);
      let cursor = index === state.step ? state.cursor : null;
      for (; ; ) {
        const page = await api.entries(model.apiId, cursor, batchSize);
        const writes = [];
        for (const remote of page.entries) {
          const patches = [];
          let visited = false;
          for (const [locale, data] of Object.entries(remote.locales)) {
            if (entryOptions.locales && !entryOptions.locales.includes(locale)) continue;
            const entry = {
              id: remote.id,
              model: remote.model,
              locale,
              data: structuredClone(data),
              stages: remote.stages,
              unchanged: remote.unchanged.length > 0,
              createdAt: remote.createdAt,
              updatedAt: remote.updatedAt
            };
            if (entryOptions.filter && !entryOptions.filter(entry)) continue;
            visited = true;
            const result = await fn(entry);
            if (!result) continue;
            const patch = effectivePatch(data, result);
            if (Object.keys(patch).length === 0) continue;
            patches.push({ locale, data: patch });
            if (dryRun) {
              print(`~ ${model.apiId} ${remote.id}${titleOf(model, data)} [${locale}]`);
              const after = { ...data, ...patch };
              const unknown = Object.keys(patch).filter(
                (key) => !model.fields.some((field) => field.apiId === key)
              );
              for (const change of diffEntryData(model, snapshot, data, after)) {
                const field = model.fields.find((candidate) => candidate.id === change.fieldId);
                if (!field) continue;
                const mark = change.change === "added" ? "+" : change.change === "removed" ? "-" : "~";
                print(
                  `    ${mark} ${change.apiId}: ${short(describeValue(field, snapshot, change.before))} \u2192 ${short(describeValue(field, snapshot, change.after))}`
                );
              }
              for (const key of unknown) print(`    ! ${key}: ${model.apiId} has no such field`);
            }
          }
          if (visited) counts.seen++;
          if (patches.length === 0) continue;
          if (dryRun) {
            counts.changed++;
            if (republish && remote.unchanged.length > 0) counts.republished++;
          } else writes.push({ entryId: remote.id, patches, republish });
        }
        if (writes.length > 0) {
          const { results } = await api.write(writes);
          for (const result of results) {
            if (result.status === "failed") {
              counts.failed++;
              print(`! ${model.apiId} ${result.entryId}: ${result.error ?? "failed"}`);
              continue;
            }
            counts.changed++;
            if (result.republished.length > 0) counts.republished++;
          }
        }
        if (page.isDone) {
          state = { ...state, step: index + 1, cursor: null };
          await save();
          return;
        }
        cursor = page.continueCursor;
        state = { ...state, step: index, cursor };
        await save();
      }
    },
    async createEntry(modelApiId, data, createOptions = {}) {
      const index = step++;
      if (index < state.step) return state.created[index] ?? null;
      const model = modelOf(modelApiId);
      const publish = createOptions.publish === true ? ["PUBLISHED"] : Array.isArray(createOptions.publish) ? createOptions.publish : [];
      if (dryRun) {
        print(
          `+ ${model.apiId}${titleOf(model, data)}${publish.length > 0 ? ` (published to ${publish.join(", ")})` : ""}`
        );
        for (const [key, value] of Object.entries(data)) {
          const field = model.fields.find((candidate) => candidate.apiId === key);
          print(
            `    + ${key}: ${short(field ? describeValue(field, snapshot, value) : JSON.stringify(value))}`
          );
        }
        counts.created++;
        return null;
      }
      const { results } = await api.create([
        {
          model: model.apiId,
          data,
          ...createOptions.locale ? { locale: createOptions.locale } : {},
          ...publish.length > 0 ? { publish } : {}
        }
      ]);
      const [result] = results;
      if (result?.status !== "created" || !result.entryId) {
        throw new Error(`Creating a ${model.apiId} failed: ${result?.error ?? "no answer"}`);
      }
      counts.created++;
      state = {
        step: index + 1,
        cursor: null,
        created: { ...state.created, [index]: result.entryId }
      };
      await save();
      return result.entryId;
    }
  };
  if ("transform" in migration) {
    await helpers.forEachEntry(migration.model, (entry) => migration.transform(entry), {
      ...migration.filter ? { filter: migration.filter } : {},
      ...migration.locales ? { locales: migration.locales } : {}
    });
  } else {
    await migration.run(helpers);
  }
  const summary = `${counts.seen} seen, ${counts.changed} changed, ${counts.created} created, ${counts.failed} failed, ${counts.republished} republished`;
  if (dryRun || !runId) {
    print(`${options.name} (dry run, nothing written): ${summary}.`);
    return { status: "dry-run", counts };
  }
  await api.finish({ runId, counts: { ...counts } });
  print(`${options.name}: applied. ${summary}.`);
  return { status: "applied", counts };
}

// src/pullKeep.ts
async function keptConfig(path, source, managed) {
  const { default: ts } = await import("typescript");
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const textOf2 = (node) => source.slice(node.getFullStart(), node.getEnd()).trim();
  const objectOf = (node) => {
    if (!node) return void 0;
    if (ts.isObjectLiteralExpression(node)) return node;
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) {
      return objectOf(node.expression);
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      return node.expression.text === "defineConfig" ? objectOf(node.arguments[0]) : void 0;
    }
    return void 0;
  };
  let config;
  const replaced = /* @__PURE__ */ new Set();
  for (const statement of file.statements) {
    if (!ts.isExportAssignment(statement) || statement.isExportEquals) continue;
    replaced.add(statement);
    config = objectOf(statement.expression);
    if (config || !ts.isIdentifier(statement.expression)) break;
    const name = statement.expression.text;
    for (const candidate of file.statements) {
      if (!ts.isVariableStatement(candidate)) continue;
      const declaration = candidate.declarationList.declarations.find(
        (item) => ts.isIdentifier(item.name) && item.name.text === name
      );
      if (declaration && candidate.declarationList.declarations.length === 1) {
        config = objectOf(declaration.initializer);
        replaced.add(candidate);
      }
    }
    break;
  }
  if (!config) {
    throw new Error(
      `${path} doesn't \`export default defineConfig({ \u2026 })\`, so pull can't tell which of its sections to keep. Move them out, or delete the file, and pull again.`
    );
  }
  const properties = config.properties.flatMap((property) => {
    const name = property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ? property.name.text : void 0;
    return name !== void 0 && managed.has(name) ? [] : [textOf2(property)];
  });
  const statements = file.statements.flatMap((statement) => {
    if (replaced.has(statement)) return [];
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && statement.moduleSpecifier.text === "@zelto/cli") {
      const bindings = statement.importClause?.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings) || statement.importClause?.name) {
        return [textOf2(statement)];
      }
      const others = bindings.elements.filter((element) => element.name.text !== "defineConfig");
      if (others.length === 0) return [];
      const kind = statement.importClause.isTypeOnly ? "import type" : "import";
      return [
        `${kind} { ${others.map((element) => element.getText(file)).join(", ")} } from "@zelto/cli";`
      ];
    }
    return [textOf2(statement)];
  });
  return { statements, properties };
}

// src/schemaTools.ts
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs as parseArgs4 } from "node:util";
var SCHEMA_USAGE = `Schema health and import:
  zelto lint [--live] [--config <path>]
      Lints the schema the config file describes; with --live, or without a config file, the
      environment's schema with its entry counts. Prints each finding with a hint, and exits
      with 1 when there are errors.
  zelto schema import (--template <id> | --from <project>/<env>) --items <apiId,...>
                        [--rename <apiId>=<newApiId>]... [--merge <apiId>]... [--dry-run]
      Copies models, components, enumerations and taxonomies, with what they need, into the
      token's environment as a draft changeset to review in the Studio (Schema \u2192 Proposed
      changes). Copies get new ids. A taken name is renamed with a number suffix, renamed as
      given (--rename), or merged into the existing element (--merge: adds missing fields).
      --from reads the source with its own token: --from-token or $ZELTO_FROM_TOKEN (and
      --from-url, default --url). The token needs schema:write, except for --dry-run.`;
var SEVERITY_LABEL = { error: "error  ", warning: "warning", info: "note   " };
function printFinding(finding) {
  console.log(`${SEVERITY_LABEL[finding.severity]} ${finding.target}: ${finding.message}`);
  console.log(`        ${finding.hint}${finding.fix ? ` (fix: ${finding.fix.title})` : ""}`);
}
async function runLint(argv) {
  const { values } = parseArgs4({
    args: argv,
    options: {
      config: { type: "string", default: "zelto.config.ts" },
      url: { type: "string" },
      token: { type: "string" },
      live: { type: "boolean", default: false }
    }
  });
  const configPath = resolve(values.config);
  let findings;
  let where;
  if (!values.live && existsSync(configPath)) {
    const config = await loadConfig(configPath);
    if (!config.models) {
      console.error(`${values.config} declares no models; lint the environment with --live.`);
      return 1;
    }
    findings = lintSchema(
      resolveConfig(
        {
          models: config.models,
          enumerations: config.enumerations,
          taxonomies: config.taxonomies
        },
        EMPTY_SNAPSHOT
      )
    );
    where = values.config;
  } else {
    const live = await call(remoteOf(values), "/management/v1/schema/lint");
    findings = live.findings;
    where = `${live.project ?? "project"}/${live.environment}`;
  }
  for (const finding of findings) printFinding(finding);
  const summary = lintSummary(findings);
  console.log(
    findings.length === 0 ? `${where}: no findings.` : `${where}: ${summary.error} error(s), ${summary.warning} warning(s), ${summary.info} note(s).`
  );
  return summary.error > 0 ? 1 : 0;
}
async function runSchema(argv) {
  const [subcommand, ...rest] = argv;
  if (subcommand !== "import") {
    console.error(`Unknown schema command "${subcommand ?? ""}".

${SCHEMA_USAGE}`);
    return 1;
  }
  const { values } = parseArgs4({
    args: rest,
    options: {
      url: { type: "string" },
      token: { type: "string" },
      template: { type: "string" },
      from: { type: "string" },
      "from-token": { type: "string" },
      "from-url": { type: "string" },
      items: { type: "string" },
      rename: { type: "string", multiple: true, default: [] },
      merge: { type: "string", multiple: true, default: [] },
      title: { type: "string" },
      "dry-run": { type: "boolean", default: false }
    }
  });
  const items = (values.items ?? "").split(",").map((item) => item.trim()).filter(Boolean);
  if (items.length === 0 || values.template === void 0 === (values.from === void 0)) {
    console.error(`Name a source (--template or --from) and --items.

${SCHEMA_USAGE}`);
    return 1;
  }
  const resolutions = {};
  for (const rename of values.rename) {
    const [apiId, to] = rename.split("=");
    if (!apiId || !to) {
      console.error(`--rename takes <apiId>=<newApiId>, not "${rename}".`);
      return 1;
    }
    resolutions[apiId] = { action: "rename", apiId: to };
  }
  for (const apiId of values.merge) resolutions[apiId] = { action: "merge" };
  const remote = remoteOf(values);
  let snapshot;
  if (values.from !== void 0) {
    const token = values["from-token"] ?? process.env.ZELTO_FROM_TOKEN;
    if (!token) {
      console.error("Reading --from needs a token of that environment: --from-token.");
      return 1;
    }
    const source = { url: values["from-url"] ?? remote.url, token };
    const schema = await fetchSchema(source);
    const name = `${schema.project ?? "project"}/${schema.environment}`;
    if (name !== values.from) {
      console.error(`--from-token reads ${name}, not ${values.from}.`);
      return 1;
    }
    snapshot = schema.snapshot;
  }
  const result = await call(remote, "/management/v1/schema/import", {
    method: "POST",
    body: JSON.stringify({
      ...values.template !== void 0 ? { template: values.template } : { snapshot },
      items,
      resolutions,
      ...values.title !== void 0 ? { title: values.title } : {},
      dryRun: values["dry-run"]
    })
  });
  for (const item of result.items) {
    const what = `${item.kind} ${item.apiId}`;
    const note = item.dependency ? " (needed by the items picked)" : "";
    if (item.action === "create") console.log(`  + ${what}${note}`);
    else if (item.action === "rename") console.log(`  + ${what} as ${item.targetApiId}${note}`);
    else {
      const adds = item.adds.length > 0 ? `adds ${item.adds.join(", ")}` : "nothing to add";
      console.log(`  ~ ${what} merged into ${item.targetApiId}: ${adds}${note}`);
    }
  }
  console.log(
    result.changesetId ? "Proposed as a draft changeset: review and apply it in the Studio under Schema \u2192 Proposed changes." : "Dry run: nothing was proposed."
  );
  return 0;
}

// src/settings.ts
import { createHash as createHash2, randomUUID } from "node:crypto";
var VALIDATOR_ID = /^cvl_[a-z0-9]{12}$/;
function validatorIdsOf(declared, live) {
  const ids = /* @__PURE__ */ new Map();
  for (const [index, input] of declared.entries()) {
    if (input.id !== void 0 && !VALIDATOR_ID.test(input.id)) {
      throw new ConfigError(`validators[${index}].id`, "a validator id is cvl_ and 12 of a-z0-9");
    }
    const name = input.name.trim();
    const byName = live.find((item) => item.name.toLowerCase() === name.toLowerCase());
    ids.set(name, input.id ?? byName?.id ?? newId("cvl"));
  }
  return ids;
}
function withValidatorIds(models, ids) {
  return models.map((model) => ({
    ...model,
    fields: model.fields.map(
      (field) => field.validations?.custom ? {
        ...field,
        validations: {
          ...field.validations,
          custom: field.validations.custom.map((name) => ids.get(name) ?? name)
        }
      } : field
    )
  }));
}
function humanizeUpperId(apiId) {
  const words = apiId.toLowerCase().replace(/_+/g, " ").trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}
var sha256Hex2 = (value) => createHash2("sha256").update(value).digest("hex");
var quote = (value) => JSON.stringify(value);
var hasShortUrl = (webhook) => webhook.url === new URL(webhook.url).origin;
function changedKeys(before, after) {
  const keys = /* @__PURE__ */ new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter((key) => !isDeepEqual(before[key] ?? null, after[key] ?? null));
}
function namesOf(snapshot) {
  return {
    model(apiId, path, entries = false) {
      const found = snapshot.models.find((candidate) => candidate.apiId === apiId);
      if (!found) throw new ConfigError(path, `no model "${apiId}"`);
      if (entries && found.kind === "component") {
        throw new ConfigError(path, `"${apiId}" is a component; it has no entries`);
      }
      return found;
    },
    field(owner, apiId, path) {
      const found = owner.fields.find((candidate) => candidate.apiId === apiId);
      if (!found) throw new ConfigError(path, `no field "${apiId}" in ${owner.apiId}`);
      return found;
    }
  };
}
function assertDistinct(keys, path) {
  const seen = /* @__PURE__ */ new Set();
  for (const key of keys) {
    if (seen.has(key)) throw new ConfigError(path, `"${key}" appears more than once`);
    seen.add(key);
  }
}
function placeDeclared(items, declared) {
  const order = new Map(declared.map((item, index) => [item, index]));
  const slots = items.filter((item) => order.has(item)).sort((a, b3) => (order.get(a) ?? 0) - (order.get(b3) ?? 0));
  return items.map((item) => order.has(item) ? slots.shift() ?? item : item);
}
function planSettings(options) {
  const { config, remote, snapshot } = options;
  const live = remote.settings;
  const prune = config.prune ?? {};
  const names = namesOf(snapshot);
  const changes2 = [];
  const removals = [];
  const lines = [];
  const removalLines = [];
  const notes = [];
  if (config.stages) {
    assertDistinct(
      config.stages.map((stage) => stage.apiId),
      "stages"
    );
    const declared = new Map(config.stages.map((stage) => [stage.apiId, stage]));
    const desiredOf = (input) => ({
      apiId: input.apiId,
      displayName: input.displayName ?? humanizeUpperId(input.apiId),
      color: input.color.toLowerCase()
    });
    for (const input of config.stages) {
      const desired = desiredOf(input);
      const current = live.stages.find((stage) => stage.apiId === input.apiId);
      if (!current) {
        changes2.push({ section: "stages", action: "create", ...desired });
        lines.push(`+ stage ${desired.apiId} ${quote(desired.displayName)} ${desired.color}`);
        continue;
      }
      const before = {
        displayName: current.displayName,
        color: current.color.toLowerCase()
      };
      const after2 = {
        displayName: desired.displayName,
        color: desired.color
      };
      const keys = changedKeys(before, after2);
      if (keys.length > 0) {
        changes2.push({ section: "stages", action: "update", ...desired });
        lines.push(
          `~ stage ${desired.apiId}: ${keys.map((key) => `${key} ${quote(before[key])} \u2192 ${quote(after2[key])}`).join(", ")}`
        );
      }
    }
    const kept = [];
    for (const stage of live.stages) {
      if (declared.has(stage.apiId) || stage.system || !prune.stages) kept.push(stage);
      else {
        changes2.push({ section: "stages", action: "remove", apiId: stage.apiId });
        const line = `- stage ${stage.apiId} (takes its entries out of it)`;
        lines.push(line);
        removalLines.push(line);
      }
    }
    const created = config.stages.filter((stage) => !live.stages.some((current) => current.apiId === stage.apiId)).map((stage) => stage.apiId);
    const after = [...kept.map((stage) => stage.apiId), ...created];
    const order2 = placeDeclared(
      after,
      config.stages.map((stage) => stage.apiId)
    );
    if (order2[0] !== "DRAFT") throw new ConfigError("stages", "DRAFT must stay the first stage");
    if (!isDeepEqual(order2, after)) {
      changes2.push({ section: "stages", action: "reorder", apiIds: order2 });
      lines.push(`~ stage order: ${order2.join(", ")}`);
    }
  }
  if (config.locales) {
    const input = config.locales;
    assertDistinct(
      input.locales.map((locale) => locale.code),
      "locales"
    );
    const declared = input.locales.map((locale) => ({
      code: locale.code,
      displayName: locale.displayName ?? locale.code,
      fallbacks: locale.fallbacks ?? []
    }));
    const kept = prune.locales ? [] : live.locales.locales.filter((locale) => !declared.some((d) => d.code === locale.code));
    const locales = [...declared, ...kept];
    const desired = { defaultLocale: input.default, locales };
    if (!isDeepEqual(desired, live.locales)) {
      changes2.push({ section: "locales", action: "set", ...desired });
      if (desired.defaultLocale !== live.locales.defaultLocale) {
        lines.push(`~ default locale: ${live.locales.defaultLocale} \u2192 ${desired.defaultLocale}`);
      }
      for (const locale of locales) {
        const current = live.locales.locales.find((candidate) => candidate.code === locale.code);
        if (!current) lines.push(`+ locale ${locale.code} ${quote(locale.displayName)}`);
        else {
          const keys = changedKeys({ ...current }, { ...locale });
          if (keys.length > 0) lines.push(`~ locale ${locale.code}: ${keys.join(", ")}`);
        }
      }
      for (const locale of live.locales.locales) {
        if (locales.some((candidate) => candidate.code === locale.code)) continue;
        const line = `- locale ${locale.code} (refused while it has content)`;
        lines.push(line);
        removalLines.push(line);
      }
      const order2 = locales.map((locale) => locale.code).filter((code) => live.locales.locales.some((l3) => l3.code === code));
      const liveOrder = live.locales.locales.map((l3) => l3.code).filter((code) => order2.includes(code));
      if (!isDeepEqual(order2, liveOrder))
        lines.push(`~ locale order: ${locales.map((l3) => l3.code).join(", ")}`);
    }
  }
  const roleKeys = /* @__PURE__ */ new Map();
  for (const role of live.roles) roleKeys.set(role.name.toLowerCase(), role.key);
  if (config.roles) {
    assertDistinct(
      config.roles.map((role) => role.name.toLowerCase()),
      "roles"
    );
    const matched = /* @__PURE__ */ new Set();
    for (const input of config.roles) {
      const path = `roles.${input.name}`;
      const current = live.roles.find((role) => input.key !== void 0 && role.key === input.key) ?? live.roles.find((role) => role.name.toLowerCase() === input.name.toLowerCase());
      const key = current?.key ?? input.key ?? `custom-${randomUUID()}`;
      roleKeys.set(input.name.toLowerCase(), key);
      const desired = desiredRole(input, key, names, path);
      if (!current) {
        changes2.push({ section: "roles", action: "create", ...desired });
        lines.push(`+ role ${quote(desired.name)}: ${desired.permissions.join(", ")}`);
        continue;
      }
      matched.add(current.key);
      const before = {
        key: current.key,
        name: current.name,
        permissions: PERMISSIONS.filter((permission) => current.permissions.includes(permission)),
        publishStages: current.publishStages,
        contentRules: current.contentRules ?? [],
        fieldAccess: current.fieldAccess ?? []
      };
      const keys = changedKeys(before, desired);
      if (keys.length > 0) {
        changes2.push({ section: "roles", action: "update", ...desired });
        lines.push(`~ role ${quote(current.name)}: ${keys.join(", ")}`);
      }
    }
    if (prune.roles) {
      for (const role of live.roles.filter((candidate) => !matched.has(candidate.key))) {
        removals.push({ section: "roles", action: "remove", key: role.key });
        const line = `- role ${quote(role.name)}`;
        removalLines.push(line);
      }
    }
  }
  const roleKey = (name, path) => {
    if (remote.systemRoles.includes(name)) return name;
    const key = roleKeys.get(name.toLowerCase());
    if (!key) throw new ConfigError(path, `no role "${name}"`);
    return key;
  };
  if (config.webhooks) {
    assertDistinct(
      config.webhooks.map((webhook) => webhook.name),
      "webhooks"
    );
    const matched = /* @__PURE__ */ new Set();
    for (const input of config.webhooks) {
      const path = `webhooks.${input.name}`;
      const current = live.webhooks.find((webhook) => input.id !== void 0 && webhook.id === input.id) ?? live.webhooks.find((webhook) => webhook.name === input.name);
      const desired = desiredWebhook(input, names, path);
      let secret;
      if (input.secretEnv !== void 0) {
        const value = options.env[input.secretEnv];
        if (value === void 0 || value === "") {
          if (options.requireSecrets) {
            throw new ConfigError(path, `set $${input.secretEnv}, which holds its secret`);
          }
          notes.push(
            `webhook ${quote(input.name)}: $${input.secretEnv} isn't set; its secret wasn't checked`
          );
        } else if (!current) secret = value;
        else if (current.secretSha256 === void 0) {
          notes.push(
            `webhook ${quote(input.name)}: the token can't read secrets; give it settings:write`
          );
        } else if (current.secretSha256 !== sha256Hex2(value)) secret = value;
      }
      if (!current) {
        changes2.push({
          section: "webhooks",
          action: "create",
          ...desired,
          ...secret === void 0 ? {} : { secret }
        });
        lines.push(
          `+ webhook ${quote(desired.name)} \u2192 ${desired.url} (${desired.events.join(", ")})`
        );
        continue;
      }
      matched.add(current.id);
      const { id: _id, secretSha256: _secret, ...before } = current;
      if (hasShortUrl(current)) {
        notes.push(
          `webhook ${quote(input.name)}: the token sees only its URL's origin; give it settings:write to compare the rest`
        );
        if (new URL(desired.url).origin === current.url) before.url = desired.url;
      }
      const keys = changedKeys(before, desired);
      if (secret !== void 0) keys.push(`secret (from $${input.secretEnv})`);
      if (keys.length > 0) {
        changes2.push({
          section: "webhooks",
          action: "update",
          id: current.id,
          ...desired,
          ...secret === void 0 ? {} : { secret }
        });
        lines.push(`~ webhook ${quote(current.name)}: ${keys.join(", ")}`);
      }
    }
    if (prune.webhooks) {
      for (const webhook of live.webhooks.filter((candidate) => !matched.has(candidate.id))) {
        removals.push({ section: "webhooks", action: "remove", id: webhook.id });
        removalLines.push(`- webhook ${quote(webhook.name)}`);
      }
    }
  }
  if (config.workflows) {
    assertDistinct(
      config.workflows.map((workflow) => workflow.name),
      "workflows"
    );
    const matched = /* @__PURE__ */ new Set();
    for (const input of config.workflows) {
      const path = `workflows.${input.name}`;
      const current = live.workflows.find((workflow) => input.id !== void 0 && workflow.id === input.id) ?? live.workflows.find((workflow) => workflow.name === input.name);
      const desired = desiredWorkflow(input, current, { names, roleKey, remote, path });
      if (!current) {
        changes2.push({ section: "workflows", action: "create", ...desired });
        lines.push(
          `+ workflow ${quote(desired.name)}: ${desired.steps.map((step) => step.apiId).join(" \u2192 ")}`
        );
        continue;
      }
      matched.add(current.id);
      const { id: _id, ...before } = current;
      const keys = changedKeys(before, desired);
      if (keys.length > 0) {
        changes2.push({ section: "workflows", action: "update", id: current.id, ...desired });
        lines.push(`~ workflow ${quote(current.name)}: ${keys.join(", ")}`);
      }
    }
    if (prune.workflows) {
      for (const workflow of live.workflows.filter((candidate) => !matched.has(candidate.id))) {
        removals.push({ section: "workflows", action: "remove", id: workflow.id });
        removalLines.push(`- workflow ${quote(workflow.name)} (its models publish directly)`);
      }
    }
  }
  if (config.previewUrls) {
    assertDistinct(
      config.previewUrls.map((url) => `${url.model}/${url.name}`),
      "previewUrls"
    );
    const matched = /* @__PURE__ */ new Set();
    for (const input of config.previewUrls) {
      const path = `previewUrls.${input.model}.${input.name}`;
      const model = names.model(input.model, path, true);
      const desired = {
        modelId: model.id,
        name: input.name.trim(),
        template: input.template.trim()
      };
      const byId = live.previewUrls.find((url) => input.id !== void 0 && url.id === input.id);
      const current = byId?.modelId === model.id ? byId : live.previewUrls.find((url) => url.modelId === model.id && url.name === desired.name);
      const label = `${model.apiId} ${quote(desired.name)}`;
      if (!current) {
        changes2.push({ section: "previewUrls", action: "create", ...desired });
        lines.push(`+ preview URL ${label}: ${desired.template}`);
        continue;
      }
      matched.add(current.id);
      const keys = changedKeys(
        { name: current.name, template: current.template },
        { name: desired.name, template: desired.template }
      );
      if (keys.length > 0) {
        changes2.push({
          section: "previewUrls",
          action: "update",
          id: current.id,
          name: desired.name,
          template: desired.template
        });
        lines.push(`~ preview URL ${label}: ${keys.join(", ")}`);
      }
    }
    if (prune.previewUrls) {
      for (const url of live.previewUrls.filter((candidate) => !matched.has(candidate.id))) {
        const model = snapshot.models.find((candidate) => candidate.id === url.modelId);
        removals.push({ section: "previewUrls", action: "remove", id: url.id });
        removalLines.push(`- preview URL ${model?.apiId ?? url.modelId} ${quote(url.name)}`);
      }
    }
  }
  if (config.validators) {
    assertDistinct(
      config.validators.map((input) => input.name.trim().toLowerCase()),
      "validators"
    );
    const ids = options.validatorIds ?? validatorIdsOf(config.validators, live.validators);
    const matched = /* @__PURE__ */ new Set();
    for (const input of config.validators) {
      const name = input.name.trim();
      const desired = {
        id: ids.get(name) ?? newId("cvl"),
        name,
        ...input.description?.trim() ? { description: input.description.trim() } : {},
        source: input.source,
        runOn: input.runOn ?? { draft: true, publish: true }
      };
      const current = live.validators.find((item) => item.id === desired.id);
      if (!current) {
        changes2.push({ section: "validators", action: "create", ...desired });
        lines.push(`+ validator ${quote(name)}`);
        continue;
      }
      matched.add(current.id);
      const keys = changedKeys({ ...current }, { ...desired });
      if (keys.length > 0) {
        changes2.push({ section: "validators", action: "update", ...desired });
        lines.push(`~ validator ${quote(current.name)}: ${keys.join(", ")}`);
      }
    }
    if (prune.validators) {
      for (const validator of live.validators.filter((item) => !matched.has(item.id))) {
        removals.push({ section: "validators", action: "remove", id: validator.id });
        removalLines.push(`- validator ${quote(validator.name)}`);
      }
    }
  }
  const order = ["previewUrls", "workflows", "webhooks", "roles", "validators"];
  const sortedRemovals = order.flatMap(
    (section) => removals.filter((change) => change.section === section)
  );
  const allChanges = [...changes2, ...sortedRemovals];
  const removalOnlyLines = removalLines.filter((line) => !lines.includes(line));
  const base = {};
  for (const change of allChanges) base[change.section] = remote.hashes[change.section];
  return {
    changes: allChanges,
    lines: [...lines, ...removalOnlyLines],
    base,
    destructive: removalLines,
    notes
  };
}
function desiredRole(input, key, names, path) {
  const permissions = PERMISSIONS.filter((permission) => input.permissions.includes(permission));
  const unknown = input.permissions.filter((permission) => !PERMISSIONS.includes(permission));
  if (unknown.length > 0) throw new ConfigError(path, `unknown permissions: ${unknown.join(", ")}`);
  const contentRules = (input.contentRules ?? []).map(
    (rule, index) => desiredRule(rule, names, `${path}.contentRules[${index}]`)
  );
  const fieldAccess = (input.fieldAccess ?? []).map((entry, index) => {
    const at2 = `${path}.fieldAccess[${index}]`;
    const model = names.model(entry.model, at2);
    return {
      modelId: model.id,
      fieldId: names.field(model, entry.field, at2).id,
      access: entry.access
    };
  });
  return {
    key,
    name: input.name.trim(),
    permissions,
    // A role that can't publish has no stage limit.
    ...input.publishStages && permissions.includes("content:publish") ? { publishStages: [...new Set(input.publishStages)] } : {},
    contentRules,
    fieldAccess
  };
}
function desiredRule(rule, names, path) {
  const models = rule.models?.map((apiId) => names.model(apiId, path));
  const where = rule.where ?? [];
  if (where.length > 0 && models?.length !== 1) {
    throw new ConfigError(path, "a rule with `where` names exactly one model");
  }
  const model = models?.[0];
  return {
    actions: [...new Set(rule.actions)],
    ...models ? { modelIds: [...new Set(models.map((m) => m.id))] } : {},
    ...rule.locales ? { locales: [...new Set(rule.locales)] } : {},
    ...rule.stages ? { stages: [...new Set(rule.stages)] } : {},
    ...rule.environments ? { environments: [...new Set(rule.environments)] } : {},
    ...where.length > 0 && model ? {
      where: where.map((condition) => ({
        fieldId: names.field(model, condition.field, path).id,
        op: condition.op,
        value: condition.value
      }))
    } : {}
  };
}
function desiredWebhook(input, names, path) {
  let url;
  try {
    url = new URL(input.url.trim()).toString();
  } catch {
    throw new ConfigError(path, `"${input.url}" isn't a URL`);
  }
  return {
    name: input.name.trim(),
    url,
    enabled: input.enabled ?? true,
    events: [...new Set(input.events)],
    modelIds: (input.models ?? []).map((apiId) => names.model(apiId, path, true).id),
    stages: input.stages ?? [],
    includePayload: input.includePayload ?? false
  };
}
function desiredWorkflow(input, current, context) {
  const { names, roleKey, remote, path } = context;
  assertDistinct(
    input.steps.map((step) => step.apiId),
    `${path}.steps`
  );
  const withIds = input.steps.map((step) => ({
    step,
    id: step.id ?? current?.steps.find((candidate) => candidate.apiId === step.apiId)?.id ?? newId("wfs")
  }));
  const steps = withIds.map(({ step, id }) => {
    const at2 = `${path}.steps.${step.apiId}`;
    const returnTo = step.returnTo === void 0 ? void 0 : withIds.find((candidate) => candidate.step.apiId === step.returnTo)?.id;
    if (step.returnTo !== void 0 && returnTo === void 0) {
      throw new ConfigError(at2, `no step "${step.returnTo}" to return to`);
    }
    return {
      id,
      apiId: step.apiId,
      name: (step.name ?? humanizeUpperId(step.apiId)).trim(),
      color: step.color,
      roleKeys: [...new Set((step.roles ?? []).map((role) => roleKey(role, at2)))],
      tokenIds: [
        ...new Set(
          (step.tokens ?? []).map((name) => {
            const token = remote.tokens.find((candidate) => candidate.name === name);
            if (!token) throw new ConfigError(at2, `no API token "${name}" in this environment`);
            return token.id;
          })
        )
      ],
      editable: step.editable ?? true,
      ...returnTo === void 0 ? {} : { returnToStepId: returnTo },
      publishStages: [...new Set(step.publishStages ?? [])],
      ...step.locales ? { locales: [...new Set(step.locales)] } : {}
    };
  });
  return {
    name: input.name.trim(),
    modelIds: [...new Set(input.models.map((apiId) => names.model(apiId, path, true).id))],
    overrideRoleKeys: [...new Set((input.overrideRoles ?? []).map((role) => roleKey(role, path)))],
    steps,
    ...input.locales ? { locales: [...new Set(input.locales)] } : {},
    ...input.perLocale ? { perLocale: true } : {}
  };
}
function settingsToConfig(remote, snapshot) {
  const validators = remote.settings.validators.map(
    ({ id, name, description, source, runOn }) => ({
      id,
      name,
      ...description ? { description } : {},
      source,
      ...runOn.draft && runOn.publish ? {} : { runOn }
    })
  );
  const live = remote.settings;
  const model = (id) => snapshot.models.find((candidate) => candidate.id === id);
  const modelApiId = (id) => model(id)?.apiId ?? id;
  const fieldApiId = (modelId, fieldId) => model(modelId)?.fields.find((field) => field.id === fieldId)?.apiId ?? fieldId;
  const roleName = (key) => remote.systemRoles.includes(key) ? key : live.roles.find((role) => role.key === key)?.name ?? key;
  const tokenName = (id) => remote.tokens.find((token) => token.id === id)?.name ?? id;
  return {
    locales: {
      default: live.locales.defaultLocale,
      locales: live.locales.locales.map((locale) => ({
        code: locale.code,
        ...locale.displayName !== locale.code ? { displayName: locale.displayName } : {},
        ...locale.fallbacks.length > 0 ? { fallbacks: locale.fallbacks } : {}
      }))
    },
    stages: live.stages.map((stage) => ({
      apiId: stage.apiId,
      ...stage.displayName !== humanizeUpperId(stage.apiId) ? { displayName: stage.displayName } : {},
      color: stage.color
    })),
    roles: live.roles.map(
      (role) => ({
        key: role.key,
        name: role.name,
        permissions: PERMISSIONS.filter((permission) => role.permissions.includes(permission)),
        ...role.publishStages ? { publishStages: role.publishStages } : {},
        ...role.contentRules?.length ? {
          contentRules: role.contentRules.map((rule) => ({
            actions: rule.actions,
            ...rule.modelIds ? { models: rule.modelIds.map(modelApiId) } : {},
            ...rule.locales ? { locales: rule.locales } : {},
            ...rule.stages ? { stages: rule.stages } : {},
            ...rule.environments ? { environments: rule.environments } : {},
            ...rule.where?.length ? {
              where: rule.where.map((condition) => ({
                field: fieldApiId(rule.modelIds?.[0] ?? "", condition.fieldId),
                op: condition.op,
                value: condition.value
              }))
            } : {}
          }))
        } : {},
        ...role.fieldAccess?.length ? {
          fieldAccess: role.fieldAccess.map((entry) => ({
            model: modelApiId(entry.modelId),
            field: fieldApiId(entry.modelId, entry.fieldId),
            access: entry.access
          }))
        } : {}
      })
    ),
    ...live.webhooks.some(hasShortUrl) ? {} : {
      webhooks: live.webhooks.map(
        (webhook) => ({
          id: webhook.id,
          name: webhook.name,
          url: webhook.url,
          ...webhook.enabled ? {} : { enabled: false },
          events: webhook.events.filter(
            (event) => WEBHOOK_EVENTS.some((known) => known === event)
          ),
          ...webhook.modelIds.length > 0 ? { models: webhook.modelIds.map(modelApiId) } : {},
          ...webhook.stages.length > 0 ? { stages: webhook.stages } : {},
          ...webhook.includePayload ? { includePayload: true } : {}
        })
      )
    },
    workflows: live.workflows.map(
      (workflow) => ({
        id: workflow.id,
        name: workflow.name,
        models: workflow.modelIds.map(modelApiId),
        ...workflow.overrideRoleKeys.length > 0 ? { overrideRoles: workflow.overrideRoleKeys.map(roleName) } : {},
        steps: workflow.steps.map((step) => ({
          id: step.id,
          apiId: step.apiId,
          ...step.name !== humanizeUpperId(step.apiId) ? { name: step.name } : {},
          color: step.color,
          ...step.roleKeys.length > 0 ? { roles: step.roleKeys.map(roleName) } : {},
          ...step.tokenIds.length > 0 ? { tokens: step.tokenIds.map(tokenName) } : {},
          ...step.editable ? {} : { editable: false },
          ...step.returnToStepId ? {
            returnTo: workflow.steps.find((candidate) => candidate.id === step.returnToStepId)?.apiId ?? step.returnToStepId
          } : {},
          ...step.publishStages.length > 0 ? { publishStages: step.publishStages } : {},
          ...step.locales ? { locales: step.locales } : {}
        })),
        ...workflow.locales ? { locales: workflow.locales } : {},
        ...workflow.perLocale ? { perLocale: true } : {}
      })
    ),
    previewUrls: live.previewUrls.map(
      (url) => ({
        id: url.id,
        model: modelApiId(url.modelId),
        name: url.name,
        template: url.template
      })
    ),
    ...validators.length > 0 ? { validators } : {}
  };
}

// src/translations.ts
import { readFile as readFile4, writeFile as writeFile3 } from "node:fs/promises";
import { createInterface as createInterface2 } from "node:readline/promises";
import { parseArgs as parseArgs5 } from "node:util";
var TRANSLATIONS_USAGE = `Translations (docs/TRANSLATION-FILES.md):
  zelto translations export --from <locale> --to <locale> --out <file>
      [--format xliff2|xliff12|csv] [--model <apiId> [--view <id>] | --entries <id,\u2026> |
      --release <id>] [--only-missing] [--no-memory]
      Writes the entries' texts in the source locale as a translation file: localized fields,
      localized texts inside components and rich text with its formatting as inline codes.
      Exact translation memory matches are filled in unless --no-memory. The token needs
      content:read.
  zelto translations import <file> [--dry-run] [--apply-outdated] [--yes]
      Checks the file and writes its translations into the target locale's drafts; texts
      whose source changed since the export are skipped unless --apply-outdated. The token
      needs content:update.`;
var isFormat = (value) => TRANSLATION_FORMATS.some((format) => format === value);
async function exportCommand(argv) {
  const { values } = parseArgs5({
    args: argv,
    options: {
      from: { type: "string" },
      to: { type: "string" },
      out: { type: "string" },
      format: { type: "string", default: "xliff2" },
      model: { type: "string" },
      view: { type: "string" },
      entries: { type: "string" },
      release: { type: "string" },
      "only-missing": { type: "boolean", default: false },
      "no-memory": { type: "boolean", default: false },
      url: { type: "string" },
      token: { type: "string" }
    }
  });
  if (!values.from || !values.to || !values.out) {
    console.error("Say which locales and where: --from en --to de --out ./de.xlf");
    return 1;
  }
  if (!isFormat(values.format)) {
    console.error(`--format is one of ${TRANSLATION_FORMATS.join(", ")}`);
    return 1;
  }
  const chosen = [values.model, values.entries, values.release].filter(Boolean).length;
  if (chosen !== 1) {
    console.error("Choose what to export: --model <apiId>, --entries <id,\u2026> or --release <id>");
    return 1;
  }
  const selection = values.model ? { kind: "model", modelApiId: values.model, ...values.view ? { viewId: values.view } : {} } : values.entries ? { kind: "entries", entryIds: values.entries.split(",").map((id) => id.trim()) } : { kind: "release", releaseId: values.release };
  const result = await call(remoteOf(values), "/management/v1/translations/export", {
    method: "POST",
    body: JSON.stringify({
      selection,
      sourceLocale: values.from,
      targetLocale: values.to,
      format: values.format,
      onlyMissing: values["only-missing"],
      useMemory: !values["no-memory"]
    })
  });
  await writeFile3(values.out, result.content);
  console.log(
    `Wrote ${values.out}: ${result.units} texts (${result.segments} segments) of ${result.entries} entries, ${result.prefilled} segments from the translation memory.`
  );
  if (result.truncated) {
    console.log(
      "The selection has more entries than one export takes: narrow it and export the rest."
    );
  }
  return 0;
}
function printReport(report, applied) {
  for (const unit of report.units) {
    const failed = applied && unit.written === false;
    if (unit.status === "ready" && !failed) continue;
    if (unit.status === "unchanged" || unit.status === "untranslated") continue;
    const entry = unit.entryTitle ? `\u201C${unit.entryTitle}\u201D` : unit.entryId;
    const status = failed ? "failed" : unit.status;
    console.log(
      `  ${status.padEnd(9)} ${entry} \u203A ${unit.location}${unit.problem ? `: ${unit.problem}` : ""}`
    );
  }
  const { counts } = report;
  console.log(
    `${report.sourceLocale} \u2192 ${report.targetLocale}: ${counts.ready} ready, ${counts.unchanged} unchanged, ${counts.outdated} outdated, ${counts.untranslated} untranslated, ${counts.invalid} invalid, ${counts.missing} missing.`
  );
}
async function importCommand(argv) {
  const { values, positionals } = parseArgs5({
    args: argv,
    allowPositionals: true,
    options: {
      "dry-run": { type: "boolean", default: false },
      "apply-outdated": { type: "boolean", default: false },
      yes: { type: "boolean", default: false },
      url: { type: "string" },
      token: { type: "string" }
    }
  });
  const [path] = positionals;
  if (!path) {
    console.error("Name the translation file to import.");
    return 1;
  }
  const remote = remoteOf(values);
  const content = await readFile4(path, "utf8");
  const preview = await call(remote, "/management/v1/translations/preview", {
    method: "POST",
    body: JSON.stringify({ content })
  });
  printReport(preview, false);
  const writable = preview.counts.ready + (values["apply-outdated"] ? preview.counts.outdated : 0);
  if (values["dry-run"] || writable === 0) return preview.counts.invalid > 0 ? 1 : 0;
  if (!values.yes && process.stdin.isTTY) {
    const prompt = createInterface2({ input: process.stdin, output: process.stdout });
    const answer = await prompt.question(`Write ${writable} translations? [y/N] `);
    prompt.close();
    if (!/^y(es)?$/i.test(answer.trim())) return 1;
  }
  const result = await call(remote, "/management/v1/translations/import", {
    method: "POST",
    body: JSON.stringify({ content, applyOutdated: values["apply-outdated"] })
  });
  printReport(result, true);
  console.log(
    `Wrote ${result.written ?? 0} translations into ${result.entries ?? 0} entries; ${result.remembered ?? 0} segments remembered.`
  );
  return result.units.some((unit) => unit.written === false) ? 1 : 0;
}
async function runTranslations(argv) {
  const [action, ...rest] = argv;
  if (action === "export") return await exportCommand(rest);
  if (action === "import") return await importCommand(rest);
  console.error(
    `Use "zelto translations export" or "zelto translations import".

${TRANSLATIONS_USAGE}`
  );
  return 1;
}

// src/typegen.ts
import { once } from "node:events";
import { existsSync as existsSync2, watch } from "node:fs";
import { readFile as readFile5, writeFile as writeFile4 } from "node:fs/promises";
import { dirname as dirname2, relative as relative2, resolve as resolve2, sep as sep2 } from "node:path";
import { parseArgs as parseArgs6 } from "node:util";
import { buildSchema } from "graphql";

// src/typegenEmit.ts
var TypegenError = class extends Error {
  name = "TypegenError";
};
function tsDoc(text2, indent = "") {
  const lines = (text2 ?? "").trim().replaceAll("*/", "*\\/").split("\n").map((line) => line.trimEnd());
  if (lines.length === 1 && lines[0] === "") return "";
  if (lines.length === 1) return `${indent}/** ${lines[0]} */
`;
  return `${indent}/**
${lines.map((line) => `${indent} *${line ? ` ${line}` : ""}`).join("\n")}
${indent} */
`;
}
var literal = (value) => JSON.stringify(value);
var Declarations = class {
  byName = /* @__PURE__ */ new Map();
  blocks = [];
  add(name, code, origin) {
    const existing = this.byName.get(name);
    if (existing) {
      if (existing.code === code) return;
      throw new TypegenError(
        `Two generated types would be named ${name}: ${existing.origin} and ${origin}. Rename one of them.`
      );
    }
    this.byName.set(name, { code, origin });
    this.blocks.push(code);
  }
  /** A section heading between declarations. */
  section(title) {
    this.blocks.push(`// ${"-".repeat(3)} ${title} ${"-".repeat(Math.max(3, 92 - title.length))}`);
  }
};

// src/typegenContent.ts
var RICH_TEXT_TYPES = `/** A node of a rich text document: ProseMirror JSON (docs/CONTENT-API.md#queries). */
export interface RichTextNode {
  type: string;
  text?: string;
  attrs?: { [key: string]: unknown };
  marks?: { type: string; attrs?: { [key: string]: unknown } }[];
  content?: RichTextNode[];
}

/**
 * A rich text value. Embeds are nodes too (docs/RICH-TEXT.md): \`RichTextEntryEmbed\`,
 * \`RichTextAssetEmbed\` and \`RichTextComponentEmbed\`. Render it with the React or Solid
 * \`RichText\` component of \`@zelto/client\`, or \`richTextToHtml\`.
 */
export interface RichTextDocument extends RichTextNode {
  type: "doc";
}

/** An embedded entry; the field's \`references\` hold the entries. */
export interface RichTextEntryEmbed extends RichTextNode {
  type: "embed";
  attrs: { entryId: string };
}

/** An embedded asset; the field's \`assets\` hold the files. */
export interface RichTextAssetEmbed extends RichTextNode {
  type: "assetEmbed";
  attrs: { assetId: string; alt?: string | null; caption?: string | null };
}

/** An embedded component item, a block or inline; the field's \`components\` hold them typed. */
export interface RichTextComponentEmbed extends RichTextNode {
  type: "componentEmbed" | "inlineComponentEmbed";
  attrs: { id: string | null; component: string; data: { [key: string]: unknown } };
}`;
var HELPERS = `/** How many levels \`populate\` expanded: 0 leaves references, assets and terms as ids. */
export type PopulateDepth = 0 | 1 | 2;

/** The depth references of an entry read at depth \`D\` are expanded to. */
export type Shallower<D extends PopulateDepth> = [0, 0, 1][D];

/** A location field's value. */
export interface LatLng {
  lat: number;
  lng: number;
}

/**
 * A color field's value as the REST API reads it (webhooks and exports carry its \`hex\`; writes
 * take either).
 */
export interface ColorValue {
  /** \`#rrggbb\`, or \`#rrggbbaa\` when not fully opaque. */
  hex: string;
  /** Red, green and blue 0-255, alpha 0-1. */
  rgba: { r: number; g: number; b: number; a: number };
  /** A CSS color, like \`rgb(30 41 59 / 0.5)\`. */
  css: string;
}

/** An asset as \`populate\` expands it. */
export interface RestAsset {
  id: string;
  fileName: string;
  mimeType: string;
  /** Bytes. */
  size: number;
  width: number | null;
  height: number | null;
  /** In the first of the requested locales that has one. */
  alt: string | null;
  title: string | null;
  /** The library folder's path, like \`Marketing/Banners\`; null in the root. */
  folder: string | null;
  tags: string[];
  /** Whether \`url\` is a signed URL that expires. */
  private: boolean;
  url: string;
}

/** A taxonomy term as \`populate\` expands it. */
export interface RestTerm {
  id: string;
  apiId: string;
  name: string;
  /** The term apiIds from the root down, like \`tech/web/frontend\`. */
  path: string;
}

/** A record of a remote source (docs/REMOTE-CONTENT.md); \`record\` is there with \`populate\`. */
export interface ExternalReference {
  source: string;
  type: string;
  id: string;
  label?: string;
  record?: unknown;
}

/** A variant of an entry (docs/VARIANTS.md). */
export interface RestVariant {
  id: string;
  name: string | null;
  segments: string[];
  updatedAt: string | null;
  publishedAt: string | null;
  localizations: string[];
}

/** An entry as the REST API returns it: system fields, and its own fields under \`fields\`. */
export interface RestEntry<TModel extends string = string, TFields = { [field: string]: unknown }> {
  id: string;
  /** The model's apiId. */
  model: TModel;
  stage: string;
  /** The first locale of the requested chain. */
  locale: string;
  createdAt: string | null;
  updatedAt: string | null;
  publishedAt: string | null;
  /** The locales the entry has content in. */
  localizations: string[];
  /** The stages the entry exists in. */
  documentInStages: string[];
  fields: TFields;
}

/** A reference: the entry's id, or with \`populate\` the entry (an id when it can't be read). */
export type EntryRef<TEntry, D extends PopulateDepth> = D extends 0 ? string : string | TEntry;

/** An asset field's value: the asset's id, or with \`populate\` the asset. */
export type AssetRef<D extends PopulateDepth> = D extends 0 ? string : RestAsset;

/** A taxonomy field's value: the term's id, or with \`populate\` the term. */
export type TermRef<D extends PopulateDepth> = D extends 0 ? string : RestTerm;`;
var lowerFirst = (name) => name.charAt(0).toLowerCase() + name.slice(1);
var MAY_DANGLE = {
  reference: true,
  asset: true,
  taxonomy: true
};
function filledWhenPublished(field) {
  return field.required && !field.localized && field.config?.showWhen === void 0 && !isInverseField(field) && field.type !== "remote" && field.type !== "externalReference" && (field.list || !MAY_DANGLE[field.type]);
}
var filledFields = (snapshot) => new Map(
  snapshot.models.map((model) => [
    model.apiId,
    new Set(model.fields.filter(filledWhenPublished).map((field) => field.apiId))
  ])
);
function addContentTypes(snapshot, out, scalars, stage = "DRAFT") {
  const published = stage === "PUBLISHED";
  const models = new Map(snapshot.models.map((model) => [model.id, model]));
  const enumerations = new Map(snapshot.enumerations.map((e) => [e.id, e]));
  const depthAware = /* @__PURE__ */ new Map();
  const usesDepth = (model) => {
    const known = depthAware.get(model.id);
    if (known !== void 0) return known;
    depthAware.set(model.id, false);
    const uses = model.fields.some(
      (field) => field.type === "reference" || field.type === "asset" || field.type === "taxonomy" || field.type === "component" && (field.config?.allowedComponentIds ?? []).some((id) => {
        const component = models.get(id);
        return component ? usesDepth(component) : false;
      })
    );
    depthAware.set(model.id, uses);
    return uses;
  };
  const params = (model) => usesDepth(model) ? "<D extends PopulateDepth = 0>" : "";
  const args = (model, depth = "D") => usesDepth(model) ? `<${depth}>` : "";
  const itemType = (field) => {
    switch (field.type) {
      case "int":
      case "float":
        return "number";
      case "boolean":
        return "boolean";
      case "date":
        return scalars.Date ?? "string";
      case "datetime":
        return scalars.DateTime ?? "string";
      case "json":
        return scalars.Json ?? "unknown";
      case "location":
        return "LatLng";
      case "color":
        return "ColorValue";
      case "richText":
        return "RichTextDocument";
      case "enum": {
        const enumeration = enumerations.get(field.config?.enumerationId ?? "");
        return enumeration ? enumeration.apiId : "string";
      }
      case "reference": {
        const targets = (field.config?.allowedModelIds ?? []).flatMap((id) => {
          const model = models.get(id);
          return model ? [`${model.apiId}${args(model, "Shallower<D>")}`] : [];
        });
        return `EntryRef<${targets.join(" | ") || "never"}, D>`;
      }
      case "asset":
        return "AssetRef<D>";
      case "taxonomy":
        return "TermRef<D>";
      case "component": {
        const items = (field.config?.allowedComponentIds ?? []).flatMap((id) => {
          const component = models.get(id);
          return component ? [`${component.apiId}${args(component)}`] : [];
        });
        return items.join(" | ") || "never";
      }
      case "externalReference":
        return "ExternalReference";
      case "remote":
        return "unknown";
      default:
        return "string";
    }
  };
  const inverseNote = (field) => {
    const owner = models.get(field.config?.inverseOf?.modelId ?? "");
    const owning = owner?.fields.find((other) => other.id === field.config?.inverseOf?.fieldId);
    return owner && owning && `Inverse of ${owner.apiId}.${owning.apiId}: the ${owner.pluralApiId} whose ${owning.apiId} references this entry.`;
  };
  const fieldLines = (fields) => fields.map((field) => {
    const notes = [
      field.description,
      [
        field.required && "Required to publish.",
        field.unique && "Unique.",
        field.localized && "Localized: read in the requested locale chain.",
        field.type === "code" && `Code (${field.config?.codeLanguage ?? "plaintext"}).`,
        // Two-way references: read from the owning entries; writing it saves them.
        inverseNote(field)
      ].filter(Boolean).join(" "),
      // FS-08: editors and IDEs strike the field through.
      field.deprecated && `@deprecated ${field.deprecationReason ?? "No longer supported."}`
    ].filter(Boolean).join("\n\n");
    const item = itemType(field);
    const type = field.list ? `${item.includes(" ") ? `(${item})` : item}[]` : item;
    const nullable = !(published && filledWhenPublished(field));
    return `${tsDoc(notes, "  ")}  ${field.apiId}: ${type}${nullable ? " | null" : ""};`;
  }).join("\n");
  out.section("Content types (REST API, webhooks, exports)");
  out.add("PopulateDepth", HELPERS, "the content helper types");
  out.add("RichTextDocument", RICH_TEXT_TYPES, "the rich text types");
  for (const enumeration of snapshot.enumerations) {
    out.add(
      enumeration.apiId,
      enumTypeCode(
        enumeration.apiId,
        enumeration.values.map((value) => value.apiId)
      ),
      `enumeration ${enumeration.apiId}`
    );
  }
  for (const model of snapshot.models) {
    const fieldsName = model.kind === "component" ? `${model.apiId}Data` : `${model.apiId}Fields`;
    const origin = `${model.kind} ${model.apiId}`;
    out.add(
      fieldsName,
      `${tsDoc(`The fields of ${model.kind === "component" ? "a" : "an entry of"} ${model.apiId}.`)}export interface ${fieldsName}${params(model)} {
${fieldLines(model.fields)}
}`,
      origin
    );
    if (model.kind === "component") {
      out.add(
        model.apiId,
        `${tsDoc(model.description ?? `A ${model.displayName} item of a component field.`)}export interface ${model.apiId}${params(model)} {
  /** The item's stable id, the same in every locale. */
  id: string;
  component: ${literal(model.apiId)};
  data: ${fieldsName}${args(model)};
}`,
        origin
      );
      continue;
    }
    const extra = [];
    if (model.hierarchical) {
      extra.push(
        "  /** Where the entry sits in the model's tree (docs/TAXONOMIES.md#hierarchies-mod-16). */",
        "  hierarchy?: { parent: string | null; ancestors: string[]; path: string | null };"
      );
    }
    const varying = variantFields(model);
    if (varying.length > 0) {
      const keys = varying.map((field) => literal(field.apiId)).join(" | ");
      const fields = `${fieldsName}${args(model)}`;
      const variantValues = published ? `{ [K in ${keys}]: ${fields}[K] | null }` : `Pick<${fields}, ${keys}>`;
      extra.push(
        "  /** The variant a read for `segments` shows; null when none matched. */",
        "  variant?: RestVariant | null;",
        "  /** The entry's variants, with `variants`. */",
        `  variants?: (RestVariant & { fields: ${variantValues} })[];`
      );
    }
    const collection = lowerFirst(model.kind === "singleton" ? model.apiId : model.pluralApiId);
    const about = [
      model.description,
      `${model.kind === "singleton" ? "The singleton" : "An entry"} at \`/rest/v1/${collection}\`.`
    ].filter(Boolean).join("\n\n");
    out.add(
      model.apiId,
      `${tsDoc(about)}export interface ${model.apiId}${params(model)}
  extends RestEntry<${literal(model.apiId)}, ${fieldsName}${args(model)}> {${extra.length > 0 ? `
${extra.join("\n")}
` : ""}}`,
      origin
    );
  }
  const entryModels = snapshot.models.filter((model) => model.kind !== "component");
  out.add(
    "ContentModels",
    `${tsDoc("Every model's entry type by apiId, read at populate depth `D`.")}export interface ContentModels<D extends PopulateDepth = 0> {
${entryModels.map((model) => `  ${model.apiId}: ${model.apiId}${args(model)};`).join("\n")}
}`,
    "the model map"
  );
  out.add(
    "RestCollections",
    `${tsDoc(
      "The REST API's collections and what they hold at populate depth 0, 1 and 2: pass it to `createRestClient<RestCollections>()` from `@zelto/client`."
    )}export type RestCollections = {
${entryModels.map((model) => {
      const collection = lowerFirst(model.kind === "singleton" ? model.apiId : model.pluralApiId);
      const at2 = (depth) => `${model.apiId}${args(model, String(depth))}`;
      return `  ${collection}: [${at2(0)}, ${at2(1)}, ${at2(2)}];`;
    }).join("\n")}
};`,
    "the collection map"
  );
}
var enumTypeCode = (name, values) => `export type ${name} = ${values.length > 0 ? values.map(literal).join(" | ") : "never"};`;

// src/typegenDocuments.ts
import { readdir as readdir3 } from "node:fs/promises";
import { extname as extname2, join as join3 } from "node:path";
function globRegex(glob) {
  let source = "";
  let braces = 0;
  const pattern = glob.replace(/^\.\//, "");
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern.charAt(index);
    if (char === "*" && pattern[index + 1] === "*") {
      index++;
      if (pattern[index + 1] === "/") {
        index++;
        source += "(?:.*/)?";
      } else source += ".*";
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else if (char === "{") {
      braces++;
      source += "(?:";
    } else if (char === "}" && braces > 0) {
      braces--;
      source += ")";
    } else if (char === "," && braces > 0) source += "|";
    else source += char.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
}
var SKIPPED = { node_modules: true, dist: true, ".output": true };
async function findFiles(root, globs) {
  const include = globs.filter((glob) => !glob.startsWith("!")).map(globRegex);
  const exclude = globs.filter((glob) => glob.startsWith("!")).map((glob) => globRegex(glob.slice(1)));
  const found = [];
  const walk = async (folder) => {
    const entries = await readdir3(join3(root, folder), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = folder ? `${folder}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!entry.name.startsWith(".") && !SKIPPED[entry.name]) await walk(path);
      } else if (include.some((glob) => glob.test(path)) && !exclude.some((glob) => glob.test(path))) {
        found.push(path);
      }
    }
  };
  await walk("");
  return found.sort();
}
var TAGS = { graphql: true, gql: true };
function extractDocuments(file, text2, ts) {
  const extension = extname2(file);
  if (extension === ".graphql" || extension === ".gql") {
    return {
      sources: text2.trim() ? [{ file, line: 1, column: 1, text: text2, kind: "file" }] : [],
      problems: []
    };
  }
  const sourceFile = ts.createSourceFile(
    file,
    text2,
    ts.ScriptTarget.Latest,
    true,
    extension === ".tsx" || extension === ".jsx" ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const sources = [];
  const problems = [];
  const add = (literal2, body, kind) => {
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(
      literal2.getStart(sourceFile) + 1
    );
    sources.push({ file, line: line + 1, column: character + 1, text: body, kind });
  };
  const interpolated = (node) => {
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    problems.push(
      `${file}:${line + 1}:${character + 1}: GraphQL text can't have \${\u2026}: typegen reads it as written. Spread fragments by name (...PostFields) instead.`
    );
  };
  const visit2 = (node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && TAGS[node.expression.text]) {
      const [argument] = node.arguments;
      if (argument && (ts.isNoSubstitutionTemplateLiteral(argument) || ts.isStringLiteral(argument))) {
        add(argument, argument.text, "call");
      } else if (argument && ts.isTemplateExpression(argument)) interpolated(argument);
    } else if (ts.isTaggedTemplateExpression(node) && ts.isIdentifier(node.tag) && TAGS[node.tag.text]) {
      if (ts.isNoSubstitutionTemplateLiteral(node.template)) {
        add(node.template, node.template.text, "tag");
      } else interpolated(node.template);
    }
    ts.forEachChild(node, visit2);
  };
  visit2(sourceFile);
  return { sources, problems };
}

// src/typegenOperations.ts
import {
  GraphQLError,
  getLocation,
  isAbstractType,
  isEnumType,
  isInputObjectType,
  isInputType,
  isListType,
  isNonNullType,
  isObjectType,
  isRequiredInputField,
  isScalarType,
  Kind,
  LoneAnonymousOperationRule,
  NoUnusedFragmentsRule,
  parse as parse2,
  Source,
  specifiedRules,
  typeFromAST,
  validate as validate2,
  visit
} from "graphql";
var DEFAULT_SCALARS = {
  ID: "string",
  String: "string",
  Int: "number",
  Float: "number",
  Boolean: "boolean",
  Date: "string",
  DateTime: "string",
  Json: "unknown"
};
function position(source, offset) {
  const { line, column } = getLocation(source, offset);
  const start = source.locationOffset;
  return `${source.name}:${line + start.line - 1}:${line === 1 ? column + start.column - 1 : column}`;
}
function located(error) {
  const places = (error.nodes ?? []).flatMap(
    (node) => node.loc ? [position(node.loc.source, node.loc.start)] : []
  );
  const offset = error.positions?.[0];
  if (places.length === 0 && error.source && offset !== void 0) {
    places.push(position(error.source, offset));
  }
  const [first2, ...others] = places;
  if (!first2) return error.message;
  return `${first2}: ${error.message}${others.length > 0 ? ` (also ${others.join(", ")})` : ""}`;
}
var ROOT_SUFFIX = { query: "Query", mutation: "Mutation", subscription: "Subscription" };
function addOperationTypes(schema, sources, out, scalars, filled) {
  const problems = [];
  const parsed = [];
  for (const source of sources) {
    try {
      parsed.push({
        source,
        document: parse2(
          new Source(source.text, source.file, { line: source.line, column: source.column })
        )
      });
    } catch (error) {
      if (!(error instanceof GraphQLError)) throw error;
      problems.push(located(error));
    }
  }
  const definitions = parsed.flatMap(({ document }) => document.definitions);
  const operations = [];
  const fragments = /* @__PURE__ */ new Map();
  for (const definition of definitions) {
    if (definition.kind === Kind.OPERATION_DEFINITION) {
      if (!definition.name && definition.loc) {
        problems.push(
          `${position(definition.loc.source, definition.loc.start)}: Name the operation (like \`query Posts { \u2026 }\`): its types are named after it.`
        );
      }
      operations.push(definition);
    } else if (definition.kind === Kind.FRAGMENT_DEFINITION) {
      fragments.set(definition.name.value, definition);
    } else if (definition.loc) {
      problems.push(
        `${position(definition.loc.source, definition.loc.start)}: Only operations and fragments belong in documents.`
      );
    }
  }
  const rules = specifiedRules.filter(
    (rule) => rule !== NoUnusedFragmentsRule && rule !== LoneAnonymousOperationRule
  );
  if (problems.length === 0) {
    for (const error of validate2(schema, { kind: Kind.DOCUMENT, definitions }, rules)) {
      problems.push(located(error));
    }
  }
  if (problems.length > 0) {
    throw new TypegenError(
      `${problems.length === 1 ? "A GraphQL document is invalid" : `${problems.length} problems in GraphQL documents`}:
${problems.map((problem) => `  ${problem}`).join("\n")}`
    );
  }
  const enums = /* @__PURE__ */ new Set();
  const inputs = /* @__PURE__ */ new Set();
  let richText = false;
  const applies = (condition, type) => {
    if (condition === type.name) return true;
    const named = schema.getType(condition);
    return named !== void 0 && isAbstractType(named) && schema.isSubType(named, type);
  };
  const collectFields = (type, sets, fields = /* @__PURE__ */ new Map(), conditional = false) => {
    for (const set of sets) {
      for (const selection of set.selections) {
        const optional = conditional || (selection.directives ?? []).some(
          (directive) => directive.name.value === "skip" || directive.name.value === "include"
        );
        if (selection.kind === Kind.FIELD) {
          const key = selection.alias?.value ?? selection.name.value;
          const entry = fields.get(key);
          if (entry) {
            entry.nodes.push(selection);
            entry.optional &&= optional;
          } else {
            fields.set(key, { nodes: [selection], optional });
          }
        } else if (selection.kind === Kind.INLINE_FRAGMENT) {
          if (!selection.typeCondition || applies(selection.typeCondition.name.value, type)) {
            collectFields(type, [selection.selectionSet], fields, optional);
          }
        } else {
          const fragment = fragments.get(selection.name.value);
          if (fragment && applies(fragment.typeCondition.name.value, type)) {
            collectFields(type, [fragment.selectionSet], fields, optional);
          }
        }
      }
    }
    return fields;
  };
  const objectSelection = (type, sets, indent) => {
    const lines = [];
    for (const [key, { nodes, optional }] of collectFields(type, sets)) {
      const name = nodes[0]?.name.value ?? key;
      const field = type.getFields()[name];
      let value;
      if (name === "__typename") value = literal(type.name);
      else if (!field) value = "unknown";
      else {
        const subSets = nodes.flatMap((node) => node.selectionSet ? [node.selectionSet] : []);
        value = outputType(
          field.type,
          subSets,
          `${indent}  `,
          /RichText$/.test(type.name) && name === "json",
          filled?.get(type.name)?.has(name) ?? false
        );
      }
      const doc = [
        field?.description,
        field?.deprecationReason ? `@deprecated ${field.deprecationReason}` : void 0
      ].filter(Boolean).join("\n\n");
      lines.push(`${tsDoc(doc, `${indent}  `)}${indent}  ${key}${optional ? "?" : ""}: ${value};`);
    }
    return lines.length === 0 ? "{}" : `{
${lines.join("\n")}
${indent}}`;
  };
  const selectionType = (type, sets, indent) => {
    if (isObjectType(type)) return objectSelection(type, sets, indent);
    if (!isAbstractType(type)) return "unknown";
    const members = [
      ...new Set(
        schema.getPossibleTypes(type).map((member) => objectSelection(member, sets, indent))
      )
    ];
    return members.join(" | ") || "never";
  };
  const listOf = (item) => /^[\w.]+$/.test(item) ? `${item}[]` : `Array<${item}>`;
  const outputType = (type, sets, indent, richTextJson, nonNull = false) => {
    const nullable = !nonNull && !isNonNullType(type);
    const inner = isNonNullType(type) ? type.ofType : type;
    let value;
    if (isListType(inner)) value = listOf(outputType(inner.ofType, sets, indent, richTextJson));
    else if (isScalarType(inner)) {
      richText ||= richTextJson;
      value = richTextJson ? "RichTextDocument" : scalars[inner.name] ?? "unknown";
    } else if (isEnumType(inner)) {
      enums.add(inner.name);
      value = inner.name;
    } else value = selectionType(inner, sets, indent);
    return nullable ? `${value} | null` : value;
  };
  const inputType = (type) => {
    const nullable = !isNonNullType(type);
    const inner = isNonNullType(type) ? type.ofType : type;
    let value;
    if (isListType(inner)) value = listOf(inputType(inner.ofType));
    else if (isScalarType(inner)) value = scalars[inner.name] ?? "unknown";
    else {
      (isEnumType(inner) ? enums : inputs).add(inner.name);
      value = inner.name;
    }
    return nullable ? `${value} | null` : value;
  };
  const fragmentsOf = (node, found = /* @__PURE__ */ new Set()) => {
    visit(node, {
      FragmentSpread(spread) {
        const fragment = fragments.get(spread.name.value);
        if (fragment && !found.has(fragment.name.value)) {
          found.add(fragment.name.value);
          fragmentsOf(fragment, found);
        }
      }
    });
    return found;
  };
  const documentText = (node) => [node, ...[...fragmentsOf(node)].flatMap((name) => fragments.get(name) ?? [])].map(
    (definition) => definition.loc ? definition.loc.source.body.slice(definition.loc.start, definition.loc.end) : ""
  ).join("\n\n");
  if (operations.length === 0 && fragments.size === 0) return { operations: 0, fragments: 0 };
  out.section("GraphQL operations");
  out.add("TypedDocumentString", TYPED_DOCUMENT_CLASS, "the document class");
  for (const fragment of fragments.values()) {
    const type = schema.getType(fragment.typeCondition.name.value);
    if (!type) continue;
    const name = `${fragment.name.value}Fragment`;
    out.add(
      name,
      `${tsDoc(`The fields fragment ${fragment.name.value} selects on ${type.name}.`)}export type ${name} = ${selectionType(type, [fragment.selectionSet], "")};`,
      `fragment ${fragment.name.value}`
    );
  }
  const documentNames = /* @__PURE__ */ new Map();
  for (const operation of operations) {
    const root = schema.getRootType(operation.operation);
    const opName = operation.name?.value ?? "";
    const name = `${opName}${ROOT_SUFFIX[operation.operation]}`;
    if (!root) continue;
    const variables = operation.variableDefinitions ?? [];
    const variableLines = variables.map((definition) => {
      const type = typeFromAST(schema, definition.type);
      const required = definition.type.kind === Kind.NON_NULL_TYPE && !definition.defaultValue;
      return `  ${definition.variable.name.value}${required ? "" : "?"}: ${type && isInputType(type) ? inputType(type) : "unknown"};`;
    });
    const where = operation.loc ? position(operation.loc.source, operation.loc.start) : "";
    out.add(
      name,
      `${tsDoc(`The result of ${operation.operation} ${opName} (${where}).`)}export type ${name} = ${objectSelection(root, [operation.selectionSet], "")};`,
      `${operation.operation} ${opName}`
    );
    out.add(
      `${name}Variables`,
      `export type ${name}Variables = ${variableLines.length > 0 ? `{
${variableLines.join("\n")}
}` : "Record<string, never>"};`,
      `${operation.operation} ${opName}`
    );
    const documentName = `${opName}Document`;
    documentNames.set(operation, documentName);
    out.add(
      documentName,
      `export const ${documentName} = new TypedDocumentString<${name}, ${name}Variables>(${literal(documentText(operation))});`,
      `${operation.operation} ${opName}`
    );
  }
  for (const name of inputs) {
    const type = schema.getType(name);
    if (!isInputObjectType(type)) continue;
    const lines = Object.values(type.getFields()).map(
      (field) => `${tsDoc(field.description, "  ")}  ${field.name}${isRequiredInputField(field) ? "" : "?"}: ${inputType(field.type)};`
    );
    out.add(
      name,
      `${tsDoc(type.description)}export type ${name} = {
${lines.join("\n")}
};`,
      `input ${name}`
    );
  }
  for (const name of enums) {
    const type = schema.getType(name);
    if (isEnumType(type)) {
      out.add(
        name,
        enumTypeCode(
          name,
          type.getValues().map((value) => value.name)
        ),
        `enum ${name}`
      );
    }
  }
  if (richText) out.add("RichTextDocument", RICH_TEXT_TYPES, "the rich text types");
  const calls = /* @__PURE__ */ new Map();
  for (const { source, document } of parsed) {
    if (source.kind !== "call") continue;
    const ops = document.definitions.filter(
      (definition) => definition.kind === Kind.OPERATION_DEFINITION
    );
    const [only] = ops;
    if (ops.length > 1) {
      throw new TypegenError(
        `${source.file}:${source.line}:${source.column}: Put one operation in each graphql() call.`
      );
    }
    if (only) {
      const name2 = documentNames.get(only);
      if (name2) calls.set(source.text, name2);
      continue;
    }
    const first2 = document.definitions.find(
      (definition) => definition.kind === Kind.FRAGMENT_DEFINITION
    );
    if (!first2) continue;
    const name = `${first2.name.value}FragmentDocument`;
    out.add(
      name,
      `export const ${name} = new TypedDocumentString<${first2.name.value}Fragment, Record<string, never>>(${literal(documentText(first2))});`,
      `fragment ${first2.name.value}`
    );
    calls.set(source.text, name);
  }
  const overloads = [...calls].map(([text2, name]) => `export function graphql(source: ${literal(text2)}): typeof ${name};
`).join("");
  const entries = [...calls].map(([text2, name]) => `  ${literal(text2)}: ${name},
`).join("");
  out.blocks.push(`/**
 * A GraphQL document, typed by its text when \`zelto typegen\` has seen it: write queries as
 * \`graphql(\\\`query Posts { \u2026 }\\\`)\` and run typegen again after changing one.
 */
${overloads}export function graphql(source: string): TypedDocumentString<unknown, { [variable: string]: unknown }>;
export function graphql(source: string): unknown {
  return documents[source] ?? new TypedDocumentString(source);
}

const documents: { [source: string]: TypedDocumentString<unknown, never> } = {${entries ? `
${entries}` : ""}};`);
  return { operations: operations.length, fragments: fragments.size };
}
var TYPED_DOCUMENT_CLASS = `/**
 * A GraphQL document carrying its result and variables types (\`__apiType\`, as graphql-codegen's
 * TypedDocumentString). It's a String, so any GraphQL client can send it; \`@zelto/client\`
 * infers \`request\`'s and \`subscribe\`'s data and variables from it.
 */
export class TypedDocumentString<TResult, TVariables> extends String {
  declare readonly __apiType?: (variables: TVariables) => TResult;
}`;

// src/typegen.ts
var TYPEGEN_USAGE = `TypeScript types (docs/TYPEGEN.md):
  zelto typegen [--out <file>] [--documents <glob>]... [--schema <file.graphql>]
                  [--stage DRAFT|PUBLISHED] [--check] [--watch]
      Writes TypeScript types of the environment's content (every model, component and
      enumeration, as the REST API returns them) and of the GraphQL operations in the documents
      (.graphql files, and graphql(\`\u2026\`) calls and gql\`\u2026\` templates in code), checked against
      the environment's GraphQL schema: result and variables types, a typed <Name>Document per
      operation, and graphql(), which types each call by its text. Reads the environment with
      --url and --token (any token that reads content); without them, content types come from
      the config's models and operations need --schema (an SDL file). --stage PUBLISHED, for
      sites that read with a PUBLISHED-only token, makes required fields non-null (except
      localized, conditional and single reference, asset and taxonomy fields); it needs the
      models. Defaults come from the config's \`typegen\` section; documents and --out are
      relative to the config file.
      --check writes nothing and exits with 1 when the file is out of date (for CI). --watch
      writes it again when a document, the config or the schema file changes, and when the
      environment's schema does (checked every 5 seconds).`;
function generateTypes(inputs) {
  const out = new Declarations();
  const parts = [];
  const published = inputs.stage === "PUBLISHED";
  if (inputs.snapshot && inputs.content !== false) {
    addContentTypes(inputs.snapshot, out, inputs.scalars, inputs.stage);
    parts.push(
      `${inputs.snapshot.models.length} models and components`,
      `${inputs.snapshot.enumerations.length} enumerations`
    );
  }
  if (inputs.documents.length > 0) {
    if (!inputs.sdl) {
      throw new TypegenError(
        "Typing GraphQL operations needs the GraphQL schema: give --url and --token (or ZELTO_URL and ZELTO_TOKEN), or an SDL file with --schema."
      );
    }
    if (published && !inputs.snapshot) {
      throw new TypegenError(
        "--stage PUBLISHED needs the models to know which fields are required: give --url and --token (or ZELTO_URL and ZELTO_TOKEN), or models in the config."
      );
    }
    let schema;
    try {
      schema = buildSchema(inputs.sdl);
    } catch (error) {
      throw new TypegenError(
        `The GraphQL schema doesn't parse: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    const counts = addOperationTypes(
      schema,
      inputs.documents,
      out,
      inputs.scalars,
      published && inputs.snapshot ? filledFields(inputs.snapshot) : void 0
    );
    parts.push(`${counts.operations} operations`, `${counts.fragments} fragments`);
  }
  if (out.blocks.length === 0) {
    throw new TypegenError(
      "Nothing to generate: no models in the schema read and no GraphQL documents found."
    );
  }
  const code = `// Generated by \`zelto typegen\` from ${inputs.from}${published ? " for PUBLISHED reads" : ""}. Don't edit it: run \`zelto typegen\` again.
/* eslint-disable */

${out.blocks.join("\n\n")}
`;
  return { code, summary: parts.join(", ") };
}
async function runTypegen(argv) {
  const { values } = parseArgs6({
    args: argv,
    options: {
      config: { type: "string", default: "zelto.config.ts" },
      url: { type: "string" },
      token: { type: "string" },
      out: { type: "string" },
      documents: { type: "string", multiple: true },
      schema: { type: "string" },
      stage: { type: "string" },
      check: { type: "boolean", default: false },
      watch: { type: "boolean", default: false }
    }
  });
  const configPath = resolve2(values.config);
  const base = dirname2(configPath);
  const shown = (path) => {
    const local = relative2(process.cwd(), path);
    return local && !local.startsWith("..") ? local : path;
  };
  const url = values.url ?? process.env.ZELTO_URL;
  const token = values.token ?? process.env.ZELTO_TOKEN;
  const remote = url && token ? { url, token } : null;
  const settingsOf = async () => {
    const config = existsSync2(configPath) ? await loadConfig(configPath) : {};
    const settings2 = config.typegen ?? {};
    const schemaFile = values.schema ? resolve2(values.schema) : settings2.schema ? resolve2(base, settings2.schema) : void 0;
    const stage = values.stage ?? settings2.stage ?? "DRAFT";
    if (stage !== "DRAFT" && stage !== "PUBLISHED") {
      throw new TypegenError(`The stage is DRAFT or PUBLISHED, not "${stage}".`);
    }
    return {
      config,
      out: values.out ? resolve2(values.out) : resolve2(base, settings2.out ?? "zelto.gen.ts"),
      documents: values.documents ?? settings2.documents ?? [],
      schemaFile,
      scalars: { ...DEFAULT_SCALARS, ...settings2.scalars },
      content: settings2.content ?? true,
      stage
    };
  };
  const schemaOf = async (settings2) => {
    const needsModels = settings2.content || settings2.stage === "PUBLISHED";
    const sdlFile = settings2.schemaFile ? await readFile5(settings2.schemaFile, "utf8").catch(() => {
      throw new TypegenError(`Can't read the schema file ${shown(settings2.schemaFile ?? "")}`);
    }) : void 0;
    if (remote) {
      const [live, sdl] = await Promise.all([fetchSchema(remote), sdlFile ?? fetchSdl(remote)]);
      return {
        from: `${live.project ?? "project"}/${live.environment}`,
        schemaVersion: live.schemaVersion,
        snapshot: needsModels ? live.snapshot : void 0,
        sdl
      };
    }
    const { models, enumerations, taxonomies } = settings2.config;
    const from = [
      models && shown(configPath),
      settings2.schemaFile && shown(settings2.schemaFile)
    ].filter(Boolean);
    return {
      from: from.join(" and ") || "nothing",
      schemaVersion: void 0,
      // Ids don't show in the types, so the config resolves on its own.
      snapshot: models && needsModels ? resolveConfig({ models, enumerations, taxonomies }, EMPTY_SNAPSHOT) : void 0,
      sdl: sdlFile
    };
  };
  const { default: ts } = await import("typescript");
  const documentsOf = async (settings2) => {
    const files = (await findFiles(base, settings2.documents)).filter(
      (file) => resolve2(base, file) !== settings2.out
    );
    const sources = [];
    const problems = [];
    for (const file of files) {
      const found = extractDocuments(
        shown(resolve2(base, file)),
        await readFile5(resolve2(base, file), "utf8"),
        ts
      );
      sources.push(...found.sources);
      problems.push(...found.problems);
    }
    if (problems.length > 0) throw new TypegenError(problems.join("\n"));
    return sources;
  };
  let settings = await settingsOf();
  let schema = await schemaOf(settings);
  const run = async () => {
    const { code, summary } = generateTypes({
      from: schema.from,
      snapshot: schema.snapshot,
      content: settings.content,
      stage: settings.stage,
      sdl: schema.sdl,
      documents: await documentsOf(settings),
      scalars: settings.scalars
    });
    const current = existsSync2(settings.out) ? await readFile5(settings.out, "utf8") : null;
    if (values.check) {
      if (current === code) {
        console.log(`${shown(settings.out)} is up to date (${summary}).`);
        return true;
      }
      console.error(
        `${shown(settings.out)} is ${current === null ? "missing" : "out of date"}: run \`zelto typegen\`.`
      );
      return false;
    }
    if (current !== code) await writeFile4(settings.out, code);
    console.log(
      `${current === code ? "Unchanged" : "Wrote"} ${shown(settings.out)} from ${schema.from}: ${summary}.`
    );
    return true;
  };
  if (!values.watch) return await run() ? 0 : 1;
  let pending = null;
  let running = false;
  const schedule = (reload) => {
    pending = { reload: reload || (pending?.reload ?? false) };
    if (running) return;
    running = true;
    void (async () => {
      while (pending) {
        const { reload: reloadSchema } = pending;
        pending = null;
        try {
          if (reloadSchema) {
            settings = await settingsOf();
            schema = await schemaOf(settings);
          }
          await run();
        } catch (error) {
          console.error(error instanceof Error ? error.message : String(error));
        }
      }
      running = false;
    })();
  };
  try {
    await run();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
  }
  const documentGlobs = () => settings.documents.filter((glob) => !glob.startsWith("!")).map(globRegex);
  const watcher = watch(base, { recursive: true }, (_event, filename) => {
    if (!filename) return;
    const path = resolve2(base, filename);
    const local = filename.split(sep2).join("/");
    if (path === settings.out || local.split("/").some((part) => part === "node_modules")) return;
    if (path === configPath || path === settings.schemaFile) schedule(true);
    else if (documentGlobs().some((glob) => glob.test(local))) schedule(false);
  });
  const poll = remote ? setInterval(() => {
    fetchSchema(remote).then(
      (live) => {
        if (live.schemaVersion !== schema.schemaVersion) schedule(true);
      },
      (error) => console.error(error instanceof Error ? error.message : error)
    );
  }, 5e3) : void 0;
  console.log("Watching for changes; press Ctrl+C to stop.");
  await once(process, "SIGINT");
  watcher.close();
  clearInterval(poll);
  return 0;
}

// src/bin.ts
var USAGE = `Usage: zelto <command> [options]

Commands:
  pull     Write the environment's schema and settings to the config file
  plan     Show what apply would change
  apply    Change the environment's schema and settings to match the config file
  migrate  Run content migration scripts (see below)
  env      Environments and aliases: list, clone, promote, rollback, diff (see below)
  queries  Persisted queries: push, list (see below)
  export   Write the environment's schema and content as a bundle
  import   Import a bundle, or another CMS's export, into the environment
  lint     Check the schema's health (see below)
  schema   Import models from another environment or a template (see below)
  listen   Forward webhook events to a local URL while developing (see below)
  typegen  Write TypeScript types of the content and GraphQL operations (see below)
  translations  Export texts for translators as XLIFF or CSV, import translations (see below)

Options:
  --config <path>  The config file (default: zelto.config.ts)
  --url <url>      The deployment's HTTP actions URL (default: $ZELTO_URL)
  --token <token>  An API token for the environment (default: $ZELTO_TOKEN). Reading settings
                   needs settings:read; apply needs schema:write for the schema, settings:write
                   for settings and members:manage for roles
  --yes            Apply changes that delete or move content without asking
  --force          Let pull rewrite an existing config file's schema and settings; its other
                   sections (like typegen) are kept as written
  --help           Show this help

Migrations:
  zelto migrate <file.ts|dir>... [--dry-run] [--force] [--republish] [--batch <n>]
      Runs each migration (a directory: its .ts and .js files in name order) once per
      environment: an applied one is skipped unless --force, an interrupted one resumes.
      --dry-run prints every change and writes nothing. --republish publishes changed entries
      again where they were published with nothing else unpublished. The token needs
      content:read and content:update (content:create, content:publish for those helpers).
  zelto migrate --status
      The migrations run in the environment.

${ENV_USAGE}

${TRANSFER_USAGE}

${SCHEMA_USAGE}

${LISTEN_USAGE}

${TYPEGEN_USAGE}

${TRANSLATIONS_USAGE}`;
var SETTINGS_KEYS = [
  "locales",
  "stages",
  "roles",
  "webhooks",
  "workflows",
  "previewUrls",
  "validators"
];
async function confirm(environment) {
  if (!process.stdin.isTTY) {
    console.error("Refusing to delete or move content without --yes.");
    return false;
  }
  const prompt = createInterface3({ input: process.stdin, output: process.stdout });
  const answer = await prompt.question(`Type "${environment}" to apply anyway: `);
  prompt.close();
  if (answer.trim() === environment) return true;
  console.error("Not applied.");
  return false;
}
async function settingsOrNull(remote) {
  try {
    return await fetchSettings(remote);
  } catch (error) {
    if (error instanceof ApiError && error.code === "FORBIDDEN") return null;
    throw error;
  }
}
async function configCommand(command, argv) {
  const { values } = parseArgs7({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: "string", default: "zelto.config.ts" },
      url: { type: "string" },
      token: { type: "string" },
      yes: { type: "boolean", default: false },
      force: { type: "boolean", default: false }
    }
  });
  const remote = remoteOf(values);
  const configPath = resolve3(values.config);
  const live = await fetchSchema(remote);
  const where = `${live.project ?? "project"}/${live.environment}`;
  if (command === "pull") {
    if (existsSync3(configPath) && !values.force) {
      console.error(`${values.config} exists; pass --force to overwrite it.`);
      return 1;
    }
    const settings = await settingsOrNull(remote);
    const withoutWebhooks = settings?.settings.webhooks.some(hasShortUrl) ?? false;
    const written = settings ? SETTINGS_KEYS.filter((key) => key !== "webhooks" || !withoutWebhooks) : [];
    const kept = existsSync3(configPath) ? await keptConfig(
      values.config,
      await readFile6(configPath, "utf8"),
      /* @__PURE__ */ new Set(["models", "enumerations", "taxonomies", ...written])
    ) : void 0;
    await writeFile5(
      configPath,
      printConfig(live.snapshot, settings ? settingsToConfig(settings, live.snapshot) : {}, kept)
    );
    console.log(
      `Wrote the schema${settings ? " and settings" : ""} of ${where} (schema version ${live.schemaVersion}) to ${values.config}.`
    );
    if (!settings)
      console.log("The token can't read settings (settings:read), so they're left out.");
    if (withoutWebhooks) {
      console.log(
        "The token can't see webhooks' full URLs (settings:write), so webhooks are left out."
      );
    }
    return 0;
  }
  const config = await loadConfig(configPath);
  const managesSettings = SETTINGS_KEYS.some((key) => config[key] !== void 0);
  let settingsRemote = null;
  if (managesSettings) {
    settingsRemote = await settingsOrNull(remote);
    if (!settingsRemote) {
      console.error(
        `${values.config} declares settings, but the token can't read them: give it settings:read (settings:write to apply).`
      );
      return 1;
    }
  }
  const validatorIds = settingsRemote && config.validators ? validatorIdsOf(config.validators, settingsRemote.settings.validators) : void 0;
  let desired = live.snapshot;
  let schemaPlan = planSchema(live.snapshot, live.snapshot);
  if (config.models) {
    desired = resolveConfig(
      {
        models: validatorIds ? withValidatorIds(config.models, validatorIds) : config.models,
        enumerations: config.enumerations,
        taxonomies: config.taxonomies
      },
      live.snapshot
    );
    schemaPlan = planSchema(
      live.snapshot,
      desired,
      migrationValuesOf({ models: config.models }, desired)
    );
  } else if (config.enumerations || config.taxonomies) {
    throw new ConfigError(
      config.enumerations ? "enumerations" : "taxonomies",
      "declare `models` too: the schema is managed as a whole"
    );
  }
  const settingsPlan = settingsRemote ? planSettings({
    config,
    remote: settingsRemote,
    snapshot: desired,
    env: process.env,
    requireSecrets: command === "apply",
    ...validatorIds ? { validatorIds } : {}
  }) : null;
  const settingsLines = settingsPlan?.lines ?? [];
  for (const note of settingsPlan?.notes ?? []) console.log(`Note: ${note}`);
  if (schemaPlan.ops.length === 0 && settingsLines.length === 0) {
    console.log(`${where} already matches ${values.config}.`);
    return 0;
  }
  console.log(`Changes to ${where}:`);
  if (schemaPlan.ops.length > 0) {
    console.log(`Schema (version ${live.schemaVersion}):`);
    for (const op of schemaPlan.ops) console.log(`  ${describeOp(op, live.snapshot, desired)}`);
  }
  if (settingsLines.length > 0) {
    console.log("Settings:");
    for (const line of settingsLines) console.log(`  ${line}`);
  }
  const destructive = schemaPlan.destructive.length + (settingsPlan?.destructive.length ?? 0);
  if (destructive > 0) console.log(`
${destructive} change(s) delete or move content.`);
  if (command === "plan") return 0;
  if (destructive > 0 && !values.yes && !await confirm(live.environment)) return 1;
  const isEarly = (change) => change.section === "validators" && change.action !== "remove";
  const validatorsFirst = (settingsPlan?.changes ?? []).filter(isEarly);
  const otherChanges = (settingsPlan?.changes ?? []).filter((change) => !isEarly(change));
  const base = { ...settingsPlan?.base };
  if (validatorsFirst.length > 0) {
    const applied = await applySettings(remote, {
      base: { validators: base.validators ?? "" },
      changes: validatorsFirst,
      confirm: false
    });
    base.validators = applied.hashes.validators;
  }
  if (schemaPlan.ops.length > 0) {
    const result = await applyPlan(remote, {
      baseSchemaVersion: live.schemaVersion,
      ops: schemaPlan.ops,
      title: `Schema as code: ${schemaPlan.ops.length} change(s) from ${values.config}`,
      confirmDestructive: schemaPlan.destructive.length > 0
    });
    console.log(`Applied the schema: ${where} is at schema version ${result.schemaVersion}.`);
  }
  if (otherChanges.length > 0) {
    const otherBase = {};
    for (const change of otherChanges) otherBase[change.section] = base[change.section];
    await applySettings(remote, {
      base: otherBase,
      changes: otherChanges,
      confirm: (settingsPlan?.destructive.length ?? 0) > 0
    });
  }
  if (settingsPlan && settingsPlan.changes.length > 0) {
    console.log(`Applied ${settingsPlan.lines.length} settings change(s).`);
  }
  return 0;
}
async function migrationFiles(paths) {
  const files = [];
  for (const path of paths) {
    if ((await stat3(path)).isDirectory()) {
      const names = (await readdir4(path)).filter((name) => /\.(ts|js|mjs)$/.test(name) && !name.endsWith(".d.ts")).sort();
      files.push(...names.map((name) => join4(path, name)));
    } else files.push(path);
  }
  return files;
}
async function migrateCommand(argv) {
  const { values, positionals } = parseArgs7({
    args: argv,
    allowPositionals: true,
    options: {
      url: { type: "string" },
      token: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      republish: { type: "boolean" },
      batch: { type: "string", default: "25" },
      status: { type: "boolean", default: false }
    }
  });
  const api = httpMigrationApi(remoteOf(values));
  if (values.status) {
    const { migrations } = await api.runs();
    for (const run of migrations) {
      const { seen, changed, failed: failed2 } = run.counts;
      console.log(
        `${run.status.padEnd(9)} ${run.name}  ${run.appliedAt ?? run.startedAt}  ${seen} seen, ${changed} changed, ${failed2} failed`
      );
    }
    if (migrations.length === 0) console.log("No migrations have run in this environment.");
    return 0;
  }
  const files = await migrationFiles(positionals);
  if (files.length === 0) {
    console.error("Name the migration files to run (or a directory of them).");
    return 1;
  }
  let failed = 0;
  for (const file of files) {
    const migration = await loadMigration(resolve3(file));
    const result = await runMigration(api, migration, {
      name: migration.name ?? basename2(file, extname3(file)),
      checksum: createHash3("sha256").update(await readFile6(file)).digest("hex"),
      dryRun: values["dry-run"],
      force: values.force,
      republish: values.republish,
      batchSize: Number(values.batch) || 25,
      print: (line) => console.log(line)
    });
    failed += result.counts.failed;
  }
  return failed > 0 ? 1 : 0;
}
async function main(argv) {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "help") {
    console.log(USAGE);
    return command ? 0 : 1;
  }
  if (argv.includes("--help")) {
    console.log(
      command === "export" || command === "import" ? TRANSFER_USAGE : command === "env" || command === "queries" ? ENV_USAGE : command === "lint" || command === "schema" ? SCHEMA_USAGE : command === "listen" ? LISTEN_USAGE : command === "typegen" ? TYPEGEN_USAGE : command === "translations" ? TRANSLATIONS_USAGE : USAGE
    );
    return 0;
  }
  switch (command) {
    case "export":
      return await runExport(rest);
    case "import":
      return await runImport(rest);
    case "pull":
    case "plan":
    case "apply":
      return await configCommand(command, rest);
    case "migrate":
      return await migrateCommand(rest);
    case "env":
      return await runEnv(rest);
    case "queries":
      return await runQueries(rest);
    case "lint":
      return await runLint(rest);
    case "schema":
      return await runSchema(rest);
    case "listen":
      return await runListen(rest);
    case "typegen":
      return await runTypegen(rest);
    case "translations":
      return await runTranslations(rest);
    default:
      console.error(`Unknown command "${command}".

${USAGE}`);
      return 1;
  }
}
function explain(error) {
  if (error instanceof ApiError) {
    if (error.code === "STALE_CHANGESET") {
      return "The schema or settings changed while planning. Run the command again.";
    }
    const issues = Array.isArray(error.details) ? `
${error.details.map((issue) => `  ${JSON.stringify(issue)}`).join("\n")}` : "";
    return `${error.code}: ${error.message}${issues}`;
  }
  if (error instanceof SchemaError) {
    return `The config describes an invalid schema:
${error.issues.map((issue) => `  ${issue.path}: ${issue.message}`).join("\n")}`;
  }
  if (error instanceof ConfigError) return error.message;
  return error instanceof Error ? error.message : String(error);
}
main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    console.error(explain(error));
    process.exitCode = 1;
  }
);
