# Usage and AI budgets

Zelto meters what each project uses: Content API requests, AI tokens, asset bandwidth and storage (OPS-03). AI features run on the deployment owner's provider key, so each project can cap what it spends with budgets and rate limits (AI-08). See them under **Settings → Usage** and **Settings → AI**; both need the `settings:read` permission, and changing budgets needs `settings:write`.

## AI metering

Every model call records its project, environment, the person who triggered it (for content agents, the person who started the run), the feature, the model, input and output tokens as the provider reports them, its duration and whether it failed. Features are named:

| Feature                                  | What it is                                     |
| ---------------------------------------- | ---------------------------------------------- |
| `assist`, `altText`                      | AI Assist on a field, alt text for an image    |
| `translate`                              | AI translation                                 |
| `copilot`                                | the Copilot, one record per model step         |
| `brandKit`                               | "Check with AI" against the brand kit          |
| `suggestTags`, `assetTags`, `focalPoint` | taxonomy tags, asset tags and focal points     |
| `embeddings`                             | semantic search embeddings (input tokens only) |
| `agent:<key>`                            | a content agent's runs                         |

Calls are rolled up per day, feature, person and model, so the dashboard never reads the raw records. The raw records are kept for `ZELTO_AI_USAGE_RETENTION_DAYS` days (default 90) and then deleted by an hourly job; the daily rollups are kept.

## Budgets

Budgets count tokens: input plus output, whatever the model. Set any of them in **Settings → AI**; an empty field is no limit.

| Limit                      | Counts                                          | Resets                   |
| -------------------------- | ----------------------------------------------- | ------------------------ |
| Monthly budget             | every AI call of the project                    | the 1st of the month UTC |
| Daily allowance per person | the calls a person triggers                     | midnight UTC             |
| Monthly budget per agent   | each content agent's runs (`agent:<key>`) apart | the 1st of the month UTC |
| Requests per person/minute | AI requests, not tokens                         | continuously             |

A call is checked before it runs. Once a budget is used up, AI features refuse with `BUDGET_EXCEEDED`, a message saying which budget and when it resets, and `details: { scope, limit, used, resetsAt }`. The call that crosses a budget still finishes, so a period can end a little over. A Copilot turn is checked when it starts; its steps are counted as they finish.

Requests per person per minute use a token bucket: up to a minute's worth at once, refilled evenly. Without a project setting, the deployment's `ZELTO_AI_RATE_LIMIT_USER` applies (default 20); `0` turns the limit off. Over it, calls fail with `RATE_LIMITED` and `details.retryAfterMs`.

When a month's usage reaches 80% of the monthly budget, the project's owners get an in-app notification, once per month (again if the budget changes).

**Settings → AI** also shows which providers are set up (never their keys), the project's models (see [AI.md](./AI.md#models)), and whether embeddings are configured.

## The usage dashboard

**Settings → Usage** charts the last 7, 30 or 90 days (UTC), for every environment of the project:

- **API requests** by API (GraphQL, REST, MCP, live SDK, Management API) or by API token; tokenless reads show as "Public (no token)".
- **AI tokens** by feature or by person.
- **Bandwidth**: asset files served through Zelto's asset URLs.
- **Storage**: asset bytes (current files and kept previous versions), entries, and stored entry documents (one per entry, stage and locale).

**Export CSV** downloads the same daily rollups, one value per row:

```
day,category,metric,dimension,value
2026-12-09,api,graphql,Website,1204
2026-12-09,bandwidth,estimated_bytes,,58392
2026-12-09,storage,entries,,17
2026-12-09,ai,input_tokens,assist/owner/claude-haiku-5-5,1830
```

| Category    | Metrics                                            | Dimension                              |
| ----------- | -------------------------------------------------- | -------------------------------------- |
| `api`       | `graphql`, `rest`, `mcp`, `live`                   | the token's name, or Public (no token) |
| `bandwidth` | `bytes`, `estimated_bytes`, `requests`             | empty                                  |
| `storage`   | `asset_bytes`, `assets`, `entries`, `documents`    | empty                                  |
| `ai`        | `input_tokens`, `output_tokens`, `calls`, `errors` | `feature/person/model`                 |

## Accuracy

- **GraphQL, REST and MCP** requests are counted in the same transaction that takes them from the rate limiter, so metering adds no extra round trip. Every message of an MCP batch counts as a request. Every admitted request counts, including ones that then fail (a bad query, a missing entry). Requests refused by the rate limiter, requests with an unknown token, and the `/graphql/schema.graphql` and `/llms.txt` descriptions aren't counted. CDN cache hits never reach Zelto and aren't counted either.
- **Live SDK** reads run as Convex queries over the WebSocket, which can't write. `@zelto/client` reports each `subscribe` and `request` call; updates pushed to an open subscription aren't counted. Other Convex clients calling `graphql:live` directly aren't counted.
- **Counters are sharded:** each request adds to one of 8 rows per day, token and API, picked at random, so concurrent requests rarely conflict. A daily job folds past days into one row. Totals are exact.
- **Bandwidth:** files Zelto streams itself are measured exactly: private files in Convex storage, transforms of private images, and public files that must arrive as a download. Other asset URLs redirect to file storage; those are counted at the file's size when the redirect is served, an estimate (browsers and CDNs may cache the redirect or the file). Transforms of public images, served by imgproxy or Cloudflare Images, aren't counted.
- **Storage** is a snapshot taken daily at 00:30 UTC; days before the first snapshot are empty. Cloned environments share files, and each environment's assets count in full.
- **AI tokens** are what the provider reports. A call that fails records no tokens.
