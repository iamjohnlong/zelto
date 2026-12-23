# Zelto Feature Catalog

Zelto is an open-source (MIT) headless, GraphQL-native, federated CMS built on Convex. This catalog is the product scope. It covers full parity with Hygraph and the best features found across the headless CMS market (research date 2026-12-05). Unlike competitors, **every feature is free and self-hostable, with no plan gating.**

**Legend**

- Phase: `P0` scaffold (done), `P1` MVP, `P2` Hygraph parity, `P3` beyond parity. See [ROADMAP.md](./ROADMAP.md).
- Origin:
  - `H` Hygraph parity
  - `S` Sanity, `C` Contentful, `PL` Payload, `ST` Strapi, `D` Directus, `SB` Storyblok, `PR` Prismic, `DA` DatoCMS, `CS` Contentstack, `K` Kontent.ai, `B` Builder.io, `W` Webiny, `E` EmDash, `AG` Agility
  - `N` new, found in no competitor

## 1. Content modeling

| ID     | Feature                                                                                                                                                                        | Origin                                                 | Phase                                     |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------ | ----------------------------------------- |
| MOD-01 | Models (collections), with apiId, plural apiId, display name, description and title field                                                                                      | H                                                      | P0                                        |
| MOD-02 | Singletons: one-entry models for settings, home page and navigation                                                                                                            | S, PL                                                  | P0                                        |
| MOD-03 | Components: reusable field groups embedded in entries, nestable, with cycle detection                                                                                          | H                                                      | P0                                        |
| MOD-04 | Modular components / block lists: a field accepting a union of components (page-builder slices)                                                                                | H, SB, PR                                              | P0 (data), P1 (editor)                    |
| MOD-05 | Enumerations, with stable value ids so renames are safe                                                                                                                        | H                                                      | P0                                        |
| MOD-06 | References: one-way and two-way, 1:1/1:n/n:m, and union references to multiple models                                                                                          | H                                                      | P0 (one-way), P1 (two-way inverse fields) |
| MOD-07 | Taxonomies: hierarchical term trees with `_descendants_of` filtering and AI auto-tagging                                                                                       | H, C, K                                                | P2                                        |
| MOD-08 | Stable ids for models, fields and values: renaming an apiId never touches content                                                                                              | N                                                      | P0                                        |
| MOD-09 | Schema changesets: every schema edit is a reviewable plan (ops + diff) with stale-plan protection and explicit confirmation for destructive ops                                | H (CLI plan/apply), N (unified for UI, code and agent) | P0                                        |
| MOD-10 | Visual schema builder with drag-and-drop field ordering, field groups/tabs and a relationship graph view                                                                       | H, D                                                   | P1                                        |
| MOD-11 | Model Copilot: an agent that designs and edits the schema from natural language, existing JSON/CSV/URL samples or competitor exports, and outputs a changeset for human review | N                                                      | P1                                        |
| MOD-12 | Schema import from another project or a template, renaming on conflicts                                                                                                        | H                                                      | P2                                        |
| MOD-13 | Starter templates: blog, docs, marketing site, ecommerce catalog, multi-brand                                                                                                  | H, PL                                                  | P1                                        |
| MOD-14 | Conditional fields: show or require a field based on another field's value                                                                                                     | PL, D                                                  | P2                                        |
| MOD-15 | Computed / virtual fields: read-only derived values (formula over other fields) exposed in the API                                                                             | PL                                                     | P3                                        |
| MOD-16 | Hierarchies: parent/child trees for pages and folders, with breadcrumbs and full path in the API                                                                               | PL (4.0), AG                                           | P2                                        |
| MOD-17 | Schema linting: Copilot flags anti-patterns such as deep nesting, unindexed filter fields and missing title fields                                                             | N                                                      | P2                                        |

## 2. Field types

