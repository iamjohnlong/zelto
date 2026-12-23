# Remote content

Zelto can read data from other APIs and serve it next to your own content (FED-01..03, FT-18, FT-21). You set up **remote sources** per environment, then use them in three ways:

- **Remote fields** (`remote`, **Remote data** in the Studio): a field with no stored value. It's fetched from the source when the entry is read, using values of the entry.
- **External references** (`externalReference`): a field that stores a record picked from the source, such as a Shopify product, as `{ source, type, id, label? }`. The API returns the stored id and the record fetched by that id.
- **Top-level remote fields**: Query fields that pass a request straight through to the source, such as `shopifyProducts(first: 10)`.

## Remote sources

Manage sources under **Settings → Remote sources**. Everyone who can read settings sees the list (name, kind, host, type prefix, cache TTL and whether debug logging is on; without `settings:write`, only the origin of a source's URL is given out); adding, editing and deleting need `settings:write`. A source receives the entry values its requests name, so adding and editing one, its secrets included, also take `content:read` and a role without [content rules or limited fields](./PERMISSIONS.md#what-a-limited-role-cant-set-up). **Add source** starts a blank REST or GraphQL source, or one from a [preset](#presets), which asks only for the preset's inputs. **Edit** opens the source in a sheet whose header shows its id (`rsc_…`, what [schema-as-code](./SCHEMA-AS-CODE.md#remote-data-and-external-references) fields name) and the fields that read it. Its tabs:

- **Connection:** name, type prefix, URL, timeout, headers, secrets, OAuth client credentials, and caching and limits with **Clear cache**.
- **Types:** the SDL editor and, for GraphQL sources, [Import from introspection](#sdl).
- **Picker & Query fields:** external types and top-level fields, each with its [request](#requests-and-templates).
- **Test request** and **Debug log**: see [Debugging](#debugging).

**Save source** saves everything but the secrets and the debug switch, which take effect at once. A source's secrets go only to the origins (scheme, host and port) they were saved for: when its URL or token URL moves to another one, the **Connection** tab asks for every secret again, and they're saved with the source. A source has these settings:

| Setting                   | What it does                                                                                                                                                                                                      |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Kind                      | `rest` or `graphql`.                                                                                                                                                                                              |
| URL                       | REST: the base URL that request paths are appended to. GraphQL: the endpoint. Only `http` and `https` are allowed.                                                                                                |
| Headers                   | Sent with every request. A value can read a secret with `{{secrets.<name>}}`, e.g. `Authorization: Bearer {{secrets.apiKey}}`.                                                                                    |
| Secrets                   | Write-only values, sealed with AES-256-GCM under `ZELTO_ENCRYPTION_KEY` (the same mechanism as the SSO client secret, see [SSO.md](./SSO.md)). The API only ever returns a secret's name and a hint (`••••1234`). |
| OAuth client credentials  | Optional `tokenUrl`, `clientId`, the name of the secret that holds the client secret, and `scope`. Zelto fetches a bearer token, keeps it sealed until it expires, and sends it as `Authorization`.               |
| Type prefix               | Added to the source's types in the Content API (`Shopify` turns `Product` into `ShopifyProduct`), so they can't collide with your models.                                                                         |
| SDL                       | The source's types, in GraphQL SDL.                                                                                                                                                                               |
| Top-level fields          | Query fields that pass through to the source.                                                                                                                                                                     |
| External types            | For each type you can pick records of: a search request, a lookup request, and paths to the record's id, title and image.                                                                                         |
| Debug                     | Logs each request and response, with secrets redacted, to the source's **Debug log** tab. The newest 50 are kept.                                                                                                 |
| Timeout                   | 500 ms to 30 s.                                                                                                                                                                                                   |
| Cache TTL, stale-if-error | See [Caching and limits](#caching-and-limits).                                                                                                                                                                    |
| Rate limit                | Requests per minute to this source. 0 turns the limit off.                                                                                                                                                        |

Zelto sets the headers `Host`, `Connection`, `Content-Length`, `Transfer-Encoding`, `Content-Type` and `User-Agent` itself, so a source can't.

A source can't be deleted while fields still read it (the ⋯ menu's **Delete source** says which ones). Its SDL can't drop a type that a field uses either. Cloning an environment copies its sources with the same ids, so the cloned fields keep working. Export bundles carry the fields but not the sources, because sources hold secrets: create the source in the target environment first, then point the fields at it.

Secrets are set in the **Connection** tab: a name and a write-only value. The list shows each secret's name and hint, copies its `{{secrets.<name>}}` placeholder, and can replace or remove it; a secret the OAuth settings use can't be removed.

### SDL

The SDL describes the JSON a source returns, using object types, enums and scalars. These rules apply:

```graphql
type Product {
  id: ID
  title: String
  price: Float
  images: [Image]
}
type Image {
  url: String
  alt: String
}
```

- The built-in scalars are `ID`, `String`, `Int`, `Float` and `Boolean`. `JSON` means any value. Any other scalar you declare (`scalar Decimal`) is passed through unchanged.
- Fields take no arguments: the request decides what is fetched.
- `!` is accepted but not enforced. Remote data is untrusted, so every remote value can be null.
- Interfaces, unions, input types and directives aren't supported.

For a GraphQL source, **Import from introspection** (in the **Types** tab) runs an introspection query against the saved endpoint. It turns the root types you name, plus the types they reach within the depth you set (2 by default, at most 4), into SDL that replaces the editor's text; review it, then save. Interfaces become object types; union fields and field arguments are left out.

### Requests and templates

A request is one of these:

- **REST:** `method` (`GET` or `POST`), a `path` appended to the URL, and an optional JSON `body`.
- **GraphQL:** a `query` document and a JSON `variables` template.

Both take an optional `resultPath`, which picks the value out of the response (for GraphQL, out of `data`). The path is dot-separated; a numeric key indexes into a list, and `[]` maps the rest of the path over a list. For example, `products.edges[].node` gives a list of nodes.

Placeholders available in templates:

| Where            | Placeholders                                                                                                            |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Remote fields    | `{{doc.<apiId>}}` (any stored field of the same model or component), `{{doc.id}}`, `{{locale}}` (the first locale read) |
| Top-level fields | `{{args.<name>}}`, `{{locale}}` (the default locale)                                                                    |
| External search  | `{{query}}` (the picker's search text), `{{locale}}`                                                                    |
| External lookup  | `{{id}}`, `{{locale}}`                                                                                                  |
| Header values    | `{{secrets.<name>}}`                                                                                                    |

In a path, filled-in values are URL-encoded, and a request whose path would have a `.` or `..` segment is refused (`REMOTE_URL_REFUSED`). In a JSON template, a placeholder that is a whole string, `"{{doc.price}}"`, becomes the value with its JSON type (`null` when it's missing). Any other placeholder becomes JSON-escaped text, so it works inside a string such as `"id:\"{{id}}\""`, and works bare for numbers.

## Remote fields

In the schema builder, choose **Remote data**, then the source, what it **Returns** (one record, or a list with _List_) and the request: a method and path for a REST source, a query and variables for a GraphQL source. The form lists the placeholders the model's fields give. **Preview with an entry** picks one of the model's entries and makes the request, as it stands in the form, for that entry's saved draft in the default locale (it needs `schema:write`, since it can send any request to the source). A remote field:

- stores nothing, can't be set (writes that include it fail with `VALIDATION_FAILED`), and can't be required, unique, filterable, searchable or localized;
- reads per locale through `{{locale}}`.

In the entry editor, a remote field is a read-only card with the data fetched for the entry's saved draft in the locale being edited, as a key/value tree, and the source it came from. It's fetched again when the draft is saved or the locale changes (cached responses are reused); **Refresh** bypasses the cache. A failing source shows its error code and message in the card. A new entry shows its data once it's saved. Content lists never fetch: their remote columns show a dash.

## External references

Choose **External reference**, then the source and a **Record type**: one of the source's external types, so the type needs a search and a lookup request (in the source's **Picker & Query fields** tab). The stored value is checked for its shape only: Zelto doesn't call the source when an entry is saved. Lists of references are allowed.

In the entry editor, **Choose record** (or **Add record** for a list) opens a picker that searches the source as you type, with each record's title, id and image. A picked record is stored with its title as `label`, and shows that label, its type and its id; the label isn't kept in sync with the source, so **Refresh the label** fetches the record by id and stores its current title. Lists can be reordered and records removed. Content lists show the stored labels.

## In the APIs

**GraphQL.** Remote fields have the source's prefixed type. An external reference is `<Prefix><Type>Reference { id source type label record }`, where `record` is fetched by id. Top-level fields sit on `Query`; a model's own query keeps its name when there's a clash. Top-level fields are available to API tokens and members, not to public (tokenless) reads.

**REST.** Remote fields are always in an entry's `fields` (leave them out with `select`). An external reference returns its stored value; with `populate=1` or more it also has a `record`. Failures are listed under `remoteErrors: [{ path, code, message }]`.

**Errors.** When a source fails, its field is null, with an error at that path: `REMOTE_HTTP_ERROR`, `REMOTE_TIMEOUT`, `REMOTE_UNREACHABLE`, `REMOTE_INVALID_JSON`, `REMOTE_RATE_LIMITED`, `REMOTE_URL_REFUSED`, `REMOTE_SECRET_MISSING`, `REMOTE_AUTH_FAILED`, `REMOTE_TOO_LARGE`, `REMOTE_SHAPE` (a list where one value was expected, or the reverse), or `REMOTE_SOURCE_MISSING`. The rest of the query is unaffected.

**Live queries and mutations.** Convex subscriptions (`@zelto/client` live queries) and mutation responses don't fetch remote data. Remote fields and `record` there are null with `REMOTE_UNAVAILABLE`; an external reference's stored `id`, `source`, `type` and `label` are still returned. Read remote data from the HTTP endpoints. The same applies to the Studio's GraphQL playground, which runs as a live query.

### How remote fields resolve

The Content API runs each request in one Convex query, which reads one consistent snapshot, and Convex queries can't fetch. So the HTTP endpoints work in rounds:

1. The query runs. Every remote field it reaches renders its call and records it, and resolves to null for now.
2. The HTTP action makes the recorded calls. Identical calls are made once and calls run in parallel, through the cache and the rate limits.
3. The query runs again with the results, and graphql-js resolves the fields (aliases, fragments and errors included) from them.

A third round covers content that changed in between. Anything still missing after it is null with `REMOTE_NOT_LOADED`. A request with no remote fields runs once.

## Caching and limits

Responses are cached per (source, request) in the `remoteCache` table, keyed by the SHA-256 of the request:

- **TTL** (`cacheTtlSeconds`, 300 by default, 0 turns caching off): the response is reused while it's fresh.
- **Stale-if-error** (`staleIfErrorSeconds`, a day by default, at most 7 days): when the source fails, is rate-limited or times out, a cached response this far past its TTL is served instead of an error.
- **Clear cache** on the source drops its cached responses. An hourly job prunes responses older than the longest stale window.
- **Rate limit:** a token bucket of `rateLimitPerMinute` per source (the Rate Limiter component). Calls over the limit get a stale response or `REMOTE_RATE_LIMITED`.
- **Size:** responses over `ZELTO_REMOTE_MAX_BYTES` (1 MB by default) fail with `REMOTE_TOO_LARGE`. Responses over 900 KB aren't cached.

Zelto uses its own cache table instead of the Action Cache component: stale-if-error and a per-source "Clear cache" need the expiry time and the source on each row, which that component doesn't expose.

## Presets

The presets read products that live in a commerce platform. To keep them in Zelto instead and take payments with Stripe Checkout, see [Selling with Stripe Checkout](./STRIPE-CHECKOUT.md).

**Settings → Remote sources → Add source** offers three commerce presets. A preset asks only for its inputs (secret inputs are stored as secrets of the same name) and is configuration only: everything it fills in stays editable.

| Preset        | Inputs                                                  | What it sets up                                                                                                                                                               |
| ------------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shopify       | store domain, Storefront access token (secret)          | A GraphQL source (Storefront API) with `Product` types, `shopifyProducts(first:)`, `shopifyProduct(handle:)`, and product search and lookup                                   |
| commercetools | region, project key, client id, client secret (secret)  | A GraphQL source with an OAuth client-credentials token (`view_products:<project>`), `ProductProjection` types, `commercetoolsProducts(text:, limit:)`, and search and lookup |
| Stripe        | secret key (secret; a restricted read-only key is best) | A REST source with `Product` and `Price`, `stripeProducts(limit:)`, `stripePrices(product:)`, and product search and lookup                                                   |

A second source made from the same preset gets numbered type prefixes and top-level field names, so the two don't clash.

## Security

- Requests go only to `http`/`https` URLs, never with credentials in the URL. Private, loopback and link-local addresses are refused, including `localhost`, `*.local`, `*.internal`, `10/8`, `172.16/12`, `192.168/16`, `127/8`, `169.254/16` (cloud metadata), `fc00::/7` and `fe80::/10`. Redirects are followed by hand, at most 3, and each target is checked the same way. A redirect to another origin gets none of the source's headers but `Accept`, `Accept-Language` and `User-Agent`, and is refused when it would send a body on.
- Host names are resolved before each request, and the request is refused when any address they resolve to is private; the connection then goes to the checked address, so a name can't be switched to a private address between the check and the request ([SECURITY.md](./SECURITY.md#outbound-requests)).
- For local development against a mock server, set `ZELTO_REMOTE_ALLOW_PRIVATE=1` on the deployment (`npx convex env set ZELTO_REMOTE_ALLOW_PRIVATE 1`). Unset it again afterwards (`npx convex env remove ZELTO_REMOTE_ALLOW_PRIVATE`); never set it in production. While it's set, the source's sheet shows **Private addresses allowed**.
- `scripts/dev/mock-remote.mjs` is such a mock: `node scripts/dev/mock-remote.mjs` serves a small product API on `http://127.0.0.1:4545` (`GET /products?q=`, `GET /products/:id`) that wants the header `x-api-key: dev-key-0123456789`. Point a REST source at it with that header read from a secret, an SDL `Product { id title price currency inStock image tags }`, and an external type `Product` (search `/products?q={{query}}` with result path `items`, lookup `/products/{{id}}`, image path `image`).
- Secrets need `ZELTO_ENCRYPTION_KEY` (at least 32 random characters); without it the **Secrets** form says so and can't store any. Changing the key makes stored secrets unreadable (`REMOTE_SECRET_UNAVAILABLE`); set them again.
- Debug logs redact headers that read secrets, the OAuth token, and any secret value that appears in a URL, body or response. People who may change settings but not read all of the project's content see each call's method, status, outcome and duration, not its URL, headers, bodies or error.

## Debugging

Turn on **Debug logging** in a source's **Debug log** tab (it's saved at once) to log each call: what asked (`graphql`, `rest`, `test`, `search`, `preview`, `introspect`), method, URL, headers, body, status, the first 8 KB of the response, the outcome (`ok`, `cached`, `stale`, `error`, `rateLimited`) and the duration. Each entry expands to its redacted headers, body and response; **Clear log** empties it. Turn it off when you're done.

The **Test request** tab renders a request (method and path, or query and variables) with sample variables for `{{query}}`, `{{id}}`, `{{doc.*}}` and `{{args.*}}`, makes it with the saved settings, bypassing the cache, and shows the response, its outcome and its duration. Save your changes first to test them.
