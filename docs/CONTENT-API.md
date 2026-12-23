# GraphQL Content API

Every environment serves its content over GraphQL. The schema is generated from the environment's models and changes as soon as a schema change is applied.

## Endpoint and tokens

- **Endpoint:** `POST {CONVEX_SITE_URL}/graphql` (the Studio shows the full URL under **Settings → API tokens**). `GET` with `query`, `variables` and `operationName` URL parameters works too.
- **Token:** create one under **Settings → API tokens** and send it as `Authorization: Bearer zlt_…`. A token belongs to one environment, reads the stages it's given, and can create, update, delete or publish content when it has those permissions. Everything that creates, changes, deletes or publishes entries works on the draft, so it takes a token that reads `DRAFT`. It publishes only to stages it reads and its creator could [publish to](./PUBLISHING.md#stage-permissions). The secret is shown once; the Studio keeps only its first characters. Revoking a token takes effect immediately. A token can also follow a custom role's [content rules and field access](./PERMISSIONS.md): entries it can't read are left out of results (so a page can come back short), and hidden fields are `null` in GraphQL and absent from REST.
- **IP allowlist:** a token can be limited to IPv4/IPv6 addresses and CIDR ranges (**⋯ → Restrict IP addresses…**). Requests from elsewhere answer 403 `IP_NOT_ALLOWED`, and such a token can't run live queries or read the change feed with `@zelto/client`'s `changes()`; use `GET /rest/v1/changes` instead. See [MANAGEMENT-API.md](./MANAGEMENT-API.md#ip-allowlists) for which client address counts behind proxies. Tokens are also created, listed and revoked over the [Management API](./MANAGEMENT-API.md).
- **Aliases:** a token can follow an environment alias such as `production` instead of one environment; it then reads whatever environment the alias points at, also after a promotion or roll back. See [Environments](./ENVIRONMENTS.md#aliases-and-promotion).
- **CORS:** any origin may call the API; it never uses cookies.

```bash
curl "$CONVEX_SITE_URL/graphql" \
  -H "Authorization: Bearer $ZELTO_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
  "query": "{ posts(first: 5, orderBy: publishedOn_DESC) { id title slug } }"
}'
```

## Public access without a token

Under **Settings → Public API**, someone with _Change settings_ and _Read content_ (and no [content rules or limited fields](./PERMISSIONS.md#what-a-limited-role-cant-set-up)) can make models of an environment readable by anyone, each in the stages chosen (usually PUBLISHED only). A request without a token names the project by its slug, and optionally the environment by API ID or [alias](./ENVIRONMENTS.md#aliases-and-promotion) (the primary one otherwise), as URL parameters or headers:

```bash
curl "$CONVEX_SITE_URL/graphql?project=demo&environment=main" \
  -H "Content-Type: application/json" \
  -d '{"query":"{ posts(first: 5) { title slug } }"}'
curl "$CONVEX_SITE_URL/rest/v1/posts?project=demo"
# or: -H "X-Zelto-Project: demo" -H "X-Zelto-Environment: main"
```

Such a request is read-only. Its GraphQL schema and OpenAPI document contain only the public models: other models, references to them, the asset library queries and mutations aren't there. A stage that isn't public for a model answers `FORBIDDEN`, a model that isn't public is unknown (REST: `NOT_FOUND`), REST `populate` leaves references to non-public entries as ids, and mutations or REST writes answer `UNAUTHENTICATED` (401). With nothing public, every tokenless request answers 401 as before. Changes are recorded in the audit log.

## Limits

Every GraphQL, REST and MCP request (each message of an [MCP](./MCP.md) batch) counts against a rate limit: its token's, or for public requests its client IP's (`CF-Connecting-IP`, `X-Real-IP`, or the last `X-Forwarded-For` entry, which the proxy in front of the deployment adds). Past the limit the API answers HTTP **429** with a `Retry-After` header (seconds) and the code `RATE_LIMITED`. GraphQL requests also have a size cap (HTTP 413, `REQUEST_TOO_LARGE`) and a nesting cap (HTTP 400, `QUERY_TOO_DEEP`; introspection fields don't count). Each limit is an environment variable of the Convex deployment (`npx convex env set NAME value`), read on every request:

| Variable                           | Default  | Meaning                                                                                                                                                                              |
| ---------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ZELTO_RATE_LIMIT_TOKEN`           | `600`    | Requests per minute per API token (a token bucket: up to a minute's worth at once). `0` turns it off.                                                                                |
| `ZELTO_RATE_LIMIT_PUBLIC`          | `120`    | Requests per minute per client IP without a token. `0` turns it off.                                                                                                                 |
| `ZELTO_RATE_LIMIT_PUBLIC_SEMANTIC` | `60`     | [Semantic search](./SEMANTIC-SEARCH.md#costs-and-limits) lookups per minute per client IP without a token, and ten times that for all addresses per environment. `0` turns both off. |
| `ZELTO_MAX_REQUEST_BYTES`          | `100000` | The largest GraphQL request: the POST body, or the GET URL. `0` turns it off.                                                                                                        |
| `ZELTO_GRAPHQL_MAX_DEPTH`          | `10`     | How deeply a query may nest fields (`posts { author { name } }` is 3), through fragments too. `0` turns it off.                                                                      |

Sign-in attempts are limited per user by Convex Auth's password component (5 attempts, then one a minute); the Studio shows `RATE_LIMITED` with the wait.

## Caching

`GET` reads are cacheable: published, tokenless reads carry `Cache-Control: public, s-maxage=…`, a strong `ETag` (send it back as `If-None-Match` for a `304`), and surrogate keys (`Surrogate-Key`, `Cache-Tag`) that Zelto purges when the content changes. Drafts, previews, mutations and `POST` requests are never cached. See [CACHING.md](./CACHING.md) for the rules, the keys and the optional edge Worker.

## Queries

For a model `Post` (plural `Posts`):

| Field                                                                                        | Returns                                                         |
| -------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `post(where: PostWhereUniqueInput!, stage, locales, release)`                                | One entry by `id` or by a unique field, or `null`.              |
| `posts(where, orderBy, first, last, skip, after, before, stage, locales, release)`           | A page of entries.                                              |
| `postsConnection(where, orderBy, first, last, skip, after, before, stage, locales, release)` | A page as a Relay connection: `edges`, `pageInfo`, `aggregate`. |

A singleton `Settings` gets one field, `settings(stage, locales, release)`.

- **`release`** reads the stage as it will be once that release runs (the [release perspective](./PUBLISHING.md#release-perspective)): its publishes read from the draft, its unpublishes are hidden. It needs a token that can read `DRAFT`.
- **`stage`** defaults to the token's default stage: `DRAFT` for preview tokens, `PUBLISHED` otherwise. The token must be allowed to read the stage. The `Stage` enum lists every stage of the environment, custom stages like `QA` included (see [Stages](./PUBLISHING.md#stages)).
- **`locales`** is the fallback chain, e.g. `locales: [de, en]`; a localized field takes its value from the first locale that has one. Without it, the `Zelto-Locales` request header's chain is read (`Zelto-Locales: de, en`), else the environment's default locale and its fallbacks. Locale codes with `-` are written with `_` (`pt_BR`); the header takes either form, and an unknown code there answers 400 `BAD_REQUEST`. A token whose role limits reading skips the locales of the chain that [it can't read](./PERMISSIONS.md#content-rules).
- **`first`** defaults to 25 and is capped at 100; `skip + first` can't exceed 1,000. **`last`** takes the last entries instead (not together with `first`), and **`after`** / **`before`** take cursors (see [Pagination](#pagination-and-connections)).
- **`orderBy`** takes `createdAt`, `updatedAt`, `publishedAt` or any filterable field, with `_ASC` or `_DESC`. The default is `updatedAt_DESC`, or with a [`_search`](#filters) filter the best matches first.
- **`segments`** (once a model has [variants](./VARIANTS.md)) is the reader's segments by API ID, most specific first: entries with a published variant for one of them show its values. Entries of models with variants also have `variant` (the variant shown) and `variants(segments:)`.

### Pagination and connections

`postsConnection` returns the page Relay style, and the list field takes the same cursors:

```graphql
{
  postsConnection(first: 10, orderBy: publishedOn_DESC, after: $cursor) {
    edges {
      cursor
      node {
        id
        title
      }
    }
    pageInfo {
      hasNextPage
      hasPreviousPage
      startCursor
      endCursor
      pageSize
    }
    aggregate {
      count
      capped
    }
  }
}
```

- Page forwards with `first` and `after: pageInfo.endCursor`, backwards with `last` and `before: pageInfo.startCursor`. `skip` counts from the cursor. A page knows whether entries lie on both sides of it.
- **Cursors are opaque** and belong to the query that made them (the model and its `orderBy`; another order answers `BAD_REQUEST`). They mark a position in the order rather than an offset, so a cursor stays valid when entries around it are published, unpublished or deleted: the next page starts after where the cursor's entry was. They're plain strings in the URL, so GET requests with cursors are cached like any other (see [Caching](./CACHING.md)).
- **Without filters**, ordered by `updatedAt` or by a filterable field that isn't localized, pages read straight from the index, so cursors page through any number of entries, past the 1,000 that `skip` reaches. With filters, other orders or a `release`, the matches (up to 1,000, as for every filtered read) are sorted and the cursor is a place in that order. With `_search` and no `orderBy`, the cursor follows the relevance order.
- **Short pages.** Entries the token can't read ([content rules](./PERMISSIONS.md)) are passed over before `skip` and `first` count, and a page reads at most 1,000 index rows (`posts(first, skip)` checks at most 1,000 entries, and may come back short too). Past that it comes back short, even empty, with `hasNextPage` (`hasPreviousPage` going backwards) and a cursor to go on from. That cursor stops working (`BAD_REQUEST`) once the entry the page stopped at changes: start the list again.
- **`aggregate { count }`** counts the entries matching `where` (paging aside), only the ones the token can read. It's exact up to 1,000; past that it reads 1,000 and `capped` is true. It's computed only when asked for.

Every entry has `id`, `createdAt`, `updatedAt`, `publishedAt`, `stage`, `locale`, `localizations` and `documentInStages` (of the stages the caller reads), plus its fields:

| Field type                                     | GraphQL type                                                                                                                                                                         |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| String, Text, Markdown, Code, Slug, Email, URL | `String`                                                                                                                                                                             |
| Color                                          | `Color { hex rgba { r g b a } css }` (see below)                                                                                                                                     |
| Integer, Float, Boolean                        | `Int`, `Float`, `Boolean`                                                                                                                                                            |
| Date, Date & time                              | `Date` (`YYYY-MM-DD`), `DateTime` (ISO 8601, UTC)                                                                                                                                    |
| JSON                                           | `Json`                                                                                                                                                                               |
| Location                                       | `Location { latitude longitude distance(from: LocationInput!) }` (meters, see [GEO.md](./GEO.md))                                                                                    |
| Rich text                                      | `RichText { json html markdown text }`; with embeds `<Model><Field>RichText`, which adds `references` (entries), `assets` and `components` (see [Rich text](./RICH-TEXT.md))         |
| Enumeration                                    | the enumeration's enum type                                                                                                                                                          |
| Reference, Component                           | the target type, or a union `<Model><Field>Union` when several are allowed                                                                                                           |
| Asset                                          | `Asset`; `srcSet(widths:, transform:)` gives resized candidates for `srcset` (null without imgproxy, for non-raster files, for originals too large to resize and for withheld files) |
| Taxonomy                                       | `TaxonomyTerm { id apiId name taxonomy parent ancestors path }`                                                                                                                      |
| Remote data                                    | the source's prefixed type, e.g. `ShopProduct` (fetched, see [Remote content](./REMOTE-CONTENT.md))                                                                                  |
| External reference                             | `<Prefix><Type>Reference { id source type label record }`; `record` is fetched by id                                                                                                 |

List fields are lists. Fields are nullable, since drafts may lack required values. [Conditional fields](./SCHEMA.md#conditional-fields) are returned as stored, whether their condition shows them in the Studio or not.

**Colors** read in every form at once: `hex` (`#1e293b`, or `#1e293b80` with transparency, lowercase), `rgba { r g b a }` (0–255, alpha 0–1) and `css` (`rgb(30 41 59 / 0.5)`). The REST API returns the same object, at every depth: in components, and in the items of components embedded in rich text, with or without `populate`. (GraphQL's rich text `json` is the stored document, so colors in it are hex strings; its typed `components` list returns the object.) This replaced the plain hex string before any release (a breaking change for early adopters: select `accent { hex }` where you read `accent`). Writes, filters and webhooks still use the hex string; REST writes also take the object back.

**Deprecated fields** ([SCHEMA.md](./SCHEMA.md#deprecation)) carry `@deprecated(reason: "…")` in the schema, so GraphiQL, codegen and typegen flag them; they keep returning their values. The REST OpenAPI document marks them `deprecated: true`.

**Versions.** Every publish that changes the stage records a version of the entry, numbered across stages (`revision`); publishing content the stage already holds records none. For API tokens (not [public reads](#public-access-without-a-token)), entries have:

- `history(stage, first, skip): [EntryVersion!]!`: the published versions, newest first, in the stages the token can read: `{ revision stage locales createdAt }`, where `locales` are the locales that publish copied. `first` defaults to 25, at most 100.
- `version(revision: Int!): EntryVersionData`: one version with `data` (its values by field apiId, as JSON; references and assets as ids) in the entry's `locales` chain with fallbacks, like the entry itself. A locale the revision didn't publish keeps its earlier published text. `null` when there's no such revision, or the token can't read its stage or [versions](./PERMISSIONS.md).

```graphql
{
  post(where: { slug: "hello" }, locales: [de, en]) {
    history {
      revision
      stage
      locales
    }
    version(revision: 1) {
      locale
      data
    }
  }
}
```

Versions older than the environment's [version retention](./PUBLISHING.md#version-history) are deleted; it keeps them forever by default.

A [taxonomy](./TAXONOMIES.md#taxonomies-mod-07-ft-17) field returns its terms: `name` follows `locales`, `path` is the term apiIds from the root down (`tech/web/frontend`). Writes take term apiIds or ids. Entries of a [hierarchical](./TAXONOMIES.md#hierarchies-mod-16) model also have `parent`, `children` (in order), `ancestors` (top level first, for breadcrumbs) and `path` (`/docs/guides/install`, from the slugs, in the stage read). Entries are moved in the tree in the Studio; the Content API reads the structure but doesn't change it.

**Components** return their component type (or the field's union) with an `id: ID!`: the item's stable id, the same in every locale. Translated components read like the rest of the entry: in a shared block list, each block's localized fields follow `locales` field by field; a localized block list is the first locale in `locales` that has blocks. With `locales: [de, en]`, a page whose second block has no German heading yet:

```graphql
{
  page(where: { slug: "home" }, locales: [de, en]) {
    blocks {
      ... on Hero {
        id
        heading
      }
    }
  }
}
```

```json
{
  "blocks": [
    { "id": "cmp_k3j9x0abc123", "heading": "Willkommen" },
    { "id": "cmp_7fz1m2qq0d9w", "heading": "Our story" }
  ]
}
```

REST returns the same items as `{ "id", "component", "data" }`, and writes take them back in that shape; see [Translating components](./LOCALIZATION.md#translating-components).

**Rich text** is a ProseMirror JSON document (`json`), also rendered as `html`, `markdown` (with GitHub tables) and plain `text`. Documents may hold paragraphs, headings 1–6, bold, italic, underline, strikethrough, inline code, links (to http(s) and mailto addresses, or paths starting with `/`, `#` or `?`), lists, quotes, code blocks, horizontal rules, line breaks, tables and the embeds the field allows; writes with anything else are rejected. Embeds ([Rich text](./RICH-TEXT.md)):

- **Entries** of chosen models (Schema → field → Embeddable models): `{ "type": "embed", "attrs": { "entryId": "…" } }`; the field's `references` resolves them in the stage and locales being read. `html` and `markdown` leave them out.
- **Assets** (Embed assets, with allowed file types and asset rules): `{ "type": "assetEmbed", "attrs": { "assetId", "alt", "caption" } }`; the field's `assets` lists them (`url(transform:)`, `srcSet`). `html` renders a `<figure>` with an `<img>` (alt text, `srcset` when images are resized, size, lazy loading) and the caption; `markdown` an image. Files held back for their location check are left out.
- **Components** (Embeddable components), a block or inline: `{ "type": "componentEmbed" | "inlineComponentEmbed", "attrs": { "id", "component", "data" } }` with the component's apiId and its fields by apiId; the field's `components` returns them typed, in document order. `html` (and `markdown`) render `<div data-component="Callout" data-id="cmp_…" data-props="{…}"></div>` (`<span>` inline) for a script or framework to hydrate.

Render embeds your way with `richTextToHtml(json, { renderEmbed, assets, renderAsset, renderComponent })` or the React and Solid `RichText` components of `@zelto/client`. REST `populate` expands embeds in place: `attrs.entry`, `attrs.asset`, and components' `data`.

## Assets

Files live in each environment's asset library (**Assets** in the Studio): upload by dropping, pasting or choosing files, or import one from a URL. A file that's already in the library (same SHA-256) isn't stored again; the existing asset is used. Image sizes are read from the file, and the Studio stores a tiny blurred preview (`lqip`) and the dominant color. Alt text and titles are per locale; a **focal point** (click the image in the asset's details) sets where crops center. Asset fields can be limited to file types (`image/*`, `application/pdf`, …) and to [file sizes and image dimensions](./SCHEMA.md#asset-rules), which the API enforces on every write (`assetRule` errors). Assets aren't staged: every stage reads the same library. Folders, tags, usage, replacing files and private assets: [ASSETS.md](./ASSETS.md).

```graphql
{
  post(where: { slug: "hello" }) {
    coverImage {
      url(transform: { width: 1200, height: 630, format: WEBP })
      alt
      width
      height
      lqip
      dominantColor
      focalPoint {
        x
        y
      }
    }
  }
  assets(
    kind: IMAGE
    where: { folder: "Marketing/Banners", tags_contains_some: ["hero"] }
    first: 10
  ) {
    id
    fileName
    folder
    tags
    private
    url
  }
  asset(where: { id: "…" }) {
    fileName
    mimeType
    size
  }
}
```

`Asset` has `id`, `fileName`, `mimeType`, `kind` (`IMAGE`, `VIDEO`, `AUDIO`, `DOCUMENT`, `OTHER`), `size` (bytes), `width`, `height`, `alt` and `title` (in the first requested locale that has one), `lqip`, `dominantColor`, `focalPoint`, `createdAt`, `folder` (the library folder's path, like `Marketing/Banners`; null in the root), `tags`, `private` and `url`.

**Asset URLs.** `url` is the asset's stable URL, `{CONVEX_SITE_URL}/assets/{id}/{fileName}`: it redirects to the current file, so it keeps working when the file is replaced (cacheable for 5 minutes, `Surrogate-Key: a:{id}`). For a **private** asset (`private: true`), token reads get a signed URL instead, `{CONVEX_SITE_URL}/assets/signed/{id}/{fileName}?exp=…&sig=…`, valid for 15 minutes (`ZELTO_ASSET_URL_TTL_SECONDS`); transforms of private images are signed the same way. Tokenless reads never see private assets: their asset fields are `null`, and REST `populate` gives `null`.

**Asset filters.** `assets(where: …)` takes `folder` (a folder path; `""` for files outside folders) and `tags_contains_some` (assets with any of the tags), together with `kind`, `first` and `skip`. REST `populate` adds `folder`, `tags` and `private` to expanded assets.

**Image transforms.** `url(transform: { width, height, fit, format, quality, dpr, blur })` returns a signed [imgproxy](https://imgproxy.net) URL: `fit` is `COVER` (crop to fill, around the focal point; the default), `CONTAIN` or `STRETCH`; `format` is `WEBP`, `AVIF`, `JPG` or `PNG`. Zelto doesn't process images itself. Run imgproxy with a key and salt and set them on the Convex deployment:

```bash
docker run -p 8080:8080 \
  -e IMGPROXY_KEY=$KEY \
  -e IMGPROXY_SALT=$SALT \
  ghcr.io/imgproxy/imgproxy
npx convex env set IMGPROXY_URL https://img.example.com
npx convex env set IMGPROXY_KEY $KEY      # hex
npx convex env set IMGPROXY_SALT $SALT    # hex
# Optional: where imgproxy reaches the deployment's files, when that differs
# from their public URL (e.g. http://host.docker.internal:3210 for a local
# backend; imgproxy then also needs
# IMGPROXY_ALLOW_PRIVATE_SOURCE_ADDRESSES=true and
# IMGPROXY_ALLOW_LOOPBACK_SOURCE_ADDRESSES=true).
npx convex env set IMGPROXY_SOURCE_URL http://host.docker.internal:3210
```

Transforms of private images don't show imgproxy's address: the deployment fetches them itself. Set `IMGPROXY_INTERNAL_URL` and `IMGPROXY_SITE_SOURCE_URL` when the two reach each other under other names ([Assets](./ASSETS.md#private-assets)).

Without these settings, and for SVGs and files that aren't images, `url` returns the original file whatever the transform. Signed URLs can't be altered: imgproxy answers 403 to a changed size.

## Mutations

Tokens with write permissions (**Settings → API tokens**: create, update, delete, publish) can change content. Mutations go by `POST` only, write as the token (the audit log and webhooks show `token:<id>`), and validate exactly like the Studio. Every model gets:

| Mutation                                                                       | Needs                                  | Returns                                                                                    |
| ------------------------------------------------------------------------------ | -------------------------------------- | ------------------------------------------------------------------------------------------ |
| `createPost(data: PostCreateInput, locale)`                                    | create                                 | the new draft                                                                              |
| `updatePost(where, data: PostUpdateInput, locale)`                             | update                                 | the draft                                                                                  |
| `upsertPost(where, upsert: { create, update }, locale)`                        | create or update                       | the draft                                                                                  |
| `deletePost(where)`                                                            | delete                                 | the last draft; the entry moves to the trash ([soft delete](./CONTENT-LIFECYCLE.md#trash)) |
| `publishPost(where, locales, to)`                                              | publish                                | the entry in `to` (`PUBLISHED` by default)                                                 |
| `unpublishPost(where, locales, from)`                                          | publish                                | the draft                                                                                  |
| `schedulePublishPost(where, locales, to, at)`                                  | publish                                | `{ id action stage locales runAt status }`                                                 |
| `scheduleUnpublishPost(where, locales, from, at)`                              | publish                                | `{ id action stage locales runAt status }`                                                 |
| `moveToPostStep(where, step, comment, locales)`                                | update (publish if the step publishes) | the draft; `locales` moves locales of a [per-locale workflow](./WORKFLOWS.md#locales)      |
| `updateManyPosts`, `deleteManyPosts`, `publishManyPosts`, `unpublishManyPosts` | as above                               | `{ count, failed { id code message } }`                                                    |

Singletons have `upsert…`, `delete…`, `publish…`, `unpublish…`, `schedulePublish…` and `scheduleUnpublish…` without `where`.

- **`at`** is when a scheduled publish or unpublish runs: an ISO-8601 date-time in UTC, in the future. It runs as the token, which must still exist and be allowed to publish then (see [Scheduling](./PUBLISHING.md#scheduling)).
- **`where`** names one entry by `id` or a unique field, in the draft (or in `from` for unpublishing). Several drafts can share a unique value until they're published; then use `id`.
- **`to` / `from`** take any stage but `DRAFT`, custom stages included; unique fields are checked in that stage. The token must be able to read it.
- **`data`** holds field values by apiId. Fields left out keep their value; `null` clears one. Localized fields are written in `locale` (the default locale when left out). Asset fields take ids; rich text, location and JSON fields take the same JSON the queries return; colors take the hex string. Reference and component fields take [nested operations](#nested-operations). A slug left empty is filled from its source field or [template](./SCHEMA.md#slug-templates). JSON fields with a [JSON Schema](./SCHEMA.md#json-schema) reject values that don't match it, with `jsonSchema` errors whose paths point into the value (`settings.columns`).
- **Batches** change at most 50 entries that match `where` (`first` lowers that). Each entry succeeds or fails on its own, and a failed one is left unchanged. `updateMany…` takes `<Model>UpdateManyInput`: every field but references and components, which change one entry at a time.
- **One request, one transaction.** When a mutation field fails, nothing the request did is saved, other mutation fields and nested operations included; the response has the errors and `data: null`. An error while reading the result back (a field of the returned entry) doesn't undo the write.
- **Reading the result** needs read access to the stage it comes from, so a writing token must be able to read drafts.
- **Errors** carry the reason in `extensions.code`: `VALIDATION_FAILED` (with `details.errors`, one per field path), `UNIQUE_VIOLATION`, `SINGLETON_EXISTS`, `CONTENT_FROZEN` (a content freeze blocks the change; see [CONTENT-LIFECYCLE.md](./CONTENT-LIFECYCLE.md#content-freeze)), `NOT_FOUND`, `FORBIDDEN`, `BAD_REQUEST`. A failed nested operation names where it is in the input in `extensions.at` (e.g. `authors.create[1]`), and its message starts with it.
- **Publishing** reports every problem at once in one `VALIDATION_FAILED`: each published locale's validation (required fields included), reference rules (targets that no longer exist or aren't allowed), banned terms, and unique values another entry holds in the target stage (`code: "unique"`). A problem with a locale's own values has that `locale`; problems with shared values are listed once, without one. `details.locale` is the first locale with a problem.

```graphql
mutation {
  createPost(
    data: {
      title: "Hello"
      author: { connect: { id: "j97…" } }
      category: Guides
    }
  ) {
    id
    slug
  }
  publishPost(where: { slug: "hello" }) {
    stage
    publishedAt
  }
}
```

The playground runs mutations too, once per run, as you and with your permissions.

### Nested operations

Reference and component fields take operations on what they hold, in Hygraph's input shapes, so one mutation can create an entry with its related entries and blocks. The inverse field of a [two-way reference](./SCHEMA.md#two-way-references) takes the same operations: `updateAuthor(data: { posts: { connect: [{ where: { id: "…" } }], disconnect: [{ id: "…" }] } })` saves the posts it names, in the same transaction, at most 50 of them.

```graphql
mutation {
  createPost(
    data: {
      title: "Hello"
      author: { create: { name: "Ada", handle: "ada" } }
      tags: { connect: [{ slug: "news" }, { id: "k12…" }] }
      blocks: {
        create: [{ Hero: { heading: "Hi" } }, { Quote: { text: "…" } }]
      }
    }
  ) {
    id
  }
  updatePost(
    where: { slug: "hello" }
    data: {
      tags: {
        connect: [{ where: { slug: "launch" }, position: { before: "k12…" } }]
        disconnect: [{ slug: "news" }]
      }
      blocks: {
        update: [
          { Hero: { where: { id: "cmp_…" }, data: { heading: "Hello" } } }
        ]
      }
    }
  ) {
    id
  }
}
```

| Field          | Creating (`<Target>Create…InlineInput`) | Updating (`<Target>Update…InlineInput`)                                                                              |
| -------------- | --------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Reference      | `create` or `connect`                   | one of `create`, `connect`, `update`, `upsert`, `disconnect: true`, `delete: true`                                   |
| Reference list | `create: […]`, `connect: […]`           | `set`, `disconnect`, `delete`, `update`, `upsert`, `create`, `connect: [{ where, position }]`, applied in that order |
| Component      | `create`                                | one of `create` (replaces), `update`, `upsert`, `delete: true`                                                       |
| Component list | `create: […]`                           | `delete`, `update`, `upsert`, `create: [{ data, position }]`, applied in that order                                  |

- **`where`** names a related entry by `id` or a unique field (`<Model>WhereUniqueInput`), and a component item by its `id`. `update` and `delete` act only on entries and items the field holds; `upsert` changes the one `where` names, or creates it (a component item gets that `id`). Creating a list lists `create`d entries first, then `connect`ed ones. A new component item may bring its own `id` (`cmp_…`); items keep their ids through updates, so their translations stay attached ([Translating components](LOCALIZATION.md#translating-components)).
- **`position`** (`ConnectPositionInput`) is one of `before: id`, `after: id`, `start: true` or `end: true` (the default). Connecting an entry the list already has moves it.
- **`delete`** on a reference deletes the related entry (it moves to the [trash](./CONTENT-LIFECYCLE.md#trash)), after the entry itself is saved; `disconnect` only removes the reference.
- **Several allowed models or components** (union fields) name one per value: `{ Author: { … } }`, `{ Hero: { … } }`, in inputs named after the field (`PostBylineUnionCreateInput`). An item is updated as the component it is.
- Related entries are created and changed **in the mutation's `locale`**, as the token, through the same path as any write: validation, content permissions, freezes, workflows, the audit log, webhooks and the change feed. Each needs its own permission: `create` needs _create_, `update` and `upsert` _update_, `delete` _delete_.
- **Limits.** One mutation field can create, change or delete at most **50** related entries and name at most **500** by `where` (`QUERY_TOO_BROAD` beyond), which keeps a request with a few of them well inside one Convex transaction (16,000 written documents, 32,000 read). Component operations only change the entry's own value and don't count.
- **REST** has no nested operations: its writes take reference ids and component values as JSON. Use GraphQL to change related entries in one request.

## REST API

The same content, permissions and validation, as plain JSON over `{CONVEX_SITE_URL}/rest/v1` in the token's environment, or `{CONVEX_SITE_URL}/api/rest/v1/{env}` naming the environment by API ID or [alias](./ENVIRONMENTS.md) (`/api/rest/v1/production/posts`). On that path the environment must be the token's (another one answers 403, an unknown one 404); without a token it's the public reader's environment. The change feed and the search proxy stay at `/rest/v1`. Collections are named like the GraphQL list fields (`posts`); a singleton answers at its own name (`siteSettings`).

| Request                                                            | Does                                                                                                                           |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `GET /posts`                                                       | lists entries: `where` (JSON with the GraphQL where keys), `orderBy`, `first`, `last`, `skip`, `after`, `before`, `count`      |
| `GET /posts/{id}`                                                  | reads one entry                                                                                                                |
| `POST /posts`                                                      | creates a draft from the body, which is the fields (201)                                                                       |
| `PATCH /posts/{id}`                                                | changes the draft; fields left out keep their value                                                                            |
| `DELETE /posts/{id}`                                               | moves the entry to the trash (204); restorable for 30 days ([trash](./CONTENT-LIFECYCLE.md#trash))                             |
| `POST /posts/{id}/publish`                                         | publishes; the optional body is `{ "locales": […], "to": "PUBLISHED" }` (any stage but `DRAFT`); answers `unchanged`           |
| `POST /posts/{id}/unpublish`                                       | unpublishes; `{ "locales": […], "from": "PUBLISHED" }`                                                                         |
| `POST /posts/{id}/transition`                                      | moves to a workflow step: `{ "step": "IN_REVIEW", "comment"?, "locale"? or "locales"? }` ([workflows](./WORKFLOWS.md#locales)) |
| `GET /posts/{id}/versions`                                         | the entry's published versions, newest first (`first`, `skip`); tokens only                                                    |
| `GET /posts/{id}/versions/{revision}`                              | one version: `{ revision, stage, locale, locales, createdAt, fields }` in the `locale` chain                                   |
| `GET`, `PUT`, `DELETE /siteSettings`, `POST /siteSettings/publish` | the same for a singleton; `PUT` creates it, or changes it like `PATCH`                                                         |
| `GET /openapi.json`                                                | an OpenAPI 3.1 document of the environment, generated from its schema                                                          |
| `GET /search?q=…`                                                  | searches the environment's [external search engine](./SEARCH.md#search-proxy), when one is set up                              |

Reads take `stage`, `locale` (a comma-separated fallback chain; without it the `Zelto-Locales` header's), `select` (comma-separated field apiIds) and `populate` (0–2: how many levels of references and assets to expand into entries and asset objects with a `url`; taxonomy term ids become `{ id, apiId, name, path }`). Writes take `locale` for localized fields. Entries of a hierarchical model carry `hierarchy: { parent, ancestors, path }`. Once a model has [variants](./VARIANTS.md#rest), reads also take `segments` (the matching variant's values in `fields`, plus `variant`) and `variants` (the entries' variants, `*` for all). An entry looks like this:

```json
{
  "data": {
    "id": "j97…",
    "model": "Post",
    "stage": "PUBLISHED",
    "locale": "en",
    "createdAt": "2026-12-06T10:00:00.000Z",
    "updatedAt": "…",
    "publishedAt": "…",
    "localizations": ["en"],
    "documentInStages": ["DRAFT", "PUBLISHED"],
    "fields": { "title": "Hello", "slug": "hello", "author": "j98…" }
  }
}
```

The body of `POST`, `PATCH` and `PUT` is the fields themselves, keyed by apiId, not wrapped in `"fields"`. References and assets are ids:

```bash
curl -X PATCH "$CONVEX_SITE_URL/rest/v1/posts/j97…?locale=en" \
  -H "Authorization: Bearer $ZELTO_TOKEN" -H "Content-Type: application/json" \
  -d '{ "title": "Hello", "author": "j98…" }'
```

`PATCH /posts/{id}` and a singleton's `PUT` change only the fields sent; fields left out keep their values. A component field that is sent replaces all its items. Items sent without an `id` are new items with new `cmp_…` ids, so sending items without ids drops the old ones, their identity, and any translations attached to them. To change items in place, read the draft, change the values, and send the items back with their `id`s:

```ts
// With @zelto/management's content namespace
// (a plain fetch works the same way).
const draft = await zelto.content.get("siteSettings", {
  stage: "DRAFT",
  locale: "en",
});
const roles = draft.fields.roles.map((role) => ({
  ...role,
  title: role.title.trim(),
})); // ids kept
// same ids: same items
await zelto.content.upsert("siteSettings", { roles }, { locale: "en" });
```

Writes answer the entry. A token without `content:read` gets only its id: `{ "data": { "id": "…" } }`. (GraphQL takes `content:read` for every request.)

Publishing answers the entry in the target stage and `"unchanged"`: `true` when the stage already held exactly the draft's content (its shared fields and each published locale), in which case nothing is written, no version or revision is made and no `entry.publish` webhook fires. A changed draft, a locale not yet in the stage, or a first publish answers `false`.

```json
{
  "data": { "id": "j97…", "stage": "PUBLISHED", "fields": { … } },
  "unchanged": true
}
```

Lists add `"meta": { "first": 25, "skip": 0, "pageInfo": { "hasNextPage", "hasPreviousPage", "startCursor", "endCursor" } }` (`last` instead of `first` when paging backwards). Page on with `after=<endCursor>` (or `last` and `before=<startCursor>`): the cursors work as in [GraphQL](#pagination-and-connections). `count=true` adds `meta.count` and `meta.countCapped`. Errors are `{ "error": { "code", "message", "details" } }` with the status of their code: 400 `BAD_REQUEST` and `QUERY_TOO_BROAD`, 401 `UNAUTHENTICATED`, 403 `FORBIDDEN`, 404 `NOT_FOUND`, 405 `METHOD_NOT_ALLOWED`, 409 `UNIQUE_VIOLATION` and `SINGLETON_EXISTS`, 422 `VALIDATION_FAILED`, 423 `CONTENT_FROZEN`.

```bash
curl "$CONVEX_SITE_URL/rest/v1/posts?populate=1&where=%7B%22title_starts_with%22%3A%22H%22%7D" \
  -H "Authorization: Bearer $ZELTO_TOKEN"
```

## Two-way references

The inverse field of a [two-way reference](./SCHEMA.md#two-way-references) (`Author.posts` for `Post.author`) reads the entries of the owning model that point at the entry, in the stage and locales of the entry it's read on:

```graphql
{
  authors {
    name
    posts(where: { category: news }, orderBy: publishedOn_DESC, first: 3) {
      title
    }
    postsConnection(first: 10) {
      aggregate {
        count
      }
      pageInfo {
        hasNextPage
        endCursor
      }
      edges {
        node {
          title
        }
      }
    }
  }
}
```

A list takes the owning model's `where`, `orderBy`, `first`, `skip`, `after`, `before` and `last` (25 entries by default, most recently updated first) and has a `<field>Connection`; a single inverse field returns one entry or null. Reference filters (`posts_some`, `_every`, `_none`) and nested operations work on it. In REST the field holds ids (the latest 100 of a list), or entries with `populate`. Entries the token can't read aren't there, and a published read shows a link only once the entry holding it is published.

## Filters

`where` (the GraphQL argument, or the REST parameter as JSON) takes keys built from field apiIds, e.g. `title_contains_i`. Keys combine with AND; `AND`, `OR` and `NOT` take lists of nested filters. The GraphQL schema lists a model's keys as `<Model>WhereInput`, the OpenAPI document as `<Model>Where`.

| Keys                                                                                                         | On                                                                                | Match                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`, `id_in`                                                                                                | every entry                                                                       | the entry with that id, or one of the ids                                                                                                   |
| `createdAt_lt`, `_lte`, `_gt`, `_gte`; the same for `updatedAt` and `publishedAt`                            | every entry                                                                       | a date-time range                                                                                                                           |
| `field`, `field_not`, `field_in`, `field_not_in`                                                             | filterable fields                                                                 | equal, not equal, one of, none of                                                                                                           |
| `field_lt`, `_lte`, `_gt`, `_gte`                                                                            | filterable strings, numbers, dates and date-times                                 | a range                                                                                                                                     |
| `field_contains`, `_starts_with`, `_ends_with`, `_not_contains`, `_not_starts_with`, `_not_ends_with`        | String, Text, Markdown, Slug, Email and URL fields                                | text, case-sensitive                                                                                                                        |
| `field_contains_i`, `_not_contains_i`, `_starts_with_i`, `_ends_with_i`                                      | the same                                                                          | text, ignoring case                                                                                                                         |
| `field_contains`, `_not_contains`, `_contains_i`, `_not_contains_i`                                          | Rich text fields                                                                  | its plain text (what `text` returns), so `"Hello world"` matches across bold and links                                                      |
| `field_contains_some`, `_contains_all`, `_contains_none`                                                     | lists of text, numbers, booleans, dates, date-times, enumeration values or colors | the list holds one of, all of, or none of the values                                                                                        |
| `field_length`, `_length_gt`, `_length_lt`                                                                   | every list field                                                                  | how many items it holds (an empty field holds 0)                                                                                            |
| `field: { … }`                                                                                               | a component field                                                                 | its component matches the nested filter; `field: null` matches an empty field                                                               |
| `field_some`, `_every`, `_none: { … }`                                                                       | a list of components (blocks)                                                     | at least one, every (also true for none), or no component matches                                                                           |
| `field: { … }`, `field: null`                                                                                | a single reference field                                                          | the referenced entry matches the nested filter (`{}`: any entry); `null`: it references none                                                |
| `field_some`, `_every`, `_none: { … }`                                                                       | every reference field, single or list                                             | at least one, every (also true for none), or no referenced entry matches; `_some: {}` means "references one", `_none: {}` "references none" |
| `field_empty: true`, `false`                                                                                 | union references (several models) and fields of several components                | the field references or holds nothing, or something                                                                                         |
| `documentInStages_some`, `_every`, `_none: { … }`                                                            | every entry                                                                       | the entry's document in each stage it's in matches: `stage`, the model's filters and `compareWithParent`                                    |
| `_search`                                                                                                    | models with searchable fields                                                     | full-text search, see below                                                                                                                 |
| `field: "web"`, `_not`, `_in`, `_not_in`; `_contains_some`, `_contains_all`, `_contains_none` (lists)        | taxonomy fields (terms by apiId or id)                                            | that term exactly, or the listed terms                                                                                                      |
| `field_descendants_of: "tech"`                                                                               | taxonomy fields                                                                   | the term itself or any term below it                                                                                                        |
| `parent: "<entry id>"`, `parent: null`                                                                       | hierarchical models                                                               | the entry's children, or the top-level entries                                                                                              |
| `_descendants_of: "<entry id>"`                                                                              | hierarchical models                                                               | every entry below that one (not the entry itself)                                                                                           |
| `path: "/docs/guides"`                                                                                       | hierarchical models                                                               | the entry at that path in the stage read                                                                                                    |
| `field_distance_lt: { from: { latitude, longitude }, meters }`, `field_within: { north, south, east, west }` | filterable location fields                                                        | a point less than `meters` away, or inside the box; order by `field_distance_ASC`/`_DESC` (see [GEO.md](./GEO.md))                          |

```graphql
{
  posts(
    where: {
      title_contains_i: "launch"
      tags_contains_some: ["news"]
      tags_length_lt: 4
    }
  ) {
    title
  }
  seo: pages(
    where: { seo: { metaTitle_starts_with_i: "zelto", noIndex: false } }
  ) {
    title
  }
  heroes: pages(
    where: { blocks_some: { Hero: { heading_contains_i: "spring" } } }
  ) {
    title
  }
  found: posts(
    where: { _search: "rocket launch", publishedOn_gte: "2026-01-01" }
  ) {
    title
  }
  prose: posts(where: { content_contains_i: "convex" }) {
    title
  }
}
```

```bash
curl -G "$CONVEX_SITE_URL/rest/v1/pages" \
  -H "Authorization: Bearer $ZELTO_TOKEN" \
  --data-urlencode 'where={"_search":"spring","blocks_some":{"Hero":{"heading_contains_i":"sale"}}}'
```

**Component filters.** A component field that allows one component takes that component's filter (`<Component>WhereInput` in GraphQL, `<Component>Where` in OpenAPI). Every field of the component can be compared, with equality, `_in` and ranges too, whether or not it's marked filterable, and components nest. A field that allows several components (modular blocks) names the ones to match, each with its own filter: `{ Hero: { heading: "Hi" }, Quote: {} }` matches a Hero with that heading or any Quote, and `{}` matches any component (`<Model><Field>ComponentWhereInput` in GraphQL).

**Full-text search.** `_search: "rocket launch"` matches entries whose searchable fields (String, Text, Markdown, Slug and Rich text fields marked **Searchable** in the schema) hold every word, ignoring case and punctuation. Each word must be a whole word, except the last, which may be the start of one (`laun` finds "launch"), as you type. Localized fields are searched in the locales being read. It takes at most 16 words. A role's hidden fields (see [field access](./PERMISSIONS.md)) aren't searched.

- Without `orderBy`, the best matches come first: the search index ranks by how many of the words a field holds, how often, and how short it is. With `orderBy`, that order applies.
- `_search` combines with every other filter: the search finds the candidates and the other filters are checked on them. Only `id`, `id_in` and equality on a unique field narrow a query more; with one of those, `_search` is checked on the entries they name, and results take the default order (`updatedAt_DESC`). Inside `OR` and `NOT`, `_search` is checked on the entries the rest of the filter selects.

**How filters run, and their limits.** One top-level filter that an index answers picks the candidates: `id`/`id_in`, equality on a unique field, `_search`, then equality, `_in`, `_contains_some`, `_contains_all` or a range on a **filterable** field. Every other filter is checked on the candidates once they're loaded. Text, case-insensitive, rich text, length and component filters never use an index, even on filterable fields. Without an index filter, every entry of the model in the stage is a candidate.

- A request that would check more than 1,000 entries fails with `QUERY_TOO_BROAD` (HTTP 400 over REST) instead of answering with part of the result. So does an index filter matching more than 1,000 entries, or a `_search` whose words appear in more than 1,000 (the search index finds entries holding any of the words; fewer, rarer words find fewer). Add an equality, list or range filter on a filterable field, or a `_search`.
- Equality, `_in`, range filters and `orderBy` need a **filterable** field: String, Slug, Email, URL, numbers, booleans, dates, date-times and enumerations can be marked filterable (Schema → field). Taxonomy fields are always filterable.
- Geo filters (`_distance_lt`, `_within`) on filterable location fields are answered by the geo index, like equality on a filterable field ([GEO.md](./GEO.md)).
- Taxonomy and hierarchy filters are indexed equalities, so they pick candidates like equality on a filterable field: `_descendants_of` looks up one index row per tagged term and ancestor (see [how it stays fast](./TAXONOMIES.md#taxonomies-mod-07-ft-17)).
- A role's hidden fields can't be filtered on (`BAD_REQUEST`), and entries the role can't read match nothing.
- Reference filters with a nested filter (`author: { … }`, `authors_some: { … }`) drive when no index filter does: the referenced entries matching the nested filter are found first (with their own index filters), then the entries referencing them, through the reverse references. `_every`, `_none` and empty nested filters can't drive; they're checked on the candidates. Reference and stage filters may read at most 1,000 entries besides the candidates, and the reverse references at most 4,000 rows; past that they fail with `QUERY_TOO_BROAD`.
- Reference and stage filters nest at most 3 levels deep (`author: { team: { lead: { … } } }`); deeper ones are refused with `BAD_REQUEST`. `_similar` can't be inside them.

**Reference filters.** A reference field takes the referenced model's filter (`<Model>WhereInput` in GraphQL, `<Model>Where` in OpenAPI), with every key that model offers, its own reference filters included, so filters follow references both ways and nest. A field that references several models (a union) names the models to match, each with its own filter, like modular components: `related_some: { Author: { name: "Ada" }, Category: {} }` matches an Author named Ada or any Category, and `{}` matches any entry (`<Model><Field>UnionWhereInput` in GraphQL, `<Model><Field>UnionWhere` in OpenAPI). Referenced entries are read in the same stage and locales as the query, and the ones the reader can't read there (missing from the stage, left out by a [content rule](./PERMISSIONS.md), or not public for requests without a token) count as not referenced, exactly as the API returns them (`null`); a role's hidden fields of the referenced model can't be filtered on. Without a token, filters through models that aren't public don't exist.

**Stage filters.** `documentInStages_some: { stage: PUBLISHED }` matches entries that also have a document in PUBLISHED; `_every` needs every stage the entry is in to match (every entry is in DRAFT, so `{ stage: PUBLISHED }` alone matches none), and `_none` none of them (Hygraph's semantics). The filter is checked on the entry as it is in each stage, so it can also hold the model's own filters: read DRAFT and find what is published under an old title with `documentInStages_some: { stage: PUBLISHED, title: "Old title" }`. `compareWithParent: { outdated_to: true }` matches a stage's document that is outdated next to the stage read: its content differs from it, in any locale as the reader sees it, and it was last changed earlier. Read DRAFT and `documentInStages_some: { stage: PUBLISHED, compareWithParent: { outdated_to: true } }` finds the drafts with unpublished changes. It compares content as well as update times (Hygraph compares only `updatedAt`), so a save that changed nothing doesn't count. Stages the reader can't read (a token's other stages; for requests without a token, stages a model isn't public in) are left out.

```graphql
{
  byAda: posts(where: { author: { name_contains: "Ada" } }) {
    title
  }
  coreTeam: posts(where: { coAuthors_some: { team: { name: "Core" } } }) {
    title
  }
  noNews: posts(where: { related_none: { Category: { label: "News" } } }) {
    title
  }
  unrelated: posts(where: { related_empty: true }) {
    title
  }
  changedSincePublished: posts(
    stage: DRAFT
    where: {
      documentInStages_some: {
        stage: PUBLISHED
        compareWithParent: { outdated_to: true }
      }
    }
  ) {
    title
  }
  neverPublished: posts(
    stage: DRAFT
    where: { documentInStages_none: { stage: PUBLISHED } }
  ) {
    title
  }
}
```

**Semantic search.** `_similar: { text: "…" }` (or `_similar: "…"` over REST) finds the entries closest in meaning; `_similar: { id: "…" }` finds entries like that one, which is left out. `threshold` (-1 to 1) drops weaker matches and `limit` (default 50, at most 200) caps how many of the closest the other filters see. Without `orderBy` the closest come first. Entries of searchable models also have `related(first:, models:)` in GraphQL. Both need semantic search set up and turned on (`SEMANTIC_SEARCH_DISABLED`, HTTP 409, otherwise), work at the top level of a filter only, and run over the HTTP endpoints only: live queries answer `SEMANTIC_SEARCH_UNAVAILABLE`. See [SEMANTIC-SEARCH.md](./SEMANTIC-SEARCH.md).

## JavaScript client and live queries

`@zelto/client` sends the same requests over the deployment's Convex connection, and can keep a query live: the callback runs again whenever the content the query read changes.

```ts
import { createClient, richTextToHtml } from "@zelto/client";

const zelto = createClient({
  url: "https://happy-otter-123.convex.cloud",
  token,
});

const { posts } = await zelto.request<{ posts: { title: string }[] }>(
  "query ($locales: [Locale!]) { " +
    "posts(first: 5, locales: $locales) { title } }",
  { locales: ["de", "en"] },
);

const subscription = zelto.subscribe("{ posts { title } }", undefined, (data) =>
  render(data),
);
subscription.unsubscribe();
```

Errors reject (or reach `onError`) as a `ZeltoError` with the GraphQL `errors` and a `code`. `richTextToHtml`, `richTextToMarkdown` and `richTextToPlainText` render a rich text field's `json`; the HTML escapes text and keeps only http(s), mailto and relative links. Pass `renderEmbed` to draw embedded entries from `references` (escape what you output with `escapeHtml`), `assets` for embedded assets, and `renderComponent` for embedded components. `@zelto/client/react`, `@zelto/client/solid` and `@zelto/client/vue` export a `RichText` component that takes the field as queried and overrides any node, mark or embed ([Rich text](./RICH-TEXT.md#rendering-on-a-site)).

### HTTP client

`createHttpClient` sends queries to the GraphQL endpoint with `fetch`, as cacheable `GET` requests, and [mutations](#mutations) as `POST` requests. Use it where pages render on a server: it opens no WebSocket, a framework's `fetch` options pass through, and each read comes with its [surrogate keys](./CACHING.md#surrogate-keys). It is also the client that writes: the live client runs Convex queries, which answer a mutation with `BAD_REQUEST`.

```ts
import { createHttpClient } from "@zelto/client";

const zelto = createHttpClient({
  url: "https://happy-otter-123.convex.site", // the HTTP actions URL
  token, // or { project: "demo" } for public reads
  // passed to every fetch; any framework's options
  fetchOptions: { next: { revalidate: 60 } },
});

const data = await zelto.request(HOME, { locales: ["de", "en"] });
const { data, cacheTags, maxAge, etag } = await zelto.query(
  HOME,
  { locales: ["en"] },
  {
    fetchOptions: { cache: "no-store" }, // this request's, over the client's
  },
);
```

- `cacheTags` are the keys of the content the query read (`entry:<id>`, `m:<modelId>`, …): tag a cached copy with them, and drop it when a [webhook's `cacheTags`](./WEBHOOKS.md#cache-tags) name one. `cacheTagsOf(response)` reads them from any response. Draft and stega reads have none.
- `maxAge` is the response's `s-maxage` when shared caches may keep it, else null.
- `stega: true` asks for visual editing's source marks (preview tokens only), `fetch` replaces the global one (SvelteKit's `event.fetch`), and a query too long for a URL goes as a `POST`, which is never cacheable.
- Both clients take the same typed documents. To keep a server-rendered page current, `onContentChange(client, query, variables, onChange)` follows a query with the live client in the browser and calls back when its result changes: refresh the route there (`router.refresh()`, `invalidateAll()`, `refreshNuxtData()`, a reload).

The [framework starters](./STARTERS.md) read this way.

**Typed queries.** [`zelto typegen`](./TYPEGEN.md) checks your queries against the schema and generates their types: write them with the generated `graphql()` and `request`/`subscribe` infer the data and check the variables (`await zelto.request(POST, { slug })`). For the REST API, `createRestClient<RestCollections>({ url, token })` reads collections with `list(collection, options)` and `get(collection, id?)`, typed by the generated content types.

[`examples/starter`](../examples/starter) is a TanStack Start site built this way, with typed queries.

## Change feed

Every content change of an environment is recorded in order: entries created, their drafts updated, published, unpublished, deleted (moved to the trash), restored and purged, and assets uploaded, changed and deleted. A static build, search indexer or warehouse reads what changed since its last run instead of everything.

```bash
curl "$CONVEX_SITE_URL/rest/v1/changes?limit=100" \
  -H "Authorization: Bearer $ZELTO_TOKEN"
# then, with the cursor it returned:
curl "$CONVEX_SITE_URL/rest/v1/changes?since=$CURSOR" \
  -H "Authorization: Bearer $ZELTO_TOKEN"
```

```json
{
  "data": [
    {
      "cursor": "jx78…300.42",
      "type": "entry",
      "action": "publish",
      "id": "j97e…",
      "model": "Post",
      "stages": ["PUBLISHED"],
      "locales": ["en"],
      "at": "2026-12-08T10:15:00.000Z"
    }
  ],
  "cursor": "jx78…300.42",
  "hasMore": false
}
```

- **Changes, not content.** Each change names the entry (or asset), its model, the stages and locales it touched (`locales: null` means all of them) and when it happened. Read the entries themselves with GraphQL or REST; an entry that's gone answers `null` or 404.
- **Paging.** `limit` is 100 by default and at most 500. Pass the response's `cursor` as `since` next time; without `since`, the feed starts at the oldest change kept. `hasMore` says more changes are waiting already. Store the cursor after you've handled a page, and a crash only repeats work.
- **What a token sees.** Only changes in the stages it reads: a PUBLISHED-only token sees publishes, unpublishes and deletes of published entries, not draft edits. A token following a custom role's [content rules](./PERMISSIONS.md) doesn't see entries the rules hide, judged on the entry's content in that stage (for an unpublish or delete, on what's left: the trashed copy or the draft; for a purge, only rules without conditions). Left-out changes still move the cursor, so a page can come back short, even empty, with `hasMore: true`. Requests without a token can't read the feed.
- **Ordering.** Changes are numbered per environment in the order their writes committed, with no gaps: every change takes the next number from one counter row in the same transaction as the write. Convex runs writes serializably, so two writes that take a number at once conflict and one of them retries; a reader at number N has therefore seen every change before N. The cost is that content writes in one environment serialize on that row, so an environment's write throughput is bounded by how fast single-row commits go (hundreds per second), however many writers there are.
- **Retention.** Changes are kept for 30 days (the `ZELTO_CHANGES_RETENTION_DAYS` deployment variable changes it) and purged hourly. A cursor older than that answers `CURSOR_EXPIRED` (HTTP 410): sync everything again, then read on from the cursor of a request without `since`. A cursor is tied to its environment, so after an alias is promoted to another environment an alias-scoped token's old cursor answers `CURSOR_EXPIRED` too.
- **GraphQL** has the same feed as `changes(since: String, first: Int)`, returning `{ changes { cursor type action id model stages locales at } cursor hasMore }` (tokens and the playground; not public requests). As a live query it updates when changes arrive.
- **JavaScript:** `@zelto/client` reads it as an async iterator. A token with an [IP allowlist](./MANAGEMENT-API.md#ip-allowlists) answers `IP_NOT_ALLOWED` there; use the REST endpoint.

```ts
for await (const change of zelto.changes({ since: savedCursor })) {
  await reindex(change);
  savedCursor = change.cursor;
}
// Keep listening:
// zelto.changes({ since, follow: true, pollIntervalMs: 5000, signal })
```

A change to one of an entry's [variants](./VARIANTS.md#caching-and-the-change-feed) is a change of the entry with `variant` set to the variant's id (also in GraphQL's `ContentChange.variant`); other changes don't have the key.

Schema changes aren't in the feed, and neither is content that a schema change deletes (a deleted model or field); copying an environment doesn't fill the copy's feed.

## Persisted queries

Register the queries a frontend sends, and it can send just their id: the SHA-256 of the query's exact text, as 64 lowercase hex characters. URLs stay short and cacheable, and with **lockdown** nothing else runs.

- **Register** them under **Settings → Persisted queries** (_Change settings_), with `zelto queries push ./queries/*.graphql`, or with the management API: `POST /management/v1/persisted-queries` with `{ "queries": [{ "query": "…", "name"?: "…", "hash"?: "…" }], "prune"?: true }` and a token with _Change settings_. A `hash` that doesn't match its query answers `HASH_MISMATCH`; registering a query again only renames it; `prune` deletes the environment's other queries. `GET /management/v1/persisted-queries` lists them.
- **Run** one with `GET /graphql?id=<sha256>&variables=…` (or `id` in a POST body), or Apollo's persisted-query extension: `extensions: { persistedQuery: { version: 1, sha256Hash } }`, as JSON in a GET's `extensions` parameter or in a POST body. An id nobody registered answers `PERSISTED_QUERY_NOT_FOUND` (HTTP 404, message `PersistedQueryNotFound`, which Apollo's link answers by resending the full query). Sent along with a query, the id must be that query's hash, else `PERSISTED_QUERY_HASH_MISMATCH` (400).
- **Lockdown** (a switch per environment, under Settings → Persisted queries) lets API tokens and public requests run only registered queries, queries and mutations alike: sent by id, or as the exact registered text. Anything else answers `PERSISTED_QUERY_REQUIRED` (HTTP 403). The Studio's playground isn't affected while it runs as you (as a token or as the public it is, like any other client), and neither are the REST API, the MCP server and the change feed. Turning it on or off is recorded in the audit log.

```bash
curl "$CONVEX_SITE_URL/graphql?id=42d021f1…397a" \
  -H "Authorization: Bearer $ZELTO_TOKEN"
```

## Schema downloads and llms.txt

For tools and AI agents, each environment describes its own API, as the caller sees it: with a token, its environment and stages (fields its role hides are left out of `llms.txt`); without one, `?project=<slug>&environment=<apiId>` and only the [public](#public-access-without-a-token) models.

- `GET /graphql/schema.graphql`: the GraphQL schema as SDL, the same schema introspection returns.
- `GET /rest/v1/openapi.json`: the REST API's OpenAPI 3.1 document.
- `GET /llms.txt`: a Markdown guide for language models: how to authenticate, the endpoints, stages and locales, every model with its fields and types, an example GraphQL query and REST call per model, enumerations and error codes.

```bash
curl "$CONVEX_SITE_URL/llms.txt" -H "Authorization: Bearer $ZELTO_TOKEN"
curl "$CONVEX_SITE_URL/graphql/schema.graphql?project=demo&environment=main"
```

The playground's **Schema** panel has an **Endpoints** menu that copies these URLs.

## Previews

**Settings → Previews** holds, per model, the URLs where a site shows an entry, e.g. `https://example.com/blog/{slug}?locale={locale}&preview={token}`. A placeholder is the apiId of one of the model's single text, number, date, boolean or enumeration fields, or one of `{id}`, `{locale}`, `{stage}`, `{token}`, `{model}` and `{environment}`. Values are URL-encoded.

`{token}` is a **preview token**: an API token that can read every stage, defaults to `DRAFT` and expires. Use it in place of the site's own token for that visit, and the site's queries return drafts without changes. With the live client, saving a draft in the Studio updates the page at once.

Adding a URL takes _Change settings_. Adding one with `{token}` or a field in it, or giving it another address, also takes _Read content_ and a role without [content rules or limited fields](./PERMISSIONS.md#what-a-limited-role-cant-set-up); an API token must read every stage too.

- The entry editor's **Preview** opens the URL in a sheet that slides up from the bottom, sized as a desktop, tablet or phone. At half height the editor above stays usable, so you can edit, save and watch the page change; drag the sheet or press its handle to fill the screen. Its token lasts two hours and is renewed while the preview is open.
- **Share** copies a link with its own token, valid for an hour, a day or a week, for people without a Studio account. Active links are listed under **Settings → Previews**, where their creator or a project admin can revoke them.

Preview tokens don't appear under API tokens. Expired ones are deleted every hour.

## Playground

**API playground** in the Studio is a GraphiQL-style console for every API of a project. It's built on the Studio's own editor rather than GraphiQL itself, which is a React app.

**Endpoints.** Two switches choose the API: **Content** or **Management**, as **GraphQL** or **REST**. The Management GraphQL tab runs against [`/management/graphql`](./MANAGEMENT-API.md#graphql). The REST consoles take a method, a path, query parameters, headers and a body; the Content one suggests the environment's paths and their parameters from its OpenAPI document (as the chosen identity sees it), the Management one from the endpoints in [MANAGEMENT-API.md](./MANAGEMENT-API.md#rest), which publishes no OpenAPI document.

**Editors.** The query editor completes and checks against the schema of the chosen identity, shows a field's type, description and deprecation on hover, and opens it in the docs with a ⌘/Ctrl-click. Variables complete the query's declared variables; headers complete the API's own. **Prettify** (⇧⌘P / Ctrl+Shift+P) reprints the query and the JSON. A document with several operations gets a picker for the one to run. **Run** is ⌘↵ / Ctrl+Enter, anywhere on the page.

**Docs.** The right panel switches between the response, a docs explorer (root types, every type with its fields, arguments, enum values and deprecations, and a search over types and fields) and the schema as SDL, with the **Endpoints** menu of [schema downloads](#schema-downloads-and-llmstxt).

**Run as.** Requests run as one of three identities, and the picker shows what the chosen one may do:

- **You**: your Studio session, over the WebSocket. Every stage is readable, query results update as content changes, and mutations run once with your role's permissions. Content GraphQL only: the Management and REST APIs take API tokens, not sessions.
- **API token**: over HTTP, exactly as a client would. Paste a token (it stays in the tab's memory), or create a **temporary token** on the spot: choose a scope (read published content, read every stage, read and write content, or everything you can do, for the Management API) and an expiry from 15 minutes to 24 hours. Creating one takes _Change settings_, like every token, and it never holds more than your own role does. It's an ordinary API token: listed and revocable under Settings → API tokens, recorded in the audit log, and deleted once expired. You can have 10 at once in a project: one more ends the oldest. They end when your role in the project changes. Existing tokens can't be picked from a list, because their secrets are stored hashed.
- **Public**: over HTTP without a token, limited to what the environment [makes public](#public-access-without-a-token); the schema and docs shrink to match.

**Read context.** The controls beside the identity set what a Content API read asks for, as the argument or header the API takes: the **environment or alias** (your session reads it directly; public requests send `X-Zelto-Environment`; a token always reads its own), the **stage**, **segments** and **release perspective** (added as `stage`, `segments` and `release` arguments to root fields that don't set them; `stage` and `segments` parameters in the REST console), the **locale chain** (the `Zelto-Locales` header) and **stega** (`X-Zelto-Stega`, GraphQL reads with a token or as you).

**Response.** The body is JSON with folding (collapse all, expand all, copy), with the status, timing and size. HTTP runs also show the response headers, with what the caching headers mean, the surrogate keys, and the edge cache's `X-Zelto-Cache` status when the request went through the [edge Worker](./CACHING.md#the-edge-worker). Queries go as `GET`, so they're cacheable like a frontend's. **Copy as** gives the request as cURL, `fetch` or `@zelto/client` code, with `$ZELTO_TOKEN` in place of the secret.

**Saved queries and history.** The sidebar lists the project's saved queries, with search, folders and tags, and this browser's last 50 runs. A saved query holds the request, its variables, headers and read context, for any of the four endpoints; it never holds who runs it, and a request carrying an `Authorization` header or an API token anywhere is refused. Everyone who can read content keeps personal ones; **shared** ones are listed for the whole project and take _Change settings_ to create, change, share or delete. Each change of the request keeps the earlier one (the newest 20) under **Versions…**, to restore. **Copy link** gives a URL that opens the query: for anyone in the project when it's shared, for you alone otherwise. **Save as persisted query** registers the open query as a [persisted query](#persisted-queries) and copies its id.

## Errors

Errors follow the GraphQL format, with a code in `extensions.code`: `UNAUTHENTICATED` (missing, unknown, expired or revoked token, including preview tokens; HTTP 401), `FORBIDDEN` (the token can't read that stage, or lacks the permission a mutation needs), `IP_NOT_ALLOWED` (403, the token's IP allowlist doesn't include the client), `QUERY_TOO_BROAD`, `QUERY_TOO_DEEP` (400), `REQUEST_TOO_LARGE` (413), `RATE_LIMITED` (429, see Limits), `BAD_REQUEST`, the persisted query codes `PERSISTED_QUERY_NOT_FOUND` (404), `PERSISTED_QUERY_HASH_MISMATCH` (400) and `PERSISTED_QUERY_REQUIRED` (403, lockdown), `CURSOR_EXPIRED` (410, the change feed), and the write errors listed under Mutations.
