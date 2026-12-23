import http from "node:http";
import type { AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type DownloadOptions, download } from "./download";

/** A file server on this machine; `requests` are the paths it was asked for. */
const requests: string[] = [];
const server = http.createServer((request, response) => {
  const path = request.url ?? "";
  requests.push(path);
  const target = new URL(path, "http://server").searchParams.get("to");
  if (target) response.writeHead(302, { Location: target }).end();
  else if (path === "/file") response.end("file");
  else if (path === "/gzip") {
    response.writeHead(200, { "Content-Encoding": "gzip" }).end(gzipSync("x".repeat(50_000)));
  } else if (path === "/declared") {
    response.writeHead(200, { "Content-Length": "50000" }).end("x".repeat(50_000));
  } else if (path === "/streamed") {
    response.write("x".repeat(25_000));
    response.end("x".repeat(25_000));
  } else if (path === "/broken") {
    response.writeHead(200, { "Content-Length": "100", "Content-Encoding": "gzip" });
    response.write("x", () => response.destroy());
  } else response.writeHead(404).end();
});
let port = 0;
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => {
  server.close();
});

const text = async (url: string, options: Partial<DownloadOptions> = {}) =>
  new TextDecoder().decode(await download(url, { allowPrivate: false, ...options }));
const resolveTo = (addresses: string[]) => async () =>
  addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));

describe("asset downloads", () => {
  it("refuses addresses on this machine and private networks before connecting", async () => {
    requests.length = 0;
    for (const host of ["127.0.0.1", "localhost", "[::1]", "2130706433", "[::ffff:127.0.0.1]"]) {
      await expect(text(`http://${host}:${port}/file`), host).rejects.toMatchObject({
        refused: true,
      });
    }
    await expect(text("http://169.254.169.254/latest")).rejects.toMatchObject({ refused: true });
    expect(requests).toEqual([]);
  });

  it("refuses a name when any address it resolves to is private", async () => {
    requests.length = 0;
    for (const addresses of [["127.0.0.1"], ["93.184.215.14", "10.0.0.7"], ["::1"]]) {
      await expect(
        text(`http://files.example:${port}/file`, { resolve: resolveTo(addresses) }),
      ).rejects.toMatchObject({ refused: true });
    }
    expect(requests).toEqual([]);
  });

  it("downloads from a private address when that's allowed", async () => {
    expect(await text(`http://127.0.0.1:${port}/file`, { allowPrivate: true })).toBe("file");
    const resolve = resolveTo(["127.0.0.1"]);
    const url = `http://files.example:${port}/file`;
    expect(await text(url, { allowPrivate: true, resolve })).toBe("file");
  });

  it("follows redirects, relative ones too, but not without end", async () => {
    const allowPrivate = true;
    const base = `http://127.0.0.1:${port}`;
    expect(await text(`${base}/hop?to=/file`, { allowPrivate })).toBe("file");
    await expect(text(`${base}/hop?to=`, { allowPrivate })).rejects.toThrow("answered 404");
    await expect(
      text(`${base}/loop?to=${encodeURIComponent("/loop?to=/file")}`, { allowPrivate }),
    ).resolves.toBe("file");
    const loop = http.createServer((_request, response) =>
      response.writeHead(302, { Location: "/" }).end(),
    );
    await new Promise<void>((resolve) => loop.listen(0, "127.0.0.1", resolve));
    const { port: loopPort } = loop.address() as AddressInfo;
    await expect(text(`http://127.0.0.1:${loopPort}/`, { allowPrivate })).rejects.toThrow(
      "too many redirects",
    );
    loop.close();
  });

  it("takes only web addresses, also after a redirect", async () => {
    const allowPrivate = true;
    for (const url of ["file:///etc/hosts", "nonsense", "http://user:pass@files.example/a"]) {
      await expect(text(url, { allowPrivate }), url).rejects.toThrow();
    }
    await expect(
      text(`http://127.0.0.1:${port}/hop?to=file:///etc/hosts`, { allowPrivate }),
    ).rejects.toThrow("only http and https");
  });

  it("stops at the size limit, whether or not the server announces the size", async () => {
    const options = { allowPrivate: true, maxBytes: 40_000 };
    for (const path of ["declared", "streamed", "gzip"]) {
      const url = `http://127.0.0.1:${port}/${path}`;
      await expect(text(url, options), path).rejects.toThrow("the file is over");
      expect(await text(url, { allowPrivate: true, maxBytes: 50_000 })).toHaveLength(50_000);
    }
  });

  it("fails when the connection breaks off", async () => {
    await expect(text(`http://127.0.0.1:${port}/broken`, { allowPrivate: true })).rejects.toThrow();
  });
});
