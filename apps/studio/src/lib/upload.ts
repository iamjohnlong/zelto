import { useConvexAction, useConvexMutation } from "@zelto/convex-solid";
import { photoFile, removeGps } from "@zelto/core";
import { api, type Id } from "./convex";

/** Width of the blurred preview stored with an image. */
const PREVIEW_WIDTH = 16;
/** Width the focal point estimate looks at. */
const SALIENCY_WIDTH = 64;

interface ImagePreview {
  lqip?: string;
  dominantColor?: string;
  focalPoint?: { x: number; y: number };
}

/**
 * A suggested focal point (AST-06, docs/ASSETS.md): where the image has the most detail. Each
 * pixel of a small grayscale copy scores its local contrast (the gradient's size) plus how far
 * its color is from the image's average, so a sharp or distinct subject outweighs a plain
 * background. The point is the center of the top 5% of scores, weighted by score squared, so
 * the strongest region wins over scattered texture. Flat images get none.
 */
function estimateFocalPoint(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
): { x: number; y: number } | undefined {
  const count = width * height;
  const luma = new Float32Array(count);
  let red = 0;
  let green = 0;
  let blue = 0;
  for (let i = 0; i < count; i += 1) {
    const r = pixels[i * 4] ?? 0;
    const g = pixels[i * 4 + 1] ?? 0;
    const b = pixels[i * 4 + 2] ?? 0;
    luma[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    red += r;
    green += g;
    blue += b;
  }
  red /= count;
  green /= count;
  blue /= count;
  const scores = new Float32Array(count);
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const i = y * width + x;
      const gradient =
        Math.abs((luma[i + 1] ?? 0) - (luma[i - 1] ?? 0)) +
        Math.abs((luma[i + width] ?? 0) - (luma[i - width] ?? 0));
      const distinct =
        Math.abs((pixels[i * 4] ?? 0) - red) +
        Math.abs((pixels[i * 4 + 1] ?? 0) - green) +
        Math.abs((pixels[i * 4 + 2] ?? 0) - blue);
      scores[i] = gradient + distinct / 3;
    }
  }
  const sorted = [...scores].sort((a, b) => b - a);
  const threshold = sorted[Math.floor(count / 20)] ?? 0;
  if ((sorted[0] ?? 0) < 24) return undefined;
  let total = 0;
  let sumX = 0;
  let sumY = 0;
  for (let i = 0; i < count; i += 1) {
    const score = scores[i] ?? 0;
    if (score <= threshold) continue;
    total += score * score;
    sumX += (i % width) * score * score;
    sumY += Math.floor(i / width) * score * score;
  }
  if (total === 0) return undefined;
  const round = (value: number) => Math.round(Math.min(1, Math.max(0, value)) * 1000) / 1000;
  return { x: round((sumX / total + 0.5) / width), y: round((sumY / total + 0.5) / height) };
}

/**
 * A tiny WebP preview, the average color and a suggested focal point of an image file, drawn in
 * the browser. Empty for files the browser can't decode (or that aren't images).
 */
async function imagePreview(file: File): Promise<ImagePreview> {
  if (!file.type.startsWith("image/") || file.type === "image/svg+xml") return {};
  try {
    const bitmap = await createImageBitmap(file);
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) return {};
    const draw = (width: number) => {
      const height = Math.max(1, Math.round((bitmap.height / bitmap.width) * width));
      canvas.width = width;
      canvas.height = height;
      context.drawImage(bitmap, 0, 0, width, height);
      return { height, pixels: context.getImageData(0, 0, width, height).data };
    };
    const detail = draw(SALIENCY_WIDTH);
    const focalPoint = estimateFocalPoint(detail.pixels, SALIENCY_WIDTH, detail.height);
    const preview = draw(PREVIEW_WIDTH);
    const lqip = canvas.toDataURL("image/webp", 0.5);
    // Averaging the preview's pixels gives the dominant tone well enough for a placeholder.
    let red = 0;
    let green = 0;
    let blue = 0;
    for (let i = 0; i < preview.pixels.length; i += 4) {
      red += preview.pixels[i] ?? 0;
      green += preview.pixels[i + 1] ?? 0;
      blue += preview.pixels[i + 2] ?? 0;
    }
    const count = preview.pixels.length / 4;
    const hex = [red, green, blue]
      .map((sum) =>
        Math.round(sum / count)
          .toString(16)
          .padStart(2, "0"),
      )
      .join("");
    bitmap.close();
    return {
      ...(lqip.length <= 4096 ? { lqip } : {}),
      dominantColor: `#${hex}`,
      ...(focalPoint ? { focalPoint } : {}),
    };
  } catch {
    return {};
  }
}

