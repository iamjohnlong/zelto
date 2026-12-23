import { blockedHostReason } from "@zelto/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { directOutbound, errorCode, newBackend, setupProject } from "../test/setup";
import { api } from "./_generated/api";
import { checkLink } from "./lib/agentWork";
import { fetchText } from "./lib/copilotImport";
import { EDGE_SECRET_PURPOSE, sendPurge } from "./lib/delivery";
import { webhookConnector } from "./lib/machineTranslation";
import { fetchClientMetadata } from "./lib/oauth";
import { resolveHost, send } from "./lib/outboundNet";
import { safeFetch } from "./lib/remoteFetch";
import { sealSecret } from "./lib/secrets";
import { MAX_ATTEMPTS } from "./webhooks";

/**
 * The guarded fetch (convex/outbound.ts, lib/remoteFetch.ts): address checks on literal and
 * resolved addresses, redirects, DNS pinning, the size cap, and that every caller of an address
 * someone typed goes through it. The resolver and the socket are test doubles (test/outbound.ts).
 */

const resolver = vi.mocked(resolveHost);
const sender = vi.mocked(send);
const PUBLIC = { address: "93.184.215.14", family: 4 };

/** Names resolve as given here (and the rest to a public address). */
function resolveAs(names: Record<string, string[]>) {
  resolver.mockImplementation(async (hostname) =>
    (names[hostname] ?? [PUBLIC.address]).map((address) => ({
      address,
      family: address.includes(":") ? 6 : 4,
    })),
  );
}

const get = (url: string, options: { maxBytes?: number; truncate?: boolean } = {}) =>
  safeFetch(directOutbound, url, { method: "GET", headers: {} }, { timeoutMs: 1000, ...options });

