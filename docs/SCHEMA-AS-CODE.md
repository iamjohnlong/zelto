# Schema and settings as code

`@zelto/cli` keeps an environment's schema, and its settings (locales, stages, custom roles, webhooks, workflows and preview URLs), in `zelto.config.ts`, next to your code. The Studio and the config produce the same changes, so you can switch between them: pull what the Studio changed, edit, plan, apply.

## Setup

1. In the Studio, under **Settings → API tokens**, create a token for the environment. Give it **Change the schema (for the CLI)** to apply schema changes, **Change settings (for the CLI)** to apply settings, and **Edit custom roles (for the CLI)** to apply roles. Reading the schema needs no write permission; reading settings needs settings:read (which settings:write includes). A token that follows a role with [content rules or limited fields](./PERMISSIONS.md#what-a-limited-role-cant-set-up) can't apply schema changes or custom validators.
2. Point the CLI at the deployment's HTTP actions URL (the same one the Content API uses) and the token:

```sh
export ZELTO_URL=https://your-deployment.convex.site
export ZELTO_TOKEN=zlt_…
```

`--url` and `--token` override the variables; `--config <path>` picks another file than `zelto.config.ts`.

## Commands

| Command       | Does                                                                                                                                                                                                                                                                                                               |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `zelto pull`  | Writes the environment's schema and settings to the config file (settings only when the token can read them). Refuses to overwrite an existing file without `--force`; with it, replaces those sections and keeps the rest of the file as written (`typegen`, `prune`, settings the token can't read, other code). |
| `zelto plan`  | Lists what `apply` would change, schema first, then settings: `+` adds, `~` changes, `-` deletes. Says so when nothing would.                                                                                                                                                                                      |
| `zelto apply` | Makes the environment match the config. Changes that delete or move content need confirmation: type the environment's name, or pass `--yes` (needed where nobody can type, like CI).                                                                                                                               |

`apply` sends each plan with what it was made against: the schema version, and a hash of every settings section it changes. If someone changed them in the meantime, it's refused and you plan again. Schema changes are recorded as a changeset from code; settings changes run through the same checks as the Studio's, all or nothing, and every change is in the audit log as made by the token.

`zelto typegen` writes TypeScript types of the content and of your GraphQL queries, from the environment or from the config's models; see [TYPEGEN.md](./TYPEGEN.md). Its settings live in the config's `typegen` section.

## The config

```ts
import { defineConfig } from "@zelto/cli";

export default defineConfig({
  enumerations: [{ apiId: "Category", values: ["News", "Guides"] }],
  models: [
    {
      apiId: "Post",
      titleField: "title",
      fields: [
        { apiId: "title", type: "string", required: true, localized: true },
        { apiId: "slug", type: "slug", unique: true, slugSource: "title" },
        {
          apiId: "category",
          type: "enum",
          enumeration: "Category",
          filterable: true,
        },
        { apiId: "author", type: "reference", models: ["Author"] },
      ],
    },
    {
      apiId: "Author",
      titleField: "name",
      fields: [{ apiId: "name", type: "string" }],
    },
  ],
});
```