export interface UploadResult {
  file: File;
  assetId: Id<"assets">;
  duplicate: boolean;
}

/** How far an upload is: bytes sent of the file's size. */
export type UploadProgress = (file: File, sent: number) => void;

/** Uploads one file to Convex storage; returns its storage id. */
export async function store(uploadUrl: string, file: Blob): Promise<Id<"_storage">> {
  const response = await fetch(uploadUrl, {
    method: "POST",
    headers: { "Content-Type": file.type || "application/octet-stream" },
    body: file,
  });
  if (!response.ok) throw new Error(`Uploading the file failed (${response.status})`);
  const { storageId }: { storageId: Id<"_storage"> } = await response.json();
  return storageId;
}

/**
 * The file as it's uploaded (AST-02, docs/ASSETS.md): a photo without its location unless the
 * project keeps locations. Only the bytes that hold the location are replaced; the rest is the
 * original file's, never read into memory at once.
 */
async function withoutLocation(file: File, keepLocation: boolean): Promise<Blob> {
  if (keepLocation) return file;
  const edits = await removeGps(
    photoFile(
      file.size,
      async (start, end) => new Uint8Array(await file.slice(start, end).arrayBuffer()),
    ),
  );
  if (!edits || edits.length === 0) return file;
  const parts: BlobPart[] = [];
  let at = 0;
  for (const edit of edits) {
    parts.push(file.slice(at, edit.at), edit.bytes);
    at = edit.at + edit.bytes.length;
  }
  return new Blob([...parts, file.slice(at)], { type: file.type });
}

/** PUTs a body to a presigned URL, reporting bytes sent (XHR: fetch can't report upload progress). */
function put(
  url: string,
  body: Blob,
  onSent: (sent: number) => void,
  headers: Record<string, string> = {},
): Promise<void> {
  // The Studio's lib target predates Promise.withResolvers.
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open("PUT", url);
    // A whole-file URL signs the headers `start` gave; parts sign none.
    for (const [name, value] of Object.entries(headers)) request.setRequestHeader(name, value);
    request.upload.onprogress = (event) => onSent(event.loaded);
    request.onload = () =>
      request.status >= 200 && request.status < 300
        ? resolve()
        : reject(new Error(`The storage answered ${request.status}`));
    request.onerror = () => reject(new Error("The upload was interrupted"));
    request.send(body);
  });
}

/** Parts sent at the same time. */
const PARALLEL_PARTS = 4;
/** Tries per part before the upload stops (it can be resumed). */
const PART_TRIES = 3;
/** Unfinished multipart uploads by file, so choosing the same file again continues them. */
const RESUME_KEY = "zelto:uploads";

const savedUploads = (): Record<string, Id<"assetUploads">> => {
  try {
    return JSON.parse(localStorage.getItem(RESUME_KEY) ?? "{}");
  } catch {
    return {};
  }
};

const saveUpload = (key: string, uploadId: Id<"assetUploads"> | null) => {
  const { [key]: _previous, ...rest } = savedUploads();
  localStorage.setItem(RESUME_KEY, JSON.stringify(uploadId ? { ...rest, [key]: uploadId } : rest));
};

type Stored = { storageId: Id<"_storage"> } | { uploadId: Id<"assetUploads"> };

/**
 * Sends a file where the deployment keeps files (AST-01, docs/ASSETS.md): Convex storage, one
 * presigned PUT to the R2 bucket, or, above the multipart threshold, parts sent in parallel. An
 * interrupted multipart upload of the same file continues with the parts the bucket lacks.
 */