| ID    | Type               | Notes                                                                                                                       | Origin   | Phase                                            |
| ----- | ------------------ | --------------------------------------------------------------------------------------------------------------------------- | -------- | ------------------------------------------------ |
| FT-01 | String             | single line                                                                                                                 | H        | P0                                               |
| FT-02 | Text               | multi-line                                                                                                                  | H        | P0                                               |
| FT-03 | Markdown           | stored and delivered as text; MDX source passes through unchanged                                                           | H        | P0                                               |
| FT-04 | Slug               | source field (P0); templates from other fields, including related fields via dot paths (P1); unique                         | H        | P0 / P1                                          |
| FT-05 | Rich text          | ProseMirror/Tiptap JSON; API output as AST, HTML, Markdown and plain text; embeds of entries, assets and components; tables | H, S, PL | P0 (storage), P1 (editor + outputs)              |
| FT-06 | Integer, Float     |                                                                                                                             | H        | P0                                               |
| FT-07 | Boolean            |                                                                                                                             | H        | P0                                               |
| FT-08 | Date, DateTime     | DateTime stored as UTC ISO                                                                                                  | H        | P0                                               |
| FT-09 | JSON               | optional JSON Schema validation                                                                                             | H, N     | P0 (JSON Schema validation P2)                   |
| FT-10 | Color              | hex/rgba/css output                                                                                                         | H        | P0                                               |
| FT-11 | Location           | lat/lng, plus a `distance(from:)` API field                                                                                 | H        | P0 (geo queries P2 via the Geospatial component) |
| FT-12 | Email, URL         |                                                                                                                             | PL, D    | P0                                               |
| FT-13 | Enumeration        | single or multi                                                                                                             | H        | P0                                               |
| FT-14 | Reference          | single or multi; union                                                                                                      | H        | P0                                               |
| FT-15 | Component          | single, multi or modular                                                                                                    | H        | P0                                               |
| FT-16 | Asset              | single or multi; allowed MIME types; dimension constraints                                                                  | H        | P1                                               |
| FT-17 | Taxonomy           |                                                                                                                             | H        | P2                                               |
| FT-18 | Remote field       | REST/GraphQL, templated from entry values                                                                                   | H        | P2                                               |
| FT-19 | Code               | with a language setting                                                                                                     | PL       | P2                                               |
| FT-20 | Video              | Mux/Cloudflare Stream adapter; HLS URL, poster and duration                                                                 | DA       | P3                                               |
| FT-21 | External reference | pick records from Shopify, commercetools, Stripe or any remote source                                                       | C, H     | P2                                               |

## 3. Field settings & validation

- **FS-01 (P0):** required (enforced on publish), unique (enforced per stage), list, localized, visibility (readWrite, readOnly, hidden, apiOnly), initialValue. Origin: H.
- **FS-02 (P0):** validations: min/max length, regex with flags and custom message, numeric range, list min/max items, allowed enum values. Origin: H.
- **FS-03 (P1):** reference count rules and asset rules (MIME, size, dimensions). **Enforced by the API, not just shown as Studio warnings**, which Hygraph does not do. Origin: N.
- **FS-04 (P0):** filterable and searchable flags per field, controlling which fields can be indexed and queried. Origin: N.
- **FS-05 (P1):** migrationValue, used to fill existing entries when a field becomes required. Origin: H.
- **FS-06 (P1):** help text, placeholder and per-field AI instructions. Origin: H, PL (4.0 agent instructions).
- **FS-07 (P2):** custom validation functions: sandboxed TypeScript in an extension, running server-side. Origin: S, PL.
- **FS-08 (P2):** deprecation flag. The API field gets the `@deprecated` directive and the Studio shows a warning. Origin: N.

## 4. Content editing (Studio)

- **ED-01 (P0→P1):** form editor generated from the model, with field groups and tabs, a sidebar (info, stages, localizations, versions, preview, releases, workflow) and keyboard save. Origin: H.
- **ED-02 (P1):** rich text editor (Tiptap) with slash menu, embeds, tables, links, paste sanitization against the allowed schema, and Markdown shortcuts. Origin: PL, H.
- **ED-03 (P1):** reference picker with search, inline "create new", and a stacked nested-entry editor. Origin: SB (Stack view), C.
- **ED-04 (P1):** block/component list editor with presets (pre-filled blocks with screenshots), duplicate, reorder and collapse. Origin: SB, PR.
- **ED-05 (P1):** content table views with saved views (columns, filters, sort), shared or personal, view groups, inline cell editing and bulk actions (publish, unpublish, delete, change stage, set field). Origin: H, D.
- **ED-06 (P1):** CmdK command menu, global search, recent items, favorites. Origin: H.
- **ED-07 (P1):** autosave drafts with debounce. Coalesced draft history (one snapshot per author per 5 minutes). Origin: S, PL.
- **ED-08 (P2):** version compare, a field-level diff showing only changed fields, and restore of the whole entry or a single field. Origin: H, S.
- **ED-09 (P2):** trash with soft delete and restore window. Origin: PL.
- **ED-10 (P2):** duplicate entry, copy entry to another project or environment, and entry templates. Origin: H.
- **ED-11 (P2):** Content Freeze: block edits or publishes for chosen models during a time window. Origin: H.
- **ED-12 (P2):** find and replace across entries with regex, previewed before apply. Origin: DA.
- **ED-13 (P2):** dashboard with widgets: recent edits, scheduled items, assigned tasks, translation status, content health. Origin: D, K.
- **ED-14 (P1):** dark mode, UI localization, WCAG 2.2 AA, on accessible ui-sdk behaviors (keyboard navigation, focus, screen-reader support). Origin: PL.
- **ED-15 (P3):** offline-tolerant editing, which works because Convex optimistic updates and the client queue edits. Origin: N.

