# Import and export

An environment's schema and content move as a **Zelto bundle**: a `.zip` (or a directory) with the schema, the locales, every entry in every stage and locale, and the asset files. Bundles come from three places:

- `zelto export` and **Settings → Import & export** in the Studio export an environment.
- `zelto import --from <source>` converts another CMS's export: Contentful, Sanity, WordPress, Strapi 5, Payload and Hygraph.
- Anything that writes the format below.

`zelto import` loads a bundle into an environment. The Copilot also maps a pasted export's content model to a schema proposal (see [AI.md](./AI.md)), without importing content.

## Setup

The CLI talks to the management API with an API token, like [schema as code](./SCHEMA-AS-CODE.md):

```sh
export ZELTO_URL=https://your-deployment.convex.site
export ZELTO_TOKEN=zlt_…
```

Create the token under **Settings → API tokens** in the environment you export from or import into:

| Command        | The token needs                                                                                                                |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `zelto export` | Read access. It exports the stages the token reads: choose "Published and draft content" for a full copy.                      |
| `zelto import` | Read access, every write permission (create, change drafts, publish) and **Change the schema (for the CLI)**, reading `DRAFT`. |

## Exporting

```sh
zelto export --out ./demo.zip          # a zip
zelto export --out ./demo              # a directory
zelto export --out ./demo.zip --no-assets
```

Asset files are downloaded into the bundle; with `--no-assets` the bundle keeps their URLs instead (stable asset URLs; private assets get signed URLs that expire after 15 minutes, so export those with their files). In the Studio, **Settings → Import & export → Export bundle** builds the same zip in the browser and downloads it; use the CLI for large environments.

## Importing a bundle

```sh
zelto import ./demo.zip --project copy --env main --dry-run
zelto import ./demo.zip --project copy --env main
```

`--project` and `--env` make the CLI refuse when the token belongs to another environment. The import:

