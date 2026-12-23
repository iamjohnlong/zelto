# Framework starters

Five small sites read the same demo project, each written the way its framework is used. Pick the one for your stack, or read two side by side to see what changes and what doesn't (DX-01 in [FEATURES.md](./FEATURES.md)).

Every starter has the same pages: a home page built from page blocks, a blog list with a category filter, post pages with rich text and its embeds, events, any other published page by slug, English and German with fallback, a preview mode that reads drafts with click-to-edit ([visual editing](./VISUAL-EDITING.md)), live updates, and queries typed by [`zelto typegen`](./TYPEGEN.md).

|                          | [TanStack Start](../examples/starter)               | [Next.js](../examples/starter-next)                                 | [Astro](../examples/starter-astro)     | [SvelteKit](../examples/starter-sveltekit) | [Nuxt](../examples/starter-nuxt)                           |
| ------------------------ | --------------------------------------------------- | ------------------------------------------------------------------- | -------------------------------------- | ------------------------------------------ | ---------------------------------------------------------- |
| Framework                | TanStack Start 2 RC, Solid 2                        | Next.js 16 (App Router), React 19                                   | Astro 7                                | SvelteKit 3, Svelte 5                      | Nuxt 4, Vue 3                                              |
| Port (`start:dev`)       | 3001 (`dev`)                                        | 3005                                                                | 3006                                   | 3007                                       | 3008                                                       |
| Reads content with       | `createClient` (Convex connection) in route loaders | `createHttpClient` in Server Components                             | `createHttpClient` in page frontmatter | `createHttpClient` in server `load`        | `createHttpClient` behind a content endpoint, `useContent` |
| API token in the browser | Yes (published-only)                                | Only for live updates (optional)                                    | Only for live updates (optional)       | Only for live updates (optional)           | Only for live updates (optional)                           |
| Caching                  | None: every read is live                            | `"use cache"`, tagged with the read's surrogate keys                | None (rendered per request)            | None (rendered per request)                | None (rendered per request)                                |
| Update on publish        | Live subscription replaces the data                 | Webhook → `revalidateTag` by `cacheTags`; live refresh of the route | Live: reloads the page                 | Live: `invalidateAll()`                    | Live: refreshes `useAsyncData`                             |
| Locales                  | `?locale=de`                                        | `/en/…`, `/de/…`                                                    | `/en/…`, `/de/…`                       | `/en/…`, `/de/…`                           | `/en/…`, `/de/…`                                           |
| Rich text                | `RichText` from `@zelto/client/solid`               | `RichText` from `@zelto/client/react`                               | `richTextTree` + `RichText.astro`      | `richTextTree` + `RichText.svelte`         | `RichText` from `@zelto/client/vue`                        |
| Preview mode             | `?preview={token}`                                  | Draft mode: `/api/draft?token={token}&to=…`                         | Cookie: `/preview?token={token}&to=…`  | Cookie: `/preview?token={token}&to=…`      | Cookie: `/preview?token={token}&to=…`                      |
| Typecheck                | `tsc` (TypeScript 7)                                | `next typegen && tsc`                                               | `astro check`                          | `svelte-check`                             | `nuxt typecheck` (`vue-tsc`)                               |
| Production server        | Node (`docker/serve.mjs`), or Vercel                | `next start`                                                        | Node adapter                           | `adapter-node`                             | Nitro (Node)                                               |

## Running one

The root `pnpm dev` starts the Studio, the backend and the TanStack Start starter only. The others start on their own:

```sh
# then fill it in
cp examples/starter-next/.env.example examples/starter-next/.env.local
# http://localhost:3005
pnpm --filter @zelto/example-starter-next start:dev
# http://localhost:3006
pnpm --filter @zelto/example-starter-astro start:dev
# http://localhost:3007
pnpm --filter @zelto/example-starter-sveltekit start:dev
# http://localhost:3008
pnpm --filter @zelto/example-starter-nuxt start:dev
```

Each needs the deployment's **HTTP actions URL** (`ZELTO_URL`, `https://<deployment>.convex.site`; `http://127.0.0.1:3211` locally) and an API token that reads published content (`ZELTO_TOKEN`). For live updates they also take the **Convex deployment URL** and a published-only token under the framework's public prefix (`NEXT_PUBLIC_`, `PUBLIC_`, `NUXT_PUBLIC_`): that token ships to the browser. The Studio's address (`…ZELTO_STUDIO_URL`, same prefix; `VITE_ZELTO_STUDIO_URL` in the TanStack Start starter) is optional: with it, text hovered in preview mode links to its field in that Studio, and to no other. Each README lists its variables, its preview URL template and its deploy notes.

`pnpm typecheck` and `pnpm build` (Turborepo) cover all five. None of their builds needs to reach Zelto.

## Starting your own project from one

The starters are workspace packages: they use the repository's version catalog and `workspace:*` for `@zelto/client`, `@zelto/visual-editing` and `@zelto/cli`. To use one outside this repository, copy it out and point those at version tags ([installing the packages](./INSTALLING.md)):