- Models, fields, enumerations and taxonomies refer to each other by apiId: `models` and `components` (reference and component fields), `enumeration`, `taxonomy`, `slugSource`, `titleField`.
- **Two-way references** ([SCHEMA.md](./SCHEMA.md#two-way-references)): give the referenced model a reference field with `inverseOf: "Post.author"` (the owning field as `Model.field`); its `models` follow from it. `pull` writes it that way. Removing the owning field from the config removes its inverse fields too, so remove both lines.
- Left out, flags are off, `visibility` is `readWrite`, `kind` is `model`, display names come from the apiId (`publishedOn` → "Published on") and `pluralApiId` is the English plural.
- **Ids.** `pull` writes an `id` on everything. With ids, changing an apiId in the config is a rename that keeps content. Without one, an element is matched to the live schema by apiId, and a changed apiId reads as a delete and an add. One config can describe several projects: elements without ids match each project's schema by apiId.
- A config that names something it doesn't define, or names a model, field, enumeration, taxonomy or value twice, is refused before anything is sent, as is a schema the changeset engine rejects.
- **Field settings** ([SCHEMA.md](./SCHEMA.md#field-settings)): `placeholder`, `aiInstructions`, `deprecated` and `deprecationReason`; `slugTemplate` by apiId (`"{category.slug}/{title}"`); `jsonSchema` as an object (`{ type: "object", required: ["columns"] }`); `codeLanguage`; `assetRules` (`{ maxBytes: 2_000_000, minWidth: 1200, aspectRatio: "16:9" }`). `pull` writes them all. A field's `migrationValue` fills existing entries when the plan makes the field required (`plan` shows it as `(fills empty entries with …)`); `pull` never writes it, since it isn't schema.

## Taxonomies and hierarchies

[Taxonomies](./TAXONOMIES.md) are declared with `defineTaxonomy` (or a plain object in `taxonomies`), and a `type: "taxonomy"` field names its taxonomy by apiId. A model with `hierarchical: true` gives its entries a parent and an order among siblings.

```ts
import { defineConfig, defineTaxonomy } from "@zelto/cli";

export default defineConfig({
  taxonomies: [
    defineTaxonomy({ apiId: "Topics", description: "What a page is about" }),
  ],
  models: [
    {
      apiId: "DocPage",
      hierarchical: true,
      titleField: "title",
      fields: [
        { apiId: "title", type: "string", required: true },
        {
          apiId: "slug",
          type: "slug",
          unique: true,
          filterable: true,
          slugSource: "title",
        },
        {
          apiId: "topic",
          type: "taxonomy",
          taxonomy: "Topics",
          filterable: true,
          leafOnly: true,
        },
      ],
    },
  ],
});
```

| Key                                                   | On              | Means                                                                                                             |
| ----------------------------------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------- |
| `taxonomies: [{ apiId, displayName?, description? }]` | the config      | taxonomy definitions; like `enumerations`, the list is the whole set, so a live taxonomy it leaves out is deleted |
| `taxonomy: "Topics"`                                  | taxonomy fields | the taxonomy whose terms the field takes (required); the field must be `filterable`                               |
| `leafOnly: true`                                      | taxonomy fields | only terms without children may be picked                                                                         |
| `rootTerm: "trm_…"`                                   | taxonomy fields | only this term and the ones below it: the term's id, from the Studio (terms are data)                             |
| `hierarchical: true`                                  | models          | entries get a parent; turning it off is destructive (every entry goes back to the top level)                      |

**Terms aren't in the config.** Terms are data: they change often, a taxonomy can hold thousands, and entries point at them by id, so they're edited in the Studio without a changeset (see [Taxonomies](./TAXONOMIES.md)). `pull` writes the taxonomies without their terms, and `plan`/`apply` only touch terms when a taxonomy is deleted (its terms go with it). To move terms between projects, use `zelto export` and `zelto import`, which carry them ([bundle format](./IMPORT-EXPORT.md)); a [clone](./ENVIRONMENTS.md) copies them too. Likewise, which entry sits under which is content, not config.

## Translatable components

`localized` works on component fields and on the fields of components, with the two patterns of [translating components](./LOCALIZATION.md#translating-components):

```ts
models: [
  {
    apiId: "Hero",
    kind: "component",
    fields: [
      // translated per item
      { apiId: "heading", type: "string", localized: true },
      { apiId: "image", type: "asset" }, // shared by every locale
    ],
  },
  {
    apiId: "Page",
    fields: [
      // Shared items: same blocks in every locale, their localized fields
      // translated.
      {
        apiId: "blocks",
        type: "component",
        list: true,
        components: ["Hero"],
      },
      // Items per locale: each locale has its own blocks.
      {
        apiId: "promos",
        type: "component",
        list: true,
        components: ["Hero"],
        localized: true,
      },
    ],
  },
],
```

`pull` writes both flags. Changing either in the config moves content, so `plan` lists it as destructive and `apply` asks first; the table under [Changing `localized` later](./LOCALIZATION.md#translating-components) says what happens to entries. `zelto lint` notes a localized component field whose component has localized fields (they have no effect there) and one whose components hold no text to translate.

## Remote data and external references

A `type: "remote"` field is fetched from a [remote source](./REMOTE-CONTENT.md) when the entry is read; a `type: "externalReference"` field stores a record picked from one. Sources hold secrets, so they aren't in the config: create them under **Settings → Remote sources** and copy the source's id into the field.

```ts
fields: [
  { apiId: "sku", type: "string" },
  {
    apiId: "details",
    type: "remote",
    remoteSource: "rsc_…",
    remoteType: "Product",
    remoteRequest: { path: "/products/{{doc.sku}}" },
  },
  {
    apiId: "related",
    type: "externalReference",
    list: true,
    remoteSource: "rsc_…",
    remoteType: "Product",
  },
],
```

| Key                                                                         | On                                   | Means                                                                                                                                                             |
| --------------------------------------------------------------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `remoteSource: "rsc_…"`                                                     | remote and external reference fields | the source's id (required)                                                                                                                                        |
| `remoteType: "Product"`                                                     | remote and external reference fields | a type of the source's SDL, without its prefix (required); an external reference's type needs a search in the source                                              |
| `remoteRequest: { method?, path?, body?, query?, variables?, resultPath? }` | remote fields                        | the request, templated with `{{doc.<apiId>}}`, `{{doc.id}}` and `{{locale}}` (required); see [Requests and templates](./REMOTE-CONTENT.md#requests-and-templates) |

A remote field can't be `required`, `unique`, `filterable`, `searchable` or `localized`, and has no `initialValue`.

## Field groups

Groups arrange a model's (or component's) fields in the Studio's entry editor. They are layout only: the GraphQL, REST and live APIs don't see them, and adding, changing or removing a group never touches content.

```ts
import {
  defineConfig,
  defineField,
  defineGroup,
  defineModel,
} from "@zelto/cli";

export default defineConfig({
  models: [
    defineModel({
      apiId: "Post",
      groups: [
        defineGroup({ apiId: "seo", displayName: "SEO", kind: "tab" }),
        defineGroup({ apiId: "details", kind: "section", collapsed: true }),
      ],
      fields: [
        defineField({ apiId: "title", type: "string" }),
        defineField({ apiId: "rating", type: "int", group: "details" }),
        defineField({
          apiId: "seo",
          type: "component",
          components: ["Seo"],
          group: "seo",
        }),
      ],
    }),
  ],
});
```

- `kind: "tab"` gives the group its own tab; `kind: "section"` is a titled block that can be collapsed (`collapsed: true` starts it closed). Groups appear in the order listed.
- A field names its group by apiId with `group`. Fields without a group come first: above the sections, or in a leading **Content** tab when the model has tabs.
- Inside a component field, the component's groups always render as sections, so tabs never nest.
- Removing a group ungroups its fields; it isn't destructive, so `apply` doesn't ask for confirmation.

## Conditional fields

`showWhen` shows a field in the Studio only when a condition on other fields of the same model (inside a component: its sibling fields) holds; `requiredWhen` makes it required to publish when one holds. See [SCHEMA.md](./SCHEMA.md#conditional-fields) for how they behave.

```ts
defineModel({
  apiId: "Item",
  fields: [
    defineField({ apiId: "kind", type: "enum", enumeration: "Kind" }),
    defineField({ apiId: "isEvent", type: "boolean" }),
    defineField({
      apiId: "videoUrl",
      type: "url",
      showWhen: { field: "kind", op: "eq", value: "video" },
    }),
    defineField({
      apiId: "endDate",
      type: "date",
      requiredWhen: {
        any: [
          { field: "isEvent", op: "eq", value: true },
          { field: "kind", op: "in", value: ["event", "webinar"] },
        ],
      },
    }),
  ],
});
```

- A condition is one rule, or `{ all: [...] }` (every rule holds) or `{ any: [...] }` (one does). A rule names a field by apiId, an operator and, except for `isEmpty`/`isNotEmpty`, a value: one for `eq` and `not`, a list for `in`. Enum values are named by apiId.
- In the config, conditions name fields by apiId: when you rename a field there, rename it in its conditions too. The schema itself refers to fields by id, so a rename in the Studio keeps conditions intact, and `pull` writes the new names.
- A condition on a missing field, on the field itself, in a loop, or with an operator or value that doesn't fit the other field's type is refused, like any invalid schema.

## Linting and importing

| Command               | Does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `zelto lint`          | Lints the schema the config describes (see [SCHEMA.md](./SCHEMA.md#schema-health) for the rules): one line per finding with a hint. With `--live`, or without a config file, it lints the environment's schema with its entry counts (`GET /management/v1/schema/lint`). Exits with 1 when there are errors, so CI can stop on them.                                                                                                                                                               |
| `zelto schema import` | Copies models, components, enumerations and taxonomies into the token's environment as a draft changeset: `--template blog --items Post,Author`, or `--from demo/main --from-token zlt_… --items Post` to copy from another environment (the CLI reads it with that token). `--rename Author=Writer` and `--merge Seo` resolve taken names; `--dry-run` only prints the plan. Review and apply the result in the Studio under **Schema → Proposed changes** (`POST /management/v1/schema/import`). |

## Settings

Every section is optional. A section you leave out isn't managed by code: `apply` never touches it. A section you declare adds and changes what it lists, and keeps what it doesn't, unless `prune` names it.

```ts
import { defineConfig } from "@zelto/cli";

export default defineConfig({
  locales: {
    default: "en",
    locales: [
      { code: "en", displayName: "English" },
      { code: "de", displayName: "German", fallbacks: ["en"] },
    ],
  },
  stages: [
    { apiId: "DRAFT", color: "#64748b" },
    { apiId: "QA", displayName: "QA", color: "#2563eb" },
    { apiId: "PUBLISHED", color: "#16a34a" },
  ],
  roles: [
    {
      name: "Translator",
      permissions: ["content:read", "content:update"],
      contentRules: [
        { actions: ["update"], models: ["Post"], locales: ["de"] },
      ],
      fieldAccess: [{ model: "Post", field: "slug", access: "readOnly" }],
    },
  ],
  webhooks: [
    {
      name: "Deploy",
      url: "https://api.netlify.com/build_hooks/…",
      events: ["entry.publish", "entry.unpublish"],
      models: ["Post"],
      secretEnv: "DEPLOY_WEBHOOK_SECRET",
    },
  ],
  workflows: [
    {
      name: "Editorial",
      models: ["Post"],
      overrideRoles: ["owner"],
      steps: [
        { apiId: "DRAFT", color: "#64748b" },
        {
          apiId: "IN_REVIEW",
          color: "#d97706",
          roles: ["editor"],
          editable: false,
          returnTo: "DRAFT",
        },
        {
          apiId: "APPROVED",
          color: "#16a34a",
          roles: ["editor"],
          publishStages: ["PUBLISHED"],
        },
      ],
    },
  ],
  previewUrls: [
    {
      model: "Post",
      name: "Site",
      template: "https://example.com/blog/{slug}?preview={token}",
    },
  ],
  validators: [
    {
      name: "ISBN",
      description: "ISBN-13 with a valid check digit",
      source: `export function validate(value: string) {
        return (
          /^\\d{13}$/.test(value.replace(/-/g, "")) || "An ISBN has 13 digits"
        );
      }`,
      runOn: { draft: false, publish: true },
    },
  ],
  prune: { webhooks: true },
});
```

| Section       | Matched by                                    | Notes                                                                                                                                                                                                            |
| ------------- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `locales`     | code                                          | `displayName` defaults to the code. A locale that still has content can't be removed.                                                                                                                            |
| `stages`      | apiId                                         | List DRAFT and PUBLISHED to rename, recolor or place them; DRAFT stays first. Undeclared stages keep their place. Removing a stage takes its entries out of it.                                                  |
| `roles`       | `key` (written by `pull`), else name          | Custom roles only (system roles never change); roles are project-wide. Content rules and field access name models and fields by apiId. A token can only give what it has.                                        |
| `webhooks`    | `id` (written by `pull`), else name           | `enabled` defaults to true. Secrets never go in the config: `secretEnv` names the environment variable holding one. Without it, the server makes a secret.                                                       |
| `workflows`   | `id` (written by `pull`), else name           | Roles are system role keys (`editor`) or custom role names; `tokens` are API token names; `returnTo` is a step's apiId. `editable` defaults to true.                                                             |
| `previewUrls` | `id` (written by `pull`), else model and name | Templates use the same placeholders as the Studio.                                                                                                                                                               |
| `validators`  | `id` (written by `pull`), else name           | [Custom validators](./CUSTOM-VALIDATORS.md). `runOn` defaults to both. A field names them in `validations.custom`, by id or by name, including ones the same config creates. Changing them needs `schema:write`. |

- **`prune`** deletes what a section doesn't declare: `prune: { stages: true, webhooks: true }`. Deletions show as `-` lines and need confirmation, like destructive schema changes. A stage that holds entries also takes a token with `content:publish` that reads the stage and isn't limited to some content. System stages and system roles are never pruned.
- **Webhook secrets.** With `secretEnv`, `plan` compares the variable's value with the live secret (by hash) and `apply` sets it when it differs. When the variable isn't set, `plan` says it couldn't check, and `apply` refuses.
- **Webhook headers.** Custom headers aren't in the config; `apply` keeps them. Their values go only to the address they were saved for, so `apply` refuses to move the `url` of a webhook with custom headers to another scheme, host or port: change it in the Studio, where you enter the values again.
- A workflow can name a role the same config creates: changes run in dependency order (stages, locales, roles, webhooks, workflows, preview URLs, then deletions).
- New and changed validators are applied before the schema, so fields can name them; removing one comes last, after the schema stops naming it.
- Content migrations, and running all of this from GitHub Actions, are in [MIGRATIONS.md](./MIGRATIONS.md).
