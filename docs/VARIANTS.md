# Variants and segments (PERS-01)

Variants personalize content without duplicating entries. A **segment** is an audience, like _VIP customers_ or _Students_. An entry of a model with variants can have **variants**: each targets one or more segments and gives them its own values for the model's **variant fields**, for example a different headline and discount. Readers say which segments they're in, and the content API answers with the matching variant's values over the entry's own.

## Segments

Segments belong to an environment. Manage them under **Settings → Segments** (Content group); that takes the `settings:write` permission, and anyone who can read content can list them. A segment has:

- a name, like _VIP customers_;
- an API ID, like `vip_customers`: a letter, then letters, digits or underscores. Reads name segments by it;
- an optional description, for editors choosing segments.

Renaming a segment's API ID, or deleting a segment, changes what reads answer, so the environment's cached reads are purged ([CACHING.md](./CACHING.md)). Variants that targeted a deleted segment keep their other segments; one left with none matches no read until it gets one.

The same page sets **variants per entry**: 30 by default, from 1 to 100. Lowering the limit doesn't delete variants; entries above it can't get new ones.

## Schema

Variants are switched on per model and per field, through changesets like every schema edit (schema builder, `zelto.config.ts`, the Model Copilot):

| Setting          | Where | Rules                                                                                                                                                                                                         |
| ---------------- | ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `variants: true` | model | Models and singletons, not components. `variant` and `variants` become reserved field API IDs in the model.                                                                                                   |
| `variant: true`  | field | Only in a model with variants. Not on unique fields, and only on self-contained types: string, text, markdown, slug, rich text, int, float, boolean, date, datetime, JSON, color, location, enum, email, URL. |

References, components, assets, taxonomy terms and remote fields can't vary: the API tracks them in reverse lookups ("where used", reference filters) that follow the entry, not its variants. Rich text can vary; what it embeds must exist and be allowed, as in the entry. Files it embeds count in the asset's **Used in**; entries it embeds don't count in "where used".

In the Studio, the model's settings have a **Variants** switch, and a variant-capable field gets a **Variant field** switch. In `zelto.config.ts`:

```ts
defineModel({
  apiId: "Offer",
  variants: true,
  fields: [
    {
      apiId: "headline",
      type: "string",
      required: true,
      localized: true,
      variant: true,
    },
    { apiId: "discount", type: "int", variant: true },
    { apiId: "slug", type: "slug", unique: true, filterable: true },
  ],
});
```

Turning variants off for a model deletes every entry's variants. Turning `variant` off for a field, or changing its localization, drops its values from the variants. Both count as destructive and need confirming; the clean-up runs in the background in batches.

## Variants of an entry

A variant has its own draft and its own copy in each stage it's published to, beside the entry's documents, which variants never change. It holds values only for the variant fields it **overrides**; every other field, and every variant field it leaves alone, shows the entry's value. A localized variant field has a value per locale, like the entry's fields.

In the entry editor, a switcher above the fields shows **Base entry** and each variant, with a dot for its status, and **+ Add variant** (pick segments and, optionally, a name). With a variant open:

- each variant field shows the entry's value until you press **Override**; the **×** beside an overridden field goes back to the entry's value;
- the fields that don't vary are under **From the entry**, read-only;
- **Save draft** (or ⌘S), **Publish variant** and the ⋯ menu (**Unpublish variant**, **Delete variant**) act on the variant; the bar at the top still acts on the entry. **Edit segments** changes its segments and name.

The sidebar's **Variants** card counts them and lists each with its status; a click opens it.

Writes follow the same rules as the entry's:

