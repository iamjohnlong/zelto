# Search

Zelto has three kinds of search. Pick by what your frontend needs:

|                   | Built-in search                                              | Semantic search                                                     | External search engine                                             |
| ----------------- | ------------------------------------------------------------ | ------------------------------------------------------------------- | ------------------------------------------------------------------ |
| What it is        | Convex's full-text index over each entry's searchable fields | Embeddings of entries, queried by meaning                           | Meilisearch, Typesense or Algolia, kept in sync by Zelto           |
| Matches           | Words and prefixes (typeahead)                               | Related ideas, even without shared words                            | Words with typos, synonyms and ranking rules you set in the engine |
| Facets and counts | No                                                           | No                                                                  | Yes: enumerations, taxonomies, booleans, references                |
| Languages         | Latin-script tokenizing                                      | Whatever the embedding model handles                                | Per-index language: CJK, Thai and others tokenized properly        |
| Setup             | None: mark fields **searchable**                             | An embeddings provider ([SEMANTIC-SEARCH.md](./SEMANTIC-SEARCH.md)) | An engine and its keys, **Settings → Search**                      |
| Where             | The Studio, `_search` in the Content API                     | `_similar` in the Content API                                       | The engine's own API, or `GET /rest/v1/search`                     |

Built-in search needs nothing and is always current; use it for the Studio and simple site search. Add an external engine (SRCH-03) when visitors need typo tolerance, facet counts or languages the built-in tokenizer splits badly.

## External search engines

