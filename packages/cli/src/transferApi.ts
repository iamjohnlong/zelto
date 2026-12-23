import type { SchemaSnapshot } from "@zelto/core";
import type {
  BundleAsset,
  BundleEntry,
  BundleEnvironment,
  BundleSegment,
  BundleTerm,
} from "@zelto/importers";
import { ApiError, call, type Remote } from "@zelto/management";

/** The management API's export and import endpoints (`lib/transferHttp.ts` in the backend). */

export interface ExportHeader {
  project: string | null;
  environment: string;
  schemaVersion: number;
  snapshot: SchemaSnapshot;
  settings: BundleEnvironment;
  /** The stages the token reads, and so exports. */
  stages: string[];
}

interface Page<T> {
  continueCursor: string;
  isDone: boolean;
  entries?: T[];
  assets?: T[];
  terms?: T[];
}

export const fetchExportHeader = (remote: Remote) =>
  call<ExportHeader>(remote, "/management/v1/export");

/** Every item of a paged export endpoint. */
async function pageThrough<T>(
  remote: Remote,
  path: string,
  key: "entries" | "assets" | "terms",
  onPage?: (count: number) => void,
): Promise<T[]> {
  const items: T[] = [];
  let cursor: string | null = null;
  for (;;) {
    const query = new URLSearchParams({ limit: "100", ...(cursor ? { cursor } : {}) });
    const page: Page<T> = await call<Page<T>>(remote, `${path}?${query}`);
    items.push(...(page[key] ?? []));
    onPage?.(items.length);
    if (page.isDone) return items;
    cursor = page.continueCursor;
  }
}

export const exportEntries = (remote: Remote, onPage?: (count: number) => void) =>
  pageThrough<BundleEntry>(remote, "/management/v1/export/entries", "entries", onPage);

export const exportAssets = (remote: Remote) =>
  pageThrough<BundleAsset & { url: string }>(remote, "/management/v1/export/assets", "assets");

export const exportTerms = (remote: Remote) =>
  pageThrough<BundleTerm>(remote, "/management/v1/export/terms", "terms");

export interface ImportTermResult {
  id: string;
  status: "created" | "matched" | "skipped" | "failed";
  termId?: string;
  error?: string;
}

/** Imports a batch of taxonomy terms, parents first (the token needs schema:write). */
export const importTerms = (remote: Remote, source: string, terms: BundleTerm[]) =>
  call<ImportTermResult[]>(remote, "/management/v1/import/terms", {
    method: "POST",
    body: JSON.stringify({ source, terms }),
  });

/** Adds the bundle's segments the environment lacks, and its variant limit if none is set. */
export const importSegments = (
  remote: Remote,
  body: { segments: BundleSegment[]; maxVariantsPerEntry?: number },
) =>
  call<{ created: number; matched: number }>(remote, "/management/v1/import/segments", {
    method: "POST",
    body: JSON.stringify(body),
  });

export interface ImportEntryResult {
  id: string;
  status: "created" | "linked" | "skipped" | "failed";
  entryId?: string;
  error?: string;
}

export const importEntries = (
  remote: Remote,
  body: {
    source: string;
    pass: "create" | "link";
    entries: BundleEntry[];
    locales: Record<string, string>;
  },
) =>
  call<ImportEntryResult[]>(remote, "/management/v1/import/entries", {
    method: "POST",
    body: JSON.stringify(body),
  });

/** Asset ids by bundle id, for the assets the environment already has. */
export const lookupAssets = (
  remote: Remote,
  source: string,
  assets: { id: string; sha256?: string }[],
) =>
  call<Record<string, string>>(remote, "/management/v1/import/assets/lookup", {
    method: "POST",
    body: JSON.stringify({ source, assets }),
  });

/** Uploads a file to the deployment's storage and adds it to the library as the bundle's asset. */
export async function uploadAsset(
  remote: Remote,
  source: string,
  asset: BundleAsset,
  bytes: Uint8Array,
): Promise<{ assetId: string; duplicate: boolean }> {
  const { url } = await call<{ url: string }>(remote, "/management/v1/import/assets/upload-url", {
    method: "POST",
  });
  const upload = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": asset.mimeType },
    body: bytes as Uint8Array<ArrayBuffer>,
  });
  if (!upload.ok)
    throw new ApiError(upload.status, "UPLOAD_FAILED", `Uploading ${asset.fileName} failed`);
  const { storageId } = (await upload.json()) as { storageId: string };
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
        ...(asset.focalPoint ? { focalPoint: asset.focalPoint } : {}),
        ...(asset.visibility ? { visibility: asset.visibility } : {}),
      },
    }),
  });
}
