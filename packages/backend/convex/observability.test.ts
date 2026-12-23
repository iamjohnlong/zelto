import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newBackend, setupProject } from "../test/setup";
import { api, internal } from "./_generated/api";
import { type HealthFacts, healthChecks, worstStatus } from "./lib/health";
import { formatLogLine } from "./lib/log";
import {
  metricsPayload,
  parseOtlpHeaders,
  parseTraceparent,
  type RequestSpan,
  tracePayload,
} from "./lib/otlp";

describe("structured logs", () => {
  it("writes one JSON object with ts, level, event and the fields", () => {
    const line = formatLogLine(
      "info",
      "api.request",
      { kind: "graphql", status: 200, durationMs: 12, token: undefined, cached: true },
      Date.UTC(2026, 11, 9, 10, 0, 0),
    );
    expect(line).not.toContain("\n");
    expect(JSON.parse(line)).toEqual({
      ts: "2026-12-09T10:00:00.000Z",
      level: "info",
      event: "api.request",
      kind: "graphql",
      status: 200,
      durationMs: 12,
      cached: true,
    });
  });

  it("keeps the envelope, cuts long strings and nulls non-finite numbers", () => {
    const parsed = JSON.parse(
      formatLogLine("error", "export.failed", {
        event: "spoofed",
        level: "debug",
        error: "x".repeat(600),
        rate: Number.NaN,
      }),
    );
    expect(parsed.event).toBe("export.failed");
    expect(parsed.level).toBe("error");
    expect(parsed.error).toHaveLength(501);
    expect(parsed.rate).toBeNull();
  });
});

const span = (overrides: Partial<RequestSpan>): RequestSpan => ({
  traceId: "0af7651916cd43dd8448eb211c80319c",
  spanId: "b7ad6b7169203331",
  name: "POST /graphql",
  kind: "graphql",
  startMs: 1_765_274_400_000,
  durationMs: 40,
  status: 200,
  attributes: { "http.request.method": "POST" },
  ...overrides,
});
const resource = { serviceName: "zelto", instance: "https://example.convex.cloud" };

describe("OTLP payloads", () => {
  it("builds an ExportTraceServiceRequest with SERVER spans and nanosecond strings", () => {
    const payload = tracePayload(
      [span({}), span({ spanId: "00f067aa0ba902b7", status: 503, parentSpanId: "a".repeat(16) })],
      resource,
    );
    const [resourceSpans] = payload.resourceSpans;
    expect(resourceSpans?.resource.attributes).toContainEqual({
      key: "service.name",
      value: { stringValue: "zelto" },
    });
    const spans = resourceSpans?.scopeSpans[0]?.spans ?? [];
    expect(spans[0]).toMatchObject({
      traceId: "0af7651916cd43dd8448eb211c80319c",
      spanId: "b7ad6b7169203331",
      kind: 2,
      startTimeUnixNano: "1765274400000000000",
      endTimeUnixNano: "1765274400040000000",
      status: { code: 0 },
    });
    expect(spans[0]?.attributes).toContainEqual({
      key: "http.response.status_code",
      value: { intValue: "200" },
    });
    expect(spans[1]).toMatchObject({ parentSpanId: "aaaaaaaaaaaaaaaa", status: { code: 2 } });
  });

  it("builds delta request counts and duration histograms by kind and status class", () => {
    const payload = metricsPayload(
      [
        span({ durationMs: 3 }),
        span({ durationMs: 30 }),
        span({ durationMs: 20_000, status: 500 }),
        span({ kind: "rest", durationMs: 7, status: 404 }),
      ],
      resource,
      { fromMs: 1_765_274_400_000, toMs: 1_765_274_410_000 },
    );
    const metrics = payload.resourceMetrics[0]?.scopeMetrics[0]?.metrics ?? [];
    const [requests, duration] = metrics;
    expect(requests?.name).toBe("zelto.api.requests");
    expect(requests?.sum).toMatchObject({ aggregationTemporality: 1, isMonotonic: true });
    const graphqlOk = duration?.histogram?.dataPoints.find((point) =>
      point.attributes.some(
        (attribute) =>
          attribute.key === "http.response.status_class" &&
          "stringValue" in attribute.value &&
          attribute.value.stringValue === "2xx",
      ),
    );
    expect(graphqlOk).toMatchObject({
      count: "2",
      sum: 33,
      min: 3,
      max: 30,
      startTimeUnixNano: "1765274400000000000",
      timeUnixNano: "1765274410000000000",
    });
    // 3 ms falls in the first bucket (≤5), 30 ms in the fourth (≤50).
    expect(graphqlOk?.bucketCounts).toEqual([
      "1",
      "0",
      "0",
      "1",
      "0",
      "0",
      "0",
      "0",
      "0",
      "0",
      "0",
      "0",
    ]);
    expect(requests?.sum?.dataPoints).toHaveLength(3);
    const slow = duration?.histogram?.dataPoints.find((point) => point.max === 20_000);
    expect(slow?.bucketCounts.at(-1)).toBe("1");
  });

  it("reads OTLP headers and W3C traceparent", () => {
    expect(parseOtlpHeaders("Authorization=Bearer%20abc, x-team = cms,broken")).toEqual({
      Authorization: "Bearer abc",
      "x-team": "cms",
    });
    expect(parseTraceparent("00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01")).toEqual({
      traceId: "0af7651916cd43dd8448eb211c80319c",
      parentSpanId: "b7ad6b7169203331",
    });
    expect(parseTraceparent("00-00000000000000000000000000000000-b7ad6b7169203331-01")).toBe(
      undefined,
    );
    expect(parseTraceparent(null)).toBeUndefined();
  });
});

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);
const quiet: HealthFacts = {
  now: NOW,
  heartbeatAt: NOW - 30_000,
  webhooks: [],
  purges: [],
  search: [],
  semantic: [],
  schedules: [],
  agents: [],
  exports: [],
  privateFiles: { hasPrivateBucket: false, environments: [] },
  telemetry: { configured: false, dropped: 0 },
};