beforeEach(() => resolveAs({}));
afterEach(() => {
  sender.mockClear();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("guarded fetch", () => {
  it("refuses private, NAT64, IPv4-compatible and mapped addresses", () => {
    for (const host of [
      "127.0.0.1",
      "100.64.0.1",
      "169.254.169.254",
      "[::1]",
      "[fd00::1]",
      "[fe80::1]",
      "[ff02::1]",
      "[64:ff9b::7f00:1]",
      "[64:ff9b::808:808]",
      "[::7f00:1]",
      "::127.0.0.1",
      "::ffff:127.0.0.1",
      "[::ffff:a00:1]",
      "[2002:7f00:1::]",
    ]) {
      expect(blockedHostReason(host), host).toBeDefined();
    }
    for (const host of ["8.8.8.8", "[2606:4700:4700::1111]", "[::ffff:808:808]", "example.com"]) {
      expect(blockedHostReason(host), host).toBeUndefined();
    }
  });

  it("checks what a name resolves to: nip.io-style names and mixed answers are refused", async () => {
    resolveAs({
      "127.0.0.1.nip.io": ["127.0.0.1"],
      "localtest.me": ["::1"],
      "mixed.example": ["93.184.215.14", "10.0.0.7"],
    });
    const fetched = vi.fn(async () => new Response("secret"));
    vi.stubGlobal("fetch", fetched);
    const notPublic = /doesn't lead to a public address/;
    await expect(get("http://127.0.0.1.nip.io/")).rejects.toThrow(notPublic);
    await expect(get("http://localtest.me:3210/")).rejects.toThrow(notPublic);
    await expect(get("https://mixed.example/")).rejects.toThrow(notPublic);
    expect(fetched).not.toHaveBeenCalled();

    // The escape hatch, for local development only.
    vi.stubEnv("ZELTO_REMOTE_ALLOW_PRIVATE", "1");
    expect((await get("http://127.0.0.1.nip.io/")).text).toBe("secret");
  });

  it("answers the same for a private name and a missing one, without the address", async () => {
    const failure = (url: string) =>
      get(url).then(
        () => null,
        (error) => ({ code: error.code, message: error.message }),
      );
    resolveAs({ "db.example": ["10.2.3.4"] });
    const privateName = await failure("https://db.example/");
    expect(privateName).toMatchObject({ code: "REMOTE_UNREACHABLE" });
    expect(privateName?.message).not.toContain("10.2.3.4");

    resolver.mockRejectedValue(new Error("getaddrinfo ENOTFOUND db.example"));
    expect(await failure("https://db.example/")).toEqual(privateName);
    resolveAs({ "db.example": [] });
    expect(await failure("https://db.example/")).toEqual(privateName);
  });

  it("re-checks every redirect hop", async () => {
    resolveAs({ "internal.example": ["10.1.2.3"] });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) =>
        new URL(input).hostname === "start.example"
          ? new Response(null, { status: 302, headers: { Location: "https://internal.example/" } })
          : new Response("internal"),
      ),
    );
    await expect(get("https://start.example/")).rejects.toThrow(
      /internal\.example doesn't lead to a public address/,
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(null, { status: 307, headers: { Location: "http://169.254.169.254/" } }),
      ),
    );
    await expect(get("https://start.example/")).rejects.toThrow(/private address/);
  });

  describe("redirects", () => {
    /** Answers `start.example` with a redirect; returns what every address received. */
    function redirecting(status: number, location: string) {
      const seen: {
        url: string;
        method: string;
        headers: Record<string, string>;
        body: unknown;
      }[] = [];
      vi.stubGlobal(
        "fetch",
        async (
          url: string,
          init: { method: string; headers: Record<string, string>; body?: unknown },
        ) => {
          const headers = Object.fromEntries(new Headers(init.headers));
          seen.push({ url, method: init.method, headers, body: init.body });
          return seen.length === 1
            ? new Response(null, { status, headers: { Location: location } })
            : new Response("ok");
        },
      );
      return seen;
    }
    const headers = {
      Accept: "application/json",
      "Accept-Language": "de",
      "User-Agent": "Zelto",
      "Content-Type": "application/json",
      Authorization: "Bearer key",
      "X-Api-Key": "key",
    };
    const post = () =>
      safeFetch(
        directOutbound,
        "https://start.example/a",
        { method: "POST", headers, body: "{}" },
        { timeoutMs: 1000 },
      );
    const fetchIt = () =>
      safeFetch(
        directOutbound,
        "https://start.example/a",
        { method: "GET", headers },
        { timeoutMs: 1000 },
      );
    const lowercase = Object.fromEntries(new Headers(headers));

    it("on the same origin keep the headers and the body", async () => {
      const seen = redirecting(307, "/b");
      await post();
      expect(seen[1]).toEqual({
        url: "https://start.example/b",
        method: "POST",
        headers: lowercase,
        body: "{}",
      });
    });

    it("to another origin keep only headers that say nothing about the caller", async () => {
      for (const location of [
        "https://other.example/",
        "http://start.example/",
        "https://start.example:8443/",
      ]) {
        const seen = redirecting(302, location);
        expect((await fetchIt()).text).toBe("ok");
        expect(seen[1], location).toEqual({
          url: location,
          method: "GET",
          headers: { accept: "application/json", "accept-language": "de", "user-agent": "Zelto" },
          body: undefined,
        });
      }
    });

    it("to another origin never resend a body", async () => {
      for (const status of [307, 308]) {
        const seen = redirecting(status, "https://other.example/");
        await expect(post()).rejects.toMatchObject({ code: "REMOTE_URL_REFUSED" });
        expect(seen).toHaveLength(1);
      }
      // A POST answered with 303 goes on as a GET without its body.
      const seen = redirecting(303, "https://other.example/");
      await post();
      expect(seen[1]).toMatchObject({ method: "GET", body: undefined });
    });
  });

  it("leaves the connection's own headers to the client", async () => {
    const received = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", received);
    await safeFetch(
      directOutbound,
      "https://api.example/",
      { method: "POST", headers: { Host: "other", "content-length": "1", "X-A": "1" }, body: "{}" },
      { timeoutMs: 1000 },
    );
    expect(received).toHaveBeenCalledWith(
      "https://api.example/",
      expect.objectContaining({ headers: { "X-A": "1" } }),
    );
  });

  it("connects to the address it checked, so a second lookup can't rebind it", async () => {
    let lookups = 0;
    resolver.mockImplementation(async () => {
      lookups += 1;
      return [lookups === 1 ? PUBLIC : { address: "127.0.0.1", family: 4 }];
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("ok")),
    );
    expect((await get("https://rebind.example/")).text).toBe("ok");
    expect(lookups).toBe(1);
    expect(sender).toHaveBeenCalledTimes(1);
    expect(sender.mock.calls[0]?.[2]).toEqual(PUBLIC);
    expect(String(sender.mock.calls[0]?.[0])).toBe("https://rebind.example/");
  });

  it("caps the response size, or keeps the first bytes when asked to", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("x".repeat(5000))),
    );
    await expect(get("https://big.example/", { maxBytes: 1000 })).rejects.toMatchObject({
      code: "REMOTE_TOO_LARGE",
    });
    expect((await get("https://big.example/", { maxBytes: 1000, truncate: true })).text).toBe(
      "x".repeat(1000),
    );
  });

  it("guards every caller that fetches an address someone typed", async () => {
    vi.stubEnv("ZELTO_ENCRYPTION_KEY", "test-encryption-key-0123456789abcdef");
    resolveAs({ "127.0.0.1.nip.io": ["127.0.0.1"] });
    const fetched = vi.fn(async () => new Response("{}"));
    vi.stubGlobal("fetch", fetched);
    const sneaky = "https://127.0.0.1.nip.io/x";
    const notPublic = /doesn't lead to a public address/;

    // Copilot URL import, MCP client metadata, link checker, edge purge, translation webhooks.
    await expect(fetchText(directOutbound, sneaky)).rejects.toThrow(notPublic);
    await expect(fetchClientMetadata(directOutbound, sneaky)).rejects.toThrow(
      /couldn't be fetched/,
    );
    expect(await checkLink(directOutbound, sneaky)).toMatchObject({
      state: "broken",
      message: expect.stringMatching(notPublic),
    });
    const [purge] = await sendPurge(directOutbound, {
      tags: ["p:demo"],
      edgePurgeUrl: sneaky,
      edgePurgeSecret: await sealSecret("edge-secret", EDGE_SECRET_PURPOSE),
    });
    expect(purge).toMatchObject({
      target: "edge",
      ok: false,
      error: expect.stringMatching(notPublic),
    });
    const connector = webhookConnector(
      { name: "Vendor", url: sneaky, secret: "s".repeat(32) },
      directOutbound,
    );
    await expect(
      connector.translate({
        sourceLocale: "en",
        targetLocale: "de",
        segments: [{ id: "a", tokens: [{ text: "Hello" }] }],
        doNotTranslate: [],
      }),
    ).rejects.toThrow(notPublic);

    // Asset import from a URL (the Studio action; MCP's upload_from_url shares the function),
    // app manifests and webhooks, through the deployment.
    vi.useFakeTimers();
    const t = newBackend();
    const { owner, environmentId, projectId } = await setupProject(t);
    await expect(
      owner.action(api.assets.importFromUrl, {
        environmentId,
        url: "http://169.254.169.254/latest/meta-data/iam/security-credentials/role",
      }),
    ).rejects.toThrow(/private address/);
    await expect(
      owner.action(api.assets.importFromUrl, { environmentId, url: sneaky }),
    ).rejects.toThrow(notPublic);
    expect(
      await errorCode(owner.action(api.apps.previewManifest, { projectId, url: sneaky })),
    ).toBe("VALIDATION_FAILED");
    const webhook = (url: string) =>
      owner.mutation(api.webhooks.create, {
        environmentId,
        name: "Internal",
        url,
        enabled: true,
        events: ["entry.publish"],
        modelIds: [],
        stages: [],
        includePayload: true,
      });
    // Deliveries check the address the name resolves to at every attempt.
    const webhookId = await webhook(sneaky);
    await owner.mutation(api.webhooks.sendTest, { webhookId });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const deliveries = await owner.query(api.webhooks.deliveries, {
      webhookId,
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(deliveries.page).toMatchObject([
      { status: "failed", attempts: MAX_ATTEMPTS, responseText: expect.stringMatching(notPublic) },
    ]);
    expect(fetched).not.toHaveBeenCalled();
  });
});
