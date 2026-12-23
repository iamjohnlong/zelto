import { type SchemaSnapshot, schemaSnapshotV } from "@zelto/core";
import { validate } from "convex-helpers/validators";
import { isRecord } from "./guards";

/**
 * The Zelto export bundle, format version 5: a directory or .zip holding
 *
 * - `manifest.json`: the format and its version, where the content came from, and counts;
 * - `schema.json`: the schema snapshot, with stable model, field and enumeration ids;
 * - `environment.json`: the locales (with fallbacks), stages and (version 3) segments;
 * - `entries.jsonl`: one entry per line, with all its documents by stage and locale;
 * - `assets.jsonl`: one asset per line; its file is `assets/<sha256>` (hex) when included;
 * - `terms.jsonl` (version 2): one taxonomy term per line, parents before their children.
 *
 * Entry data is keyed by field apiId, like the content APIs: references and rich text embeds
 * hold the source's entry ids, asset fields its asset ids, taxonomy fields its term ids, enums
 * value apiIds, and components `{ id, component: <apiId>, data }`. Importing remaps the ids to the
 * entries and terms it creates. Version 2 added the terms and the entries' `parent` and
 * `position` (hierarchies); version 3 the environment's `segments` and `maxVariantsPerEntry` and
 * the entries' `variants` (docs/VARIANTS.md); version 4 component item ids and translated
 * components (`localizedDocuments.ts`); version 5 assets' `visibility`. Older bundles read as
 * having none of them, their assets as public.
 */

export const BUNDLE_FORMAT = "zelto-bundle";
export const BUNDLE_VERSION = 5;

/** Who may fetch an asset's file (docs/ASSETS.md#private-assets). */
const ASSET_VISIBILITIES = ["public", "private", "draft"] as const;

/** The locale of an entry's locale-neutral document, holding its non-localized fields. */
export const NEUTRAL_LOCALE = "*";

export interface BundleManifest {
  format: typeof BUNDLE_FORMAT;
  version: number;
  /** ISO date-time of the export. */
  createdAt: string;
  source: {
    /** `zelto`, or the importer that made the bundle: `contentful`, `wordpress`, … */
    kind: string;
    /**
     * Names the source across imports; with an entry's id it is the key an import remembers
     * what it created under, so importing the same bundle again resumes instead of duplicating.
     */
    id: string;
    project?: string;
    environment?: string;
    schemaVersion?: number;
  };
  counts: {
    models: number;
    enumerations: number;
    entries: number;
    assets: number;
    /** Version 2. */
    terms?: number;
  };
}

export interface BundleLocale {
  code: string;
  displayName: string;
  fallbacks: string[];
}

export interface BundleEnvironment {
  defaultLocale: string;
  locales: BundleLocale[];
  stages: { apiId: string; displayName: string; color?: string }[];
  /** Audience segments variants target (version 3; absent: none). */
  segments?: BundleSegment[];
  /** How many variants one entry may have (version 3; absent: the default). */
  maxVariantsPerEntry?: number;
}

/** A segment (version 3); variants name it by `apiId`. */
export interface BundleSegment {
  apiId: string;
  name: string;
  description?: string;
}

/** One variant of an entry (version 3), in the entry's order: the first one wins a segment. */
export interface BundleVariant {
  /** The variant's id in the source. */
  id: string;
  name?: string;
  /** The segments it targets, by apiId. */
  segments: string[];
  /** Stage → locale → data of its variant fields, as an entry's `documents`. */
  documents: Record<string, Record<string, DocumentData>>;
}

/** Data of one document, keyed by field apiId. */
export type DocumentData = Record<string, unknown>;

export interface BundleEntry {
  /** The entry's id in the source. */
  id: string;
  /** The model's apiId. */
  model: string;
  /** ISO date-times, informational. */
  createdAt?: string;
  updatedAt?: string;
  /**
   * Stage → locale → data. Locale `*` holds the non-localized fields and must be there for every
   * stage the entry is in; the locale codes hold the localized fields. Shared component fields
   * (version 4): `*` holds their items, the locales their own localized inner values in the
   * same items by id (`localizedDocuments.ts`).
   */
  documents: Record<string, Record<string, DocumentData>>;
  /** Hierarchical models (version 2): the parent entry's id in the source, absent for a root. */
  parent?: string;
  /** Hierarchical models (version 2): the order among siblings. */
  position?: number;
  /** Variants (version 3): the entry's variants, in order. */
  variants?: BundleVariant[];
}

