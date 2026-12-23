import {
  type ModelDef,
  mapRichTextComponents,
  type RichTextNode,
  type SchemaSnapshot,
} from "@zelto/core";
import type { DocumentData } from "./bundle";
import { isRecord } from "./guards";

/** New ids for a bundle's entry and asset ids; undefined drops the link. */
export interface LinkMaps {
  entry(id: string): string | undefined;
  asset(id: string): string | undefined;
  /** Taxonomy term ids; without it, term values stay as they are. */
  term?(id: string): string | undefined;
}

/** The entries and assets a rich text node embeds, mapped; undefined for an embed of neither. */
function mapEmbeds(node: RichTextNode, maps: LinkMaps): RichTextNode | undefined {
  if (node.type === "embed" || node.type === "assetEmbed") {
    const [key, map] =
      node.type === "embed"
        ? (["entryId", maps.entry] as const)
        : (["assetId", maps.asset] as const);
    const current = node.attrs?.[key];
    const id = typeof current === "string" ? map(current) : undefined;
    return id ? { ...node, attrs: { ...node.attrs, [key]: id } } : undefined;
  }
  if (!node.content) return node;
  return { ...node, content: node.content.flatMap((child) => mapEmbeds(child, maps) ?? []) };
}

/** A component item's data with its links mapped, by the component its apiId names. */
function mapItemData(
  item: { component: string; data: DocumentData },
  snapshot: SchemaSnapshot,
  maps: LinkMaps,
): DocumentData {
  const component = snapshot.models.find(
    (candidate) => candidate.kind === "component" && candidate.apiId === item.component,
  );
  return component ? mapLinks(component, snapshot, item.data, maps) : item.data;
}

/**
 * Document data (keyed by apiId, as in bundles) with every reference, asset and rich text embed
 * mapped through `maps`, inside components too, in fields or in rich text. Links that map to
 * nothing are dropped: a single reference is left out, a list loses the item, an embed its node.
 */
export function mapLinks(
  model: ModelDef,
  snapshot: SchemaSnapshot,
  data: DocumentData,
  maps: LinkMaps,
): DocumentData {
  const result: DocumentData = {};
  for (const [key, value] of Object.entries(data)) {
    const field = model.fields.find((candidate) => candidate.apiId === key);
    if (!field || value === null || value === undefined) {
      result[key] = value;
      continue;
    }
    const one = (item: unknown): unknown => {
      switch (field.type) {
        case "reference":
          return typeof item === "string" ? maps.entry(item) : undefined;
        case "asset":
          return typeof item === "string" ? maps.asset(item) : undefined;
        case "taxonomy":
          return typeof item === "string" && maps.term ? maps.term(item) : item;
        case "richText":
          return isRecord(item) && typeof item.type === "string"
            ? mapRichTextComponents(
                mapEmbeds(item as unknown as RichTextNode, maps),
                (embedded) => ({
                  ...embedded,
                  data: mapItemData(embedded, snapshot, maps),
                }),
              )
            : item;
        case "component": {
          if (!isRecord(item) || typeof item.component !== "string" || !isRecord(item.data)) {
            return item;
          }
          const { component, data: inner } = item;
          // `{ ...item }` keeps the item's id (docs/LOCALIZATION.md).
          return { ...item, data: mapItemData({ component, data: inner }, snapshot, maps) };
        }
        default:
          return item;
      }
    };
    if (field.list && Array.isArray(value)) {
      result[key] = value.map(one).filter((item) => item !== undefined);
    } else {
      const mapped = one(value);
      if (mapped !== undefined) result[key] = mapped;
    }
  }
  return result;
}

/** The entry, asset and term ids document data links to, inside components too, in order. */
export function collectLinks(
  model: ModelDef,
  snapshot: SchemaSnapshot,
  data: DocumentData,
): { entries: string[]; assets: string[]; terms: string[] } {
  const links = { entries: [] as string[], assets: [] as string[], terms: [] as string[] };
  mapLinks(model, snapshot, data, {
    entry: (id) => {
      links.entries.push(id);
      return id;
    },
    asset: (id) => {
      links.assets.push(id);
      return id;
    },
    term: (id) => {
      links.terms.push(id);
      return id;
    },
  });
  return links;
}