describe("health checks", () => {
  it("is ok with everything idle, and off for what isn't configured", () => {
    const checks = healthChecks(quiet);
    const status = Object.fromEntries(checks.map((check) => [check.id, check.status]));
    expect(status).toEqual({
      crons: "ok",
      webhooks: "off",
      purges: "off",
      search: "off",
      semantic: "off",
      schedules: "ok",
      agents: "ok",
      exports: "off",
      privateFiles: "ok",
      telemetry: "off",
    });
    expect(worstStatus(checks.map((check) => check.status))).toBe("ok");
  });

  it("flags late crons, failing jobs and lag", () => {
    const checks = healthChecks({
      ...quiet,
      heartbeatAt: NOW - 10 * 60_000,
      webhooks: [
        {
          environment: "Main",
          name: "Deploy hook",
          enabled: true,
          failed: 2,
          retrying: 1,
          lastFailure: { at: NOW - 1000, message: "HTTP 500" },
        },
      ],
      search: [
        {
          environment: "Main",
          provider: "meilisearch",
          lag: 120,
          attempts: 0,
          reindexing: false,
        },
      ],
      schedules: [{ environment: "Main", overdue: 3, oldestRunAt: NOW - 600_000 }],
      exports: [
        {
          environment: "Main",
          enabled: true,
          intervalMinutes: 60,
          lastSuccessAt: NOW - 4 * 3_600_000,
        },
      ],
      telemetry: {
        configured: true,
        lastExportAt: NOW - 120_000,
        lastError: { at: NOW - 60_000, message: "collector answered 503" },
        dropped: 4,
      },
    });
    const byId = Object.fromEntries(checks.map((check) => [check.id, check]));
    expect(byId.crons?.status).toBe("error");
    expect(byId.webhooks).toMatchObject({
      status: "error",
      summary: "2 deliveries failed in the last 24 hours",
    });
    expect(byId.webhooks?.issues[0]?.message).toContain("Deploy hook: 2 failed, 1 retrying");
    expect(byId.search).toMatchObject({ status: "warn", summary: "120 changes behind" });
    expect(byId.schedules).toMatchObject({
      status: "error",
      summary: "3 scheduled actions overdue",
    });
    expect(byId.exports).toMatchObject({ status: "warn", summary: "Runs are late" });
    expect(byId.telemetry?.status).toBe("error");
    expect(byId.telemetry?.issues[0]?.message).toContain("4 spans dropped");
  });

  it("reports manual-only exports, and their failed runs", () => {
    const manual = { environment: "Main", enabled: false, intervalMinutes: 60 };
    const exportsCheck = (row: HealthFacts["exports"][number]) =>
      healthChecks({ ...quiet, exports: [row] }).find((check) => check.id === "exports");
    // Never late without a schedule, however old the last run.
    expect(exportsCheck({ ...manual, lastSuccessAt: NOW - 30 * 86_400_000 })).toMatchObject({
      status: "off",
      summary: "Runs only when started",
    });
    expect(
      exportsCheck({
        ...manual,
        lastSuccessAt: NOW - 3_600_000,
        lastError: { at: NOW - 60_000, message: "HTTP 403" },
      }),
    ).toMatchObject({ status: "error", summary: "The last run failed" });
  });
});