export interface BundleAsset {
  /** The asset's id in the source, as entries' asset fields hold it. */
  id: string;
  fileName: string;
  mimeType: string;
  size?: number;
  /** Hex SHA-256 of the file; the file is at `file` (`assets/<sha256>`). */
  sha256?: string;
  /** The file's path in the bundle. */
  file?: string;
  /** Where to download the file when the bundle doesn't hold it. */
  url?: string;
  width?: number;
  height?: number;
  focalPoint?: { x: number; y: number };
  /** Who may fetch the file (version 5; absent: anyone). */
  visibility?: (typeof ASSET_VISIBILITIES)[number];
  /** Alt text and title, by locale code. */
  alt: Record<string, string>;
  title: Record<string, string>;
}

/** A taxonomy term (version 2); entries' taxonomy fields hold its `id`. */
export interface BundleTerm {
  /** The term's id in the source. */
  id: string;
  /** The taxonomy's apiId. */
  taxonomy: string;
  /** Unique within the taxonomy; an import matches existing terms by it. */
  apiId: string;
  name: string;
  /** Translated names by locale code. */
  names?: Record<string, string>;
  /** The parent term's id in the source; null for a root term. */
  parent: string | null;
  /** The order among siblings. */
  position: number;
}

export interface Bundle {
  manifest: BundleManifest;
  schema: SchemaSnapshot;
  environment: BundleEnvironment;
  entries: BundleEntry[];
  assets: BundleAsset[];
  /** Taxonomy terms, parents first (version 2; absent: none). */
  terms?: BundleTerm[];
  /** Files by path in the bundle, such as `assets/<sha256>`. */
  files: Record<string, Uint8Array>;
}

/** A bundle that can't be read: what is wrong, and in which file. */
export class BundleError extends Error {}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function makeManifest(
  source: BundleManifest["source"],
  parts: Pick<Bundle, "schema" | "entries" | "assets" | "terms">,
): BundleManifest {
  return {
    format: BUNDLE_FORMAT,
    version: BUNDLE_VERSION,
    createdAt: new Date().toISOString(),
    source,
    counts: {
      models: parts.schema.models.length,
      enumerations: parts.schema.enumerations.length,
      entries: parts.entries.length,
      assets: parts.assets.length,
      terms: parts.terms?.length ?? 0,
    },
  };
}