1. **Plans the schema.** Models, components, fields, enumerations and their values, and taxonomies are matched by apiId. What the environment lacks is added; what it has is kept as it is. A field whose type differs between the two is a conflict, and nothing is imported. The changes are listed, then applied as a changeset from code (it's in the audit log), the same as `zelto apply`.
2. **Checks locales and stages.** Content in a locale the environment doesn't have is left out, with a warning: add the locale under **Settings → Locales**, or map it with `--locale en-US=en` (repeatable). The same goes for stages.
3. **Asks.** `--dry-run` stops here, after checking every entry against the merged schema (types, required fields on published content). Otherwise the CLI asks you to type the environment's name; `--yes` skips that, which is needed where nobody can type, like CI.
4. **Uploads assets.** Files that are already in the library (same SHA-256) aren't uploaded again: the existing asset is used, as with uploads in the Studio. Assets the bundle only has a `url` for are downloaded first, with [some limits](#asset-files-from-urls).
5. **Adds taxonomy terms,** parents first. A term whose taxonomy already has its apiId is matched to that term, which stays as it is; a new term keeps the bundle's id when the environment doesn't use it (so fields' subtrees still point at it). Entries' taxonomy values are rewritten to the matched or created terms.
6. **Creates entries,** in batches (`--batch`, 25 by default; at most 50), through the same write path as the Studio and the content APIs, so validation, indexing, the audit log and webhooks all apply. This first pass writes each entry's draft without its links.
7. **Links and publishes.** The second pass sets references and rich text embeds to the entries the first pass created, puts entries of [hierarchical models](./TAXONOMIES.md#hierarchies-mod-16) under their parent's copy at their old position (which takes what [moving them](./TAXONOMIES.md#hierarchies-mod-16) does; an entry that may not be moved is reported as failed and stays where it is), then publishes each entry's content to the stages it had in the bundle (in the bundle's locales), and finally writes its draft. An entry whose draft moved on after publishing keeps both: the published version and the newer draft.

Entries that fail (a value the schema refuses, a unique value another entry already has) are listed at the end, and the rest go on. Every created entry and asset is remembered under the bundle's source id, so **running the same import again resumes**: what was created is skipped, what was linked isn't linked again. Fix what failed and run it again.

Importing a bundle into the environment it was exported from makes copies of its entries.

### Asset files from URLs

Bundles that hold their asset files, as `zelto export` writes them, need no downloads. When an asset has only a `url` (`--no-assets` bundles, other CMSs' exports), the CLI downloads the file, on your machine:

- Only from public `http` and `https` addresses. An address on your machine or a private network is refused, also when a host name resolves to one or a redirect leads there.
- Up to 100 MB per file, the most an import takes, and within 60 seconds.

Files that can't be had are listed with the reason, and the rest of the import goes on. If you trust the export and its files are on your own machine or network (a local Strapi, a bundle from a local deployment made with `--no-assets`), add `--allow-private-assets`. The same rules apply with `--from … --out`.

## Importing from another CMS

`zelto import --from <source>` converts the source's export into a bundle and imports it. With `--out bundle.zip`, it only writes the bundle (downloading asset files into it), so you can look at it or import it later.

| Source     | Command                                                                                                                          | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contentful | `zelto import --from contentful ./export.json`                                                                                   | The JSON of `contentful space export`. Content types become models; Symbol fields with an `in` validation become enumerations; slug and Markdown editors become slug and Markdown fields; rich text becomes ProseMirror. Archived entries are left out. Contentful has no components: linked entries stay entries (references), each with its own localized fields.                                                                                                                                                                                                                                                                       |
| Sanity     | `zelto import --from sanity ./production.tar.gz` (or `./data.ndjson`)                                                            | A `sanity dataset export`. The schema is inferred from the documents: every `_type` becomes a model, named object types components, references, slugs, images and geopoints their Zelto kinds, Portable Text rich text. `drafts.` documents are drafts. Internationalized arrays (`sanity-plugin-internationalized-array`) become localized fields: inside objects and array items, translated fields of shared components (items keep their `_key` as id); an internationalized array of objects, a component field with items per locale. `--source-locale` sets the default locale (default `en`, else the first one the content has). |
| WordPress  | `zelto import --from wordpress ./site.xml`                                                                                       | A WXR file (Tools → Export). Posts, pages, authors, categories and tags (as models, or enumerations with `--taxonomies enum`); attachments become assets and featured images asset fields; HTML becomes rich text. Published posts are published; drafts, pending and private posts stay drafts.                                                                                                                                                                                                                                                                                                                                          |
| Strapi 5   | `zelto import --from strapi --source-url https://cms.example.com --source-token …`                                               | Reads the content-type builder and every document in each status and locale with a full-access API token. Components and dynamic zones become components; media assets; the blocks editor rich text. Relations are read one level deep (`populate=*`). In a localized content type, components and dynamic zones are per locale (localized component fields), as in Strapi, unless their attribute isn't localized.                                                                                                                                                                                                                       |
| Payload    | `zelto import --from payload --payload-config config.json --source-url https://cms.example.com --source-token "users API-Key …"` | `config.json` holds the config's `collections`, `globals` and `localization` as JSON. Content comes from the REST API, or from a JSON dump given as the file (`{ collections: { posts: [...] }, globals: {...} }`, read with `locale=all`). Upload collections become assets; auth collections are left out. A localized array or blocks field has its rows per locale (a localized component field); localized fields inside a shared group, array or blocks field are translated per row, and rows keep their ids.                                                                                                                      |
| Hygraph    | `zelto import --from hygraph --source-url https://…/content/…/master --source-token …`                                           | The Content API with a token that reads drafts. The schema comes from introspection; entries are read per model in DRAFT and PUBLISHED with their localizations. Rich text is read as its AST. Component instances keep their ids; a localized component field has its items per locale, and components with localized fields are read again in each locale for their translations.                                                                                                                                                                                                                                                       |

Every importer reports what it couldn't carry over, such as images inside rich text (Zelto's rich text holds text and entry embeds; images belong in asset fields), and field names Zelto reserves (`publishedAt` becomes `sourcePublishedAt`).

## The bundle format (version 5)

| File               | Holds                                                                                                                                                                                                 |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `manifest.json`    | `format: "zelto-bundle"`, `version: 5`, `createdAt`, `source` and `counts` (models, enumerations, entries, assets, terms).                                                                            |
| `schema.json`      | The schema snapshot: models (with components), enumerations and taxonomies, with their stable ids, as `zelto pull` knows it.                                                                          |
| `environment.json` | `defaultLocale`, `locales` (`code`, `displayName`, `fallbacks`) and `stages` (`apiId`, `displayName`, `color`); version 3 adds `segments` (`apiId`, `name`, `description`) and `maxVariantsPerEntry`. |
| `entries.jsonl`    | One entry per line (below).                                                                                                                                                                           |
| `assets.jsonl`     | One asset per line (below).                                                                                                                                                                           |
| `terms.jsonl`      | One [taxonomy](./TAXONOMIES.md) term per line, parents before their children (below).                                                                                                                 |
| `assets/<sha256>`  | The asset files, named by the hex SHA-256 of their content.                                                                                                                                           |

`source.id` names where the bundle came from (`zelto:demo/main`, `contentful:<space>`, `wordpress:<site>`); with an entry's or asset's id it is the key an import remembers what it created under.

An entry:

```json
{
  "id": "k57b…",
  "model": "Post",
  "createdAt": "2026-03-01T10:00:00.000Z",
  "updatedAt": "2026-03-02T10:00:00.000Z",
  "documents": {
    "DRAFT": {
      "*": { "slug": "hello", "author": "k12c…" },
      "en": { "title": "Hello, revised" }
    },
    "PUBLISHED": {
      "*": { "slug": "hello", "author": "k12c…" },
      "en": { "title": "Hello" }
    }
  },
  "parent": "k31a…",
  "position": 2
}
```

`documents` maps stage → locale → data. Locale `*` holds the fields that aren't localized and is there for every stage the entry is in; locale codes hold the localized fields. Data is keyed by field apiId, in the shapes the content APIs use: references and rich text embeds (`{ "type": "embed", "attrs": { "entryId": … } }`) hold the source's entry ids, asset fields its asset ids, taxonomy fields its term ids, enumerations value apiIds, components `{ "id": "cmp_…", "component": "<apiId>", "data": { … } }`, rich text ProseMirror JSON. Entries of hierarchical models have `parent` (the parent entry's id in the source; absent at the top level) and `position` (the order among siblings).

Version 3 adds `variants` to entries that have [variants](./VARIANTS.md), in their order: `{ "id", "name"?, "segments": ["vip"], "documents" }`, where `segments` are segment apiIds and `documents` has the entry's shape with only variant fields. With a [limited role](./PERMISSIONS.md#content-rules), an export holds a variant only in the stages and locales where the role can read the entry as the variant shows it, without hidden fields. Version 4 adds component item ids and [translated components](#translated-components). Version 5 adds `visibility` to [assets](#the-bundle-format-version-5) that aren't public. Zelto reads bundles of versions 1 to 5; older ones have no segments, variants or translated components, and their assets are imported as public.

### Translated components

A component field that isn't localized has [shared items with translated fields](./LOCALIZATION.md#translating-components). In a bundle, `*` holds its items (the structure): each with its `id`, `component` and the fields that aren't localized. Each locale's document holds the same field with the same items, by `id`, holding only that locale's own values of their localized fields; a locale without values of its own in the field leaves it out. A localized component field is a localized field like any other: each locale's document holds its whole value.

```json
{
  "id": "k58c…",
  "model": "Page",
  "documents": {
    "DRAFT": {
      "*": {
        "blocks": [
          {
            "id": "cmp_k3j9x0abc123",
            "component": "Hero",
            "data": { "image": "k99d…" }
          },
          {
            "id": "cmp_7fz1m2qq0d9w",
            "component": "Hero",
            "data": { "image": "k99e…" }
          }
        ]
      },
      "en": {
        "title": "Home",
        "blocks": [
          {
            "id": "cmp_k3j9x0abc123",
            "component": "Hero",
            "data": { "heading": "Welcome" }
          },
          {
            "id": "cmp_7fz1m2qq0d9w",
            "component": "Hero",
            "data": { "heading": "Our story" }
          }
        ],
        "promos": [
          {
            "id": "cmp_p0m4x8t2k1aa",
            "component": "Hero",
            "data": { "heading": "Spring sale", "image": "k99f…" }
          }
        ]
      },
      "de": {
        "title": "Startseite",
        "blocks": [
          {
            "id": "cmp_k3j9x0abc123",
            "component": "Hero",
            "data": { "heading": "Willkommen" }
          },
          { "id": "cmp_7fz1m2qq0d9w", "component": "Hero", "data": {} }
        ]
      }
    }
  }
}
```

Here `blocks` is shared (German has no heading of its own for the second block, so it falls back) and `promos` is localized (only English has promos). Importing writes each locale's view, `*`'s items with that locale's values, through the usual write path, so the item ids carry over and every locale's translations stay with their items.

Reading older bundles: items without an `id` (every version before 4, and items an importer has no id for) get one made from the entry's id and the item's position, the same in every stage, locale and run, so a locale's item without an id is the one at the same place in `*`. Localized fields of components found inside `*`'s items (bundles from before components could be translated) become the default locale's values, which the other locales fall back to.

A taxonomy term:

```json
{
  "id": "trm_k3j9x0abc123",
  "taxonomy": "Topics",
  "apiId": "web",
  "name": "Web",
  "names": { "de": "Netz" },
  "parent": "trm_0a1b2c3d4e5f",
  "position": 0
}
```

`taxonomy` is the taxonomy's apiId, `parent` the parent term's id (null for a root).

An asset:

```json
{
  "id": "k99d…",
  "fileName": "cover.png",
  "mimeType": "image/png",
  "size": 48213,
  "sha256": "9f86d0…",
  "file": "assets/9f86d0…",
  "width": 1200,
  "height": 630,
  "alt": { "en": "A cover" },
  "title": {}
}
```

An asset that isn't public has a `visibility`: `private`, or `draft` for private until published ([ASSETS.md](./ASSETS.md#private-assets)). Without it, and from other CMSs, the file is public. A file the environment already has keeps the visibility it has there.

Instead of `file`, an asset may have a `url` to download it from at import time. Readers refuse bundles with a higher `version` than they know. Version 1 bundles (without terms and hierarchy places) are still read.

## Management API

The CLI uses these endpoints; send the token as `Authorization: Bearer <token>`. Errors are `{ "error": { "code", "message", "details"? } }`.

| Endpoint                                           | Does                                                                                                                                                                                                                   |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /management/v1/export`                        | The environment's schema, schema version, settings, and the stages the token exports.                                                                                                                                  |
| `GET /management/v1/export/entries?limit=&cursor=` | A page of entries (up to 100) as bundle entries, with `continueCursor` and `isDone`.                                                                                                                                   |
| `GET /management/v1/export/assets?limit=&cursor=`  | A page of assets with a `url` to download each file: its stable asset URL, or a signed URL (15 minutes) for private assets.                                                                                            |
| `GET /management/v1/export/terms?limit=&cursor=`   | A page of taxonomy terms as bundle terms.                                                                                                                                                                              |
| `POST /management/v1/import/assets/lookup`         | `{ source, assets: [{ id, sha256? }] }` → the assets the environment already has, by bundle id.                                                                                                                        |
| `POST /management/v1/import/assets/upload-url`     | A URL to upload one file to; it answers with a `storageId`.                                                                                                                                                            |
| `POST /management/v1/import/assets`                | `{ source, asset: { id, fileName, alt?, title?, focalPoint?, visibility? }, storageId }` adds the upload. Only a fresh upload: sending the same one again returns its asset, and one in use elsewhere is a `CONFLICT`. |
| `POST /management/v1/import/segments`              | `{ segments, maxVariantsPerEntry? }` (needs `settings:write`) → `{ created, matched }`: adds segments missing by apiId, and the limit when none is set. Run it before entries with variants.                           |
| `POST /management/v1/import/entries`               | `{ source, pass: "create" \| "link", entries, locales? }` → a result per entry: `created`, `linked`, `skipped` or `failed` with the error.                                                                             |
| `POST /management/v1/import/terms`                 | `{ source, terms }` (up to 200, parents first; needs `schema:write`) → a result per term: `created`, `matched`, `skipped` or `failed`.                                                                                 |

Schema changes go through `POST /management/v1/schema/apply`, as for [schema as code](./SCHEMA-AS-CODE.md).
