# Taxonomies and hierarchies

## Taxonomies (MOD-07, FT-17)

A taxonomy is a named tree of terms, such as _Topics → Tech → Web → Frontend_. A `taxonomy` field tags an entry with one term, or with several when the field is a list.

**Where they live.** The taxonomy _definition_ (id, apiId, display name, description) is part of the schema. It changes through changesets with the `createTaxonomy`, `updateTaxonomy` and `deleteTaxonomy` ops, so it diffs between environments and works with schema as code. The _terms_ are data. They change often and a taxonomy can hold thousands of them, so they're edited directly, without a changeset, by anyone with `schema:write`, through `taxonomies.createTerm`, `updateTerm`, `moveTerm` and `deleteTerm`. Each term has:

- a stable id (`trm_…`);
- an apiId that is unique within its taxonomy;
- a name, plus optional translated names by locale;
- a parent;
- a position among its siblings.

Entries store term ids, so renaming or moving a term keeps every tag. Deleting a taxonomy deletes its terms.

**Field settings** (`config`):

- `taxonomyId`, required;
- `leafOnly`: only terms without children can be picked;
- `rootTermId`: only this term and the terms below it can be picked.

A taxonomy field must be `filterable`, because its terms are indexed (see below). Writes accept a term's apiId or its id; apiIds are stored as ids.

**Deleting a term** also deletes every term below it. The delete is refused while any entry is tagged with one of those terms, or while a field's subtree starts at one of them. `taxonomies.usage` reports what's using a term; how many entries are tagged is `null` for a role that can't read all of them.

**API.**

- GraphQL: a taxonomy field returns `TaxonomyTerm { id apiId name taxonomy parent ancestors path }`. `name` follows the requested locales. `path` is the apiIds from the root down, joined with `/`.
- REST: the field holds term ids; with `populate`, each id becomes `{ id, apiId, name, path }`.
- Filters (terms named by apiId or id):

| Field  | Filter                                                  | Matches                              |
| ------ | ------------------------------------------------------- | ------------------------------------ |
| single | `topic: "web"`, `topic_not`, `topic_in`, `topic_not_in` | that term exactly                    |
| list   | `tags_contains_some`, `_contains_all`, `_contains_none` | the listed terms                     |
| any    | `topic_descendants_of: "tech"`                          | the term itself or any term below it |

**How `_descendants_of` stays fast.** Besides the term id, each tagged document gets one `fieldIndex` row `@<termId>` for the term and one for each of its ancestors. That makes `_descendants_of: X` a single indexed equality on `@X`. When a term moves, the index rows of every field that uses its taxonomy are rebuilt in batches.

**AI auto-tagging.** `taxonomies.suggestTags` sends the entry's text and the terms the field allows to the assist model, with the brand kit applied. It returns up to 5 terms for a list field (3 for a single one), each with a reason. Nothing is saved: each suggestion is accepted on its own.

## Hierarchies (MOD-16)

Mark a model `hierarchical` (models only, not singletons or components) and its entries can have:

- a parent entry of the same model;
- a position among their siblings.

On a hierarchical model, `parent`, `children`, `ancestors` and `path` are reserved field names.

- **Structure isn't staged.** `hierarchy.move({ entryId, parentId, index })` takes effect in every stage at once. It takes `content:update`: a role with [content rules](./PERMISSIONS.md#content-rules) must be allowed to update the entry in every locale and to read the new parent, and a workflow step that locks the entry keeps it in place. The entries below it move along without checks of their own. A move is refused when it would put an entry under itself or one of its descendants, or nest it deeper than 32 levels.
- **Deleting.** An entry that has children can't be deleted or trashed until they've been moved or deleted.
- **Turning a hierarchy off** is destructive: every entry goes back to the top level.

**Paths.** The model's first single `slug` field builds paths. An entry's path is `/` followed by the slugs of its ancestors and its own slug (`/docs/guides/install`), read in the same stage (and locale, for a localized slug). An entry has a path in a stage only when it and every ancestor are in that stage and have a slug. So an unpublished parent hides its children's published paths. A limited role sees a path only when it can read the entry and every ancestor, with their slugs; the tree, breadcrumbs and child counts leave out entries it can't read.

**Consistency.** Hierarchy data is indexed per document in `fieldIndex` under the reserved field ids `sys:parent`, `sys:ancestor` and `sys:path`. The entry's own rows change in the same transaction as the write. When an entry's path changes (a slug edit, a publish or unpublish, a move), its descendants are rebuilt by a batched background job (`hierarchy.rebuildSubtree`), so their paths catch up within moments rather than atomically.

**API.**

- GraphQL fields: `parent`, `children` (in order), `ancestors` (top level first, for breadcrumbs) and `path`.
- REST: entries carry `hierarchy: { parent, ancestors, path }`.
- Filters:

| Filter                                  | Matches                                     |
| --------------------------------------- | ------------------------------------------- |
| `parent: "<entry id>"` / `parent: null` | children of that entry / top-level entries  |
| `_descendants_of: "<entry id>"`         | every entry below it (not the entry itself) |
| `path: "/docs/guides/install"`          | the entry at that path                      |

All three are indexed equalities. The Documentation template's `DocPage` model is hierarchical.

The [Content API reference](./CONTENT-API.md) lists the taxonomy and hierarchy fields and filters with the rest.

## Schema as code

`zelto pull` writes taxonomies (`defineTaxonomy`), taxonomy fields (`taxonomy`, `leafOnly`, `rootTerm`) and `hierarchical: true`, and `plan`/`apply` diff them like the rest of the schema; see [Schema as code](./SCHEMA-AS-CODE.md#taxonomies-and-hierarchies). Terms are left out of the config on purpose: they're data, edited in the Studio. Which entry sits under which is content too.

## Moving taxonomies and hierarchies around

- **Clones** ([Environments](./ENVIRONMENTS.md)) copy every taxonomy and term with the schema, keeping term ids. Term ids belong to their environment, so the copy's tags point at its own terms, and editing a term in one environment leaves the other alone. With content, entries keep their position and sit under their parent's copy.
- **Export and import** ([bundles](./IMPORT-EXPORT.md), format version 2) carry the terms in `terms.jsonl` and each entry's `parent` and `position`. On import, taxonomies and terms are matched by apiId; new terms keep their id when it's free; entries' tags are rewritten to the terms they matched or became, and parents to the copied entries.
- **Deleting an environment** deletes its taxonomies and terms.

## Agents

The Copilot and MCP clients **read** terms and tag entries with them, but don't edit terms. Terms aren't reviewed through changesets, so an agent writing them would change data nobody approved; the Copilot suggests terms in its reply and people add them in the Studio.

- **Copilot:** knows the taxonomy ops (`createTaxonomy`, `updateTaxonomy`, `deleteTaxonomy`), taxonomy field settings and the `hierarchical` flag, and proposes them as changesets like any schema change. `getTaxonomyTerms` reads a taxonomy's terms.
- **MCP** ([MCP](./MCP.md)): `get_schema` lists each taxonomy with its first 100 terms (`truncated` when there are more), the taxonomy each field takes and which models are hierarchical; `list_terms` returns all of a taxonomy's terms. Entries are tagged with term apiIds through `create_entry` and `update_entry`. Moving entries in a hierarchy isn't an agent tool.