const jsonl = (rows: readonly unknown[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join("");

/** The bundle as files by path, ready to zip or write to a directory. */
export function bundleFiles(bundle: Bundle): Record<string, Uint8Array> {
  const manifest = makeManifest(bundle.manifest.source, bundle);
  return {
    "manifest.json": encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`),
    "schema.json": encoder.encode(`${JSON.stringify(bundle.schema, null, 2)}\n`),
    "environment.json": encoder.encode(`${JSON.stringify(bundle.environment, null, 2)}\n`),
    "entries.jsonl": encoder.encode(jsonl(bundle.entries)),
    "assets.jsonl": encoder.encode(jsonl(bundle.assets)),
    "terms.jsonl": encoder.encode(jsonl(orderTerms(bundle.terms ?? []))),
    ...bundle.files,
  };
}

/**
 * Terms with every parent before its children (siblings by position), as importing needs them;
 * terms whose parent isn't among them come first, as roots would.
 */
export function orderTerms(terms: readonly BundleTerm[]): BundleTerm[] {
  const ids = new Set(terms.map((term) => term.id));
  const children = new Map<string | null, BundleTerm[]>();
  for (const term of terms) {
    const parent = term.parent !== null && ids.has(term.parent) ? term.parent : null;
    const siblings = children.get(parent);
    if (siblings) siblings.push(term);
    else children.set(parent, [term]);
  }
  const ordered: BundleTerm[] = [];
  const visit = (parent: string | null) => {
    const level = (children.get(parent) ?? []).sort((a, b) => a.position - b.position);
    for (const term of level) {
      ordered.push(term);
      visit(term.id);
    }
  };
  visit(null);
  return ordered;
}

function parseJson(files: Record<string, Uint8Array>, path: string): unknown {
  const bytes = files[path];
  if (!bytes) throw new BundleError(`The bundle has no ${path}`);
  try {
    return JSON.parse(decoder.decode(bytes));
  } catch (error) {
    throw new BundleError(`${path} isn't valid JSON: ${(error as Error).message}`);
  }
}

function parseJsonl(files: Record<string, Uint8Array>, path: string): unknown[] {
  const bytes = files[path];
  if (!bytes) return [];
  return decoder
    .decode(bytes)
    .split("\n")
    .flatMap((line, index) => {
      if (!line.trim()) return [];
      try {
        return [JSON.parse(line)];
      } catch {
        throw new BundleError(`${path} line ${index + 1} isn't valid JSON`);
      }
    });
}

/** Reads a bundle from its files, checking the format, version and the shape of each part. */
export function readBundle(files: Record<string, Uint8Array>): Bundle {
  const manifest = parseJson(files, "manifest.json");
  if (!isRecord(manifest) || manifest.format !== BUNDLE_FORMAT) {
    throw new BundleError("manifest.json isn't a Zelto bundle manifest");
  }
  if (typeof manifest.version !== "number" || manifest.version > BUNDLE_VERSION) {
    throw new BundleError(
      `The bundle is format version ${String(manifest.version)}; this version of Zelto reads up to ${BUNDLE_VERSION}`,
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
  if (
    !isRecord(environment) ||
    typeof environment.defaultLocale !== "string" ||
    !Array.isArray(environment.locales) ||
    !Array.isArray(environment.stages)
  ) {
    throw new BundleError("environment.json needs defaultLocale, locales and stages");
  }
  const entries = parseJsonl(files, "entries.jsonl");
  for (const [index, entry] of entries.entries()) {
    if (
      !isRecord(entry) ||
      typeof entry.id !== "string" ||
      typeof entry.model !== "string" ||
      !isRecord(entry.documents)
    ) {
      throw new BundleError(`entries.jsonl line ${index + 1} needs id, model and documents`);
    }
    // Version 3: variants, each with its segments and documents.
    if (
      entry.variants !== undefined &&
      (!Array.isArray(entry.variants) ||
        !entry.variants.every(
          (variant) =>
            isRecord(variant) &&
            typeof variant.id === "string" &&
            Array.isArray(variant.segments) &&
            variant.segments.every((segment) => typeof segment === "string") &&
            isRecord(variant.documents),
        ))
    ) {
      throw new BundleError(
        `entries.jsonl line ${index + 1} has variants without id, segments and documents`,
      );
    }
  }
  const assets = parseJsonl(files, "assets.jsonl");
  for (const [index, asset] of assets.entries()) {
    if (
      !isRecord(asset) ||
      typeof asset.id !== "string" ||
      typeof asset.fileName !== "string" ||
      typeof asset.mimeType !== "string"
    ) {
      throw new BundleError(`assets.jsonl line ${index + 1} needs id, fileName and mimeType`);
    }
    // Importing it as public instead would show a file that isn't meant to be.
    if (
      asset.visibility !== undefined &&
      !ASSET_VISIBILITIES.some((visibility) => visibility === asset.visibility)
    ) {
      throw new BundleError(
        `assets.jsonl line ${index + 1} has a visibility other than ${ASSET_VISIBILITIES.join(", ")}`,
      );
    }
  }
  // Version 1 bundles have no terms.jsonl, so no terms.
  const terms = parseJsonl(files, "terms.jsonl");
  for (const [index, term] of terms.entries()) {
    if (
      !isRecord(term) ||
      typeof term.id !== "string" ||
      typeof term.taxonomy !== "string" ||
      typeof term.apiId !== "string" ||
      typeof term.name !== "string" ||
      (term.parent !== null && typeof term.parent !== "string") ||
      typeof term.position !== "number"
    ) {
      throw new BundleError(
        `terms.jsonl line ${index + 1} needs id, taxonomy, apiId, name, parent and position`,
      );
    }
  }
  const assetFiles = Object.fromEntries(
    Object.entries(files).filter(([path]) => path.startsWith("assets/")),
  );
  return {
    manifest: manifest as unknown as BundleManifest,
    schema,
    environment: environment as unknown as BundleEnvironment,
    entries: entries as BundleEntry[],
    assets: assets as BundleAsset[],
    terms: terms as BundleTerm[],
    files: assetFiles,
  };
}

/** Hex SHA-256 of bytes. */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Adds an asset's file to the bundle under `assets/<sha256>`, setting its hash, path and size;
 * the same file added twice is stored once.
 */
export async function addAssetFile(
  bundle: Pick<Bundle, "files">,
  asset: BundleAsset,
  bytes: Uint8Array,
): Promise<void> {
  const sha256 = await sha256Hex(bytes);
  const path = `assets/${sha256}`;
  bundle.files[path] = bytes;
  asset.sha256 = sha256;
  asset.file = path;
  asset.size = bytes.byteLength;
}

/**
 * Moves asset files an importer added under other paths to `assets/<sha256>`, setting each
 * asset's hash and size, as the format wants before the bundle is written.
 */
export async function finalizeAssetFiles(bundle: Bundle): Promise<void> {
  const files: Record<string, Uint8Array> = {};
  for (const asset of bundle.assets) {
    const bytes = asset.file ? bundle.files[asset.file] : undefined;
    if (bytes) await addAssetFile({ files }, asset, bytes);
  }
  bundle.files = files;
}
