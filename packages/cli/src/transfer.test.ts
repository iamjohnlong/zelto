import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readBundlePath } from "./bundleIo";
import { runExport, runImport } from "./transfer";

/** A server on this machine: a site's files, and the export endpoints of a deployment. */
const requests: string[] = [];
let origin = "";
const server = http.createServer((request, response) => {
  const { pathname } = new URL(request.url ?? "", "http://server");
  requests.push(pathname);
  const json = (body: unknown) => response.end(JSON.stringify(body));
  const page = { continueCursor: "", isDone: true };
  if (pathname === "/a.txt") response.end("the file");
  else if (pathname === "/management/v1/export") {
    json({
      project: "demo",
      environment: "main",
      schemaVersion: 1,
      snapshot: { models: [], enumerations: [], taxonomies: [] },
      settings: { defaultLocale: "en", locales: [], stages: [] },
      stages: ["PUBLISHED"],
    });
  } else if (pathname === "/management/v1/export/assets") {
    const asset = { id: "a1", fileName: "a.txt", mimeType: "text/plain", alt: {}, title: {} };
    json({ ...page, assets: [{ ...asset, url: `${origin}/a.txt` }] });
  } else if (pathname === "/management/v1/export/entries") json({ ...page, entries: [] });
  else if (pathname === "/management/v1/export/terms") json({ ...page, terms: [] });
  else response.writeHead(404).end();
});

let directory = "";
const lines: string[] = [];
beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  directory = await mkdtemp(join(tmpdir(), "zelto-transfer-"));
  vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
  vi.spyOn(process.stdout, "write").mockReturnValue(true);
});
beforeEach(() => {
  requests.length = 0;
  lines.length = 0;
});
afterAll(async () => {
  vi.restoreAllMocks();
  server.close();
  await rm(directory, { recursive: true });
});

describe("asset files of a transfer", () => {
  it("come from a private address only with --allow-private-assets", async () => {
    const file = join(directory, "site.xml");
    await writeFile(
      file,
      `<rss xmlns:wp="http://wordpress.org/export/1.2/"><channel>
        <title>Site</title><link>https://site.example</link>
        <item><title>A</title><wp:post_id>7</wp:post_id><wp:post_type>attachment</wp:post_type>
          <wp:attachment_url>${origin}/a.txt</wp:attachment_url></item>
      </channel></rss>`,
    );
    const convert = async (name: string, ...flags: string[]) => {
      const out = join(directory, name);
      const from = ["--from", "wordpress", file, "--out", out];
      expect(await runImport([...from, ...flags])).toBe(0);
      return (await readBundlePath(out)).assets;
    };

    expect(await convert("refused")).toMatchObject([{ url: `${origin}/a.txt` }]);
    expect(requests).toEqual([]);
    expect(lines.join("\n")).toContain("a.txt: 127.0.0.1 is a private address");
    expect(lines.join("\n")).toContain("--allow-private-assets");

    const [asset] = await convert("allowed", "--allow-private-assets");
    expect(asset?.file).toMatch(/^assets\/[0-9a-f]{64}$/);
    expect(requests).toEqual(["/a.txt"]);
  });

  it("are exported from a deployment on this machine", async () => {
    const out = join(directory, "export");
    expect(await runExport(["--out", out, "--url", origin, "--token", "zlt_test"])).toBe(0);
    const bundle = await readBundlePath(out);
    const file = bundle.assets[0]?.file ?? "";
    expect(new TextDecoder().decode(bundle.files[file])).toBe("the file");
  });
});
