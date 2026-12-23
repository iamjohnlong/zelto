# Management API

The Management API changes a project's structure rather than its content: the schema and its changesets, locales, stages, custom roles, webhooks, workflows, preview URLs, API tokens, environments and aliases, and releases. It comes as REST (`/management/v1/*`) and GraphQL (`/management/graphql`), and both run the same functions, so they check the same permissions and answer the same error codes. The CLI (`zelto pull/plan/apply`, `zelto env`, …) and the [`@zelto/management`](../packages/management/README.md) SDK use it. The SDK also writes content, through the [REST Content API](./CONTENT-API.md#rest-api).

## Tokens and permissions

Every call sends an API token, created under **Settings → API tokens**, as `Authorization: Bearer zlt_…`. A token acts on its own environment (or the one its alias points at) and may do what its permissions allow:

| To                                                                  | The token needs                     |
| ------------------------------------------------------------------- | ----------------------------------- |
| Read the schema, the token itself                                   | any valid token                     |
| List changesets                                                     | `schema:write` or `content:read`    |
| Apply the schema, propose / apply / discard changesets              | `schema:write`                      |
| Read settings, list tokens                                          | `settings:read` or `settings:write` |
| Change locales, stages, webhooks, workflows, preview URLs           | `settings:write`                    |
| Change custom roles                                                 | `members:manage`                    |
| Create, revoke and restrict tokens                                  | `settings:write`                    |
| List environments and aliases, diff schemas, see a clone's progress | `content:read`                      |
| Clone environments, promote and roll back aliases                   | `settings:write` (see below)        |
| List releases and schedules / run a release                         | `content:read` / `content:publish`  |
| Read and write content: migrations, translation files, import       | the permissions their pages list    |

**Stages.** A permission covers only the stages the token reads. Whatever shows or changes drafts needs a token that reads `DRAFT`, else it answers `FORBIDDEN` ("This token can't read the DRAFT stage"), as the Content API does. That's migrations (`migrations/entries`, `write` and `create`), translation files, entry imports, listing releases and schedules, and everything that publishes. An export holds only the stages the token reads, and releases and schedules leave out items in other stages. The schema and settings are the same for every stage: changing them takes only their permission.

**Environment scope.** A token with `settings:write` clones, promotes and rolls back only within its own environment: the clone's source, the environment an alias is pointed at, and the environment the alias pointed at before must all be the token's environment. To clone any environment and repoint any alias (e.g. promote `staging` into `production` from CI), give the token `environments:manage` as well. Otherwise the call answers `FORBIDDEN` with "This token can act only on its own environment: give it environments:manage", which the CLI prints as is.

**What hands out content.** Webhooks that include entry data, `zelto listen` and preview URLs with `{token}` or a field also need a token with `content:read` that reads every stage of its environment, `DRAFT` included. When one plan adds a stage and such a webhook, the token doesn't read the new stage yet, so apply the stage first and use a token that reads it. A token that follows a role with [content rules or limited fields](./PERMISSIONS.md#what-a-limited-role-cant-set-up) can't set these up, clone environments, apply schema changes or change custom validators; it can still propose changesets. A token with only `settings:read` gets webhooks with their URL's origin instead of the full URL; `zelto pull` then leaves webhooks out, and `zelto plan` compares the origin.

Members, the audit log and the project itself are managed in the Studio, by a signed-in member. Every change made with a token is recorded in the audit log as `token:<id>`.

Both APIs answer cross-origin requests, so a browser can call them with a token: [apps](./APPS.md) do, and so does the Studio's [API playground](./CONTENT-API.md#playground), which has a tab for each and can create a short-lived token to try them with.