describe("health.details", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("judges a project's jobs from their tables, for those who may see settings", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    await t.mutation(internal.health.heartbeat, {});
    await t.run(async (ctx) => {
      const webhookId = await ctx.db.insert("webhooks", {
        projectId,
        environmentId,
        name: "Build",
        url: "https://example.com/hook",
        secret: "whsec_test_secret_value",
        enabled: true,
        events: [],
        modelIds: [],
        stages: [],
        includePayload: false,
        createdBy: owner.userId,
      });
      await ctx.db.insert("webhookDeliveries", {
        projectId,
        environmentId,
        webhookId,
        event: "entry.publish",
        body: "{}",
        status: "failed",
        attempts: 5,
        lastAttemptAt: Date.now(),
        responseStatus: 502,
      });
    });
    const report = await owner.query(api.health.details, { projectId });
    expect(report.status).toBe("error");
    const webhooks = report.checks.find((check) => check.id === "webhooks");
    expect(webhooks).toMatchObject({ status: "error" });
    expect(webhooks?.issues[0]).toMatchObject({ environment: "Main" });
    expect(webhooks?.issues[0]?.message).toContain("HTTP 502");
    expect(report.checks.find((check) => check.id === "crons")?.status).toBe("ok");
  });
});

describe("OpenTelemetry export", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("buffers spans and sends them as OTLP traces and metrics in one flush", async () => {
    vi.useFakeTimers();
    vi.stubEnv("ZELTO_OTEL_ENDPOINT", "https://otel.example.com/");
    vi.stubEnv("ZELTO_OTEL_HEADERS", "x-api-key=secret%201");
    const posts: { url: string; headers: Record<string, string>; body: unknown }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init: RequestInit) => {
        posts.push({
          url,
          headers: init.headers as Record<string, string>,
          body: JSON.parse(String(init.body)),
        });
        return new Response("{}", { status: 200 });
      }),
    );
    const t = newBackend();
    for (const status of [200, 500]) {
      await t.mutation(internal.telemetry.record, {
        span: {
          traceId: "0af7651916cd43dd8448eb211c80319c",
          spanId: status === 200 ? "b7ad6b7169203331" : "00f067aa0ba902b7",
          name: "POST /graphql",
          kind: "graphql",
          startMs: Date.now(),
          durationMs: 25,
          status,
          attributes: {},
        },
      });
    }
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(posts.map((post) => post.url)).toEqual([
      "https://otel.example.com/v1/traces",
      "https://otel.example.com/v1/metrics",
    ]);
    expect(posts[0]?.headers["x-api-key"]).toBe("secret 1");
    expect(JSON.stringify(posts[0]?.body)).toContain("00f067aa0ba902b7");
    const left = await t.run(async (ctx) => ({
      spans: await ctx.db.query("telemetrySpans").collect(),
      exporter: await ctx.db.query("telemetryExporter").first(),
    }));
    expect(left.spans).toHaveLength(0);
    expect(left.exporter).toMatchObject({ flushScheduled: false, exportedSpans: 2 });
  });

  it("shows projects that the collector failed, and its address and answer only in the logs", async () => {
    vi.useFakeTimers();
    vi.stubEnv("ZELTO_OTEL_ENDPOINT", "https://otel.example.com");
    const logged = vi.spyOn(console, "warn").mockImplementation(() => {});
    let answer = async () => new Response("quota of tenant 42 is used up", { status: 429 });
    vi.stubGlobal("fetch", () => answer());
    const t = newBackend();
    const { owner, projectId } = await setupProject(t);
    const telemetry = async () => {
      await t.mutation(internal.telemetry.record, {
        span: {
          traceId: "0af7651916cd43dd8448eb211c80319c",
          spanId: "b7ad6b7169203331",
          name: "POST /graphql",
          kind: "graphql",
          startMs: Date.now(),
          durationMs: 25,
          status: 200,
          attributes: {},
        },
      });
      vi.advanceTimersByTime(1000);
      await t.action(internal.telemetry.flush, {});
      const { checks } = await owner.query(api.health.details, { projectId });
      return checks.find((check) => check.id === "telemetry");
    };

    expect(await telemetry()).toMatchObject({
      status: "error",
      issues: [{ message: "The collector answered 429" }],
    });
    expect(logged.mock.calls.join()).toContain("https://otel.example.com/v1/traces answered 429");
    expect(logged.mock.calls.join()).toContain("tenant 42");

    answer = async () => Promise.reject(new Error("connect ECONNREFUSED 10.0.0.9:4318"));
    expect((await telemetry())?.issues[0]?.message).toBe("The collector didn't answer");

    answer = async () => new Response("{}");
    expect(await telemetry()).toMatchObject({ status: "ok", issues: [] });
    logged.mockRestore();
  });
});
