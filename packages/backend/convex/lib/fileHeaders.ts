/**
 * Types a browser may show inline from an asset URL: raster images, PDF, audio and video.
 * Everything else (HTML, SVG, XML, scripts, unknown types) is served as a download, so an
 * uploaded file can't run script on the origin that serves it (docs/SECURITY.md).
 */
const INLINE_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
  "image/avif",
]);

export function isInlineSafe(mimeType: string): boolean {
  const type = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return (
    INLINE_IMAGE_TYPES.has(type) ||
    type === "application/pdf" ||
    /^(audio|video)\/[a-z0-9.+-]+$/.test(type)
  );
}

/** The `Content-Disposition` for serving `fileName`: inline only for safe types. */
export function contentDisposition(mimeType: string, fileName: string): string {
  const kind = isInlineSafe(mimeType) ? "inline" : "attachment";
  return `${kind}; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

/**
 * What an object in the bucket is stored with: its type and, for a type that must arrive as a
 * download, a disposition saying so, which goes with it whatever address it's read from.
 */
export const objectHeaders = (contentType: string): Record<string, string> => ({
  "Content-Type": contentType,
  ...(isInlineSafe(contentType) ? {} : { "Content-Disposition": "attachment" }),
});

/**
 * Whether a browser opens a file sent with this `Content-Type` as a page that can run script:
 * HTML and XML (SVG included), and files without a type, which it guesses.
 */
export function opensAsPage(contentType: string | undefined): boolean {
  const type = contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
  return !type.includes("/") || type === "text/html" || /[/+](xml|xsl)$/.test(type);
}

/**
 * Headers that keep a served file from being sniffed or run as a page. An SVG in an `<img>`
 * keeps its own styles, images and fonts, as long as they're inside the file.
 */
export const SAFE_FILE_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy":
    "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:",
} as const;
