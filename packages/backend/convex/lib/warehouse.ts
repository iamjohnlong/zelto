import { type ModelDef, mergeLocalized, type SchemaSnapshot, toApi } from "@zelto/core";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { NEUTRAL_LOCALE } from "./entryStore";

/**
 * Warehouse export rows and files (OPS-05, convex/warehouseExports.ts, docs/DATA-EXPORT.md).
 * A row is one entry in one stage and locale, flattened: system columns start with `_` (apiIds
 * can't), then every field by apiId with the locale's values and the neutral fields merged in,
 * the way the Content API returns them. Assets are rows of the pseudo model `Asset`.
 */

export type ExportRow = Record<string, unknown>;

/** The pseudo model asset rows belong to. */
export const ASSET_MODEL = "Asset";

const iso = (ms: number | undefined) => (ms === undefined ? null : new Date(ms).toISOString());

/** An entry's rows in one stage: one per locale document; none when it isn't in the stage. */
export function entryRows(
  model: ModelDef,
  snapshot: SchemaSnapshot,
  entry: Pick<Doc<"entries">, "_id" | "_creationTime">,
  stage: string,
  docs: readonly Pick<Doc<"entryDocuments">, "locale" | "data" | "updatedAt" | "publishedAt">[],
): ExportRow[] {
  const neutral = docs.find((doc) => doc.locale === NEUTRAL_LOCALE);
  if (!neutral) return [];
  const localized = docs.filter((doc) => doc.locale !== NEUTRAL_LOCALE);
  const base = {
    _id: entry._id,
    _model: model.apiId,
    _stage: stage,
  };
  const row = (doc: (typeof docs)[number] | undefined): ExportRow => ({
    ...base,
    _locale: doc?.locale ?? null,
    _createdAt: iso(entry._creationTime),
    _updatedAt: iso(Math.max(neutral.updatedAt, doc?.updatedAt ?? 0)),
    _publishedAt: iso(doc?.publishedAt ?? neutral.publishedAt),
    ...toApi(
      model,
      snapshot,
      mergeLocalized(
        model,
        snapshot,
        neutral.data,
        doc ? [{ locale: doc.locale, data: doc.data }] : [],
      ),
    ),
  });
  return localized.length === 0 ? [row(undefined)] : localized.map(row);
}

export function assetRow(asset: Doc<"assets">): ExportRow {
  return {
    _id: asset._id,
    _model: ASSET_MODEL,
    _stage: null,
    _locale: null,
    _createdAt: iso(asset._creationTime),
    _updatedAt: iso(asset.updatedAt),
    fileName: asset.fileName,
    mimeType: asset.mimeType,
    kind: asset.kind,
    size: asset.size,
    width: asset.width ?? null,
    height: asset.height ?? null,
    alt: asset.alt,
    title: asset.title,
    tags: asset.tags ?? [],
    visibility: asset.visibility ?? "public",
  };
}

/**
 * The largest file written. A file's bytes go to the Node action that sends them as an argument
 * (lib/remoteFetch.ts): Convex allows those 5 MiB, and bytes travel as base64, a third larger.
 */
export const MAX_FILE_BYTES = 3.5 * 1024 * 1024;

/**
 * Rows as JSON Lines files (one row per line, newline-terminated) of at most `maxBytes` each.
 * Rows are never split, so one larger than a file throws, naming its entry: leaving it out
 * would make the export incomplete without a sign.
 */
export function jsonLinesFiles(
  rows: readonly ExportRow[],
  maxBytes: number = MAX_FILE_BYTES,
): ArrayBuffer[] {
  const encoder = new TextEncoder();
  const files: { lines: Uint8Array[]; size: number }[] = [];
  for (const row of rows) {
    const line = encoder.encode(`${JSON.stringify(row)}\n`);
    if (line.byteLength > maxBytes) {
      const where = [row._model, row._stage, row._locale].filter(Boolean).join(", ");
      throw new Error(
        `${row._id} (${where}) is too large to export: its row has ${line.byteLength} bytes, at most ${maxBytes} fit`,
      );
    }
    const last = files.at(-1);
    if (last && last.size + line.byteLength <= maxBytes) {
      last.lines.push(line);
      last.size += line.byteLength;
    } else files.push({ lines: [line], size: line.byteLength });
  }
  return files.map(({ lines, size }) => {
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const line of lines) {
      bytes.set(line, offset);
      offset += line.byteLength;
    }
    return bytes.buffer;
  });
}

