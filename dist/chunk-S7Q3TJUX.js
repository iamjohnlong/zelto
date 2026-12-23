// src/stega.ts
import {
  VERCEL_STEGA_REGEX,
  vercelStegaClean,
  vercelStegaCombine,
  vercelStegaDecodeAll,
  vercelStegaSplit
} from "@vercel/stega";
var STEGA_ORIGIN = "zelto";
function sourceHref(ref) {
  const base = ref.studio.replace(/\/+$/, "");
  const query = new URLSearchParams({ env: ref.environment, locale: ref.locale, focus: ref.path });
  return `${base}/projects/${encodeURIComponent(ref.project)}/content/${encodeURIComponent(
    ref.model
  )}/${encodeURIComponent(ref.entry)}?${query}`;
}
function parseSourceHref(href) {
  let url;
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
var ENCODED_TYPES = { string: true, text: true, markdown: true };
var isStegaField = (field) => ENCODED_TYPES[field.type] === true && field.config?.stega !== false;
function encodeSource(text, ref) {
  const visible = clean(text);
  if (visible === "") return visible;
  const payload = { origin: STEGA_ORIGIN, href: sourceHref(ref) };
  return vercelStegaCombine(visible, payload, "auto");
}
var hasStega = (text) => {
  VERCEL_STEGA_REGEX.lastIndex = 0;
  return VERCEL_STEGA_REGEX.test(text);
};
function decodeRun(run) {
  try {
    return vercelStegaDecodeAll(run) ?? [];
  } catch {
    return [];
  }
}
function decodeSources(text) {
  return (text.match(VERCEL_STEGA_REGEX) ?? []).flatMap(decodeRun).flatMap((payload) => {
    if (typeof payload !== "object" || payload === null) return [];
    if (!("origin" in payload) || payload.origin !== STEGA_ORIGIN) return [];
    const ref = "href" in payload && typeof payload.href === "string" && parseSourceHref(payload.href);
    return ref ? [ref] : [];
  });
}
function clean(value) {
  return vercelStegaClean(value);
}
function split(value) {
  return vercelStegaSplit(value);
}

export {
  STEGA_ORIGIN,
  sourceHref,
  parseSourceHref,
  isStegaField,
  encodeSource,
  hasStega,
  decodeSources,
  clean,
  split
};
