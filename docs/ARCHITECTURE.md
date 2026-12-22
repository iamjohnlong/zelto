# Zelto Architecture

## System overview

```mermaid
flowchart LR
  Studio[Studio - TanStack Start + Solid + ui-sdk] -- WebSocket queries/mutations --> Convex[(Convex deployment)]
  Frontends[Customer frontends] -- GraphQL / REST GET --> Edge[Optional edge cache Worker]
  Edge --> HTTP[Convex HTTP actions: /graphql /api/rest /mcp]
  Frontends -- live SDK WebSocket --> Convex
  HTTP -- one internalQuery per request --> Convex
  Convex -- scheduled functions with retries --> Jobs[Webhooks, CDN purge, search sync, AI agents]
  Convex -- R2 component --> R2[(Object storage)]
  R2 --> Img[imgproxy / Cloudflare Images]
```

## Repository layout

pnpm workspaces with a version catalog, so the whole tree uses one Solid 2 version. Turborepo runs `dev`, `build`, `typecheck`, `test` and `codegen` across packages.

```
apps/studio/            TanStack Start editor app (Solid 2, Router, Query, Form,
                        Table, Tailwind v4)
packages/core/          Pure TS: schema validators (convex/values), changeset
                        ops, applyOps, diffSchemas, entry validation, indexing
packages/backend/       Convex functions and schema (convex/)
packages/convex-solid/  Convex ↔ TanStack Solid Query adapter, paginated
                        queries, Convex Auth for Solid
packages/ui/            Zelto component kit: styled wrappers over ui-sdk
                        (@ui-sdk/solid) behaviors
docs/                   Product and architecture docs
```
Planned packages:

- `packages/client` (SDK)
- `packages/cli` (schema-as-code)
- `packages/edge` (cache Worker)
- `packages/app-sdk`
- `packages/visual-editing`

## Why a fixed generic schema

Convex indexes and validators are declared in `schema.ts` and change only through a code deploy. There are at most 32 indexes per table. So user-defined content models are **data**, not Convex tables:

- `models`, `enumerations`: schema definitions with stable ids (`mdl_…`, `fld_…`). Stable ids make apiId renames free and keep snapshots portable across environments.
- `entries`: identity and metadata of a content item.
- `entryDocuments`: content storage. There is one document per (entry, stage, locale). The locale `"*"` holds the non-localized fields. Values are keyed by field id, which keeps each document under the 1 MiB limit even with many locales. An entry exists in a stage when its `"*"` document exists there.
- `entryVersions`: one immutable snapshot per published document, per revision.
- `fieldIndex`: one row per (document, filterable field, value). A single index, `[environmentId, modelId, stage, locale, fieldId, value]`, serves equality and range filtering and sorting on any user field. List fields produce one row per element, which works around Convex's lack of array indexes. Rows are maintained transactionally by `lib/entryStore.ts`.
- `entryReferences`: an edge table for references, in both directions. It backs reverse lookups, `_some`/`_every`/`_none` filters and "where used".
- `auditLog`: every privileged action.

**Rule:** every content write goes through `lib/entryStore.ts`. Side effects (indexing, references, audit, and later webhooks and CDN purges) are performed or enqueued **explicitly** there. convex-helpers triggers are deliberately not used, because they don't fire for imports or dashboard edits.

## Schema changesets

```mermaid
stateDiagram-v2
  [*] --> draft: propose(ops) - dry-run validated
  draft --> applied: apply - schemaVersion matches, destructive confirmed
  draft --> discarded: discard
  draft --> draft: STALE_CHANGESET - rebase by re-diffing
  applied --> [*]
```

- The UI builder, the CLI (`zelto.config.ts` → `diffSchemas`) and the Model Copilot agent all produce `SchemaOp[]`. `applyOps` in `@zelto/core` is the single source of schema invariants.
- Destructive ops (delete model/field/enumeration or enum value, toggling `localized`, list→single) need `confirmDestructive`. Their data clean-up runs as self-rescheduling batched internal mutations of 200 documents each (`maintenance.ts`).

