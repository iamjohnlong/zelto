# Zelto

Zelto is an open-source (MIT) alternative to Hygraph, built on [Convex](https://convex.dev): a headless, GraphQL-first, real-time CMS you can host yourself. Every feature is free and self-hostable; nothing is gated behind a plan. It covers Hygraph's feature set (content modeling, localization, stages, releases, workflows, permissions, federation) and goes past it with schema changesets shared by the visual builder, schema-as-code and an AI Copilot, live content over WebSockets, and unlimited locales, stages and environments.

- Website: <https://zelto.dev>
- Documentation: <https://docs.zelto.dev> (the same pages as [`docs/`](docs/FEATURES.md), built by `apps/docs`)
- Repository: <https://github.com/iamjohnlong/zelto>

## Highlights

- **Everything included, no limits to buy:** unlimited locales, stages, environments, roles, webhooks and version history. SSO, SCIM, the audit log, scheduling, releases, workflows and variants are all in the box.
- **One schema pipeline:** the visual builder, `zelto.config.ts` and the AI Model Copilot all produce reviewable changesets, with stale-plan protection and explicit confirmation before destructive changes.
- **Real-time by default:** live presence, rich-text co-editing, and content that streams to the preview and to your site the moment it changes, over Convex subscriptions.
- **Every API you expect:** GraphQL (queries and mutations), REST with OpenAPI, a live SDK, a Management API, TypeScript typegen and an MCP server.
- **AI with your own key:** Model Copilot, AI Assist, content agents with field-level review, and semantic search, all under the same permissions and audit log as people.
- **Click-to-edit previews** in any frontend, with starters for TanStack Start, Next.js, Astro, SvelteKit and Nuxt.

## Features

The full list, with a phase for each feature, is the [feature catalog](docs/FEATURES.md). Phases P0–P2 are built; P3 is the [roadmap](docs/ROADMAP.md).

### Modeling and schema-as-code

- Models, singletons, nestable components and block lists, enumerations, one-way and two-way references, taxonomies, hierarchies and conditional fields ([schema](docs/SCHEMA.md), [taxonomies](docs/TAXONOMIES.md)).
- Stable ids for models, fields and values, so renaming an apiId never touches content. Schema linting and schema import between projects.
- Rich text on ProseMirror JSON with embeds and tables ([rich text](docs/RICH-TEXT.md)), plus custom server-side validators ([custom validators](docs/CUSTOM-VALIDATORS.md)).
- The `zelto` CLI: `pull`, `plan` and `apply` a `zelto.config.ts`, two-way with the visual builder ([schema as code](docs/SCHEMA-AS-CODE.md)).

### Editing and the Studio

- A Studio on TanStack Start, Solid and ui-sdk: forms generated from the model with field groups and tabs, autosave and draft history, a command menu, favorites and a dashboard ([dashboard](docs/DASHBOARD.md)).
- Content tables with saved views, filters, sorting and bulk actions; version compare and restore, trash, duplicate, Content Freeze, and find and replace ([content lifecycle](docs/CONTENT-LIFECYCLE.md)).
- Interface in English, German, Spanish and Arabic (with right-to-left layout), WCAG-checked contrast, dark mode and loading skeletons that match the rendered screens ([Studio languages](docs/STUDIO-I18N.md)).
- Theming and white-labeling ([theming](docs/THEMING.md)).

### Collaboration

- Live presence with field focus, real-time co-editing of rich text, comments on entries and fields with @mentions, tasks with due dates and an activity feed ([collaboration](docs/COLLABORATION.md)).
- Notifications in the Studio and by email, with per-kind preferences and a daily digest ([notifications](docs/NOTIFICATIONS.md)).

### Localization

- Unlimited locales with field-level localization and ordered fallback chains; publish or schedule chosen locales only ([localization](docs/LOCALIZATION.md)).
- Translatable components: shared blocks with translated fields, or blocks per locale.
- AI translation with glossaries, a translation status view, locale-scoped permissions and workflows, and XLIFF/CSV exchange for vendors ([translation files](docs/TRANSLATION-FILES.md)).

### Publishing

- DRAFT, PUBLISHED and unlimited custom stages; a version on every publish, kept as long as you like ([publishing](docs/PUBLISHING.md)).
- Scheduled publish and unpublish, and releases that run atomically up to about 500 entries, with a calendar of what's scheduled.
- Custom workflows per model, with step permissions, publish-on-step and webhooks on transitions ([workflows](docs/WORKFLOWS.md)), and a Brand Kit for voice and banned terms ([brand kit](docs/BRAND-KIT.md)).

### Permissions and security

- System and custom roles; content permissions by model, locale, stage and `where` conditions (including localized fields), and field-level rules ([permissions](docs/PERMISSIONS.md)).
- Sign-in with password, magic link, OAuth and passkeys ([auth](docs/AUTH.md)); enterprise SSO (OIDC, SAML through a bridge) and SCIM provisioning ([SSO](docs/SSO.md)).
- Scoped, hashed API tokens, rate limiting, row-level security, and an unlimited, exportable audit log. Three security reviews so far ([security model](docs/SECURITY.md)).
- Many projects per install, member invitations and project cloning ([projects](docs/PROJECTS.md)).

### Content APIs

- GraphQL Content API generated from the schema, with Hygraph's filters and more (full-text, semantic, rich-text and list filters), mutations, nested relation ops and batches ([Content API](docs/CONTENT-API.md)).
- REST with a generated OpenAPI document, a change feed for indexers and static builds, persisted queries and `llms.txt`.
- A live SDK (`@zelto/client`) that subscribes over WebSockets, and a Management API with a typed client ([Management API](docs/MANAGEMENT-API.md)).
- TypeScript types from the schema and your queries ([typegen](docs/TYPEGEN.md)), an MCP server for agents ([MCP](docs/MCP.md)), and an API playground in the Studio with identities and saved queries.

### Delivery

- Cacheable GET responses with surrogate keys, per-entry invalidation and an optional Cloudflare edge Worker ([caching](docs/CACHING.md)).
- Signed webhooks with filters, payload templates, retries, a delivery log, cache tags and `zelto listen` for local development ([webhooks](docs/WEBHOOKS.md)).
- Remote sources (REST and GraphQL), remote fields and external references, cached with stale-if-error ([remote content](docs/REMOTE-CONTENT.md)).

### Assets

- Uploads to Cloudflare R2 or Convex storage, metadata (dimensions, blurhash, EXIF, duplicates), image transforms through a URL API ([assets](docs/ASSETS.md)).
- Folders, tags, "where used", private assets on signed URLs, and AI alt text and tagging.

### Preview and visual editing

- Preview URLs per model, expiring preview links and a side-by-side live preview with device sizes.
- Click-to-edit in your own frontend with `@zelto/visual-editing`: content source maps, an overlay, and block operations in the preview ([visual editing](docs/VISUAL-EDITING.md)).

### AI

All AI runs on your own provider keys (Anthropic, OpenAI or any OpenAI-compatible server), with the models and versions each project picks, and budgets per project, user and agent ([AI](docs/AI.md)).

- The Copilot designs and edits the schema from a description or sample data, as a changeset you review. It reads, edits and writes entries' drafts in your name, asks before it publishes, and answers questions from Zelto's docs. Five layouts (docked sidebar, floating panel, inline ask bar, command bar, writing mode with a live preview) hold the same conversation, and nightly quality tests check it against real models.
- AI Assist on fields; content agents (translator, SEO and GEO, summarizer, tagger, link checker, content health) that end in a field-level diff review ([GEO](docs/GEO.md)).
- A Studio agent bridge so an agent can work with the open screen, plus semantic search and related content ([semantic search](docs/SEMANTIC-SEARCH.md)).

### More

- **Search:** full-text search per model, stage and locale, global Studio search, and Meilisearch, Typesense or Algolia adapters ([search](docs/SEARCH.md)).
- **Extensibility:** an App Framework with field, sidebar, page, widget and action locations, and an App SDK with React and Solid bindings ([apps](docs/APPS.md)).
- **Environments and migrations:** clone environments, promote with an atomic alias swap, diff schemas, keep config as code, run content migration scripts, and plan/apply from a GitHub Action ([environments](docs/ENVIRONMENTS.md), [migrations](docs/MIGRATIONS.md)). Import and export whole projects, with importers from Contentful, Sanity, Hygraph, Strapi, Payload and WordPress ([import/export](docs/IMPORT-EXPORT.md)).
- **Personalization:** variants and segments ([variants](docs/VARIANTS.md)).
- **Operations:** Docker Compose self-hosting, one-command cloud deploys, backups, a usage dashboard, log streams and OpenTelemetry, and warehouse export ([observability](docs/OBSERVABILITY.md), [usage](docs/USAGE.md), [data export](docs/DATA-EXPORT.md)).

## Quick start

Prerequisites:

- Node.js 22.12+, 24 or 26 (Convex's local backend deploys Node actions only on those major versions)
- pnpm 12 (`corepack enable` picks up the version in `package.json`)

```sh
pnpm install
# `convex dev` (backend), the Studio (:3000), the starter (:3001),
# the docs site (:3002) and the marketing site (:3003)
pnpm dev
```

The first `pnpm dev` starts a local Convex backend and writes its URL to `packages/backend/.env.local`. Open the Studio at http://localhost:3000 and sign up: the first account owns the install.

To fill a fresh install with demo content (every field type, localized entries, the field-type showcase and the starter's preview links), with `pnpm dev` running:

```sh
ZELTO_USERNAME=owner ZELTO_PASSWORD='choose-a-password' \
  pnpm --filter @zelto/backend seed:demo
```

It signs up that user if the install has none (set `ZELTO_SETUP_TOKEN` too when the deployment has a [setup code](docs/AUTH.md#setup-code)), creates the `demo` project, and only adds what's missing, so it's safe to run again. Then sign in to the Studio as that user and open the starter at http://localhost:3001.

To use the AI features locally, set your Anthropic key with `pnpm ai:key` (it isn't shown on screen). Other providers are in [docs/AI.md](docs/AI.md).

Other tasks: `pnpm typecheck`, `pnpm test`, `pnpm lint`, `pnpm build`. See [CONTRIBUTING.md](CONTRIBUTING.md) for the checks a change needs.

<details>
<summary>Running the apps on their own</summary>

- Docs site: `pnpm --filter @zelto/docs dev`. `pnpm --filter @zelto/docs build` writes a static site to `apps/docs/dist` (each page as its own HTML file with its code highlighted and its Mermaid diagrams drawn, plus `llms.txt`, `llms-full.txt` and every page's Markdown) for any static host; set `DOCS_BASE` to serve it under a path and `DOCS_SITE_URL` for absolute links in `llms.txt`.
- Studio production build without Docker: `pnpm --filter @zelto/studio build`, then `pnpm --filter @zelto/studio start` (port `PORT`, default 3000).
- Marketing site: `pnpm --filter @zelto/site dev`. `pnpm --filter @zelto/site build` writes a static page to `apps/site/dist`. Its links come from `SITE_URL` (its own origin, for the canonical URL and social image), `SITE_REPO_URL` and `SITE_DOCS_URL`; they default to https://zelto.dev, the GitHub repository and https://docs.zelto.dev.

Unfinished Studio features sit behind flags, off by default. Turn one on with its variable in `apps/studio/.env.local` and restart `pnpm dev`:

| Variable                            | Feature                                      |
| ----------------------------------- | -------------------------------------------- |
| `VITE_FLAG_TABLE_CELL_EDITING=true` | Edit field values in the entry table's cells |

</details>

### Self-hosting

Run Zelto on your own server with Docker Compose: the open-source Convex backend (SQLite by default, Postgres optional), its dashboard and the Studio.

```sh
cp docker/env.example .env   # set your URLs and ports
# admin key, deploys the functions, builds and starts the Studio
./docker/setup.sh
```

It prints the Studio's address and a setup code. Create the first account with that code: it owns the install.

TLS with Caddy, Postgres, upgrades and the deployment settings are in [docs/SELF-HOSTING.md](docs/SELF-HOSTING.md); scheduled backups and restore in [docs/BACKUPS.md](docs/BACKUPS.md).

### Deploying to Convex Cloud

One command deploys the backend to Convex Cloud and the Studio, as a static site, to Vercel, Netlify or Cloudflare:

```sh
# Convex dashboard → production deployment → Settings → Deploy keys
export CONVEX_DEPLOY_KEY='prod:…'
# or netlify, cloudflare; --dry-run prints the commands
pnpm deploy:cloud --host vercel
```

It checks the deploy key and the host login first, then prints the Studio URL, the setup code a new install's first account needs, and the deployment settings to set next (`SITE_URL`, AI and OAuth keys). Deploy buttons, Git-connected builds and a GitHub Actions workflow are in [docs/DEPLOY.md](docs/DEPLOY.md).

## Using Zelto from your own app

Zelto's packages install straight from this GitHub repository; there is no package registry. Each package's built copy lives on a `dist/<package>` branch and is tagged `<package>-v<version>`:

| Package                 | Tag prefix         | What it is                                                 |
| ----------------------- | ------------------ | ---------------------------------------------------------- |
| `@zelto/client`         | `client-v`         | Content API client, live queries and rich text renderers   |
| `@zelto/management`     | `management-v`     | Management API client                                      |
| `@zelto/cli`            | `cli-v`            | The `zelto` command                                        |
| `@zelto/app-sdk`        | `app-sdk-v`        | SDK for Studio apps                                        |
| `@zelto/visual-editing` | `visual-editing-v` | Click-to-edit overlay and content source maps for previews |

The current version is 0.1.0. `convex` (`^1.51.1`) is a peer dependency, so install it alongside. While the repository is private, install over SSH (you need access to the repository):

```sh
pnpm add git+ssh://git@github.com/iamjohnlong/zelto.git#client-v0.3.0 convex
bun add git+ssh://git@github.com/iamjohnlong/zelto.git#client-v0.3.0 convex
```

If the repository is public, the shorthand works too: `pnpm add github:iamjohnlong/zelto#client-v0.3.0`.

Versions, upgrades, the other package managers and CI setup are in [docs/INSTALLING.md](docs/INSTALLING.md).

## Starters

Five example sites read the demo content, with live preview and click-to-edit ([starters](docs/STARTERS.md)):

| Starter                       | Framework              | Run                                                                |
| ----------------------------- | ---------------------- | ------------------------------------------------------------------ |
| `examples/starter/`           | TanStack Start (Solid) | started by `pnpm dev` (:3001)                                      |
| `examples/starter-next/`      | Next.js                | `pnpm --filter @zelto/example-starter-next start:dev` (:3005)      |
| `examples/starter-astro/`     | Astro                  | `pnpm --filter @zelto/example-starter-astro start:dev` (:3006)     |
| `examples/starter-sveltekit/` | SvelteKit              | `pnpm --filter @zelto/example-starter-sveltekit start:dev` (:3007) |
| `examples/starter-nuxt/`      | Nuxt                   | `pnpm --filter @zelto/example-starter-nuxt start:dev` (:3008)      |

## Repository layout

```
apps/studio/              Editor app: TanStack Start + Solid 2, ui-sdk
                          components, Tailwind v4
apps/docs/                Documentation site: renders docs/*.md, with search and
                          llms.txt
apps/site/                Marketing site: one static page (Vite + Tailwind)
packages/core/            Pure TypeScript: schema validators, changeset engine,
                          entry validation, indexing (bundled into the packages
                          that use it)
packages/backend/         Convex schema and functions
packages/convex-solid/    Convex ↔ TanStack Solid Query bindings and Convex Auth
                          for Solid
packages/ui/              Zelto component kit on ui-sdk (@ui-sdk/solid)
packages/client/          GraphQL Content API client, live queries, rich text
                          rendering
packages/management/      Typed Management API client (schema, settings, tokens,
                          environments)
packages/cli/             The `zelto` CLI: schema as code, migrations,
                          environments, import/export, typegen
packages/importers/       Export bundles and importers from other CMSs (bundled
                          into the CLI)
packages/app-sdk/         Build Studio apps: the iframe protocol, the SDK, React
                          and Solid bindings
packages/visual-editing/  Click-to-edit for previews: content source maps,
                          overlay, Studio bridge
packages/edge/            Optional Cloudflare Worker that caches the Content API
                          at the edge
examples/starter/         TanStack Start (Solid) site reading the demo content
                          live
examples/starter-*/       The same site on Next.js, Astro, SvelteKit and Nuxt
examples/app-hello/       A tiny Studio app (docs/APPS.md)
docker/                   Self-hosting: Dockerfile, production server, setup and
                          backup scripts
scripts/                  Repository scripts: cloud deploy, dev helpers, package
                          builds
docs/                     The documentation (served by apps/docs)
```

The workspace uses pnpm workspaces with a version catalog (`pnpm-workspace.yaml`) and Turborepo for tasks. CI runs typecheck, lint, tests and builds on every push and pull request.

## Documentation

The full documentation is at <https://docs.zelto.dev>. Good places to start:

- [Feature catalog](docs/FEATURES.md), [roadmap](docs/ROADMAP.md) and [architecture](docs/ARCHITECTURE.md)
- [Installing the packages](docs/INSTALLING.md) and [framework starters](docs/STARTERS.md)
- [Selling with Stripe Checkout](docs/STRIPE-CHECKOUT.md): a small store without a commerce platform
- [Self-hosting](docs/SELF-HOSTING.md), [deploying to Convex Cloud](docs/DEPLOY.md), [backups](docs/BACKUPS.md)
- [GraphQL Content API](docs/CONTENT-API.md) and [Management API](docs/MANAGEMENT-API.md)
- [Schema as code (CLI)](docs/SCHEMA-AS-CODE.md) and [TypeScript types](docs/TYPEGEN.md)
- [Visual editing](docs/VISUAL-EDITING.md) and [Studio apps](docs/APPS.md)
- [Security model](docs/SECURITY.md)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Security

Report vulnerabilities privately as described in [docs/SECURITY.md](docs/SECURITY.md#reporting-a-vulnerability), not in public issues.

## License

MIT, see [LICENSE](LICENSE). The ui-sdk packages (`@ui-sdk/*`) are Apache-2.0, which is compatible.