```sh
git clone --depth 1 --filter=blob:none --sparse \
  git@github.com:iamjohnlong/zelto.git zelto
git -C zelto sparse-checkout set examples/starter-next
cp -r zelto/examples/starter-next my-site && rm -rf zelto
cd my-site
```

Then, in its `package.json`:

- Replace each `"catalog:"` with the version `pnpm-workspace.yaml` pins.
- Replace each `"workspace:*"` with the package's tag, for example `"@zelto/client": "git+ssh://git@github.com/iamjohnlong/zelto.git#client-v0.3.0"`, and add `"convex": "^1.51.1"`.
- Change the `typegen` scripts to `zelto typegen` and `zelto typegen --check`.

Then `pnpm install` (or `bun install`).

The CLI has no `init` command yet.

## Deploy to Vercel

The TanStack Start starter builds for Vercel with [Nitro](https://nitro.build)'s Vite plugin and its `vercel` preset, the way TanStack Start documents Vercel hosting. The preset is on only when `VERCEL` is set, which Vercel does in its builds: `pnpm dev`, `pnpm build` and `pnpm start` (`docker/serve.mjs`) are unchanged. To try the Vercel build locally, without a Vercel project:

```sh
# writes examples/starter/.vercel/output
VERCEL=1 pnpm --filter @zelto/example-starter build
```

### Project settings

Import the repository as a new Vercel project and set **Root Directory** to `examples/starter`. `examples/starter/vercel.json` sets the rest, so leave the framework preset and the commands at their defaults:

- **Framework preset:** none (`"framework": null`). The build writes the [Build Output API](https://vercel.com/docs/build-output-api) layout itself: `.vercel/output/static` for the client files, one function (`__server.func`) that renders every page, and `config.json` with the routes and the image settings.
- **Install command:** `pnpm install --frozen-lockfile --filter @zelto/example-starter...`, run at the workspace root (`cd ../..`), so only the starter and the workspace packages it uses are installed. Set the environment variable `ENABLE_EXPERIMENTAL_COREPACK=1` on the project: Vercel then runs the pnpm version the root `package.json` pins in `packageManager` (12.27.0). Without it Vercel picks its own pnpm, and `npx pnpm@…` doesn't work here because npm refuses to run in this repository on any Node version but the one in `devEngines`.
- **Build command:** `pnpm --filter @zelto/example-starter build`, also from the workspace root.
- **Node.js:** the function's runtime follows the Node version of the build (22, 24 or 26).

### Environment variables

Set these for Production and Preview. `VITE_` variables are written into the build, so changing one takes a redeploy.

| Variable                | Value                                                                                                                                                                                                         |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `VITE_ZELTO_URL`        | The Convex deployment URL, `https://<deployment>.convex.cloud`.                                                                                                                                               |
| `VITE_ZELTO_TOKEN`      | An API token that reads **published** content only (Studio → **Settings → API tokens**). It ships to the browser for live updates.                                                                            |
| `ZELTO_URL`             | The HTTP actions URL, `https://<deployment>.convex.site`, where asset URLs point. Optional on Convex Cloud, where it's derived from `VITE_ZELTO_URL`; set it for a custom domain or a self-hosted deployment. |
| `VITE_ZELTO_STUDIO_URL` | Optional: the Studio's address, which edit links in preview mode open.                                                                                                                                        |

Preview mode needs nothing more. The Studio adds a short-lived preview token to the preview URL (`?preview={token}`), the site uses it instead of `VITE_ZELTO_TOKEN` for that visit, and its reads return drafts. Preview tokens expire on their own (two hours for the editor's preview sheet, up to a week for shared links), so nothing secret is stored on Vercel.

### Images

Every image the starter renders (post and showcase covers, and images embedded in rich text) goes through one `Image` component (`src/components/Image.tsx`). On Vercel it uses [Vercel Image Optimization](https://vercel.com/docs/image-optimization): `src` and `srcset` point at `/_vercel/image?url=…&w=…&q=75`, at the configured widths up to the original's, with `sizes`, the image's `width` and `height` (so nothing moves when it loads), lazy loading below the fold, its blurred preview and dominant color as a placeholder, and its focal point as `object-position`. SVGs and other files that aren't JPEG, PNG, WebP, AVIF or GIF keep their own URL. Off Vercel the component uses the asset's `srcSet` when the deployment resizes images with imgproxy ([image transforms](./CONTENT-API.md)), else the original file.

`vite.config.ts` writes the matching `images` settings into `.vercel/output/config.json`:

- `sizes`: 320, 480, 640, 768, 1024, 1280, 1536 and 1920 pixels. `/_vercel/image` refuses any other width.
- `qualities`: 75 only.
- `formats`: AVIF, then WebP, by what the browser accepts.
- `minimumCacheTTL`: 31 days.
- `localPatterns`: none, since the site has no images of its own to optimize.
- `remotePatterns`: the Zelto deployment's two hosts, read from the variables above when building. `<deployment>.convex.site` under `/assets/` holds an asset's stable URL and the signed URLs of private assets, and `<deployment>.convex.cloud` under `/api/storage/` is where those redirect to the file. No other host can use the optimizer. Files kept in R2 redirect to the bucket's host instead: add it to `remotePatterns` in `vite.config.ts`.

Vercel bills image optimization by transformations (each new combination of source image, width, quality and format) and by optimized-image cache reads and writes, with an allowance included in each plan. A fixed list of sizes and one quality keep the number of combinations small, and the 31-day cache means a transformation runs again only when it expires. The files themselves are still served from Convex, once per transformation. See [Vercel's limits and pricing](https://vercel.com/docs/image-optimization/limits-and-pricing).

### From the command line

The same setup without the Vercel dashboard, with the CLI logged in (`pnpm dlx vercel@68.6.0 login`; add `--scope <team>` to each command when your login sees more than one team). Run from `examples/starter`:

```sh
V="pnpm dlx vercel@68.6.0"
# creates the project; in a Git checkout it also connects the repository
$V link --yes --project my-blog
# for builds started by Git pushes
$V api /v9/projects/my-blog -X PATCH -F rootDirectory=examples/starter

# Environment variables (repeat each for --environment preview).
# pnpm from packageManager
echo 1 | $V env add ENABLE_EXPERIMENTAL_COREPACK \
  --environment production --type config --yes
echo "https://<deployment>.convex.cloud" | $V env add VITE_ZELTO_URL \
  --environment production --type config --yes
# The published-only token is meant to reach the browser, so it's `config`,
# not `secret`; the CLI asks you to choose because the name looks like a
# credential.
$V env add VITE_ZELTO_TOKEN --environment production --type config --yes \
  < token.txt

# First deploy, built on your machine (later pushes to the connected branch
# build on Vercel):
$V pull --yes --environment production
$V build --prod
$V deploy --prebuilt --prod --yes

# Domains: --force moves a domain that another project of yours holds.
$V domains add www.example.com my-blog --force
$V domains add example.com my-blog --force --redirect www.example.com \
  --redirect-status-code 308
```

A domain that another domain redirects to can't move until that redirect does: move the redirecting domain (here the bare `example.com`) first.

### After the first deploy

- Add the blog's domain (for example `blog.example.com`) under the Vercel project's **Domains**.
- In the Studio, open **Settings → Previews** and point each model's preview URL at it, e.g. `https://blog.example.com/blog/{slug}?locale={locale}&preview={token}` for Post, `https://blog.example.com/{slug}?locale={locale}&preview={token}` for Page and `https://blog.example.com/sweep/{slug}?locale={locale}&preview={token}` for the field showcase. The demo seed points them at `http://localhost:3001` (or `STARTER_URL`).
- The site updates on publish without a webhook: pages follow a live subscription.

## What they share

- **`@zelto/client`.** The four framework starters read over HTTP with [`createHttpClient`](./CONTENT-API.md#http-client), so the API token stays on the server, and use the live client only in the browser, through `onContentChange`, as a signal to fetch again. The TanStack Start starter uses the live client for everything.
- **The same queries.** `queries.ts` and the generated `zelto.gen.ts` are identical in all five. Typegen reads `.ts` and `.tsx` files, so the Astro, Svelte and Vue starters keep queries in a `.ts` module.
- **Preview.** A preview token replaces the site's token for the visit: reads return drafts with stega, `data-zelto-*` attributes mark images and blocks, and `enableVisualEditing()` runs in preview mode only, with the Studio's address as `studioOrigins`. The preview routes' `to` parameter only ever leads to a path on the site itself. The published pages have none of it.
- **Rich text.** One walk over the document (`packages/client/src/richTextRender.ts`) backs the React, Solid and Vue components, the neutral tree, and the same output as `richTextToHtml` ([RICH-TEXT.md](./RICH-TEXT.md#rendering-on-a-site)).

## Toolchain notes

- React, Vue, Svelte and Astro are dependencies of their example packages only (plus `react` and `vue` as dev dependencies of `@zelto/client`, to test its renderers). The Studio's dependency tree has none of them.
- Next.js builds with Turbopack and PostCSS (`@tailwindcss/postcss`); the others use the workspace's Vite 8 with `@tailwindcss/vite`.
- Vue is pinned to 3.5: Nuxt 4.7 requires `vue ^3.5.46`, which the 3.6 release candidates don't satisfy.
- `astro check`, `svelte-check` and `vue-tsc` run on the workspace's `typescript` (TypeScript 6); Next's own type check does too. `tsc` in the Next starter is TypeScript 7, like the rest of the repository.
- Biome lints the starters with the repository's rules. `biome.json` turns the Solid rules off for the Next.js starter (they rewrite `className`) and the unused-variable rules off in `.astro`, `.svelte` and `.vue` files, where Biome doesn't see the template's uses.
