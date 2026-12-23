// Production server for a TanStack Start app built with `vite build` (no nitro):
// serves `dist/client` as static files and hands every other request to the fetch
// handler that `dist/server/server.js` exports. Node built-ins only.
//
//   node docker/serve.mjs [appDir]   # appDir defaults to the working directory
//
// Env: PORT (3000), HOST (0.0.0.0).
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

const appDir = resolve(process.argv[2] ?? process.cwd());
const clientDir = resolve(appDir, "dist/client");
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? "0.0.0.0";

const { default: app } = await import(pathToFileURL(resolve(appDir, "dist/server/server.js")).href);

const TYPES = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
};
const COMPRESSIBLE = { ".css": true, ".js": true, ".json": true, ".map": true, ".svg": true };

/** Compressed static files, built on first request: the client bundle never changes while running. */
const compressed = new Map();

/** Serves a file from dist/client, or returns false when the path isn't one. */
async function serveStatic(req, res, pathname) {
  let file;
  try {
    file = resolve(clientDir, `.${decodeURIComponent(pathname)}`);
  } catch {
    return false;
  }
  if (!file.startsWith(clientDir + sep)) return false;
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return false;

  const ext = extname(file);
  res.setHeader("Content-Type", TYPES[ext] ?? "application/octet-stream");
  // Vite fingerprints everything under /assets; other public files may change between deploys.
  res.setHeader(
    "Cache-Control",
    pathname.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "public, max-age=300",
  );
  res.setHeader("Vary", "Accept-Encoding");

  const accept = String(req.headers["accept-encoding"] ?? "");
  const encoding = accept.includes("br") ? "br" : accept.includes("gzip") ? "gzip" : null;
  if (COMPRESSIBLE[ext] && encoding) {
    const key = `${encoding}:${file}`;
    let body = compressed.get(key);
    if (!body) {
      const raw = await readFile(file);
      body =
        encoding === "br"
          ? brotliCompressSync(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } })
          : gzipSync(raw, { level: 9 });
      compressed.set(key, body);
    }
    res.setHeader("Content-Encoding", encoding);
    res.setHeader("Content-Length", body.length);
    res.end(req.method === "HEAD" ? undefined : body);
    return true;
  }

  res.setHeader("Content-Length", info.size);
  if (req.method === "HEAD") res.end();
  else await pipeline(createReadStream(file), res);
  return true;
}

/** The path and query a request asks for. Its host never comes from here: `//x` is a path. */
function requestTarget(req) {
  const target = req.url ?? "/";
  return new URL(target.startsWith("/") ? `http://localhost${target}` : target, "http://localhost");
}

/** Converts the Node request into a Fetch `Request`, honouring a reverse proxy's forwarded scheme. */
function toRequest(req) {
  const proto = String(req.headers["x-forwarded-proto"] ?? "http")
    .split(",")[0]
    .trim();
  const target = requestTarget(req);
  const url = new URL(`${proto}://${req.headers.host ?? "localhost"}`);
  url.pathname = target.pathname;
  url.search = target.search;
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else if (value !== undefined) headers.set(name, value);
  }
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  return new Request(url, {
    method: req.method,
    headers,
    body: hasBody ? Readable.toWeb(req) : undefined,
    duplex: hasBody ? "half" : undefined,
  });
}

/** Writes a Fetch `Response` to the Node response, streaming the body. */
async function sendResponse(res, response) {
  const headers = {};
  for (const [name, value] of response.headers) {
    if (name !== "set-cookie") headers[name] = value;
  }
  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) headers["set-cookie"] = cookies;
  res.writeHead(response.status, response.statusText, headers);
  if (response.body) await pipeline(Readable.fromWeb(response.body), res);
  else res.end();
}

/**
 * No page may frame the Studio (docs/SECURITY.md "Framing"), and search engines don't index it
 * (docs/SECURITY.md "Search engines").
 */
const STUDIO_HEADERS = {
  "Content-Security-Policy": "frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "X-Robots-Tag": "noindex, nofollow",
};

const server = createServer(async (req, res) => {
  for (const [name, value] of Object.entries(STUDIO_HEADERS)) res.setHeader(name, value);
  try {
    const { pathname } = requestTarget(req);
    if (
      (req.method === "GET" || req.method === "HEAD") &&
      (await serveStatic(req, res, pathname))
    ) {
      return;
    }
    await sendResponse(res, await app.fetch(toRequest(req)));
  } catch (error) {
    console.error(error);
    if (res.headersSent) res.destroy();
    else {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Internal Server Error");
    }
  }
});

server.listen(port, host, () => console.log(`Listening on http://${host}:${port}`));

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => server.close(() => process.exit(0)));
}
