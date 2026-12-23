# Caching and the edge

Published reads of the Content API can be cached by any CDN, and Zelto tells caches exactly what to drop when content changes (CDN-01..03). The optional edge Worker in `packages/edge` caches on Cloudflare, serves stale content when Zelto can't answer, and purges by surrogate key. Configure both per environment under **Settings → Delivery**.

## What's cached

Only `GET` requests are cacheable: GraphQL queries sent as `GET /graphql?query=…` (or a [persisted query](./CONTENT-API.md#persisted-queries) by `id`), and REST reads (`GET /rest/v1/…`).

| Request                                                                                 | `Cache-Control`                                                                           |
| --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Public read (no token) of a published stage                                             | `public, max-age=0, s-maxage=60, stale-while-revalidate=300, stale-if-error=86400`        |
| Read with an API token                                                                  | `private, max-age=0`; cached by the edge Worker only when the environment opts in (below) |
| Any read of `DRAFT`, a release perspective (`release:`), stega or source maps           | `private, no-store`                                                                       |
| Responses with errors (remote data errors included), the change feed, `POST`, mutations | `private, no-store`                                                                       |
| Responses holding a [signed (private) asset URL](./CONTENT-API.md#assets)               | `private, max-age=0`: signed URLs expire, so shared caches never keep them                |
| Caching turned off in Settings → Delivery                                               | `private, max-age=0`                                                                      |

The numbers are the defaults; each environment sets its own. `max-age=0` keeps browsers asking every time; they get `304 Not Modified` when nothing changed.

Every `200` read has a strong `ETag` (the SHA-256 of the body). Send it back as `If-None-Match` and an unchanged response is a `304` without a body. Responses `Vary` on `Authorization`, `X-Zelto-Project`, `X-Zelto-Environment`, `X-Zelto-Stega` and `X-Zelto-Source-Map`.

Every stage other than `DRAFT` counts as published: a custom `QA` stage is cached like `PUBLISHED`, and publishing to it purges like publishing to `PUBLISHED`.

### Token reads

A token can see content a public reader can't, and shared caches like Cloudflare's ignore `Vary: Authorization`. So token reads are `private` unless the environment turns on **Cache token reads at the edge**. Then a read with a **read-only** token (only `content:read`, not a preview token) also gets

```
Zelto-Edge-Cache: s-maxage=60, stale-while-revalidate=300, stale-if-error=86400
```

A private token read still lists its keys in `Surrogate-Key` (not `Cache-Tag`, and without `t:<tokenId>`): no shared cache keeps it, but the reader's own cache can, such as a frontend's data cache that tags its copies and drops them when a [webhook's `cacheTags`](./WEBHOOKS.md#cache-tags) name a key.

Only the Zelto edge Worker reads this header. It keys the cached copy by a hash of the token, so one token's reads never answer another's; every other cache still sees `private`. Cached token reads carry the key `t:<tokenId>`, purged when the token is revoked, and never outlive the token's expiry. Changes to a custom role's content rules reach cached reads within `s-maxage + stale-while-revalidate`.

Reads with a token that has an [IP allowlist](./MANAGEMENT-API.md#ip-allowlists) never get this header, so the Worker doesn't store them, and changing a token's allowlist purges `t:<tokenId>`.

## Surrogate keys

Cacheable responses list their keys in `Surrogate-Key` (space-separated; Fastly, Varnish) and `Cache-Tag` (comma-separated; Cloudflare):

| Key                 | On                                                                                              |
| ------------------- | ----------------------------------------------------------------------------------------------- |
| `p:<projectId>`     | every cacheable read                                                                            |
| `e:<environmentId>` | every cacheable read                                                                            |
| `entry:<id>`        | every entry the read loaded, referenced, embedded and ancestor entries included                 |
| `m:<modelId>`       | lists (`posts`, REST `/posts`, hierarchy `children`), and single-entry reads that found nothing |
| `assets:<envId>`    | asset lists (`assets`)                                                                          |
| `a:<assetId>`       | an asset's stable URL (`/assets/<id>/<file>`, see [CONTENT-API.md](./CONTENT-API.md#assets))    |
| `t:<tokenId>`       | token reads cached at the edge                                                                  |

Single-entry queries (`post(where: { id | unique field })`, a singleton, REST `/posts/<id>`) carry their entry's key, not their model's: editing one entry doesn't flush every list (CDN-03). A single-entry read that found nothing carries the model's key, so publishing a match refreshes it. When a list holds so many entries that the keys would pass 8 KB, their models' keys replace them.

## Purges

Zelto queues a purge in the same transaction as the change:

| Change                                                                                          | Keys purged                                                     |
| ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Publish, unpublish, delete, restore or purge of an entry in a published stage                   | `entry:<id>`, `m:<modelId>`                                     |
| A publish, unpublish, delete or restore that changes a [two-way reference](./SCHEMA.md)'s links | also `entry:<id>` of each entry on its inverse side             |
| Publish or unpublish of an entry's [variant](./VARIANTS.md), or deleting a published one        | `entry:<id>`, `m:<modelId>`                                     |
| Draft edits                                                                                     | nothing (drafts are never cached)                               |
| Asset uploaded                                                                                  | `assets:<envId>`                                                |
| Asset changed (file, texts, privacy) or deleted                                                 | `a:<assetId>`, `assets:<envId>`, `e:<envId>` (entries embed it) |
| Schema change applied                                                                           | `e:<envId>`                                                     |
| Public API access changed, alias promoted or rolled back                                        | `e:<envId>`                                                     |
| API token revoked                                                                               | `t:<tokenId>`                                                   |
| Caching or token caching turned off                                                             | `e:<envId>`                                                     |
| **Purge everything** (Settings → Delivery, ⋯)                                                   | `e:<envId>`                                                     |

Purges made within a second of each other go out together (more than 300 keys become `e:<envId>`). A background job sends each purge to every configured target:

- **Zelto edge Worker:** `POST <purge URL>` with `Authorization: Bearer <purge secret>` and `{ "tags": [...] }`.
- **Cloudflare:** the zone's [purge by tag](https://developers.cloudflare.com/cache/how-to/purge-cache/purge-by-tags/) API, 30 tags per call, with an API token that has the zone's **Cache Purge** permission.

A failed purge is retried after 10 s, 1 min, 5 min, 30 min and 2 h, then marked failed. **Recent purges** in Settings → Delivery lists the last 20 with their keys and outcome; **Test purge** sends a key nothing carries, to check the targets answer. The purge log keeps a week.

Secrets (the purge secret, the Cloudflare API token) are sealed with the deployment's `ZELTO_ENCRYPTION_KEY` (32+ random characters), like the other secrets Zelto stores, and never shown again. The purge secret goes only to the address it was saved for: enter it again when the purge URL's scheme, host or port changes.

Reads for [segments](./VARIANTS.md#caching-and-the-change-feed) (`segments: [...]`, REST `?segments=`) name them in the URL, so each set of segments is cached on its own; they carry the same keys as other reads. Renaming a segment's API ID or deleting a segment purges `e:<envId>`.

Remote data (remote fields and sources) isn't purged when the remote changes: it's fresh for `s-maxage`. Lists filtered on a referenced entry's fields are purged when their own model's entries change, and otherwise refresh after `s-maxage`.

## The edge Worker

`packages/edge` is a Cloudflare Worker in front of your deployment's HTTP actions URL (`https://<deployment>.convex.site`). It keeps responses in the [Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/), honouring Zelto's headers:

- **Fresh** for `s-maxage`: answered from the cache (`X-Zelto-Cache: HIT`, with `Age`).
- **Stale while revalidating** for `stale-while-revalidate` after that: the cached copy is served (`STALE`) while the Worker fetches a new one. It revalidates with the cached `ETag`, so an unchanged response costs a `304`.
- **Stale if error** for `stale-if-error` after that (24 hours by default): when Zelto answers 5xx or doesn't answer within `ORIGIN_TIMEOUT_MS` (10 s), the cached copy is served (`STALE-IF-ERROR`), even a purged one.
- **Purged** copies are fetched again (`PURGED`). Anything the origin marks `private` or `no-store`, errors, `Set-Cookie` and non-`GET` requests pass straight through (`BYPASS`).
- Clients' own `If-None-Match` is answered at the edge with `304`.

The cache key is the URL plus the request's `X-Zelto-Project`, `X-Zelto-Environment`, `Zelto-Locales`, stega and source-map headers, and the token's hash. The Worker keeps the hash of those headers in a URL parameter of its own, `__zelto_key`: one sent by a caller is dropped, and never reaches Zelto. Every other parameter is passed on as it was sent.

### Purging across Cloudflare's network

The Cache API stores responses in one data center, and `cache.delete()` only reaches that one. So the Worker purges by **time**: `POST /__zelto/purge` writes each key's purge time to a KV namespace (`PURGE_TAGS`), which replicates everywhere, and a cached copy older than any of its keys' purge times counts as purged. KV propagates within about a minute, so purges take effect worldwide within about 60 seconds. Every cache hit reads its keys' purge times from KV (in batches of 100), which counts toward KV's read quota: the free plan allows 100,000 reads a day.

Cached copies keep their `Cache-Tag`, so Cloudflare's purge-by-tag API reaches them too when the Worker runs on a route of your zone. Purge by tag is available on every Cloudflare plan, with per-plan [rate limits](https://developers.cloudflare.com/cache/how-to/purge-cache/#availability-and-limits). Use either target, or both.

### Setup

```sh
cd packages/edge
# 1. Point it at your deployment: set ORIGIN_URL in wrangler.jsonc to
#    https://<deployment>.convex.site
# 2. The purge bookkeeping
# put the id it prints in wrangler.jsonc
npx wrangler kv namespace create PURGE_TAGS
# 3. The shared secret, at least 32 random characters
npx wrangler secret put PURGE_SECRET
# 4. Deploy, and route your API hostname (e.g. api.example.com/*) to the Worker
npx wrangler deploy
```

The Worker isn't deployed with the backend or the Studio: after each Zelto upgrade, run `npx wrangler deploy` in `packages/edge` again, with your own `ORIGIN_URL` and KV id in `wrangler.jsonc`. The secrets stay. `ORIGIN_URL` counts as a host only: every request goes to that host, with the caller's path and query, so leave out any path.

Then in **Settings → Delivery**, set the purge URL to `https://<your Worker host>/__zelto/purge` with the same secret, save, and press **Test purge**. Frontends read through the Worker's host instead of `.convex.site`.

To try it locally against `pnpm dev`, run `pnpm --filter @zelto/edge edge:dev` (it uses `ORIGIN_URL=http://127.0.0.1:3211`, a local KV, and a `PURGE_SECRET` from `--var PURGE_SECRET:<secret>` or `.dev.vars`) and set the purge URL to `http://127.0.0.1:8787/__zelto/purge`.

| Worker setting      | What it is                                                                 |
| ------------------- | -------------------------------------------------------------------------- |
| `ORIGIN_URL`        | The deployment's HTTP actions URL                                          |
| `PURGE_SECRET`      | Shared with Settings → Delivery; the purge endpoint answers 401 without it |
| `PURGE_TAGS`        | KV namespace for purge times; without it the purge endpoint answers 501    |
| `ORIGIN_TIMEOUT_MS` | How long to wait for Zelto before serving a stale copy (10000)             |
| `PROXY_SECRET`      | Optional; `ZELTO_PROXY_SECRET`'s value, to forward client IPs              |

With `PROXY_SECRET` set to the same value as the deployment's `ZELTO_PROXY_SECRET`, the Worker tells Zelto each client's address, which [token IP allowlists](./MANAGEMENT-API.md#ip-allowlists) check. Without it, requests through the Worker carry the Worker's address.

### Other CDNs

Any CDN that honours `s-maxage` and purges by surrogate key works with the headers alone: Fastly reads `Surrogate-Key`, Cloudflare `Cache-Tag`. Point the Cloudflare target, or a small relay of your own that accepts `{ "tags": [...] }` with the bearer secret, at its purge API.

## Never cached

- Drafts, release perspectives, stega and source-map reads: they change while people type.
- Mutations and every `POST`.
- The change feed (`changes`, `/rest/v1/changes`).
- Responses with errors, including remote-data errors.
- Responses holding signed asset URLs.
- Token reads, unless the environment opts in and the token is read-only; then only by the edge Worker.
- The live client (`@zelto/client` subscriptions) and the Studio: they read over WebSockets, not HTTP.
