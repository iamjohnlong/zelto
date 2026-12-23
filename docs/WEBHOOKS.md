# Webhooks

Webhooks send an HTTP `POST` to your service when content changes, for example to rebuild a static site or refresh a search index. Admins (anyone with the "Manage settings" permission) add them per environment under **Settings → Webhooks**.

## Who can set them up

- A webhook without entry data takes `settings:write`.
- A webhook with **Include entry data** on takes `content:read` as well, and a role without [content rules or limited fields](./PERMISSIONS.md#what-a-limited-role-cant-set-up): the webhook sends every entry its filters match, whole. A token must also read every stage of its environment. The same goes for changing where it sends or what: its URL, events, filters, template, header values and **Include entry data**, and turning it on. After **Include entry data** is turned off, this applies for as long as the log holds a delivery with entry data, since it can be sent again; a redelivery counts too. Deliveries logged by a version that didn't note this count as having it.
- Renaming a webhook, turning it off and deleting it take only `settings:write`.

The rules are the same in the Studio, with `zelto apply` and in the Management API. Someone who can see settings but not change them (`settings:read`) sees a webhook's origin (`https://hooks.example.com`), not its full URL, which often holds a key.

## Events

| Event                 | When                                                                                                                                                                                  |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `entry.create`        | An entry is created                                                                                                                                                                   |
| `entry.update`        | An entry's draft is saved                                                                                                                                                             |
| `entry.publish`       | An entry (or some of its locales) is published to a stage; not sent when the stage already held exactly that content                                                                  |
| `entry.unpublish`     | An entry (or some of its locales) is removed from a stage                                                                                                                             |
| `entry.delete`        | An entry is deleted                                                                                                                                                                   |
| `variant.publish`     | An entry's [variant](./VARIANTS.md) (or some of its locales) is published to a stage; the payload has the `entry` and `variant: { id, name, segments }` (`name` only with entry data) |
| `variant.unpublish`   | A variant (or some of its locales) is removed from a stage; same `entry` and `variant`                                                                                                |
| `variant.delete`      | A variant is deleted (its `entry.stage` is `null`); deleting the entry doesn't send it                                                                                                |
| `asset.create`        | A file is uploaded or imported (not when it was already there)                                                                                                                        |
| `asset.replace`       | An asset's file is replaced (same id and URL); carries both files' SHA-256                                                                                                            |
| `asset.delete`        | An asset is deleted                                                                                                                                                                   |
| `environment.promote` | An [alias](./ENVIRONMENTS.md#aliases-and-promotion) was promoted or rolled back to or from this environment; the payload has `alias: { name, from, to, rollback }`                    |
| `task.create`         | A [task](./COLLABORATION.md#tasks) is created; the payload has `task: { id, title, status, dueAt, assignees, entry }` (`title` only with entry data)                                  |
| `task.complete`       | A task is marked done; same `task` payload                                                                                                                                            |
| `webhook.test`        | **Send test** in the webhook's deliveries                                                                                                                                             |

A webhook can be limited to some **models** and some **stages**. Model and stage filters apply to entry and variant events; deletes match every stage. Task events aren't filtered by model or stage.

It can also be limited to the **sources** that caused the event (**Caused by**):

| Source   | Who                                                                       |
| -------- | ------------------------------------------------------------------------- |
| `member` | Someone in the Studio (agents and apps working in the Studio act as them) |
| `token`  | A request with an API token (REST, GraphQL, MCP, the CLI)                 |
| `app`    | A request with an installed app's token                                   |
| `public` | A request without a token (public API access, which is read-only today)   |

The event's `actor.type` is its source.

Variant events are their own types rather than `entry.publish`/`entry.unpublish`, so a site that rebuilds on entry events doesn't treat a variant change as the entry's. `variant.segments` lists the segment apiIds the variant targets. **Include entry data** adds the variant's `name` to variant events, but no `data`; read the entry with `segments` to see the merge.

## Presets

**Start from** fills a new webhook in for a common receiver:

| Preset                       | Sends                                                                              |
| ---------------------------- | ---------------------------------------------------------------------------------- |
| Generic                      | The standard event below                                                           |
| Slack message                | `text` and `blocks` for a Slack incoming webhook URL, with a link to the entry     |
| Discord message              | `content` and an embed for a Discord channel webhook URL                           |
| Vercel / Netlify deploy hook | A small JSON body to a deploy (build) hook URL, which rebuilds the site on publish |

## Payload templates

Turn on **Custom payload template** to send your own JSON instead of the standard event. A template is JSON whose strings hold `{{ expression }}` placeholders over the event (the fields below, plus `links.studio`, where the entry or asset opens in the Studio):

```json
{
  "text": "{{ entry.model }} “{{ data.title | default: entry.id }}” was {{ type }}",
  "tags": "{{ data.tags }}",
  "url": "{{ links.studio }}"
}
```

- An expression is a path (`entry.model`, `data.tags[0]`) or a literal (`"text"`, `'text'`, `42`, `true`, `null`), then filters: `default: <value>`, `upper`, `lower`, `capitalize`, `truncate: <n>`, `join: <separator>`, `json`, `length`, `first`, `last`, `urlencode`, `replace: <find>, <with>`.
- A string that is exactly one placeholder keeps the value's type (`"{{ data.tags }}"` is an array); otherwise values become text. Missing paths are `null` (empty in text).
- Templates are data, not code: paths read only the event's own fields (`__proto__`, `prototype` and `constructor` are refused), templates are at most 16 KB with 200 placeholders, and a rendered body over 256 KB isn't sent. A delivery whose template can't be rendered is logged as failed with the reason.

**Preview** under the template renders it on the server against a sample event (the newest entry of the first chosen model, in the event you pick) before you save, and **Send test** sends that sample, as `webhook.test` with `"test": true`. The preview shows an entry, so it's hidden from roles that can't read all of the project's content.

## Custom headers

**Headers** adds request headers, e.g. `Authorization` for a receiver that wants a token. Values are stored encrypted (the deployment needs `ZELTO_ENCRYPTION_KEY`, see docs/SSO.md) and never shown again; leave a value empty to keep it. When the URL moves to another origin (scheme, host or port), enter every value again: stored ones go only to the address they were saved for. The signing secret stays, since it's never sent. Zelto's own headers (`Content-Type`, `User-Agent`, `Zelto-*`, …) can't be replaced.

## Requests

Each request is JSON:

```json
{
  "id": "evt_e23df1011fd24ba9ae3da77914c7b70a",
  "type": "entry.publish",
  "createdAt": "2026-12-06T17:36:48.821Z",
  "project": { "id": "kh73…", "slug": "demo" },
  "environment": "main",
  "actor": { "type": "member", "id": "kx72…" },
  "entry": {
    "id": "j972…",
    "model": "Post",
    "stage": "PUBLISHED",
    "locales": ["de", "en"]
  },
  "cacheTags": ["entry:j972…", "m:mdl_k3j9x0abc123"],
  "data": {
    "title": "Roadmap: what's next after 1.0",
    "slug": "roadmap",
    "…": "…"
  }
}
```

- `entry.stage` is the stage the event happened in: `DRAFT` for creates and saves, `null` for deletes.
- `locales` lists the locales the event touched, when it concerns some.
- Asset events carry `asset: { id, fileName, mimeType }` instead of `entry`. `asset.replace` adds `sha256` and `previousSha256` (hex) and `previousFileName` (docs/ASSETS.md).
- The text people write is only sent when the webhook has **Include entry data** on: a task's `title`, a variant's `name`, a workflow move's `transition.comment`, and an asset's `fileName` and `previousFileName`. Without it those keys are left out.
- `data` is only present when the webhook has **Include entry data** on, and only for create, update, publish and workflow moves. It holds the entry's fields as the Content API returns them, in the event's stage and the default locale, unless the event concerns other locales only. Bodies over 256 KB are sent without `data` and with `"dataTruncated": true`.
- `cacheTags` lists the [surrogate keys](./CACHING.md#surrogate-keys) of the cached reads the event makes stale, on entry, variant and asset events: see [Cache tags](#cache-tags).
- `id` identifies the event. Redeliveries reuse the same body, so use `id` to skip events you've handled.

Headers:

| Header            | Value                                   |
| ----------------- | --------------------------------------- |
| `Zelto-Event`     | the event type                          |
| `Zelto-Delivery`  | the delivery's id                       |
| `Zelto-Signature` | `t=<Unix seconds>,v1=<hex HMAC-SHA256>` |
| `User-Agent`      | `Zelto-Webhooks/1`                      |

## Cache tags

Entry, variant and asset events carry `cacheTags`: the same keys Zelto's own CDN purge sends for the change, and the keys cacheable reads list in `Surrogate-Key`. A frontend that keeps reads in its own cache tags each copy with the keys of its response, and drops the keys an event names:

| Event                                                                  | `cacheTags`                                                     |
| ---------------------------------------------------------------------- | --------------------------------------------------------------- |
| An entry or variant event in a published stage (publish, unpublish, …) | `entry:<id>`, `m:<modelId>` (the model's lists)                 |
| `entry.delete`, `variant.delete`                                       | `entry:<id>`, `m:<modelId>`                                     |
| Creates and saves (`DRAFT`)                                            | `[]`: drafts are never cached                                   |
| `asset.create`                                                         | `assets:<envId>`                                                |
| `asset.replace`, `asset.delete`                                        | `a:<assetId>`, `assets:<envId>`, `e:<envId>` (entries embed it) |

- A change to an entry with a [two-way reference](./SCHEMA.md#two-way-references) also changes what the inverse field shows on the entries it links to, or no longer links to: their `entry:<id>` keys are listed too.
- **Include entry data** doesn't affect them: they're on every such event, with or without `data`.
- Payload templates read them as `{{ cacheTags }}` (an array; `{{ cacheTags | join: "," }}` for text), and **Preview** shows them for the sample event.

`createHttpClient` of `@zelto/client` returns a read's keys as `cacheTags` ([Content API](./CONTENT-API.md#http-client)). In Next.js that is all of it; the [Next.js starter](../examples/starter-next) does exactly this:

```ts
// Reading: cache the read under the keys of the content it read.
async function read(query: string, variables: Record<string, unknown>) {
  "use cache";
  const { data, cacheTags } = await zelto.query(query, variables);
  cacheTag(...cacheTags);
  return data;
}

// app/api/revalidate/route.ts: the webhook's receiver.
export async function POST(request: Request) {
  const body = await request.text();
  const secret = process.env.ZELTO_WEBHOOK_SECRET ?? "";
  if (!(await verifyWebhook({ secret, body, headers: request.headers }))) {
    return new Response("Bad signature", { status: 401 });
  }
  for (const tag of JSON.parse(body).cacheTags ?? [])
    revalidateTag(tag, { expire: 0 });
  return new Response(null, { status: 204 });
}
```

## Verifying requests

Every webhook has a signing secret (`whsec_…`), shown under **Edit**, where it can also be rotated. The signature is the HMAC-SHA256 of `"<t>.<raw body>"` with the secret. Check it against the body exactly as it arrived, and reject old timestamps so captured requests can't be replayed. `@zelto/client` does both:

```ts
import { verifyWebhook } from "@zelto/client";

export async function POST(request: Request) {
  const body = await request.text();
  const genuine = await verifyWebhook({
    secret: process.env.ZELTO_WEBHOOK_SECRET ?? "",
    // or signature: request.headers.get("Zelto-Signature")
    headers: request.headers,
    body,
    // toleranceSeconds: 300 (the default)
  });
  if (!genuine) return new Response("Bad signature", { status: 401 });
  const event = JSON.parse(body);
  // …
  return new Response(null, { status: 204 });
}
```

## Deliveries and retries

A delivery succeeds when the receiver answers with a 2xx status within 10 seconds. Redirects count as failures. Failed deliveries are retried after 30 seconds, 2 minutes, 10 minutes, 1 hour and 6 hours, six attempts in all. After that the delivery is marked failed. Answer quickly and do slow work afterwards.

**Deliveries** on each webhook lists every delivery, filterable by status and event, with its status, attempts, response status, response time, request body and the start of the response. The request body and the response are left out for people who lack `content:read` or have a role limited to some content. **Redeliver** sends the same body again as a new delivery. Disabling a webhook stops new events, and pending retries fail. Deliveries are kept for 30 days. Deleting a webhook deletes its deliveries.

Events are queued in the same transaction as the change, so a webhook fires only for changes that were saved. Deliveries can arrive out of order when retries are involved; compare `createdAt` if order matters.

## Local development: `zelto listen`

Receivers on your machine can't be reached from a cloud deployment. `zelto listen` (packages/cli) brings the events to them, with no public tunnel:

```sh
ZELTO_URL=https://<deployment>.convex.site ZELTO_TOKEN=zlt_… \
  zelto listen --forward http://localhost:3001/api/webhook \
    [--events entry.publish,entry.unpublish] \
    [--models Post] \
    [--webhook "Rebuild website"]
```

It starts a session (a webhook marked **CLI listener** in the Studio) for the token's environment, prints the session's signing secret, subscribes to its deliveries over the deployment's WebSocket and POSTs each one, signed like a real delivery, to `--forward`. Every forward shows in the session's delivery log, where **Redeliver** sends it again. `--webhook` copies an existing webhook's filters and payload template so you can try them locally. The token needs `settings:write` and `content:read`, must read every stage of the environment (`DRAFT` included), and can't follow a role with content rules or limited fields, since the session receives whole entries. If the token loses that access, the session ends. It also ends with Ctrl+C, or 90 seconds after the CLI stops (it beats every 30 seconds). If the deployment's own URL isn't reachable from your machine, pass `--convex-url`.

## Network

Requests come from the Convex deployment: from your server's address when self-hosted, from Convex's shared addresses on Convex Cloud, which aren't static. If your receiver needs an allowlist, verify the signature instead, or put the receiver behind a gateway that does.

Webhook addresses are checked like [every outbound request](./SECURITY.md#outbound-requests): private, loopback and link-local addresses and local names are refused when you save, and what the host name resolves to is checked again at each delivery. Redirects aren't followed. For a receiver on your own machine or network during development, set `ZELTO_REMOTE_ALLOW_PRIVATE=1` on the deployment, or use [`zelto listen`](#local-development-zelto-listen).