/** The models as warehouse tables: their columns, for loaders that want a schema up front. */
export function exportSchema(snapshot: SchemaSnapshot) {
  const system = [
    { name: "_id", type: "string" },
    { name: "_model", type: "string" },
    { name: "_stage", type: "string" },
    { name: "_locale", type: "string" },
    { name: "_createdAt", type: "datetime" },
    { name: "_updatedAt", type: "datetime" },
    { name: "_publishedAt", type: "datetime" },
  ];
  return {
    tables: [
      ...snapshot.models
        .filter((model) => model.kind !== "component")
        .map((model) => ({
          name: model.apiId,
          modelId: model.id,
          columns: [
            ...system,
            ...model.fields.map((field) => ({
              name: field.apiId,
              fieldId: field.id,
              type: field.type,
              list: field.list,
              localized: field.localized,
            })),
          ],
        })),
      {
        name: ASSET_MODEL,
        columns: [
          ...system.filter((column) => column.name !== "_publishedAt"),
          ...["fileName", "mimeType", "kind", "visibility"].map((name) => ({
            name,
            type: "string",
          })),
          ...["size", "width", "height"].map((name) => ({ name, type: "int" })),
          ...["alt", "title"].map((name) => ({ name, type: "json" })),
          { name: "tags", type: "string", list: true },
        ],
      },
    ],
  };
}

/** Keys of one export: `<prefix>/<project>/<environment>/…`, without empty parts. */
export function exportKey(prefix: string, ...parts: string[]): string {
  return [prefix, ...parts]
    .flatMap((part) => part.split("/"))
    .filter((part) => part.length > 0)
    .join("/");
}

/** `2026-12-09T10-15-00Z`: a timestamp that sorts and is safe in object keys. */
export const keyStamp = (ms: number) =>
  new Date(ms)
    .toISOString()
    .replace(/\.\d{3}Z$/, "Z")
    .replace(/:/g, "-");

/** The rows of the entry in each of `stages` now: its documents, or a delete where it's gone. */
export async function currentEntryRows(
  ctx: QueryCtx,
  snapshot: SchemaSnapshot,
  entryId: Id<"entries">,
  stages: readonly string[],
  modelApiId: string | undefined,
): Promise<{ upserts: ExportRow[]; deletes: ExportRow[] }> {
  const entry = await ctx.db.get(entryId);
  const model = entry
    ? snapshot.models.find((candidate) => candidate.id === entry.modelId)
    : undefined;
  const docs =
    entry && model && entry.deletedAt === undefined
      ? await ctx.db
          .query("entryDocuments")
          .withIndex("by_entry_stage_locale", (q) => q.eq("entryId", entryId))
          .collect()
      : [];
  const upserts: ExportRow[] = [];
  const deletes: ExportRow[] = [];
  for (const stage of stages) {
    const rows =
      entry && model
        ? entryRows(
            model,
            snapshot,
            entry,
            stage,
            docs.filter((doc) => doc.stage === stage),
          )
        : [];
    if (rows.length > 0) upserts.push(...rows);
    else deletes.push({ _id: entryId, _model: model?.apiId ?? modelApiId ?? null, _stage: stage });
  }
  return { upserts, deletes };
}

/** Deletes an export with its states and runs; files already written stay in the bucket. */
export async function deleteExport(
  ctx: MutationCtx,
  config: Doc<"warehouseExports">,
): Promise<void> {
  const states = await ctx.db
    .query("warehouseExportStates")
    .withIndex("by_export_env", (q) => q.eq("exportId", config._id))
    .take(100);
  const runs = await ctx.db
    .query("warehouseExportRuns")
    .withIndex("by_export", (q) => q.eq("exportId", config._id))
    .take(1000);
  for (const row of [...states, ...runs]) await ctx.db.delete(row._id);
  await ctx.db.delete(config._id);
}