## 5. Real-time collaboration

- **COL-01 (P1):** live presence: who is viewing or editing an entry, with field focus indicators. Origin: S, DA.
- **COL-02 (P2):** real-time co-editing of rich text via the Convex ProseMirror Sync component (OT). Structured fields use field-level patches with live updates. Origin: S, N (all on reactive Convex).
- **COL-03 (P1):** comments on entries and on individual fields, with @mentions and resolve. Origin: H, C, SB.
- **COL-04 (P2):** tasks and assignments with due dates. Origin: S, C.
- **COL-05 (P1):** notifications: in-app (live) and email (Resend, or a signed webhook relay for self-hosted SMTP), with per-kind preferences, batching and a daily digest; plus a Slack app in P3. Origin: N.
- **COL-06 (P2):** activity feed per entry, model and project. Origin: N.

## 6. Localization

- **L10N-01 (P0):** unlimited locales (Hygraph caps at 2–80 and charges $150/month per extra locale). Field-level localization. Origin: H, N.
- **L10N-02 (P0):** an ordered fallback chain per locale. The API takes `locales: [de, en]` arguments and a `zelto-locales` header. Origin: H, C.
- **L10N-03 (P1):** locale-based publishing: publish or schedule chosen locales only. Origin: H, SB.
- **L10N-04 (P1):** copy a value from the default locale to all locales. Side-by-side locale editing. Origin: H.
- **L10N-05 (P1):** AI translation with project glossaries and brand voice, reviewed per field. Origin: H, S, CS.
- **L10N-06 (P2):** translation status dashboard (missing or outdated per locale), and outdated detection when the source locale changes after translation. Origin: SB, N.
- **L10N-07 (P2):** locale-scoped permissions and workflows per locale. Origin: H, SB, DA.
- **L10N-08 (P2):** XLIFF and CSV export/import for translation vendors, plus a translation-memory connector API. Origin: N.
- **L10N-09 (P1):** RTL editing support. Origin: N.
- **L10N-10 (P2):** translatable components: shared blocks with translatable fields (per-field fallback, stable item ids), or blocks per locale, chosen per component field; carried through the Content API, bundles, importers and schema as code. Origin: H, SB, DA, N.

## 7. Publishing: stages, versions, scheduling, releases

- **PUB-01 (P0):** DRAFT and PUBLISHED system stages. Edits always go to DRAFT. Publish and unpublish per locale. Origin: H.
- **PUB-02 (P2):** custom stages (QA, staging and so on), unlimited (Hygraph allows 5), with colors. Roles can be restricted to publish to particular stages. Origin: H, N.
- **PUB-03 (P0):** a version snapshot on every publish, with revision numbers, plus `history` and `version(revision)` in the API. Retention is configurable, unlimited by default (Hygraph: 14–365 days). Origin: H, N.
- **PUB-04 (P2):** scheduled publish and unpublish per entry, with timezone and per locale. Origin: H, SB.
- **PUB-05 (P2):** releases: group entries (publish and unpublish actions) and run them now or on a schedule. They are **atomic up to the transaction budget (about 500 entries)**, against Hygraph's 50 items. Larger releases run in batches with an explicit "non-atomic" flag. Releases have a failure report, can be merged, and can be previewed with a "release perspective". Origin: H, S, SB, N.
- **PUB-06 (P1):** API filters `documentInStages_some/every/none` and `compareWithParent` to find outdated drafts. Origin: H.
- **PUB-07 (P2):** a scheduled view: calendar plus list, filterable as pending, completed or failed. Origin: H, D.
- **PUB-08 (P1):** publish validation runs every rule (required, unique, reference rules) and returns all errors at once. Origin: N.

## 8. Workflows & governance

