# Zelto starter (Astro)

The demo site on Astro: a home page built from page blocks, a blog with a category filter, post
pages with rich text, events, and any other published page by slug, in English and German
(`/en/…`, `/de/…`; German falls back to English). It shows the same content as the
[TanStack Start starter](../starter); [docs/STARTERS.md](../../docs/STARTERS.md) compares the five.

- **Rendered on demand** (`output: "server"`, the Node adapter): pages read content with
  `createHttpClient` from `@zelto/client` (GraphQL over HTTP, typed by `zelto typegen`), so
  publishing shows on the next request.
- **No UI framework.** Rich text is `richTextTree` from `@zelto/client`, drawn by one recursive
  Astro component (`src/components/RichText.astro`) that also renders the embeds.
- **Live.** A custom element (`src/components/Live.astro`) follows each page's query over
  Zelto's WebSocket and reloads the page when its result changes.
- **Preview** is a cookie set by `/preview`, with click-to-edit from `@zelto/visual-editing`.

## Run it

1. Seed the demo content: `ZELTO_USERNAME=… ZELTO_PASSWORD=… pnpm --filter @zelto/backend seed:demo`.
2. In the Studio, open **Settings → API tokens** and create a token that reads published content.
3. Copy `.env.example` to `.env.local` and fill it in.
4. `pnpm --filter @zelto/example-starter-astro start:dev`, then open http://localhost:3006.
   The root `pnpm dev` doesn't start the framework starters.

`build` writes the Node server to `dist/`, and `start` runs it (the variables then come from the
process environment).

| Variable                  | What it is                                                                                  |
| ------------------------- | ------------------------------------------------------------------------------------------- |
| `ZELTO_URL`               | The deployment's HTTP actions URL (`https://<deployment>.convex.site`)                      |
| `ZELTO_TOKEN`             | An API token that reads published content; it stays on the server                           |
| `PUBLIC_ZELTO_LIVE_URL`   | Optional, for live updates: the Convex deployment URL (`https://<deployment>.convex.cloud`) |
| `PUBLIC_ZELTO_TOKEN`      | Optional, for live updates: a published-only token; it ships to the browser                 |
| `PUBLIC_ZELTO_STUDIO_URL` | Optional: the Studio's address, which edit links in preview mode open                       |

They're declared in `astro.config.mjs` (`astro:env`), so a missing one fails with its name.

## Preview mode

Set a model's preview URL (**Settings → Preview**) to:

```
http://localhost:3006/preview?token={token}&to=/{locale}/blog/{slug}
```

(`/{locale}/{slug}` for pages, `/{locale}/events` for events, `/{locale}` for Site settings.)
`/preview` checks the token and keeps it in an httpOnly cookie; `src/middleware.ts` hands it to
every page as `Astro.locals.preview`. Reads then use it instead of the site's token: they return
drafts with stega, so the overlay outlines content on hover and a click opens its field in the
Studio. Saved drafts show up without a reload. **Exit preview** (`/preview/exit`) returns to the
published site.

## Typed queries

`src/lib/queries.ts` is written with `graphql()` from `src/lib/zelto.gen.ts`, which
[`zelto typegen`](../../docs/TYPEGEN.md) generates from the environment's schema. Typegen reads
`.ts` files, so queries live there rather than in `.astro` files. The generated file is committed;
regenerate it after changing a query or the schema:

```sh
pnpm --filter @zelto/example-starter-astro typegen        # writes src/lib/zelto.gen.ts
pnpm --filter @zelto/example-starter-astro typegen:check  # exits with 1 when it's out of date
```

## Static pages

To build a page once instead, add `export const prerender = true` (and `getStaticPaths`) to it,
and rebuild on publish with a webhook to your host's deploy hook (the **Vercel / Netlify deploy
hook** preset in Settings → Webhooks). Preview and the category filter need on-demand rendering.
This starter has no server islands: every page is already rendered per request.

## Deploying

Any Node host (`node dist/server/entry.mjs`), or swap the adapter for Vercel, Netlify or
Cloudflare. The preview cookie is `SameSite=None; Secure` in production, so the Studio can frame
the site from another origin.

## Where things are

| File                            | What it does                                              |
| ------------------------------- | --------------------------------------------------------- |
| `src/lib/zelto.ts`              | `read`: published reads, or drafts with the preview token |
| `src/lib/queries.ts`            | The GraphQL queries and fragments                         |
| `src/layouts/Layout.astro`      | Header, footer, preview banner                            |
| `src/pages/[locale]/`           | `/`, `/blog`, `/blog/[slug]`, `/events`, `/[slug]`        |
| `src/pages/preview/`            | Entering and leaving preview mode                         |
| `src/components/RichText.astro` | Rich text with its embeds                                 |
| `src/components/Blocks.astro`   | A page's modular blocks                                   |