## Query engine (P1/P2)

- The planner (`lib/contentQuery.ts`) picks one top-level **driver** predicate served by an index:
  1. `id` / `id_in`.
  2. Equality on a unique field.
  3. `_search`, through the `search_text` search index of every document the entry's searchable text lives in; without `orderBy`, results keep its relevance order.
  4. Otherwise equality, `_in`, list containment or a range on a filterable field (`fieldIndex`).
  5. Otherwise `by_list` (updatedAt).
- The remaining predicates are verified on the loaded entries: text and case-insensitive text, rich-text plain text, list lengths, component subfields and block lists, and anything under `OR`/`NOT`. At most 1,000 candidates are verified.
- Planned: `OR` driven by convex-helpers `mergedStream`; reference filters through `entryReferences`.
- Totals and offset (`skip`) pagination use the Aggregate component with the namespace `${environmentId}:${modelId}:${stage}:${locale}`.
- A query that would verify more than 1,000 candidates is rejected with `QUERY_TOO_BROAD`, naming the kind of filter to add. This is never a silent full scan or a partial result.
- Per-request complexity budget, derived from Convex per-transaction limits:
  - at most 16 MiB read;
  - at most 32,000 documents scanned;
  - at most 4,096 index ranges;
  - at most 1 s of user code.

## Public APIs

- **GraphQL:** a Convex HTTP action parses the request. The whole operation then executes inside **one** `internalQuery` using graphql-js, so it reads one consistent snapshot. Prior art: `sshader/graphql-convex`.
  - The GraphQL schema is built from the environment snapshot and cached in module memory, keyed by `(environmentId, schemaVersion)`.
  - Mutations execute inside one `internalMutation`.
- **REST:** the same engine as GraphQL, behind Hono routes in `convex/http.ts`. An OpenAPI spec is generated from the snapshot.
- **Live SDK:** public Convex queries (`content.query`) that take a token argument. Clients subscribe over WebSocket and get pushed updates on publish.
- **Auth for APIs:** API tokens are stored as SHA-256 hashes with prefix lookup. Draft/preview tokens are short-lived opaque tokens stored the same way, so they can be revoked; MCP clients get tokens through OAuth 2.1 with PKCE.
- **Caching:**
  - Published GET responses carry `Cache-Control: public, s-maxage=…, stale-while-revalidate=…, stale-if-error=…`, an `ETag`, and `Surrogate-Key`/`Cache-Tag: p:{project} e:{environment} m:{model} entry:{entry}` (`lib/delivery.ts`).
  - Preview and draft responses carry `private, no-store`; token reads are `private` unless the environment lets the edge Worker cache them by token hash.
  - The optional Cloudflare Worker (`packages/edge`) caches responses and is purged by a scheduled job with retries when content changes. See [CACHING.md](./CACHING.md).

## Publishing, scheduling, releases

- Publish copies DRAFT documents to the target stage, reindexes them, records versions and writes the audit log, all in one mutation.
- Scheduled actions use `ctx.scheduler.runAt`, committed atomically with the scheduling mutation.
- Releases execute in one mutation while their estimated write count stays within the transaction budget (≤16,000 writes, ≤16 MiB, roughly 500 entries). Bigger releases require `allowBatched: true` and run as a Workflow (non-atomic, with a progress and failure report).

## Background work

- Webhooks, CDN purges, search sync and AI agent runs are scheduled functions with their own retry and backoff bookkeeping (attempt counts, next run, final failure state) rather than the Workpool component.
- Long processes (environment and project clones, imports, big releases, schema maintenance) are self-rescheduling batched mutations with stored progress rather than the Workflow component.
- Recurring jobs (purges, digests, due exports, heartbeats) are static crons in `convex/crons.ts`; per-agent and per-export schedules are scheduled functions.
- Per-token limits use the Rate Limiter component.

## Assets