- **WF-01 (P2):** custom workflows per model with steps. Each step sets which roles or tokens can act, whether entries are editable, a "return to" step, and "publish to" stages; publishing happens atomically when an entry moves into a step. Override roles. Origin: H.
- **WF-02 (P2):** workflow step transitions fire webhooks and automations. Origin: H.
- **WF-03 (P3):** AI agent steps inside workflows (translate, SEO review, compliance check) that produce reviewable suggestions. Origin: H, K.
- **WF-04 (P3):** due dates and SLAs on workflow steps, with reminders. Origin: N.
- **WF-05 (P3):** language-specific workflows. Built early as part of L10N-07: a workflow can move each locale on its own and have locale-only steps. Origin: SB.
- **WF-06 (P2):** Brand Kit: voice, tone, glossary, banned terms and style rules. AI output must follow it, and it is also used to lint human-written content. Origin: CS, N (applied to human content).

## 9. Permissions, auth & security

- **SEC-01 (P0):** system roles: owner, admin, developer, editor, contributor, viewer. Origin: H.
- **SEC-02 (P1):** unlimited custom roles (Hygraph: Enterprise only, 30). Origin: H, N.
- **SEC-03 (P2):** content permissions:
  - Actions: read, readVersions, create, update, delete, publish, unpublish, transition, comment.
  - Scope: model, locale, stage (from/to) and environment.
  - Conditions are `where` filters, **including on localized fields**, which Hygraph can't do.
  - Origin: H, N.
