# @zelto/app-sdk

## 0.3.0

### Minor Changes

- 315b542: An app gets the open entry's data only with the `content:read` scope: without it, `sdk.entry.data()` is `undefined` and there are no `entry.data` events, while a field app still gets its field's value. The `assets:read` scope covers the asset picker only: an app that reads assets through the API asks for `content:read`.

### Patch Changes

- 315b542: `sdk.api.fetch` sends requests to the API's origin only: a path that leads anywhere else fails with `INVALID_REQUEST`.

## 0.2.0

### Minor Changes

- 56691a3: Tessera is now Zelto (zelto.dev). Everything that carried the name changed with it:
  - Packages: `@tessera-cms/*` → `@zelto/*`. The CLI is `zelto` and reads `zelto.config.ts`.
  - Environment variables: `TESSERA_*` → `ZELTO_*`, on the deployment and in frontends (`VITE_ZELTO_URL`, `PUBLIC_ZELTO_TOKEN`, …). Copy each value to its new name before deploying.
  - HTTP: `X-Zelto-Project`, `X-Zelto-Environment`, `X-Zelto-Stega`, `X-Zelto-Source-Map`, `Zelto-Locales`; webhooks are signed with `Zelto-Signature`; the edge Worker's purge path is `/__zelto/purge`.
  - Visual editing: `data-zelto-*` attributes, `window.ZeltoVisualEditing`; apps: `window.ZeltoApp`.
  - SCIM groups that grant a project role are named `zelto:<projectSlug>:<roleKey>`.
  - New secrets start with `zlt_` (API, preview and OAuth access tokens), `zltr_` (refresh tokens) and `zscim_` (SCIM tokens). Tokens issued with the old `tsr_`, `tsrr_` and `tscim_` prefixes keep working until revoked.

### Patch Changes

- 4294930: Feedback from the first scripted use of the Management SDK:
  - `@zelto/management`: a `content` namespace (`get`, `list`, `create`, `update`, `upsert`, `publish`, `unpublish`, `delete`) over the REST Content API; `schema.plan(config)` and `schema.applyConfig(config, options)`, which take `defineModel`-style models, fill ids and defaults, and never delete what the config leaves out; exports `SchemaOp`, `SchemaSnapshot`, the model and field types, the `define*` helpers and `newId`.
  - `@zelto/client`: `createHttpClient` sends mutations as `POST`.
  - `@zelto/cli`: `typegen.stage: "PUBLISHED"` (`--stage PUBLISHED`) emits required fields as non-null for sites that read published content.
  - REST publish answers `unchanged: true` when the stage already held the draft's content, and makes no new revision then.
  - The packages accept any Node.js from 22.12 on.

## 0.1.0

### Minor Changes

- 21b2cbb: First public release (0.1.0): the Content API client, the Management API client, the `zelto` CLI, the Studio App SDK, visual editing, and the shared schema model they use.