function useSender() {
  const start = useConvexAction(api.assetUploads.start);
  const resume = useConvexAction(api.assetUploads.resume);
  const partUrls = useConvexMutation(api.assetUploads.partUrls);

  const sendParts = async (
    uploadId: Id<"assetUploads">,
    body: Blob,
    plan: { partSize: number; partCount: number; done: number[] },
    onSent: (sent: number) => void,
  ) => {
    const sentByPart: Record<number, number> = {};
    const done: Record<number, true> = {};
    for (const partNumber of plan.done) {
      done[partNumber] = true;
      sentByPart[partNumber] = Math.min(
        plan.partSize,
        body.size - (partNumber - 1) * plan.partSize,
      );
    }
    const report = () => onSent(Object.values(sentByPart).reduce((sum, sent) => sum + sent, 0));
    const queue = Array.from({ length: plan.partCount }, (_, index) => index + 1).filter(
      (partNumber) => !done[partNumber],
    );
    report();
    const worker = async () => {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
        const partNumber = next;
        const slice = body.slice((partNumber - 1) * plan.partSize, partNumber * plan.partSize);
        for (let attempt = 1; ; attempt += 1) {
          try {
            // URLs are signed per part, just before it's sent, so a slow upload never outlives them.
            const [{ url } = { url: "" }] = await partUrls({ uploadId, partNumbers: [partNumber] });
            await put(url, slice, (sent) => {
              sentByPart[partNumber] = sent;
              report();
            });
            break;
          } catch (error) {
            if (attempt >= PART_TRIES) throw error;
          }
        }
      }
    };
    await Promise.all(Array.from({ length: PARALLEL_PARTS }, worker));
  };

  return async (
    environmentId: Id<"environments">,
    file: File,
    options: { replaceAssetId?: Id<"assets">; onProgress?: UploadProgress },
  ): Promise<Stored> => {
    const onSent = (sent: number) => options.onProgress?.(file, sent);
    const resumeKey = [
      environmentId,
      options.replaceAssetId ?? "",
      file.name,
      file.size,
      file.lastModified,
    ].join(":");
    const saved = savedUploads()[resumeKey];
    const continued = saved ? await resume({ uploadId: saved }).catch(() => null) : null;
    if (saved && continued) {
      const body = await withoutLocation(file, continued.keepLocation);
      await sendParts(
        saved,
        body,
        { ...continued, done: continued.parts.map((part) => part.partNumber) },
        onSent,
      );
      return { uploadId: saved };
    }
    if (saved) saveUpload(resumeKey, null);
    const started = await start({
      environmentId,
      fileName: file.name,
      contentType: file.type || "application/octet-stream",
      size: file.size,
      ...(options.replaceAssetId ? { replaceAssetId: options.replaceAssetId } : {}),
    });
    const body = await withoutLocation(file, started.keepLocation);
    if (started.method === "post") {
      const storageId = await store(started.url, body);
      onSent(file.size);
      return { storageId };
    }
    if (started.method === "put") {
      await put(started.url, body, onSent, started.headers);
      return { uploadId: started.uploadId };
    }
    saveUpload(resumeKey, started.uploadId);
    await sendParts(started.uploadId, body, { ...started, done: [] }, onSent);
    return { uploadId: started.uploadId };
  };
}

/** Forgets a finished upload, so the same file uploads afresh next time. */
const forget = (uploadId: Id<"assetUploads">) => {
  for (const [key, saved] of Object.entries(savedUploads())) {
    if (saved === uploadId) saveUpload(key, null);
  }
};

/**
 * Uploads files to an environment's asset library (into `folderId` when given), then makes
 * each an asset with a preview, dominant color and suggested focal point computed here. Files
 * already in the library come back as the existing asset (`duplicate`).
 */
export function useUploader() {
  const send = useSender();
  const create = useConvexMutation(api.assets.create);
  const finish = useConvexAction(api.assetUploads.finish);

  return async (
    environmentId: Id<"environments">,
    files: readonly File[],
    folderId?: Id<"assetFolders">,
    onProgress?: UploadProgress,
  ) => {
    const results: UploadResult[] = [];
    for (const file of files) {
      const [stored, preview] = await Promise.all([
        send(environmentId, file, onProgress ? { onProgress } : {}),
        imagePreview(file),
      ]);
      const extra = { ...preview, ...(folderId ? { folderId } : {}) };
      const result =
        "storageId" in stored
          ? await create({
              environmentId,
              storageId: stored.storageId,
              fileName: file.name,
              ...extra,
            })
          : await finish({ uploadId: stored.uploadId, ...extra });
      if ("uploadId" in stored) forget(stored.uploadId);
      results.push({ file, ...result });
    }
    return results;
  };
}

/** Replaces an asset's file, keeping its id and URL (docs/ASSETS.md). */
export function useReplacer() {
  const send = useSender();
  const replaceFile = useConvexMutation(api.assets.replaceFile);
  const finish = useConvexAction(api.assetUploads.finish);

  return async (
    environmentId: Id<"environments">,
    assetId: Id<"assets">,
    file: File,
    onProgress?: UploadProgress,
  ) => {
    const [stored, preview] = await Promise.all([
      send(environmentId, file, { replaceAssetId: assetId, ...(onProgress ? { onProgress } : {}) }),
      imagePreview(file),
    ]);
    if ("storageId" in stored) {
      await replaceFile({ assetId, storageId: stored.storageId, fileName: file.name, ...preview });
    } else {
      await finish({ uploadId: stored.uploadId, ...preview });
      forget(stored.uploadId);
    }
  };
}
