# Zelto starter (Next.js)

The demo site on the Next.js App Router: a home page built from page blocks, a blog with a
category filter, post pages with rich text, events, and any other published page by slug, in
English and German (`/en/…`, `/de/…`; German falls back to English). It shows the same content
as the [TanStack Start starter](../starter); [docs/STARTERS.md](../../docs/STARTERS.md) compares
the five.

- **Server Components** read content with `createHttpClient` from `@zelto/client`: GraphQL over
  HTTP, typed by `zelto typegen`.
- **Cached by tag.** Reads run in a `"use cache"` function and are tagged with the surrogate keys
  Zelto returns for them (`entry:<id>`, `m:<modelId>`; [docs/CACHING.md](../../docs/CACHING.md)).
- **Revalidated by webhook.** A Zelto webhook calls `/api/revalidate`, which checks the
  signature with `verifyWebhook` and drops the keys the event lists in `cacheTags`: only pages
  that read the changed content render again.
- **Live.** A small client component follows each page's query over Zelto's WebSocket and
  refreshes the route when its result changes.
- **Preview** uses Next's draft mode, with click-to-edit from `@zelto/visual-editing`.

## Run it

1. Seed the demo content: `ZELTO_USERNAME=… ZELTO_PASSWORD=… pnpm --filter @zelto/backend seed:demo`.
2. In the Studio, open **Settings → API tokens** and create a token that reads published content.
3. Copy `.env.example` to `.env.local` and fill it in.
4. `pnpm --filter @zelto/example-starter-next start:dev`, then open http://localhost:3005.
   The root `pnpm dev` doesn't start the framework starters.

`pnpm --filter @zelto/example-starter-next build` and `start` run the production build.

| Variable                       | What it is                                                                                  |
| ------------------------------ | ------------------------------------------------------------------------------------------- |
| `ZELTO_URL`                    | The deployment's HTTP actions URL (`https://<deployment>.convex.site`)                      |
| `ZELTO_TOKEN`                  | An API token that reads published content; it stays on the server                           |
| `NEXT_PUBLIC_ZELTO_LIVE_URL`   | Optional, for live updates: the Convex deployment URL (`https://<deployment>.convex.cloud`) |
| `NEXT_PUBLIC_ZELTO_TOKEN`      | Optional, for live updates: a published-only token; it ships to the browser                 |
| `NEXT_PUBLIC_ZELTO_STUDIO_URL` | Optional: the Studio's address, which edit links in preview mode open                       |
| `ZELTO_WEBHOOK_SECRET`         | The signing secret of the revalidation webhook                                              |

## Revalidation

In the Studio, add a webhook under **Settings → Webhooks**: URL `https://<your site>/api/revalidate`,
events **entry.publish**, **entry.unpublish**, **entry.delete** and the **asset** events. Copy its
signing secret to `ZELTO_WEBHOOK_SECRET`. Locally, `zelto listen --forward http://localhost:3005/api/revalidate`
does the same without a public URL ([docs/WEBHOOKS.md](../../docs/WEBHOOKS.md#local-development)).

Without the webhook a cached read is refreshed after an hour (`cacheLife("hours")` in
`src/lib/zelto.ts`). Pages render per request (`connection()` in `read`), so `next build` doesn't
need to reach Zelto; remove that line to prerender them at build time.

## Preview mode

Set a model's preview URL (**Settings → Preview**) to:

```
http://localhost:3005/api/draft?token={token}&to=/{locale}/blog/{slug}
```

(`/{locale}/{slug}` for pages, `/{locale}/events` for events, `/{locale}` for Site settings.)
`/api/draft` checks the token, turns draft mode on and keeps the token in an httpOnly cookie. Reads
then use it instead of the site's token: they return drafts, uncached, with stega, so the overlay
outlines content on hover and a click opens its field in the Studio. Saved drafts show up without
a reload. **Exit preview** (`/api/draft/disable`) returns to the published site.

## Typed queries

`src/lib/queries.ts` is written with `graphql()` from `src/lib/zelto.gen.ts`, which
[`zelto typegen`](../../docs/TYPEGEN.md) generates from the environment's schema. The file is
committed; regenerate it after changing a query or the schema:

```sh
pnpm --filter @zelto/example-starter-next typegen        # writes src/lib/zelto.gen.ts
pnpm --filter @zelto/example-starter-next typegen:check  # exits with 1 when it's out of date
```

Both read `ZELTO_URL` and `ZELTO_TOKEN` from the environment or `.env.local`.

## Deploying

Any Node host or Vercel. Set the variables above; the preview cookies are `SameSite=None; Secure`
in production, so the Studio can frame the site from another origin. On more than one server
instance, Next needs a shared cache handler for tags to reach every instance
([Next.js docs](https://nextjs.org/docs/app/api-reference/config/next-config-js/cacheHandlers)).

## Where things are

| File                               | What it does                                                         |
| ---------------------------------- | -------------------------------------------------------------------- |
| `src/lib/zelto.ts`                 | `read`: cached published reads tagged with their keys, preview reads |
| `src/lib/queries.ts`               | The GraphQL queries and fragments, typed by `zelto.gen.ts`           |
| `src/app/[locale]/`                | `/`, `/blog`, `/blog/[slug]`, `/events`, `/[slug]`                   |
| `src/app/api/revalidate/route.ts`  | The webhook receiver                                                 |
| `src/app/api/draft/`               | Entering and leaving preview mode                                    |
| `src/components/Live.tsx`          | Live updates                                                         |
| `src/components/VisualEditing.tsx` | The click-to-edit overlay                                            |
