# Environments

A project has one or more environments. Each environment has its own schema, content, assets, locales, stages, API tokens, webhooks and settings. Use them to try a schema change or a content migration on a copy, then switch your site over to it in one step and back again if something is wrong.

Manage them under **Settings → General**. The project switcher at the top of the sidebar lists the environments and their aliases; choosing one opens it (the Studio keeps the current environment in the `?env=` URL parameter).

## The primary environment

Every project starts with one environment, `main`, which is its **primary** environment. The Studio opens it by default, and public requests without a token read it when they don't name an environment. The primary environment can't be deleted, and its API ID can't change.

Primary and aliases are separate ideas: _primary_ is the project's home for editors, and an alias (below) is what API clients follow. A site that should move between environments reads an alias such as `production`, which may point at `main` or at any other environment.

## Create, clone, rename, delete

- **New environment** starts either **empty** (no models or content; the primary environment's locales and stages) or as a **copy** of another environment.
- **Clone** (an environment's ⋯ menu, or **New environment → Start from: Copy of …**) copies at once:
  - the schema: models, components, enumerations, field groups and [taxonomies](./TAXONOMIES.md) with all their terms, with the same stable IDs (`mdl_…`, `fld_…`, `trm_…`), so the two schemas can be compared later. Term IDs belong to their environment, so the copy's tags, subtree filters and fields' subtrees point at its own terms, and renaming or moving a term in one environment leaves the other alone. An environment with more than 8,000 terms can't be cloned;
  - the settings: locales, stages, glossary, brand kit, public access, workflows, preview URLs, shared table views, [segments](./VARIANTS.md) and the variant limit, and optionally content freezes.

  With **Content** on, a background job then copies, in batches:
  1. the asset library (the copies share the files, so nothing is uploaded again);
  2. every entry, with new IDs, keeping its position among its siblings in a [hierarchy](./TAXONOMIES.md#hierarchies-mod-16);
  3. every entry's documents in every stage, so drafts stay drafts and published entries stay published, with each entry's variants in the same stages. References, rich-text embeds and asset fields point at the copies, entries sit under their parent's copy, and filter, reference, taxonomy and hierarchy indexes are rebuilt;
  4. optionally (**Version history**) every published version.

  Entries in the trash aren't copied. Neither are webhooks (they'd deliver twice), API tokens, personal views, comments, the change feed or persisted queries. A card above the table shows the clone's progress. A clone that failed, or stopped making progress, can be **resumed**; it continues where it stopped and skips what it already copied. Wait for a clone to finish before editing in the copy, and don't change the source's schema meanwhile.
- **Rename** changes the name and, except for the primary environment, the API ID. Clients that name the environment by its API ID need the new one; aliases and tokens keep working.
- Changing an API ID and cloning aren't possible with a role that has [content rules or limited fields](./PERMISSIONS.md#what-a-limited-role-cant-set-up). Such a role can still change the name, create an empty environment and manage aliases: rules follow the environment itself, whichever alias points at it.
- **Delete** removes the environment with its schema, content, assets (files still used by another environment stay), settings and the API tokens made for it. It's refused for the primary environment, for an environment an alias points at, while another environment is being cloned from it, and for a role [limited to some content](./PERMISSIONS.md#what-a-limited-role-cant-set-up).

## Aliases and promotion

An **alias** is a name, such as `production` or `staging`, that points at one environment. Aliases and environment API IDs share one namespace per project, so a name always means one thing.

API clients can name an alias wherever they'd name an environment: the `environment` parameter of public requests, the management API, and **API tokens**. A token made under **Settings → API tokens** with **Environment: Follow the alias production** reads whatever environment the alias points at, from the next request after a change.

The **Aliases** card lists each alias, the environment it points at, the one before, and how many tokens follow it.

- **Promote** points the alias at another environment. It happens in one transaction: the alias, every token that follows it, the alias history and the audit log change together, so no request sees half of it. Webhooks of both environments that listen for `environment.promote` are called, with `alias: { name, from, to, rollback }` in the payload.
- **Roll back** points the alias back at the environment it pointed at before its last promotion, the same way. Rolling back twice returns to where you started.
- **History** lists every creation, promotion and roll back.
- **Delete** removes an alias and its history. It's refused while tokens follow the alias; revoke them first.

A typical release:

1. Clone `main` into `release-42` with content.
2. Apply the schema change and run the content migration in `release-42`; check it in the Studio and with a preview.
3. Promote `production` from `main` to `release-42`. The site, whose token follows `production`, reads the new environment from its next request.
4. If something is wrong, roll back: `production` points at `main` again.

The change feed's cursors belong to one environment, so after a promotion a token that follows the alias gets `CURSOR_EXPIRED` for its old cursor and syncs again (see [Content API](./CONTENT-API.md)).

## Comparing schemas

**Compare** (Settings → General) shows what the **target** environment's schema needs to match the **source**'s: one line per change, `+` adds, `~` changes, `-` deletes, matched by stable IDs. Changes that delete or move content are flagged.

**Propose to …** stores those changes as a **draft** changeset in the target, marked _From another environment_. It's reviewed and applied in the target's **Schema → Proposed changes** like any other proposal, with the same rules: it's refused if the target's schema changed since it was proposed, and changes that delete content need confirming.

## Management API

The CLI uses these endpoints; send an API token as `Authorization: Bearer <token>`. They act on the token's project, and every environment can be named by API ID or alias. Errors come back as `{ "error": { "code", "message", "details"? } }` with the status the code implies (401, 403, 404, 409, 422).

| Request                                                                                                          | Needs             | Answer                                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /management/v1/environments`                                                                                | _Read content_    | `{ environments: [{ id, apiId, displayName, isPrimary, schemaVersion, aliases }], aliases: [{ name, environment, previousEnvironment, updatedAt }] }` |
| `POST /management/v1/environments/clone` with `{ from, apiId, displayName?, includeContent?, includeVersions? }` | _Change settings_ | 202 `{ environment: { id, apiId }, clone: { id, status, phase, copied, error? } }`                                                                    |
| `GET /management/v1/environments/clone?id=<clone id>`                                                            | _Read content_    | `{ clone }`; poll until `status` is `done` or `failed`                                                                                                |
| `POST /management/v1/aliases/promote` with `{ alias, environment }`                                              | _Change settings_ | `{ alias, environment, previousEnvironment }`; creates the alias if it doesn't exist                                                                  |
| `POST /management/v1/aliases/rollback` with `{ alias }`                                                          | _Change settings_ | the same; 409 when there's nothing to roll back to                                                                                                    |
| `GET /management/v1/schema/diff?from=<env>&to=<env>`                                                             | _Read content_    | `{ from, to, toSchemaVersion, ops, changes, destructive }`; `ops` turn `to`'s schema into `from`'s                                                    |
| `POST /management/v1/schema/diff` with `{ from, to, title? }`                                                    | _Change schema_   | 201 `{ changesetId, environment, ops, destructive }`: a draft changeset in `to`; 200 with `changesetId: null` when the schemas match                  |

Clone, promote, roll back, rename and delete are recorded in the audit log.
