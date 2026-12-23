const BASE = "http://local.invalid";

/** `path` when it stays inside the Studio; undefined when a browser would read another site in it. */
export function localPath(path: string | undefined): string | undefined {
  if (!path?.startsWith("/") || !URL.canParse(path, BASE)) return undefined;
  const url = new URL(path, BASE);
  if (url.origin !== BASE) return undefined;
  return url.pathname.replace(/^\/+/, "/") + url.search + url.hash;
}
