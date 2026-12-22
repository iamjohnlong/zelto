# @zelto/management

A typed client for [Zelto](https://github.com/iamjohnlong/zelto)'s Management API: the schema and its changesets, settings (locales, stages, custom roles, webhooks, workflows, preview URLs), API tokens and their IP allowlists, environments and aliases, and releases. It also writes content entries, over the [REST Content API](https://github.com/iamjohnlong/zelto/blob/main/docs/CONTENT-API.md#rest-api), in its `content` namespace; [`@zelto/client`](../client/README.md) reads content. It has no runtime dependencies and only needs `fetch`, so it runs in Node 22+, Deno, Bun, browsers and workers, from scripts and CI. The `zelto` CLI is built on it.

## Install

Install from Zelto's GitHub repository at a version tag, with `convex` beside it:

```sh
pnpm add git+ssh://git@github.com/iamjohnlong/zelto.git#management-v0.1.0 convex
bun add git+ssh://git@github.com/iamjohnlong/zelto.git#management-v0.1.0 convex
npm i git+ssh://git@github.com/iamjohnlong/zelto.git#management-v0.1.0 convex
```

If the repository is public, `pnpm add github:iamjohnlong/zelto#management-v0.1.0` (or `npm i -D github:iamjohnlong/zelto#management-v0.1.0`) works too. Access to the private repository, upgrading and CI are in [Installing the packages](https://github.com/iamjohnlong/zelto/blob/main/docs/INSTALLING.md).

`convex` is a peer dependency (`^1.51.1`), so the package shares your app's copy.

## The first token

The client starts from an API token, and the first one comes from the Studio: open **Settings → API tokens**, choose **Create token**, and fill in the form:

- **Expires**: **Never**, **In 30 days**, **In 90 days** or **In a year**. A token for a one-off script should expire.
- **Can read**: **Published content**, or **Published and draft content (preview)** to read drafts too.
- **Can write**: for content, **Create entries**, **Change drafts**, **Delete entries** and **Publish**; **Change the schema (for the CLI)** for `schema.apply` and `schema.applyConfig`; **Change settings (for the CLI)** for `settings.apply` and for `tokens.create`, to mint narrower tokens from this one.

Every token can also read content (`content:read`). Copy the token when it's shown: it isn't shown again. Each call's permission is listed in the [Management API docs](https://github.com/iamjohnlong/zelto/blob/main/docs/MANAGEMENT-API.md#tokens-and-permissions).

## Usage

Point the client at your deployment's HTTP actions URL (`https://<deployment>.convex.site`, or `http://127.0.0.1:3211` for a local Zelto started with `pnpm dev`):

```ts
import { ApiError, ManagementClient } from "@zelto/management";

const zelto = new ManagementClient({
  url: process.env.ZELTO_URL!,
  token: process.env.ZELTO_TOKEN!,
});

// The schema, at its version.
const { schemaVersion, snapshot } = await zelto.schema.get();
console.log(snapshot.models.map((model) => model.apiId));

// A narrower token for one step, usable only from the CI runner's network. It expires in 15
// minutes in case the script dies before `finally`.
const { token, apiToken } = await zelto.tokens.create({
  name: "Preview #42",
  permissions: ["content:read"],
  stages: ["DRAFT", "PUBLISHED"],
  expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
  ipAllowlist: ["203.0.113.0/24", "2001:db8::/32"],
});
try {
  // … use `token` …
} finally {
  await zelto.tokens.revoke(apiToken.id);
}

// Schema changes go through changesets.
try {
  await zelto.schema.apply({
    baseSchemaVersion: schemaVersion,
    ops,
    title: "Add rating",
    confirmDestructive: false,
  });
} catch (error) {
  if (error instanceof ApiError && error.code === "STALE_CHANGESET") {
    // Someone changed the schema since `get`: read it again and re-plan.
  }
  throw error;
}
```

| Namespace                    | Methods                                                                                           |
| ---------------------------- | ------------------------------------------------------------------------------------------------- |
| `viewer()`                   | The token, its project and environment                                                            |
| `schema`                     | `get`, `plan`, `applyConfig`, `apply`, `diff`, `proposeDiff`, `contentSdl`, `managementSdl`       |
| `changesets`                 | `list`, `propose`, `apply`, `discard`                                                             |
| `settings`                   | `get` (with a hash per section), `apply` (changes against those hashes)                           |
| `tokens`                     | `list`, `create`, `revoke`, `setIpAllowlist`                                                      |
| `environments`               | `list`, `clone`, `cloneStatus`, `promote`, `rollback`                                             |
| `releases`                   | `list`, `schedules`, `run`                                                                        |
| `content`                    | `get`, `list`, `create`, `update`, `upsert`, `publish`, `unpublish`, `delete` ([below](#content)) |
| `graphql(query, variables?)` | Any operation on the GraphQL Management API; returns `data`                                       |

Every method is also exported as a function taking the remote first (`fetchSchema(remote)`, `planSchemaConfig(remote, config)`, `createToken(remote, token)`, `call(remote, path, init)` for any other management path). Pass `fetch` in the remote to use your own (a proxy, a test double).

## Schema as code

`schema.plan` and `schema.applyConfig` take models as `zelto.config.ts` declares them ([schema as code](https://github.com/iamjohnlong/zelto/blob/main/docs/SCHEMA-AS-CODE.md)): named by apiId, with flags off, visibility `readWrite`, display names and plural apiIds filled in. They read the live schema, match the config to it by id, else apiId, and diff the two the way `zelto plan` does:

```ts
import { defineModel, ManagementClient } from "@zelto/management";

const models = [
  defineModel({
    apiId: "Resume",
    kind: "singleton",
    fields: [
      { apiId: "name", type: "string", required: true },
      {
        apiId: "roles",
        type: "component",
        list: true,
        components: ["ResumeRole"],
      },
    ],
  }),
  defineModel({
    apiId: "ResumeRole",
    kind: "component",
    fields: [
      { apiId: "company", type: "string", required: true },
      { apiId: "startDate", type: "date" },
    ],
  }),
];

const { ops, destructive } = await zelto.schema.plan({ models });
const { changesetId, schemaVersion } = await zelto.schema.applyConfig(
  { models },
  { title: "Résumé", confirmDestructive: false },
);
// Run again: no ops, nothing sent, and `changesetId` is null.
```

The config needn't be the whole schema. Unlike `zelto apply`, these never delete: models, fields, groups, enumerations, enumeration values and taxonomies the config leaves out are kept, and declared fields may name live models and enumerations by apiId. A model the config does declare is described in full, as in `zelto.config.ts`: a display name or flag it leaves out takes the default. To delete, send the ops yourself with `schema.apply`.

`config` is `{ models, enumerations?, taxonomies? }`. A field's `migrationValue` fills existing entries when the plan makes the field required. A name that doesn't resolve throws a `ConfigError`, and a change the server would refuse throws a `SchemaError`, both before anything is sent. `applyConfig` sends the plan with the schema version it read, so a schema changed in between answers `STALE_CHANGESET`; plans that delete or move content (a changed field type or model kind, toggling `localized`, a list field made single) need `confirmDestructive`.

The package exports the helpers and the schema's types: `defineModel`, `defineField`, `defineGroup`, `defineEnumeration`, `defineTaxonomy` with their input types (`ModelInput`, `FieldInput`, …, `SchemaConfig`); the snapshot's shapes (`SchemaSnapshot`, `ModelDef`, `FieldDef`, `FieldConfig`, `FieldGroupDef`, `EnumerationDef`, `TaxonomyDef`, …) and `SchemaOp` for `schema.apply`; and `newId(prefix)` (`IdPrefix`: `"mdl"`, `"fld"`, `"enm"`, `"val"`, …), which makes ids like `mdl_k3v9x2m0q7ab` for hand-built ops.

## Content

`content` reads and writes entries over the [REST Content API](https://github.com/iamjohnlong/zelto/blob/main/docs/CONTENT-API.md#rest-api), with the same `ApiError`s as the rest of the client. A collection is its REST path segment (`posts`); a singleton is named by its own segment (`resume`) and takes no id. Write bodies are the fields themselves. Pass a generated type to type `fields`: `content.get<ResumeFields>("resume")`.

| Method                                            | Does                                                                      | Needs                               |
| ------------------------------------------------- | ------------------------------------------------------------------------- | ----------------------------------- |
| `get(collection, id?, options?)`                  | One entry, or the singleton; `null` when there's none                     | `content:read`                      |
| `list(collection, options?)`                      | A page: `where`, `orderBy`, `first`, `last`, `skip`, `after`, `before`, … | `content:read`                      |
| `create(collection, fields, { locale? })`         | Creates a draft                                                           | `content:create`                    |
| `update(collection, id, fields, { locale? })`     | Changes the draft; fields left out keep their values                      | `content:update`                    |
| `upsert(collection, fields, { locale? })`         | Creates or changes a singleton's draft; fields left out keep their values | `content:create` / `content:update` |
| `publish(collection, id?, { to?, locales? })`     | Publishes the draft; `unchanged: true` when the stage already held it     | `content:publish`                   |
| `unpublish(collection, id?, { from?, locales? })` | Takes the entry out of a stage                                            | `content:publish`                   |
| `delete(collection, id?)`                         | Moves the entry to the trash                                              | `content:delete`                    |

Writes answer the entry read back from its draft, so a token that writes content also reads `DRAFT`. Publishing content the stage already holds makes no new revision or webhook, so a sync can publish on every run.

A component field that's sent replaces the stored items, and items sent without an `id` get new ones, losing their identity and any translations attached to them. A sync keeps the ids it read:

```ts
const draft = await zelto.content.get<ResumeFields>("resume", {
  stage: "DRAFT",
});
const stored = draft?.fields.roles ?? [];
await zelto.content.upsert("resume", {
  ...resume,
  // The item in the same place keeps its id.
  roles: resume.roles.map((role, index) => ({
    ...role,
    id: stored[index]?.id,
  })),
});
const { unchanged } = await zelto.content.publish("resume");
```

Every method is also a function taking the remote first: `getEntry`, `listEntries`, `createEntry`, `updateEntry`, `upsertSingleton`, `publishEntry`, `unpublishEntry`, `deleteEntry`.

## Rate limits

A call refused with 429 (the token's Management or Content API rate limit) is retried after the wait its `Retry-After` asks for (seconds or an HTTP date; 1, 2, 4… s without one), up to 3 times and for waits up to 60 s; a longer wait is thrown at once. Every method is retried, POSTs included: Zelto's rate limiters run before the route does anything, so a refused call changed nothing. Tune it with `retry: { retries, maxWaitMs }` in the remote, or turn it off with `retry: false`.

## Errors

A refused call throws an `ApiError` with the HTTP `status`, the API's `code` (`UNAUTHENTICATED`, `FORBIDDEN`, `IP_NOT_ALLOWED`, `NOT_FOUND`, `CONFLICT`, `STALE_CHANGESET`, `CONFIRMATION_REQUIRED`, `VALIDATION_FAILED`, `INVALID_SCHEMA`, …), its `message` and any `details`. `graphql()` throws the first GraphQL error the same way.

These refusals carry `details`, in this shape; the rest have none:

| Code                    | From                                                                           | `details`                                                                                                                                                     |
| ----------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STALE_CHANGESET`       | `schema.apply`, `schema.applyConfig`, `changesets.apply`                       | `{ baseSchemaVersion, schemaVersion }`: the version the plan was made against, and the current one                                                            |
| `STALE_CHANGESET`       | `settings.apply`                                                               | `{ sections }`: the settings sections that changed since their hashes were read                                                                               |
| `CONFIRMATION_REQUIRED` | `schema.apply`, `schema.applyConfig`                                           | `{ ops }`: the ops that delete or move content (`changesets.apply` sends none)                                                                                |
| `CONFIRMATION_REQUIRED` | `settings.apply`, removing a stage                                             | `{ entries }`: how many entries are still in the stage                                                                                                        |
| `INVALID_SCHEMA`        | `schema.apply`, `schema.applyConfig`, `changesets.propose`, `changesets.apply` | an array of `{ opIndex, path, message }`; `opIndex` is the op to blame, or -1 when no single op is                                                            |
| `VALIDATION_FAILED`     | `settings.apply`                                                               | `{ field }`, the input that's wrong (a stage's `color`, a webhook's `url`, …), or `{ errors: [{ path, code, message }] }` for workflows and custom validators |
| `CONFLICT`              | `settings.apply`, creating a stage or role that exists                         | `{ field }`: `apiId` for a stage, `name` for a role                                                                                                           |

## Documentation

https://github.com/iamjohnlong/zelto/tree/main/docs

## License

MIT