- Originals are stored in R2 through the R2 component, which provides signed, expiring URLs for private and draft assets. Convex file storage is allowed for small self-hosted installs.
- Metadata (dimensions, a low-quality placeholder, EXIF, sha256) is computed at upload; a small EXIF reader in `@zelto/core` removes photo locations, in the Studio first and again on the server for every file however it arrived.
- Transforms are served by imgproxy or Cloudflare Images behind signed URLs.

## Collaboration

- Presence uses Zelto's own presence table with a purge cron.
- Rich-text co-editing uses the ProseMirror Sync component (OT, Tiptap). Snapshots are copied into `entryDocuments` on save and publish.
- Structured fields use per-field patch mutations with optimistic updates. OCC serializability resolves races.

## AI

- The Convex Agent component (AI SDK v7) uses the user's provider key, configured through env vars. Threads and messages live in component tables.
- Tools are Convex functions that run with the requesting user's permissions.
- Agents never write content directly. They create draft changesets (schema) or suggestion records (content), which a human approves field by field.
- **Studio agent bridge (AI-10):** the Studio creates one `createAgent()` bridge from `@ui-sdk/solid/agent`. Its `agentTools` (`snapshot`, `act`, `query`) are registered as client-executed tools on the Convex Agent thread: the model runs on the server and the calls run in the page. They are also registered with WebMCP for browser agents. Agent edits go through ui-sdk permission and undo hooks, and are saved through the same mutations and `requirePermission` checks as a person's edits.

## Auth & access control

- Users authenticate with Convex Auth. `lib/auth.ts#requireUserId` is the only reader of identity.
- Authorization: `lib/access.ts#requirePermission(ctx, projectId, permission)` runs in every public function.
  - Instance roles: owner, admin, member.
  - Project roles: 6 system roles plus custom roles holding permission strings (`@zelto/core` `PERMISSIONS`). Every role reads content.
  - Members join through invitation links: single-use, valid 7 days, stored hashed. There's no mail provider; the Studio offers the link and a `mailto:` draft.
  - Nobody grants, changes or removes a role holding permissions they lack, and a project always keeps a member with the owner role.
  - Content conditions and field-level rules (SEC-03, SEC-04): `lib/contentRules.ts`.
- Row-level security (SEC-13): every public query and mutation is built with `lib/functions.ts`, whose `ctx.db` enforces per-table rules (`lib/rlsRules.ts`) as defense in depth. See [SECURITY.md](./SECURITY.md).

## Tenancy & deployment

- **Self-hosted:** one Convex deployment (cloud, or the open-source backend on SQLite or Postgres) holds one organization with many projects. Every row is scoped by `projectId` and `environmentId`.
- **Future cloud:** a control-plane deployment for accounts and routing. Small tenants share deployments; large tenants get a dedicated deployment provisioned through the Convex Management API, running the same code and schema.

## Convex limits → product limits

| Convex limit                                       | Zelto consequence                                                                    |
| -------------------------------------------------- | ------------------------------------------------------------------------------------ |
| 1 MiB document                                     | ≤ ~900 KB per entry per locale; `DOCUMENT_TOO_LARGE`                                 |
| 32 indexes/table, deploy-time only                 | Generic `fieldIndex` table; ≤64 filterable fields per model                          |
| 32k docs scanned, 16 MiB read, 1 s per transaction | Query planner + complexity budget; `QUERY_TOO_BROAD`                                 |
| 16k docs / 16 MiB written per transaction          | Atomic releases ≈500 entries; batched maintenance (200/run)                          |
| No array indexes                                   | One `fieldIndex` row per list element; `entryReferences` edges                       |
| Text search: 1 field, eq filters, Latin tokenizer  | `searchText` concat per document; external search adapters for CJK, facets and typos |
| Vector search only from actions                    | Semantic search via actions + RAG component                                          |
| HTTP actions not cached                            | Cache headers + optional edge Worker                                                 |
| File URLs permanent                                | R2 signed URLs for private assets                                                    |