**Tokens managing tokens.** A token with `settings:write` can create tokens, but never one stronger than itself: the new token gets only permissions and stages the caller has, publishes only where the caller may, follows the caller's alias, expires no later than the caller (and inherits its expiry by default), and stays within the caller's [IP allowlist](#ip-allowlists) (inheriting it by default). A token also can't be given a custom role broader than the caller's own content rules. A token with `content:publish` must read `DRAFT` and be able to publish to at least one of its stages, else creating it fails with `VALIDATION_FAILED`. Each token is listed with `publishStages`, the stages it may publish to now, and `createdBy` (`{ kind, id, name }`: a member or another token). It can list, revoke and restrict only tokens of its own environment that have no permission it lacks; it can revoke itself.

## IP allowlists

A token can be limited to IPv4 and IPv6 addresses and CIDR ranges (`203.0.113.0/24`, `198.51.100.7`, `2001:db8::/32`): set them when creating it, or from its **⋯ → Restrict IP addresses…** in **Settings → API tokens**, or with `setTokenIpAllowlist` / `POST /management/v1/tokens/ip-allowlist`. An empty list allows any address. Entries are stored normalized (`10.1.2.3/8` becomes `10.0.0.0/8`); a list holds up to 100.

Every HTTP entry point that takes a token checks the list before anything else runs: the GraphQL and REST Content APIs (and their schema and `llms.txt` downloads, persisted queries and the change feed), MCP, and the whole Management API. A request from elsewhere is refused with HTTP 403 and code `IP_NOT_ALLOWED`. IPv4 clients that the server sees as IPv4-mapped IPv6 (`::ffff:203.0.113.9`) match IPv4 ranges.

- Live queries (`@zelto/client` `subscribe`, `request` and `changes`) run as Convex queries over a WebSocket, which can't see the client's address, so a restricted token can't use them: it gets `IP_NOT_ALLOWED`. Use the HTTP API, or a token without a list, for live reads.
- The edge Worker never stores responses to restricted tokens, so a cached copy can't answer another address.
- A `zelto listen` session is checked when it starts.

### Which address counts

The deployment takes the client's address from, in order:

| Setting (deployment environment variable) | The address                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ZELTO_PROXY_SECRET`                      | `X-Zelto-Client-IP`, but only from a request that also carries `X-Zelto-Proxy-Secret` with this secret. The [edge Worker](./CACHING.md#the-edge-worker) sends both when its `PROXY_SECRET` is the same value. Other requests fall through to the rows below.                                                    |
| `ZELTO_CLIENT_IP_HEADER`                  | That header's value (`CF-Connecting-IP`, `X-Real-IP`, …). Set it only when **every** request reaches the deployment through a proxy that overwrites the header: anyone who can reach the deployment directly can send their own.                                                                                |
| `ZELTO_TRUSTED_PROXY_HOPS` = n            | The n-th entry of `X-Forwarded-For` counted from the right: the address the outermost of your n proxies saw. Entries further left are whatever the client sent.                                                                                                                                                 |
| (none of the above)                       | The address Convex reports for the request. On Convex Cloud that's the client. On a self-hosted backend it's the first `X-Forwarded-For` entry, which a client can forge, or the socket peer when the header is absent: behind a reverse proxy, set `ZELTO_TRUSTED_PROXY_HOPS` (nginx, Caddy, Traefik) instead. |

The same address keys the rate limit of requests without a token ([CONTENT-API.md](./CONTENT-API.md#limits)).

## Limits and usage

Each token has its own Management API rate limit, separate from its Content API one: `ZELTO_RATE_LIMIT_MANAGEMENT` requests per minute (default `600`; `0` turns it off), a token bucket like the [Content API's](./CONTENT-API.md#limits). Past it, calls answer HTTP 429 `RATE_LIMITED` with `Retry-After`. Every admitted call refreshes the token's **Last used** (at most once a minute) and counts as **Management API** on the [usage dashboard](./USAGE.md). GraphQL requests are limited to `ZELTO_MAX_REQUEST_BYTES` like the Content API's.

The SDK (and so the CLI) waits and retries a 429 by itself; see its [README](../packages/management/README.md#rate-limits).

## GraphQL

`POST {CONVEX_SITE_URL}/management/graphql` with `{ query, variables?, operationName? }` (`GET` works for queries). The schema is the same for every project; download it without a token from `/management/graphql/schema.graphql`, or introspect it with a token.

```graphql
query {
  viewer {
    project
    environment
    token {
      name
      permissions
      ipAllowlist
    }
  }
  schema {
    schemaVersion
    models {
      apiId
      kind
      fields {
        apiId
        type
        required
      }
    }
  }
  settings {
    hashes {
      stages
    }
    locales {
      defaultLocale
    }
    stages {
      apiId
      displayName
    }
  }
  tokens {
    id
    name
    prefix
    lastUsedAt
    ipAllowlist
  }
  environments {
    apiId
    isPrimary
    aliases
  }
  changesets(status: draft) {
    id
    title
    destructive
    ops
  }
}
```

```graphql
mutation Setup(: [JSON!]!) {
  proposeChangeset(ops: $ops, title: "Add rating") { id destructive }
  createToken(
    input: {
      name: "Website"
      permissions: ["content:read"]
      stages: ["PUBLISHED"]
      ipAllowlist: ["203.0.113.0/24"]
    }
  ) {
    token              # the secret, shown only here
    apiToken { id prefix expiresAt }
  }
  applySettings(
    changes: [
      { createStage: { apiId: "QA", displayName: "QA", color: "#f59e0b" } }
    ]
  ) {
    applied
    hashes { stages }
  }
}
```

| Field                                                                            | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `viewer`, `schema`, `changesets(status)`                                         | The token, the schema at its version (`snapshot` as JSON, plus typed `models` and `enumerations`), the latest 50 changesets                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `settings`, `tokens`                                                             | Each settings section with its hash; the environment's API tokens (never their secrets)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `environments`, `aliases`, `environmentClone(id)`, `schemaDiff(from, to)`        | As `zelto env` shows them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `releases`, `schedules`                                                          | As in [PUBLISHING.md](./PUBLISHING.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `applySchema(baseSchemaVersion, ops, title, confirmDestructive)`                 | Proposes and applies in one step, refused with `STALE_CHANGESET` when the schema moved past `baseSchemaVersion` and with `CONFIRMATION_REQUIRED` when it deletes or moves content without `confirmDestructive`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `proposeChangeset`, `applyChangeset(id, confirmDestructive)`, `discardChangeset` | A draft to review in the Studio's **Schema → Proposed changes**, then applied or discarded                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `applySettings(changes, base, confirm)`                                          | Settings changes in order, all or nothing. Each change sets exactly one of `setLocales`, `createStage`, `updateStage`, `reorderStages`, `removeStage`, `createRole`, `updateRole`, `removeRole`, `createWebhook`, `updateWebhook`, `removeWebhook`, `createWorkflow`, `updateWorkflow`, `removeWorkflow`, `createPreviewUrl`, `updatePreviewUrl`, `removePreviewUrl`. `base` holds the hashes from `settings` the changes were made against; a section changed since is refused with `STALE_CHANGESET`. Without it, the sections' current hashes are used. Removing locales or stages that are in use needs `confirm`; a stage that holds entries also takes `content:publish` in it and a role that isn't limited to some content |
| `createToken`, `revokeToken(id)`, `setTokenIpAllowlist(id, ipAllowlist)`         | See [Tokens managing tokens](#tokens-and-permissions)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `cloneEnvironment`, `promoteAlias`, `rollbackAlias`, `proposeSchemaDiff`         | As in [ENVIRONMENTS.md](./ENVIRONMENTS.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `runRelease(id)`                                                                 | Runs a release now                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

A refused field is a GraphQL error whose `extensions.code` (and `extensions.details`) is the REST error's; other fields of the same request still answer. Mutations run in order, each in its own transaction. A request runs at most 20 root fields, counted through fragments and by alias, and each counts as a call against the [rate limit](#limits-and-usage) and on the usage dashboard. A request without a valid token answers 401 before anything runs.

## REST

Bodies and answers are JSON; errors are `{ "error": { "code", "message", "details"? } }` with the status their code implies (401, 403, 404, 409 for `CONFLICT`/`STALE_CHANGESET`/`CONFIRMATION_REQUIRED`, 422 for `VALIDATION_FAILED`/`INVALID_SCHEMA`).

| Endpoint                                                                                             | Body / query                                                                             |
| ---------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `GET /management/v1/viewer`                                                                          |                                                                                          |
| `GET /management/v1/tokens`                                                                          |                                                                                          |
| `POST /management/v1/tokens`                                                                         | `{ name, permissions, stages, expiresAt?, role?, ipAllowlist? }` → `{ token, apiToken }` |
| `POST /management/v1/tokens/revoke`                                                                  | `{ id }`                                                                                 |
| `POST /management/v1/tokens/ip-allowlist`                                                            | `{ id, ipAllowlist }` → the token                                                        |
| `GET /management/v1/changesets`                                                                      | `?status=draft\|applied\|discarded`                                                      |
| `POST /management/v1/changesets`                                                                     | `{ ops, title? }` → the draft                                                            |
| `POST /management/v1/changesets/apply`                                                               | `{ id, confirmDestructive? }`                                                            |
| `POST /management/v1/changesets/discard`                                                             | `{ id }`                                                                                 |
| `GET /management/v1/schema`, `POST …/schema/apply`, `GET …/schema/lint`, `POST …/schema/import`      | [SCHEMA-AS-CODE.md](./SCHEMA-AS-CODE.md)                                                 |
| `GET /management/v1/settings`, `POST …/settings/apply`, `…/migrations/*`                             | [SCHEMA-AS-CODE.md](./SCHEMA-AS-CODE.md), [MIGRATIONS.md](./MIGRATIONS.md)               |
| `…/environments`, `…/environments/clone`, `…/aliases/promote`, `…/aliases/rollback`, `…/schema/diff` | [ENVIRONMENTS.md](./ENVIRONMENTS.md)                                                     |
| `GET …/releases`, `GET …/schedules`, `POST …/releases/run`                                           | [PUBLISHING.md](./PUBLISHING.md)                                                         |
| `…/persisted-queries`                                                                                | [CONTENT-API.md](./CONTENT-API.md#persisted-queries)                                     |
| `…/export*`, `…/import*`                                                                             | [IMPORT-EXPORT.md](./IMPORT-EXPORT.md)                                                   |
| `POST …/webhooks/listen`                                                                             | [WEBHOOKS.md](./WEBHOOKS.md)                                                             |

## SDK

[`@zelto/management`](../packages/management/README.md) wraps both APIs with types, for scripts and CI:

```ts
import { ManagementClient } from "@zelto/management";

const zelto = new ManagementClient({
  url: process.env.ZELTO_URL!,
  token: process.env.ZELTO_TOKEN!,
});
const { schemaVersion, snapshot } = await zelto.schema.get();
const { token, apiToken } = await zelto.tokens.create({
  name: "Preview deploy",
  permissions: ["content:read"],
  stages: ["DRAFT", "PUBLISHED"],
  ipAllowlist: ["203.0.113.0/24"],
});
await zelto.tokens.revoke(apiToken.id);
```

`schema.plan(config)` and `schema.applyConfig(config, { title?, confirmDestructive? })` take the models, enumerations and taxonomies of a [`zelto.config.ts`](./SCHEMA-AS-CODE.md) (named by apiId, defaults filled in) and diff them against the live schema the way `zelto plan` does. Unlike `zelto apply`, they never delete what the config leaves out: a script declares only what it adds or changes. `applyConfig` sends nothing when there is nothing to change.
