import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalAction, internalMutation, internalQuery } from "./_generated/server";
import { errorMessage, logEvent } from "./lib/log";
import { metricsPayload, parseOtlpHeaders, tracePayload } from "./lib/otlp";

/**
 * OpenTelemetry export (OPS-04, docs/OBSERVABILITY.md). When `ZELTO_OTEL_ENDPOINT` is set, each
 * Content API request (lib/httpObservability.ts) adds a span to `telemetrySpans`, and the first
 * one schedules `flush`, which sends the buffer as OTLP/HTTP JSON traces and metrics in batches,
 * then deletes what was sent. Spans that can't be sent for an hour are dropped.
 */

/** Requests are collected this long before a flush sends them together. */
const FLUSH_DELAY_MS = 10_000;
/** After a failed send, the next flush waits this long. */
const RETRY_DELAY_MS = 60_000;
/** Spans per OTLP request. */
const BATCH = 400;
/** Batches per flush; more waits for the next one. */
const MAX_BATCHES = 10;
/** Unsent spans older than this are dropped after a failed send. */
const MAX_AGE_MS = 60 * 60 * 1000;

export const spanV = v.object({
  traceId: v.string(),
  spanId: v.string(),
  parentSpanId: v.optional(v.string()),
  name: v.string(),
  kind: v.string(),
  startMs: v.number(),
  durationMs: v.number(),
  status: v.number(),
  attributes: v.record(v.string(), v.union(v.string(), v.number(), v.boolean())),
});

/** Buffers a request span; schedules a flush unless one is scheduled. */
export const record = internalMutation({
  args: { span: spanV },
  returns: v.null(),
  handler: async (ctx, { span }) => {
    await ctx.db.insert("telemetrySpans", span);
    const exporter = await ctx.db.query("telemetryExporter").first();
    if (exporter?.flushScheduled) return null;
    if (exporter) await ctx.db.patch(exporter._id, { flushScheduled: true });
    else {
      await ctx.db.insert("telemetryExporter", {
        flushScheduled: true,
        exportedSpans: 0,
        droppedSpans: 0,
      });
    }
    await ctx.scheduler.runAfter(FLUSH_DELAY_MS, internal.telemetry.flush, {});
    return null;
  },
});

export const pending = internalQuery({
  args: { limit: v.number() },
  handler: async (ctx, { limit }) => await ctx.db.query("telemetrySpans").take(limit),
});

/** Deletes sent spans and counts them; an earlier failure is over. */
export const settle = internalMutation({
  args: { ids: v.array(v.id("telemetrySpans")) },
  returns: v.null(),
  handler: async (ctx, { ids }) => {
    for (const id of ids) {
      if (await ctx.db.get(id)) await ctx.db.delete(id);
    }
    const exporter = await ctx.db.query("telemetryExporter").first();
    if (exporter) {
      await ctx.db.patch(exporter._id, {
        exportedSpans: exporter.exportedSpans + ids.length,
        lastExportAt: Date.now(),
        lastError: undefined,
        lastErrorAt: undefined,
      });
    }
    return null;
  },
});

/**
 * Records a failed send and drops spans past their age. Every project's Health page shows
 * `error`: it says no more than `CollectorError`'s message.
 */
export const failed = internalMutation({
  args: { error: v.string() },
  returns: v.null(),
  handler: async (ctx, { error }) => {
    const now = Date.now();
    const old = await ctx.db
      .query("telemetrySpans")
      .withIndex("by_creation_time", (q) => q.lt("_creationTime", now - MAX_AGE_MS))
      .take(1000);
    for (const row of old) await ctx.db.delete(row._id);
    const exporter = await ctx.db.query("telemetryExporter").first();
    if (exporter) {
      await ctx.db.patch(exporter._id, {
        droppedSpans: exporter.droppedSpans + old.length,
        lastError: error,
        lastErrorAt: now,
      });
    }
    return null;
  },
});

/** Ends a flush: schedules the next one when spans are left, else lets the next span do it. */
export const finish = internalMutation({
  args: { retry: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { retry }) => {
    const exporter = await ctx.db.query("telemetryExporter").first();
    if (!exporter) return null;
    const left = await ctx.db.query("telemetrySpans").first();
    if (left && process.env.ZELTO_OTEL_ENDPOINT) {
      await ctx.scheduler.runAfter(
        retry ? RETRY_DELAY_MS : FLUSH_DELAY_MS,
        internal.telemetry.flush,
        {},
      );
      return null;
    }
    await ctx.db.patch(exporter._id, { flushScheduled: false });
    return null;
  },
});

/**
 * The collector didn't take a payload. The message is fit for every project's Health page: the
 * collector's address and answer are the operator's, in `detail` for the logs.
 */
class CollectorError extends Error {
  constructor(
    message: string,
    readonly detail: string,
  ) {
    super(message);
  }
}

/** POSTs one OTLP JSON payload; throws CollectorError when it isn't accepted. */
async function post(url: string, headers: Record<string, string>, body: unknown): Promise<void> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    throw new CollectorError("The collector didn't answer", `${url}: ${errorMessage(error)}`);
  }
  if (!response.ok) {
    const text = (await response.text().catch(() => "")).slice(0, 200);
    throw new CollectorError(
      `The collector answered ${response.status}`,
      `${url} answered ${response.status}${text ? `: ${text}` : ""}`,
    );
  }
}

/** Sends buffered spans to `ZELTO_OTEL_ENDPOINT` (`/v1/traces` and `/v1/metrics`). */
export const flush = internalAction({
  args: {},
  returns: v.null(),
  handler: async (ctx): Promise<null> => {
    const endpoint = process.env.ZELTO_OTEL_ENDPOINT?.replace(/\/+$/, "");
    let retry = false;
    if (endpoint) {
      const headers = parseOtlpHeaders(process.env.ZELTO_OTEL_HEADERS);
      const resource = {
        serviceName: process.env.ZELTO_OTEL_SERVICE_NAME || "zelto",
        instance: process.env.CONVEX_CLOUD_URL,
      };
      for (let batch = 0; batch < MAX_BATCHES; batch++) {
        const rows: Doc<"telemetrySpans">[] = await ctx.runQuery(internal.telemetry.pending, {
          limit: BATCH,
        });
        if (rows.length === 0) break;
        try {
          await post(`${endpoint}/v1/traces`, headers, tracePayload(rows, resource));
          await post(
            `${endpoint}/v1/metrics`,
            headers,
            metricsPayload(rows, resource, {
              fromMs: Math.min(...rows.map((row) => row.startMs)),
              toMs: Date.now(),
            }),
          );
        } catch (error) {
          const collector = error instanceof CollectorError ? error : null;
          logEvent("warn", "otel.export_failed", {
            spans: rows.length,
            error: collector?.detail ?? errorMessage(error),
          });
          await ctx.runMutation(internal.telemetry.failed, {
            error: collector?.message ?? "Spans couldn't be sent",
          });
          retry = true;
          break;
        }
        await ctx.runMutation(internal.telemetry.settle, { ids: rows.map((row) => row._id) });
        if (rows.length < BATCH) break;
      }
    }
    await ctx.runMutation(internal.telemetry.finish, { retry });
    return null;
  },
});