- **Permissions.** Adding, editing and deleting a draft variant takes `content:update`; publishing, unpublishing, and deleting a published variant or changing its segments also take `content:publish`, and the role's stage limits apply.
- **Content rules** apply as to the entry: edits are judged on the entry as the variant shows it, publishing and unpublishing on the entry's content in each locale the variant has content in (all of them, or the ones named). Where the entry has nothing in that locale, on its shared values with the variant's. A variant with only shared values is judged in every locale of the entry. A list of locales to publish or unpublish names at least one, each configured in the environment; without a list it's every locale. Renaming a variant, changing its segments and deleting it need Update in the locales the variant's draft has; for a published variant, changing its segments also needs Publish, and deleting it Unpublish, in each stage it's in. A variant is read only where the role can read the entry, both as it is and as the variant shows it. Field access applies to the variant's fields ([PERMISSIONS.md](./PERMISSIONS.md)).
- **Freezes and workflows.** A freeze on the model's drafts or stages freezes its variants too. A workflow step that locks the entry locks its variants; publishing a variant needs the same workflow step (or override role) as publishing the entry, in per-locale workflows for the variant's locales.
- **Validation.** Values are checked like the entry's: types, validations and, when publishing, required fields. A required field the variant overrides must have a value; one it leaves alone falls back to the entry. Publishing also checks the entry as the variant shows it in the stage (a conditional field the variant's values make required, say; problems the entry has there anyway don't block the variant), the entries its rich text embeds, and the brand kit's banned terms when the kit blocks them. Every problem, in every published locale, comes back at once, and the variant editor lists them like the entry editor ([PUBLISHING.md](./PUBLISHING.md#when-publishing-is-blocked)).
- **The entry first.** A variant can be published to a stage only when the entry is in it. Unpublishing the entry hides its variants there too (they come back if it's published again); deleting it deletes them.
- **Limit.** An entry can't have more variants than the environment allows (`VARIANT_LIMIT`).

Every publish records a version of the variant (one per document, like the entry's). Segments aren't staged: a published variant targets new segments as soon as they're saved, so changing them follows the rules of publishing it (permission, stage limits, freezes, workflow).

## Reading variants

### Which variant applies

Reads pass the reader's segments as API IDs, **most specific first**. For each entry of a model with variants:

1. the first segment in the list that a variant of the entry (published in the stage read) targets wins;
2. among the entry's variants targeting that segment, the first one in the entry's order (oldest first) applies.

Only that one variant applies, merged over the entry: its overridden fields replace the entry's, the others stay. Localized variant fields follow the locale chain within the variant; a variant without a value in any of the chain's locales leaves the entry's value. Unknown segments are ignored. Filters, ordering and `_search` use the entries' own values; the variant only changes what's shown. Segments apply to every entry of the read, referenced entries included.

### GraphQL

Once a model has variant fields, every entry query takes `segments`:

```graphql
{
  offer(where: { slug: "spring" }, segments: ["vip_customers", "students"]) {
    headline # the matching variant's headline, else the entry's
    discount
    variant {
      id
      name
      segments
    } # the variant shown; null for the entry's own values
  }
  offers {
    headline
    variants(segments: ["students"]) {
      id
      segments
      headline
      discount
    } # without segments: all
  }
}
```

`variants(segments:)` lists the entry's variants in the stage read: those targeting any of the segments, best match first, or all of them in order. Each `<Model>Variant` has `id`, `name`, `segments`, `updatedAt`, `publishedAt`, `localizations` and the variant fields; a field it doesn't override is `null`.

The [live client](./CONTENT-API.md#javascript-client-and-live-queries) runs GraphQL, so `segments` works there too.

### REST

```sh
curl "$SITE/rest/v1/offers/<id>?segments=vip_customers,students" \
  -H "Authorization: Bearer $TOKEN"
# or variants=*
curl "$SITE/rest/v1/offers?variants=students" -H "Authorization: Bearer $TOKEN"
```

- `segments` (comma-separated, most specific first) merges the matching variant into `fields` and adds `variant: { id, name, segments, updatedAt, publishedAt, localizations }`, or `variant: null` when none matched.
- `variants` lists the entry's variants with their own `fields`: those targeting any of the given segments, or all with `*`.

The OpenAPI document describes both parameters once a model has variant fields.

### Caching and the change feed

Segments travel in the URL (GraphQL `GET` queries and variables, REST query parameters), so each set of segments is its own cache entry; there is no segment header to `Vary` on. Responses carry the same surrogate keys as without segments (`entry:<id>` for each entry read).

Every variant change is a change of its entry in the [change feed](./CONTENT-API.md#change-feed), with `variant` set to the variant's id: creating and editing one record a DRAFT change, publishing and unpublishing one a change in that stage. A change in a published stage purges `entry:<id>` and `m:<modelId>`, like publishing the entry ([CACHING.md](./CACHING.md#purges)). Publishing, unpublishing and deleting a variant send the `variant.publish`, `variant.unpublish` and `variant.delete` [webhooks](./WEBHOOKS.md#events), and show in the entry's [activity feed](./COLLABORATION.md) ("published variant VIP to Published").

### Clones and bundles

[Environment clones](./ENVIRONMENTS.md) and project copies carry the segments, the variant limit and, with content, every entry's variants with their documents in every stage (and their versions with **Version history**); segments are matched by apiId. [Export bundles](./IMPORT-EXPORT.md) (version 3) hold the segments in `environment.json` and each entry's `variants`, leaving out what the exporter's role can't read; `zelto import` adds the missing segments first, then recreates the variants through the same checks as the Studio, publishing them where they were published.

## Not covered yet

- Scheduled publishing and releases act on entries, not on variants.
- Variants have no version compare or restore in the Studio; their versions are recorded for both.
