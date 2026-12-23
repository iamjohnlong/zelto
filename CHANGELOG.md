# @zelto/management

## 0.3.0

### Minor Changes

- 315b542: API tokens have `publishStages`, the stages they may publish to now, and `createdBy`, who or which token made them. Without `content:read`, writing content answers only the entry's id.
- 315b542: `listReleases` and `listSchedules` leave out entries the token's role can't read; a release's new `hidden` says how many of its items those are. When the releases hold more items than one request can read, the ones still to run are filled first and a release with items missing has `truncated: true`.
- A token publishes and unpublishes only when it reads `DRAFT`, which holds what it publishes. `createToken` answers `VALIDATION_FAILED` for a token with `content:publish` that doesn't read `DRAFT` or couldn't publish to any of its stages, and older tokens without `DRAFT` stop publishing until you replace them. Listing releases and schedules, `zelto import`, `zelto migrate` and `zelto translations` need a token that reads `DRAFT`, too.
- 315b542: `zelto listen`, and `zelto apply` for webhooks that send entry data and preview URLs that take a token or a field, need a token with `content:read` in every stage as well as `settings:write`; a token that follows a role limited to some content can't use them, apply schema changes, change custom validators, or change which locales fall back to which. Removing a stage that holds entries takes `content:publish` in that stage and a token without such limits. Tokens without `settings:write` see only the origin of webhook URLs, so `zelto pull` leaves webhooks out for them.

## 0.2.0

### Minor Changes

- 4294930: Feedback from the first scripted use of the Management SDK:
  - `@zelto/management`: a `content` namespace (`get`, `list`, `create`, `update`, `upsert`, `publish`, `unpublish`, `delete`) over the REST Content API; `schema.plan(config)` and `schema.applyConfig(config, options)`, which take `defineModel`-style models, fill ids and defaults, and never delete what the config leaves out; exports `SchemaOp`, `SchemaSnapshot`, the model and field types, the `define*` helpers and `newId`.
  - `@zelto/client`: `createHttpClient` sends mutations as `POST`.
  - `@zelto/cli`: `typegen.stage: "PUBLISHED"` (`--stage PUBLISHED`) emits required fields as non-null for sites that read published content.
  - REST publish answers `unchanged: true` when the stage already held the draft's content, and makes no new revision then.
  - The packages accept any Node.js from 22.12 on.
- 56691a3: Tessera is now Zelto (zelto.dev). Everything that carried the name changed with it:
  - Packages: `@tessera-cms/*` → `@zelto/*`. The CLI is `zelto` and reads `zelto.config.ts`.
  - Environment variables: `TESSERA_*` → `ZELTO_*`, on the deployment and in frontends (`VITE_ZELTO_URL`, `PUBLIC_ZELTO_TOKEN`, …). Copy each value to its new name before deploying.
  - HTTP: `X-Zelto-Project`, `X-Zelto-Environment`, `X-Zelto-Stega`, `X-Zelto-Source-Map`, `Zelto-Locales`; webhooks are signed with `Zelto-Signature`; the edge Worker's purge path is `/__zelto/purge`.
  - Visual editing: `data-zelto-*` attributes, `window.ZeltoVisualEditing`; apps: `window.ZeltoApp`.
  - SCIM groups that grant a project role are named `zelto:<projectSlug>:<roleKey>`.
  - New secrets start with `zlt_` (API, preview and OAuth access tokens), `zltr_` (refresh tokens) and `zscim_` (SCIM tokens). Tokens issued with the old `tsr_`, `tsrr_` and `tscim_` prefixes keep working until revoked.

## 0.1.0

### Minor Changes

- 21b2cbb: First public release (0.1.0): the Content API client, the Management API client, the `zelto` CLI, the Studio App SDK, visual editing, and the shared schema model they use.

### Patch Changes

- Updated dependencies [21b2cbb]
  - @zelto/core@0.1.0