- **SEC-04 (P2):** field-level read and write permissions. Origin: PL, D, W.
- **SEC-05 (P1):** API tokens (PATs): hashed, scoped per environment and role, expiring, read-only tokens, last-used timestamp, IP allowlist. Origin: H, S, DA.
- **SEC-06 (P1):** public (unauthenticated) API permissions per model and stage. Origin: H.
- **SEC-07 (P1):** granular management permissions, e.g. "can see project settings". Origin: H.
- **SEC-08 (P0→P1):** audit log of every schema, content, permission and token action. Unlimited retention, filterable, CSV/JSONL export (Hygraph: Enterprise only, 90 days). Origin: H, ST, N.
- **SEC-09 (P1):** sign-in with Convex Auth: password, magic link, OAuth (GitHub, Google, Apple, Discord), passkeys. A deployment can require a setup code for its first account, and instance owners can hand out one-time password reset links. Origin: N.
- **SEC-10 (P2):** enterprise SSO. OIDC (authorization code + PKCE, id_token checked against the issuer's JWKS) with just-in-time provisioning and optional per-domain enforcement; sessions come from Convex Auth's core. SAML uses a self-hosted SAML-to-OIDC bridge (e.g. Ory Polis / SAML Jackson). SCIM 2.0 user and group provisioning, with groups mapped to project roles; it takes over existing accounts by verified email, or when an instance owner links them. See [SSO.md](./SSO.md). Origin: H, C.
- **SEC-11 (P1):** member invitations by email, with role and project assignment; a link works only while its sender may still give the role. Origin: H.
- **SEC-12 (P1):** rate limiting per token and IP via the Convex Rate Limiter component. Query complexity budget. Origin: H, D.
- **SEC-13 (P2):** row-level security wrappers on every Convex function (convex-helpers RLS) as defense in depth: per-table rules limit every public query and mutation to the projects the caller reaches. See [SECURITY.md](./SECURITY.md). Origin: N.

## 10. Content APIs

- **API-01 (P1):** GraphQL Content API generated per environment from the schema. For each model:
  - Operations: `model(where)`, `models(where, orderBy, first, last, skip, before, after, locales, stage)` and `modelsConnection` (Relay).
  - Fields: `localizations`, `documentInStages`, `history`.
  - Origin: H.
- **API-02 (P1):** filter operators (Hygraph set):
  - Scalars: `_not`, `_in`, `_not_in`, `_lt`, `_lte`, `_gt`, `_gte`, `_contains`, `_not_contains`, `_starts_with`, `_ends_with` and their negations.
  - Lists: `_contains_all`, `_contains_some`, `_contains_none`.
  - References: `_every`, `_some`, `_none`.
  - Unions: `_empty`.
  - Logical: `AND`, `OR`, `NOT`.
  - Origin: H.
- **API-03 (P2):** filter extensions beyond Hygraph:
  - Case-insensitive `_contains_i`.
  - `_search` (full-text) and `_similar` (semantic).
  - Filters on rich-text plain text, list fields and component fields, which Hygraph cannot filter.
  - `_descendants_of` for taxonomies and hierarchies.
  - Origin: N.
- **API-04 (P1):** GraphQL mutations:
  - create, update, upsert, delete, publish and unpublish, with `where` on unique fields.
  - Batch `updateMany`, `deleteMany`, `publishMany` and `unpublishMany`.
  - Nested relation ops: `create`, `connect`, `update`, `upsert`, `disconnect`, `delete`, `set`.
  - Origin: H.
- **API-05 (P1):** REST Content API at `/api/rest/v1/{env}/{model}`:
  - Parameters: `where` (JSON), `select`, `populate` (depth-limited), `locale`, `stage`, cursor pagination.
  - An OpenAPI 3.1 spec is generated per environment.
  - Origin: PL, ST, D, N.
- **API-06 (P1):** live content SDK `@zelto/client`: subscribe to any query over the Convex WebSocket and get instant updates on publish, with no polling or webhooks. Origin: S (Live Content API), N (built on reactive queries).
- **API-07 (P2):** Sync/CDC feed: `GET /rest/v1/changes?since=<cursor>` (and GraphQL `changes`), in commit order, for static builds, search indexers and data warehouses. Origin: C (Sync API).
- **API-08 (P1):** Management API: GraphQL and REST over changesets, plus an SDK, covering schema, locales, stages, roles, webhooks and tokens. Origin: H.
- **API-09 (P1):** TypeScript typegen (`zelto typegen`) from the schema and from GraphQL operations. Origin: S, PR, PL.
- **API-10 (P2):** persisted/trusted queries (hash → query) for smaller GET URLs and lockdown mode. Origin: N.
- **API-11 (P1):** query complexity limits derived from Convex transaction limits, with clear error codes and request-size limits. Origin: H.
- **API-12 (P2):** `llms.txt` and an OpenAPI/GraphQL SDL download endpoint for agents. Origin: C, DA.

## 11. Caching & delivery

- **CDN-01 (P2):** GET-cacheable GraphQL and REST: `Cache-Control` with `s-maxage` and `stale-while-revalidate`, `ETag`, and surrogate keys per project, model and entry. Origin: H, DA.
- **CDN-02 (P2):** optional edge cache Worker (`packages/edge`, Cloudflare). Purges by surrogate key on publish via a background job with retries. Serves stale content when the origin errors (24 hours). Origin: H (high-performance endpoint).
- **CDN-03 (P2):** per-entry invalidation for single-entry queries, so editing one entry doesn't flush the whole cache. Origin: H.
- **CDN-04 (P3):** static export: a full JSON snapshot per environment and stage, for fully static hosting. Origin: N.

## 12. Content federation

- **FED-01 (P2):** remote sources:
  - REST with response types written in SDL, or GraphQL via introspection.
  - Headers and secrets, type prefix, debug mode.
  - Remote fields templated with `{{doc.field}}`.
  - Origin: H.
- **FED-02 (P2):** top-level remote fields and a commerce preset (Shopify, commercetools, Stripe). Origin: H.
- **FED-03 (P2):** caching of remote responses (Zelto's own cache table) with TTL, stale-if-error and per-source rate limits. Origin: N.
- **FED-04 (P3):** remote references with a picker UI, browsing external records inside the editor. Origin: C.
- **FED-05 (P3):** cross-project references and shared content libraries. Origin: S (cross-dataset), SB.

## 13. Assets / DAM

- **AST-01 (P1):** uploads:
  - Drag and drop, paste from clipboard or URL.
  - Storage on Cloudflare R2 via the R2 component, or Convex storage for small installs.
  - Multipart uploads of large files.
  - Origin: H, PL.
- **AST-02 (P1):** metadata: dimensions, mime, size, sha256 (duplicate detection), a low-quality image placeholder (LQIP, used instead of blurhash so frontends need no decoder), dominant colors, EXIF with locations removed on upload by default. Localized alt text and title. Origin: S, DA.
- **AST-03 (P1):** image transforms via a URL API: resize, crop, focal point, format (AVIF/WebP), quality, DPR, blur. Uses an imgproxy or Cloudflare Images adapter, signed, with a source-size cap. Origin: H, S.
- **AST-04 (P2):** folders, tags, saved searches, usage ("where used"), and replacing the file while keeping its URL. Origin: PL, ST, H.
- **AST-05 (P2):** private and draft assets served through expiring signed URLs, kept in a bucket of their own when the main one has a public address. Origin: C (embargoed assets).
- **AST-06 (P2):** AI alt text, auto-tagging and smart crop. Origin: ST, CS.
- **AST-07 (P3):** asset versioning (keep the original and previous files). Origin: PL (4.0).
- **AST-08 (P3):** video streaming adapter (Mux, Cloudflare Stream). Origin: DA.
- **AST-09 (P3):** shared asset library across projects. Origin: SB, S (Media Library).

## 14. Preview & visual editing

- **PRV-01 (P1):** preview URL templates per model (`https://site/{slug}?locale={locale}`), with multiple frontends. Origin: H.
- **PRV-02 (P1):** draft-mode tokens: short-lived, hashed preview tokens issued by the deployment (opaque tokens, not JWTs, so they can be revoked), and shareable preview links that expire. Origin: N.
- **PRV-03 (P1):** side-by-side live preview with device sizes. Draft edits stream into the preview instantly over Convex subscriptions. Origin: H, DA, N.
- **PRV-04 (P2):** click-to-edit visual editing:
  - Stega-encoded content source maps, compatible with Vercel Content Link.
  - An overlay script `@zelto/visual-editing` and a postMessage bridge.
  - Bidirectional navigation: clicking in the preview focuses the field; focusing a field scrolls the preview.
  - Origin: S, DA, H.
- **PRV-05 (P2):** in-preview block operations: add, reorder or remove components on the page. Origin: SB, C (Studio).
- **PRV-06 (P3):** historical preview: preview any version or release before it goes live. Origin: SB.

## 15. AI & agents

All AI features use the user's own provider keys (Anthropic, OpenAI, any OpenAI-compatible server) via the Convex Agent component, with the models and versions each project picks under Settings → AI. Usage is budgeted per project, and every write is reviewable.

- **AI-01 (P1):** Model Copilot (see MOD-11). Its tools are:
  - `getSchema`, `proposeChangeset`, `explainChangeset`;
  - `generateSampleEntries`;
  - `readEntries`, `updateEntry` and `createEntry` (drafts, undoable), and `publishEntry` (publishes only when the person confirms);
  - `inferSchemaFromSample` (JSON, CSV, URL: `inferSchemaFromUrl`, only for an address the person wrote in the chat);
  - `importFromExport` (Contentful, Sanity, Hygraph, Strapi, Payload, WordPress);
  - `readDocs` (Zelto's own documentation, to answer how-to questions).
    Its schema changes are always a draft changeset. It shows in one of five layouts each person picks (docked sidebar, floating panel, inline ask bar, command bar, writing mode with a live preview), and marks the fields it changes in the open editor with Undo and Keep. Each conversation picks its model when it starts, and can later move only to another model of the same provider. Quality tests run its scenarios against real models every night. Origin: ST (AI modeling), N (changeset-native, multi-source import).
- **AI-02 (P1):** AI Assist on fields: generate, rewrite, shorten, expand, fix grammar, SEO title and description, alt text. Per-field instructions. Origin: H, S, C.
- **AI-03 (P2):** content agents: Translator (with glossary), SEO & GEO expert, Summarizer, Tagger, Link checker, Content health (decay, broken links, missing alt text).
  - They run manually, in bulk (up to 500 entries), on a schedule, or as workflow steps.
  - Every run ends in a **field-level diff review** (approve or revert per field), and writes are attributed to the agent and the user who triggered it.
  - Origin: H, SB, K, C.
- **AI-04 (P1):** MCP server (`/mcp`):
  - OAuth consent with access levels (read, edit content, manage schema).
  - Tools for schema, content, changesets, releases and assets.
  - Agents act under the same permission system as people, and every action goes to the audit log.
  - Origin: H, DA, PR, D, ST.
- **AI-05 (P2):** guardrails: Brand Kit enforcement; AI output validated against field validations before saving; agents can't delete or publish without approval; drafts land in a release. Origin: H, PR, CS.
- **AI-06 (P2):** semantic search and RAG over content via the Convex RAG component, exposed as the `_similar` API filter and a "related content" field helper. Origin: SB (Strata), S (Context).
- **AI-07 (P3):** Agent Builder: custom agents defined in natural language with tool allowlists, scheduled or event-triggered. Origin: CS, SB, K.
- **AI-08 (P2):** AI usage budgets and rate limits per project, user and agent; usage dashboard. Origin: H, SB.
- **AI-09 (P3):** Agent Skills package (`zelto skills`) for coding agents (Claude Code, Cursor, Codex) to scaffold frontends against a project. Origin: PR, PL, E.
- **AI-10 (P1):** Studio agent bridge. Every Studio control is a ui-sdk component, so an agent can work with the open screen through `@ui-sdk/solid/agent` (`snapshot`, `act`, `query`). The Copilot can read and fill entry forms and schema dialogs, and browser agents can do the same via WebMCP.
  - Changes arrive with `source: "agent"` and go through ui-sdk permission prompts: a press, an answer to a confirmation, a marked control, and every change on the Settings, Organization and Account pages except typing wait for the person.
  - They can be undone from the change history.
  - The model runs server-side in the Convex Agent component, and the tool calls execute in the browser.
  - Origin: N.

## 16. Search

- **SRCH-01 (P0):** full-text search per model, stage and locale via the Convex search index (prefix/typeahead). Origin: N.
- **SRCH-02 (P1):** global Studio search across models (CmdK). Origin: H.
- **SRCH-03 (P2):** external search adapters (Meilisearch, Typesense, Algolia) fed by the CDC feed, for typo tolerance, facets and CJK, with a full reindex on demand and a `GET /rest/v1/search` proxy that uses a search-only key. See [SEARCH.md](./SEARCH.md). Origin: N.
- **SRCH-04 (P3):** a site-search API for frontends, with facets, highlighting and synonyms. Origin: DA.

## 17. Extensibility

- **EXT-01 (P2):** App Framework. Apps can attach to these locations:
  - field, field list/table renderer;
  - sidebar panel, full page, dashboard widget;
  - entry action, bulk action.
    Apps also have install/config flows and scoped app tokens. Origin: H, C.
- **EXT-02 (P2):** App SDK (`@zelto/app-sdk`). The core is framework-agnostic: apps run in sandboxed iframes and talk to the Studio over postMessage, so the Studio being Solid doesn't constrain app authors. Bindings for React and Solid:
  - form and field state subscriptions;
  - dialogs, toasts, asset picker, entry picker.
    Origin: H.
- **EXT-03 (P2):** webhooks:
  - Filtered by model, stage, action (create, update, delete, publish, unpublish, transition) and source (token, member, public).
  - Payload templates and transformations.
  - HMAC-SHA256 signing with a timestamp.
  - Exponential retries via Workpool, a delivery log with redeliver, static egress documented.
  - Origin: H, C.
  - Webhooks are P1 for the basic version, P2 for templates and transformations.
- **EXT-04 (P3):** Automations: a visual builder of trigger → conditions → actions.
  - Triggers: content event, schedule, manual, inbound webhook.
  - Actions: update entry, publish, HTTP request, email, AI action, workflow transition.
  - Origin: C, D, SB.
- **EXT-05 (P3):** sandboxed server-side functions with capability manifests (`read:content`, `network:hostname`), run in an isolated runtime. Origin: E, S (Functions).
- **EXT-06 (P3):** app marketplace: a registry index in a GitHub repo, installable from the Studio. Origin: H, C, D.
- **EXT-07 (P2):** custom Studio theming and white-labeling (logo, colors). Origin: DA, S.

## 18. Environments, migrations & schema-as-code

- **ENV-01 (P2):** environments: clone schema and content from any environment (a background job copies in batches) and get a per-environment endpoint. Origin: H, C, DA. See [ENVIRONMENTS.md](./ENVIRONMENTS.md).
- **ENV-02 (P2):** promotion via **atomic alias swap**: the `master`/`production` alias points to an environment id, and switching it rolls back instantly. Origin: C, DA, N (better than Hygraph's rename).
- **ENV-03 (P2):** schema diff between environments, output as a changeset. Origin: DA (auto-generated migrations), N.
- **ENV-04 (P1):** schema-as-code: `zelto.config.ts` with `defineModel`/`defineField`. CLI commands:
  - `pull` writes the TS config from the project, giving two-way sync with the UI.
  - `plan` shows the diff as ops.
  - `apply` refuses stale plans and asks for confirmation before destructive ops.
  - The same config can be applied to several projects.
    Origin: H (CLI beta), PL, S.
- **ENV-05 (P2):** code-as-config beyond schema: locales, stages, roles, webhooks, workflows and preview URLs. Hygraph's CLI covers only schema. Origin: N.
- **ENV-06 (P2):** content migration scripts: a TypeScript SDK for transforming content in batches, with dry run. Origin: C, DA.
- **ENV-07 (P2):** GitHub Action for `zelto plan` on PRs and `apply` on merge. Origin: N.
- **ENV-08 (P1):** import/export of a whole project or environment (JSONL + assets), plus importers from Contentful, Sanity, Hygraph, Strapi, Payload and WordPress (WXR). Origin: ST, E, N.

## 19. Personalization & experimentation

- **PERS-01 (P2):** variants and segments: variant-enabled fields, up to 30 variants per entry (configurable), segments as a system model, `variants(segments:)` in the API. Variants are published separately. Origin: H.
- **PERS-02 (P3):** A/B experiments: traffic split, assignment returned by the API, event ingestion endpoint, results with significance. Origin: SB, C, B.
- **PERS-03 (P3):** rule-based delivery (geo, date, device) via API arguments. Origin: K.

## 20. Operations, self-hosting & observability

- **OPS-01 (P1):** Docker Compose self-host: the Convex open-source backend (SQLite or Postgres) plus the Studio. Also one-command deploy to Convex Cloud with Vercel, Netlify or Cloudflare for the Studio. Origin: PL, D, N.
- **OPS-02 (P1):** backups and restore via Convex snapshot export/import, scheduled backups documented. Origin: H.
- **OPS-03 (P2):** usage dashboard: API calls by token, model and day; storage and bandwidth. Origin: H, C.
- **OPS-04 (P2):** structured JSON logs (Convex log streams on Convex Pro; `npx convex logs` or container output self-hosted), OpenTelemetry traces and metrics over OTLP/HTTP, and a health page plus `/health` endpoint. Origin: C.
- **OPS-05 (P2):** data warehouse export: JSON Lines snapshots and incremental change files to S3, R2 or MinIO. Convex's own streaming export (Fivetran; S3/Iceberg on Convex Pro) also works; its Airbyte connector only imports. Origin: N.

## 21. Projects & organization

- **ORG-01 (P0):** one install hosts many projects. Instance roles: owner, admin, member. Origin: H.
- **ORG-02 (P1):** project settings: name, logo, members, roles, tokens, locales, stages. Origin: H.
- **ORG-03 (P2):** clone project, project templates, schema import across projects. Origin: H.
- **ORG-04 (P3):** multi-tenant cloud mode: a control-plane deployment plus dedicated per-tenant deployments provisioned through the Convex Management API. Origin: W, N.

## 22. Developer experience

- **DX-01 (P1):** framework starters: TanStack Start (first), Next.js, Astro, SvelteKit, Nuxt. Origin: H, PR.
- **DX-02 (P1):** `@zelto/client` SDK: typed GraphQL client, live subscriptions, rich-text renderers (React, Solid, HTML, Markdown). Origin: H, S.
- **DX-03 (P1):** API playground in the Studio (GraphiQL-style, built on the Studio's own editor), with a token picker and saved queries. Origin: H.
- **DX-04 (P2):** webhook signature verify helper and local webhook tunnel (`zelto listen`). Origin: H, N.
- **DX-05 (P1):** documentation site, `llms.txt`, examples. Origin: C.

## 23. Limits: Zelto vs Hygraph

| Limit                                                         | Hygraph (Hobby / Growth / Enterprise) | Zelto                                                                     |
| ------------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------- |
| Locales                                                       | 2 / 3 / 80, $150/month each extra     | Unlimited                                                                 |
| Models / components                                           | 20 / 40 / 500; 10 / 20 / 150          | Unlimited                                                                 |
| Fields per model                                              | —                                     | 500, of which 64 filterable                                               |
| Content stages                                                | 2 / 2 / 5                             | Unlimited                                                                 |
| Environments                                                  | 1 / 2 / 10                            | Unlimited                                                                 |
| Version retention                                             | 0 / 14 / 365 days                     | Unlimited (configurable)                                                  |
| Webhooks / API tokens                                         | 5–100 / 3–30                          | Unlimited                                                                 |
| Custom roles, SSO, audit log, scheduling, workflows, variants | Enterprise only                       | Included                                                                  |
| Release size                                                  | 50 items                              | Atomic up to about 500 entries; larger in batches                         |
| Page size                                                     | default 10, max 100                   | default 25, max 100 (P0); max 1,000 subject to the complexity budget (P2) |
| Per-locale entry size                                         | —                                     | about 900 KB per entry per locale (Convex 1 MiB document limit)           |
