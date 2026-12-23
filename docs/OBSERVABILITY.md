# Observability

Zelto reports what it does in three ways: structured logs, optional OpenTelemetry traces and metrics, and health checks (OPS-04).

## Structured logs

Zelto writes one JSON object per line to the Convex console at the points that matter:

| Event                                                   | When                                                       | Fields                                                                                                                                                    |
| ------------------------------------------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api.request`                                           | every GraphQL, REST and MCP request                        | `kind`, `method`, `path`, `status`, `durationMs`, `token` (the token's 12-character prefix, never the secret), `project` (public reads), `cache`, `error` |
| `webhook.delivery`                                      | every webhook attempt                                      | `delivery`, `webhook`, `event`, `attempt`, `status`, `durationMs`, `outcome`                                                                              |
| `cdn.purge`                                             | every CDN purge attempt                                    | `purge`, `environment`, `tags`, `attempt`, `outcome`, `error`                                                                                             |
| `agent.run`                                             | an AI agent run finishes                                   | `run`, `preset`, `environment`, `outcome`, `processed`, `suggestions`, `entryErrors`, `error`                                                             |
| `search.sync_failed`, `semantic.sync_failed`            | an external search or semantic index sync fails            | `environment`, `attempt`/`failures`, `error`                                                                                                              |
| `semantic.failed`                                       | a semantic search or index step fails unexpectedly         | `error`                                                                                                                                                   |
| `ai.provider_failed`                                    | the AI provider refuses a request or doesn't answer        | `url`, `status`, `error`                                                                                                                                  |
| `ai.models_failed`                                      | a provider's model list couldn't be fetched                | `provider`, `error`                                                                                                                                       |
| `export.done`, `export.failed`, `export.cursor_expired` | warehouse export runs ([DATA-EXPORT.md](./DATA-EXPORT.md)) | `kind`, `environment`, `rows`, `files`, `error`                                                                                                           |
| `otel.export_failed`, `health.failed`                   | Zelto's own telemetry or health endpoint fails             | `error`                                                                                                                                                   |

Every line has `ts` (ISO 8601), `level` (`info`, `warn`, `error`) and `event`. Failures log at `error`, retries at `warn`. Content and secrets are never logged.

### Sending logs somewhere

- **Convex Cloud:** add a log stream under the deployment's Settings → Integrations: Axiom, Datadog, PostHog or a webhook (HMAC-signed). Log streams need the Convex **Pro** plan. Zelto's lines arrive as `console` events with the JSON in the message, so filter on `event` and parse the message as JSON in your log tool.
- **Self-hosted Convex:** the open-source backend supports the cloud's _free-tier_ features only, and log streams are a Pro feature, so they aren't available there. Read logs with `npx convex logs` (pipe it into your log shipper, e.g. Vector or Fluent Bit reading stdin) or from the backend container's stdout, and use OpenTelemetry below for request traces and metrics.

## OpenTelemetry

Set these deployment variables to send request spans and metrics over OTLP/HTTP (JSON):

| Variable                  | Meaning                                                                                                                                             |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ZELTO_OTEL_ENDPOINT`     | The collector's base URL, e.g. `https://otlp.example.com`; Zelto posts to `/v1/traces` and `/v1/metrics`.                                           |
| `ZELTO_OTEL_HEADERS`      | Optional headers, `key=value` pairs separated by commas, values percent-encoded (`Authorization=Bearer%20abc`), as in `OTEL_EXPORTER_OTLP_HEADERS`. |
| `ZELTO_OTEL_SERVICE_NAME` | `service.name`; `zelto` by default.                                                                                                                 |

- **Spans:** one SERVER span per Content API request (GraphQL, REST, MCP), with method, path, status, token prefix and cache outcome. A W3C `traceparent` header on the request makes it a child of the caller's trace. 5xx answers are error spans.
- **Metrics:** `zelto.api.requests` (counter) and `zelto.api.duration` (histogram, ms), by API kind and status class, with delta temporality.
- **How it's sent:** without an SDK, so the Convex bundle stays small. Each request buffers its span in a table; a scheduled job sends the buffer every ~10 seconds in batches of 400. If the collector fails, it retries every minute, and spans older than an hour are dropped and counted on the Health page. That page shows only that sending failed and the status code; the collector's address and answer are in the logs (`otel.export_failed`).
- Works the same on Convex Cloud and self-hosted, with any OTLP/HTTP collector (OpenTelemetry Collector, Grafana Alloy, Honeycomb, Datadog Agent, Axiom).

## Health

- **`GET /health`** on the deployment's HTTP actions URL (the `.convex.site` URL, or `:3211` on a local backend) needs no token and shows nothing about projects. It answers `200` with `status` (`ok`, or `degraded` when scheduled jobs are late), `time`, `schema` (a fingerprint of the deployed tables, which changes with deploys that change them), the database's latency and the cron heartbeat. It answers `503` when the database doesn't respond. Point an uptime monitor at it.
- **Settings → Monitoring → Health** in the Studio (needs `settings:read`) judges each background job from its recent runs:
  - cron jobs (a heartbeat cron runs every minute; later than 5 minutes is an error);
  - webhook deliveries failed or retrying in the last 24 hours;
  - CDN purges failed, or waiting longer than 15 minutes;
  - external search engines and the semantic index: changes behind, sync errors, backfills;
  - scheduled publishes and releases overdue by more than 2 minutes;
  - AI agent runs failed in the last 24 hours, or running longer than an hour;
  - warehouse exports: the last run failed, or, when on a schedule, no success in three intervals;
  - private files: files of assets that aren't public in a bucket with a public address, not moved yet by `maintenance:upgrade`, or still at their old address 15 minutes after the asset stopped being public ([Assets](./ASSETS.md#private-assets));
  - OpenTelemetry export failures and dropped spans.
