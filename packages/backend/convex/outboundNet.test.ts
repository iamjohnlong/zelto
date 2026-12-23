// @vitest-environment node
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { putObject, signRequest } from "./lib/sigv4";
import { guardedFetch } from "./outbound";

/**
 * The guarded fetch over real sockets (lib/outboundNet.ts), against a server on this machine:
 * what it does with unusual answers, and what Node sends for a signed request.
 */
vi.unmock("./lib/outboundNet");

let server: http.Server;
let origin: string;
let answer: http.RequestListener;

beforeEach(async () => {
  vi.stubEnv("ZELTO_REMOTE_ALLOW_PRIVATE", "1");
  server = http.createServer((request, response) => answer(request, response));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  server.close();
  server.closeAllConnections();
  await once(server, "close");
});

const request = {
  method: "GET",
  headers: [],
  timeoutMs: 2000,
  maxBytes: 1000,
  followRedirects: false,
  truncate: false,
};

describe("guarded fetch over the network", () => {
  it("reports a status no response can have as unreachable, and goes on working", async () => {
    answer = (_request, response) => response.writeHead(999).end("denied");
    await expect(guardedFetch({ ...request, url: origin })).rejects.toMatchObject({
      code: "REMOTE_UNREACHABLE",
      message: expect.stringContaining("999"),
    });
    answer = (_request, response) => response.writeHead(200).end("ok");
    const { status, body } = await guardedFetch({ ...request, url: origin });
    expect([status, new TextDecoder().decode(body)]).toEqual([200, "ok"]);
  });

  it("sends a signed object with its length and exactly the headers that were signed", async () => {
    let received: { method?: string; url?: string; headers: http.IncomingHttpHeaders } | undefined;
    let text = "";
    answer = (incoming, response) => {
      received = incoming;
      incoming.setEncoding("utf8");
      incoming.on("data", (chunk) => {
        text += chunk;
      });
      incoming.on("end", () => response.writeHead(200).end());
    };
    const credentials = { accessKeyId: "AKIDTEST", secretAccessKey: "secret" };
    const body = new TextEncoder().encode('{"title":"Grüße"}\n').buffer;
    await putObject(
      async (url, init) => {
        const { status } = await guardedFetch({
          ...request,
          url,
          method: init.method,
          headers: Object.entries(init.headers).map(([name, value]) => ({ name, value })),
          body: init.body,
        });
        return { status, text: "" };
      },
      { endpoint: origin, region: "auto", bucket: "exports", pathStyle: true, credentials },
      "a b/part-00000.jsonl",
      body,
      "application/x-ndjson",
    );
    expect(text).toBe('{"title":"Grüße"}\n');
    expect(received?.headers).toMatchObject({ "content-length": String(body.byteLength) });
    expect(received?.headers).not.toHaveProperty("transfer-encoding");

    // As the storage checks it: signing what arrived gives the same signature.
    const headers = received?.headers ?? {};
    const signed = await signRequest({
      method: received?.method ?? "",
      url: `http://${headers.host}${received?.url}`,
      headers: { "content-type": headers["content-type"] ?? "" },
      body: new Uint8Array(body),
      region: "auto",
      service: "s3",
      credentials,
      date: new Date(
        String(headers["x-amz-date"]).replace(
          /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/,
          "$1-$2-$3T$4:$5:$6Z",
        ),
      ),
    });
    expect(headers.authorization).toBe(signed.authorization);
  });
});