Each environment can sync to one engine. Zelto copies the content you choose, as it changes: publishing, unpublishing, deleting and restoring an entry updates the engine within seconds. Configure it under **Settings → Search → External search engine** (`settings:write` and `content:read`). Someone whose own role is [limited to some content](./PERMISSIONS.md#what-a-limited-role-cant-set-up) can only save a sync that follows a role no broader than theirs.

| Setting                 | Meaning                                                                                                                                     |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| **Engine**              | Meilisearch, Typesense or Algolia                                                                                                           |
| **URL**                 | The engine's base URL (Meilisearch, Typesense). For Algolia, leave it empty; set it only to send requests through a proxy                   |
| **Application ID**      | Algolia only                                                                                                                                |
| **Admin API key**       | A key that can write documents and change index settings. Stored sealed; never shown again                                                  |
| **Search-only key**     | Optional: lets [`/rest/v1/search`](#search-proxy) answer frontends. Stored sealed                                                           |
| **Stages**              | Which stages are copied: **Published** by default                                                                                           |
| **Locales**             | Which locales get documents                                                                                                                 |
| **Index name**          | A pattern with `{project}`, `{environment}`, `{stage}`, `{locale}` and `{model}`; default `zelto_{project}_{environment}_{locale}`          |
| **Models and fields**   | The models to copy and, per model, the fields that go into their documents                                                                  |
| **Only public content** | Copy only models and stages the [Public API](./CONTENT-API.md#public-access-without-a-token) makes readable without a token (on by default) |
| **Follow a role**       | A custom role whose [content rules](./PERMISSIONS.md) and hidden fields the sync applies                                                    |

Keys need the `ZELTO_ENCRYPTION_KEY` deployment variable (32+ random characters), like every stored secret. The engine's URL goes through the same checks as [remote sources](./REMOTE-CONTENT.md#security): `http(s)` only, and no private, loopback or link-local addresses unless the deployment sets `ZELTO_REMOTE_ALLOW_PRIVATE=1` (for an engine on your own machine during development).

Both keys go only to the host they were saved for. When the URL (or Algolia's application ID) moves the engine to another scheme, host or port, enter them again.

Saving settings that change what's copied (engine, URL, stages, locales, index name, models, fields, access) starts a [full reindex](#reindexing). Changing only a key doesn't.

### Meilisearch

1. Run Meilisearch with a master key, e.g. `docker run -p 7700:7700 -e MEILI_MASTER_KEY=… getmeili/meilisearch:v1.60.0`.
2. `GET /keys` with the master key lists the **Default Admin API Key** (use it as the admin key) and the **Default Search API Key** (the search-only key). Or create narrower keys: `actions: ["documents.*", "indexes.*", "settings.*", "tasks.get"]` for the admin key, `["search"]` for the search key, both limited to `indexes: ["zelto_*"]`.
3. Enter the URL and keys in Settings → Search.

Zelto creates each index with primary key `id`, sets its searchable, filterable and sortable attributes, and, when the index name holds `{locale}`, sets `localizedAttributes` to the locale's language so Japanese, Chinese, Korean and other scripts are segmented correctly. Writes are Meilisearch tasks: the sync waits for each one and reports a failed task as an error.

### Typesense

1. Create an admin key (or use the bootstrap key) and a search-only key: `POST /keys` with `{"actions": ["documents:search"], "collections": ["zelto_.*"]}`.
2. Enter the cluster URL (e.g. `https://xyz.a1.typesense.net`) and the keys.

Zelto creates each collection with typed fields (`string`, `string[]`, `int64`, `float`, `bool`), `updatedAt` as the default sorting field, and the locale's language on the text fields when the index name holds `{locale}`. When a synced field's type changes, the field is dropped and added again.

### Algolia

1. In the Algolia dashboard, copy the **Application ID**. Create an API key with the ACLs `addObject`, `deleteObject`, `deleteIndex` and `editSettings`, restricted to the indexes `zelto_*`, and use the **Search-Only API Key** as the search key.
2. Enter the application ID and keys.

Zelto sets `searchableAttributes`, `attributesForFaceting` (`stage`, `locale` and `entryId` as filter-only) and, per locale, `indexLanguages` and `queryLanguages`. Algolia sorts by relevance only; sorting by a field needs replica indexes you set up in Algolia. Algolia limits record sizes by plan, so Zelto caps a document's `text` at 8,000 characters there (32,768 elsewhere).

## Mapping

Every document is one entry in one stage and locale. Its id is `<entryId>_<stage>_<locale>`.

| Attribute                                   | Holds                                                                                                                                                                                                                           |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`, `entryId`, `model`, `stage`, `locale` | Which entry, model (apiId), stage and locale. Always filterable                                                                                                                                                                 |
| `title`                                     | The model's title field, when it's synced                                                                                                                                                                                       |
| `slug`                                      | The first synced single slug field                                                                                                                                                                                              |
| `url`                                       | The model's first [preview URL](./CONTENT-API.md#previews) template filled in for the entry (`{token}` left empty), or null                                                                                                     |
| `text`                                      | The other synced text fields (string, text, markdown, rich text as plain text, slug, email, URL), and the text fields inside synced component fields (blocks, at any depth, as the locale reads them), separated by blank lines |
| `updatedAt`, `publishedAt`                  | Unix seconds. Sortable                                                                                                                                                                                                          |
| `<field apiId>`                             | Each synced field that isn't only text, under its apiId (see below)                                                                                                                                                             |

Searches match `title`, then `slug`, then `text`. Synced fields are stored like this:

| Field type               | Stored as                                                                       | Use                                                |
| ------------------------ | ------------------------------------------------------------------------------- | -------------------------------------------------- |
| Enumeration              | The value's apiId (a list for list fields)                                      | Facet, filter                                      |
| Taxonomy                 | Term paths like `electronics/phones`, plus each ancestor's path (`electronics`) | Facet; filtering on a parent finds its descendants |
| Boolean                  | `true`/`false`                                                                  | Facet, filter                                      |
| Reference                | The referenced entry ids                                                        | Filter                                             |
| Color                    | The hex value                                                                   | Facet, filter                                      |
| Integer, float           | The number                                                                      | Range filter, sort                                 |
| Date, datetime           | Unix seconds (a date at 00:00 UTC)                                              | Range filter, sort                                 |
| String, slug, email, URL | The text (also part of `text`)                                                  | Display                                            |

A field whose apiId is one of the built-in attributes (`text`, `url`, `model` …) is stored as `field_<apiId>`. Two synced models that share an index can't store the same apiId with different types (an enumeration `kind` and an integer `kind`); saving says which. Component fields add their text to `text` only. List fields of numbers or dates, JSON, assets, locations and remote fields aren't synced.

When you turn a model on, Zelto picks its title field, slug fields, searchable text fields (and component fields with searchable fields inside), filterable number and date fields, enumerations, taxonomies and booleans. Change the list per model; fields you don't pick never leave Zelto.

Localized fields take the locale's value, falling back along the locale's fallback chain like the Content API. An entry gets a document in a locale only when it has that localization in the stage.

## Facets

Enumerations, taxonomies, booleans, references and colors are facet attributes, along with `model`, `stage` and `locale`. Ask the engine for counts with its own API (Meilisearch `facets`, Typesense `facet_by`, Algolia `facets`), or through the proxy:

```bash
curl -G "$CONVEX_SITE_URL/rest/v1/search" \
  -d project=demo \
  -d q=phone \
  -d facets=category,topics \
  -d filter.topics=electronics
```

## Sync guarantees

- **Source.** The sync reads the environment's [change feed](./CONTENT-API.md#change-feed) from a stored cursor, in commit order. A change wakes it at once; changes within two seconds are sent together. A batch is up to 100 changes.
- **What's sent.** For each changed entry, Zelto reads its current content and writes every document it should have (one per synced stage and locale) and deletes the ones it shouldn't. Writes are idempotent: repeating a batch gives the same index.
- **At least once.** The cursor moves only after the engine accepted the batch. If a batch fails (the engine is down, a key was revoked), the error is recorded and the batch retried after 5 s, 30 s, 2 min, 10 min, 30 min, then hourly, until it goes through. A run that was lost is restarted within a minute.
- **One at a time.** One sync runs per environment; it holds a lease, so a second can't interleave writes.
- **Lag.** Settings → Search shows the last sync, the changes waiting and how old the oldest is, the last full reindex, and recent errors.
- **Expired cursor.** When the sync falls further behind than the feed keeps changes (30 days by default), it reindexes everything, then reads on.

Schema changes aren't in the change feed. After renaming, retyping or deleting a synced field, or deleting a synced model, run **Reindex now** so the documents follow.

## Reindexing

**Reindex now** (and saving settings that change what's copied) configures every index, empties it, and copies every synced entry again, model by model and stage by stage, 50 entries per batch. Searches return fewer results until it finishes; changes made meanwhile are applied afterwards. Indexes the settings no longer name (after changing the index name pattern, say) are left in the engine: delete them there.

**Disconnect** (in the card's ⋯ menu) stops syncing and forgets the keys. The engine keeps its indexes.

## Search proxy

`GET /rest/v1/search` searches the environment's engine with its **search-only key**, so a frontend needs one URL and no engine credentials. It answers the same shape for every engine:

```bash
curl "$CONVEX_SITE_URL/rest/v1/search?project=demo&q=helo%20wrld&limit=5"
```

```json
{
  "data": {
    "hits": [
      {
        "id": "j97…_PUBLISHED_en",
        "entryId": "j97…",
        "model": "Post",
        "stage": "PUBLISHED",
        "locale": "en",
        "title": "Hello world",
        "slug": "hello-world",
        "url": "https://example.com/blog/hello-world",
        "updatedAt": 1765000000,
        "publishedAt": 1765000000
      }
    ],
    "total": 1,
    "facets": {}
  }
}
```

| Parameter            | Meaning                                                               |
| -------------------- | --------------------------------------------------------------------- |
| `q`                  | The query (up to 512 characters); empty lists everything              |
| `model`              | A synced model's apiId; required when the index name holds `{model}`  |
| `stage`              | Default `PUBLISHED`; must be synced and readable by the caller        |
| `locale`             | Default: the environment's default locale; must be synced             |
| `limit`, `offset`    | 1–100 (default 20); 0–10,000                                          |
| `facets`             | Comma-separated facet attributes to count                             |
| `filter.<attribute>` | An exact value of a facet attribute; repeat for any of several values |

Callers are the same as the REST API's: a token with `content:read` (searching the stages it reads), or no token with `?project=<slug>[&environment=<apiId>]`, which searches only [public](./CONTENT-API.md#public-access-without-a-token) models in their public stages. A token that follows a custom role may search only when the sync follows the same role. Hits leave out `text`. Engine errors answer `502 SEARCH_ENGINE_ERROR`; an environment without an engine or search-only key answers `404 SEARCH_NOT_CONFIGURED`.

You can also call the engine directly from the browser with its own client library (`meilisearch`, `typesense`, `algoliasearch`) and the search-only key. That's faster (one hop less) and gives you every engine feature, but the key then reaches every visitor: give it search rights only, limit it to Zelto's indexes, and never use it if the indexes hold content visitors mustn't see.

## Security

The sync runs on the server, so no one's role limits it: what you configure is what leaves Zelto, and anyone who holds a search key can read all of it.

- **Drafts stay out by default.** Only **Published** is synced unless you add **Draft** (or a custom stage), and the Studio warns when you do.
- **Public content only, by default.** With **Only public content** on, a model is copied only in the stages the Public API makes public; turning a model's public access off removes its documents at the next reindex. Turn it off only when every key to the engine is private (e.g. the proxy with a token, or a server-side search).
- **Hidden fields.** Pick a custom role under **Follow a role** to leave out entries the role's content rules hide and fields its field access hides. Fields you don't pick are never sent either.
- **Keys.** Both keys are sealed with `ZELTO_ENCRYPTION_KEY`; the admin key is only used by the sync, the search-only key only by the proxy. Give the search-only key search rights alone.
- **Network.** The engine URL can't point at private addresses unless `ZELTO_REMOTE_ALLOW_PRIVATE=1`. What its host name resolves to is checked before each request ([SECURITY.md](./SECURITY.md#outbound-requests)).
- **Audit.** Changing, reindexing and disconnecting are in the audit log (`externalSearch.update`, `externalSearch.reindex`, `externalSearch.remove`).
