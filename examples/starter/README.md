# Zelto starter (TanStack Start + Solid)

A small site that reads the demo project's content over the GraphQL Content API with
[`@zelto/client`](../../packages/client): a home page built from page blocks, a blog with
category filters, post pages with rich text, events, and any other published page by slug. English
and German, with German falling back to English.

Pages render on the server from route loaders, then follow a **live subscription** to the same
query in the browser: publish in the Studio and the open page updates without a reload.

## Run it

1. Seed the demo content: `ZELTO_USERNAME=… ZELTO_PASSWORD=… pnpm --filter @zelto/backend seed:demo`.
2. In the Studio, open **Settings → API tokens** and create a token that reads published content.
3. Copy `.env.example` to `.env.local` and fill in the deployment URL and the token.
4. `pnpm dev` from the repository root (or `pnpm --filter @zelto/example-starter dev`), then open
   http://localhost:3001.

The token reaches the browser for live updates, so give it published-only access.
`VITE_ZELTO_STUDIO_URL` is optional: the Studio's address, which edit links in preview mode open.

## Preview mode

The seed adds preview URLs for Post, Page, Event and Site settings that point here
(`?preview={token}`; set `STARTER_URL` when seeding to point elsewhere). With a `preview` search
parameter the site uses that token instead of its own, so every query reads drafts, a banner
offers to leave preview mode, and links keep the parameter. Open an entry in the Studio and press
**Preview** to see it in a sheet below the editor; saved drafts show up without a reload.

## Typed queries

The queries in `src/lib/queries.ts` are written with `graphql()` from `src/lib/zelto.gen.ts`,
which [`zelto typegen`](../../docs/TYPEGEN.md) generates from the environment's schema (the
settings are in `zelto.config.ts`). Each query is typed by its text, so loaders and
`createLive` know their data and variables, and components take fragment types
(`PostSummaryFragment`, `ImageFragment`). The generated file is committed; regenerate it after
changing a query or the schema:

```sh
pnpm --filter @zelto/example-starter typegen        # writes src/lib/zelto.gen.ts
pnpm --filter @zelto/example-starter typegen:check  # exits with 1 when it's out of date
```

Both read `ZELTO_URL` (the deployment's HTTP actions URL, e.g. `http://127.0.0.1:3211`) and
`ZELTO_TOKEN` (a token that reads content; the site's own token will do) from the environment
or `.env.local`, and build the CLI first. A query typegen hasn't seen yet returns untyped data, so
`pnpm typecheck` fails until you run it.

## Where things are

| File                        | What it does                                                                             |
| --------------------------- | ---------------------------------------------------------------------------------------- |
| `src/lib/zelto.ts`          | The client, locale fallbacks, and `createLive` (loader data that follows a subscription) |
| `src/lib/queries.ts`        | The GraphQL queries and fragments, typed by `src/lib/zelto.gen.ts` (`pnpm typegen`)      |
| `src/components/Blocks.tsx` | Renders a page's modular blocks (Hero, Quote, Gallery, CallToAction)                     |
| `src/components/Image.tsx`  | Every image: Vercel Image Optimization on Vercel, else imgproxy's `srcSet` or the file   |
| `src/routes/`               | `/`, `/blog`, `/blog/$slug`, `/events`, `/$slug`                                         |

## Deploy

`pnpm build` and `pnpm start` run it on Node (`docker/serve.mjs`). For Vercel, set the project's
Root Directory to `examples/starter` (`vercel.json` has the commands): with `VERCEL` set, the
build uses Nitro's `vercel` preset and turns on Vercel Image Optimization for the deployment's
asset hosts. Settings and variables: [Deploy to Vercel](../../docs/STARTERS.md#deploy-to-vercel).
