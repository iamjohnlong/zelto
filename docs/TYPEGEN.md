# TypeScript types (`zelto typegen`)

`zelto typegen` writes one TypeScript file with the types of your content and of your GraphQL queries, generated from the environment's schema (API-09):

- **Content types**: every model, component and enumeration, in the shape the [REST API](./CONTENT-API.md#rest-api) returns.
- **Operation types**: for each GraphQL query, mutation and fragment in your code, its result and variables types, checked against the environment's GraphQL schema. Queries that don't fit the schema stop the command, with the file and line.

Run it again after changing a query or the schema, or keep `--watch` running. `--check` tells CI when the committed file is out of date.

## Setup

Point the CLI at the deployment's HTTP actions URL and any API token that reads content, as for [schema as code](./SCHEMA-AS-CODE.md#setup):

```sh
export ZELTO_URL=https://your-deployment.convex.site
export ZELTO_TOKEN=zlt_…
```

Then say where your queries are, in the `typegen` section of `zelto.config.ts` (a config with only this section is fine; `plan` and `apply` ignore it, and `pull --force` keeps it):

```ts
import { defineConfig } from "@zelto/cli";

export default defineConfig({
  typegen: {
    documents: ["src/**/*.{ts,tsx}", "!src/legacy/**"],
    out: "src/lib/zelto.gen.ts",
  },
});
```

```sh
zelto typegen
# Wrote src/lib/zelto.gen.ts from demo/main: 10 models and components,
# 4 enumerations, 6 operations, 5 fragments.
```

| Option                         | Config key          | Does                                                                                                                                              |
| ------------------------------ | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--documents <glob>` (repeat)  | `typegen.documents` | Where the GraphQL operations are. A glob starting with `!` excludes. Hidden folders, `node_modules`, `dist` and `.output` are never searched.     |
| `--out <file>`                 | `typegen.out`       | The file to write; `zelto.gen.ts` by default.                                                                                                     |
| (none)                         | `typegen.scalars`   | TypeScript types of GraphQL scalars, by name (below).                                                                                             |
| `--schema <file.graphql>`      | `typegen.schema`    | Check operations against this SDL file instead of the environment's schema.                                                                       |
| (none)                         | `typegen.content`   | `false` leaves the content types out.                                                                                                             |
| `--stage DRAFT\|PUBLISHED`     | `typegen.stage`     | `PUBLISHED` types required fields non-null, for sites that read with a PUBLISHED-only token ([below](#published-reads)). `DRAFT` by default.      |
| `--check`                      |                     | Writes nothing; exits with 1 when the file is missing or out of date.                                                                             |
| `--watch`                      |                     | Writes the file again when a document, the config or the schema file changes, and when the environment's schema does (it checks every 5 seconds). |
| `--config`, `--url`, `--token` |                     | As for the other commands.                                                                                                                        |

Paths in the config are relative to the config file. The generated file starts with a comment naming its source and shouldn't be edited.

**Where the schema comes from.** With a URL and token, both outputs come from the token's environment: content types from its models (`GET /management/v1/schema`) and operations from its GraphQL schema (`GET /graphql/schema.graphql`, so fields the token's role hides aren't there). Without them, content types come from the models in `zelto.config.ts`, and operations need an SDL file (`--schema`), for example one saved from `/graphql/schema.graphql`; that's how to generate or `--check` without a server.

## Typed queries

Write each query with `graphql()` from the generated file. Typegen finds the calls, checks them, and adds an overload for each one's exact text, so the call returns a document typed with its result and variables:

```ts
import { createClient } from "@zelto/client";
import { graphql } from "./lib/zelto.gen";

const POST = graphql(`query Post($slug: String!, $locales: [Locale!]) {
  post(where: { slug: $slug }, locales: $locales) { id title ...Byline }
}`);

const BYLINE = graphql(
  `fragment Byline on Post { author { name } publishedAt }`,
);

const zelto = createClient({ url, token });
const { post } = await zelto.request(POST, {
  slug: "hello",
  locales: ["de", "en"],
});
//      ^? { id: string; title: string | null; author: { name: string | null } | null; publishedAt: string | null } | null

zelto.subscribe(POST, { slug: "hello" }, (data) => render(data.post));
```

- `request` and `subscribe` take the document and infer the data; leaving out a required variable, or passing one of the wrong type, is a type error. Strings keep working as before (`request<MyType>("{ … }")`).
- **Fragments** are spread by name, from any file: typegen sends each operation with the fragments it uses. Each fragment gets a type, `BylineFragment`, to type the components that render it. Text inside `graphql()` must be written out in full: `${…}` isn't allowed, since typegen reads the text as written.
- Every operation also gets `PostQuery`, `PostQueryVariables` and a `PostDocument` export. `.graphql` files and `` gql`…` `` templates are checked and typed too; use their `…Document` exports.
- **Unions** (`... on Hero`) become a union of one object type per possible type, discriminated by `__typename` when you select it. **Aliases** name the property. Fields under `@include` or `@skip` are optional.
- **Nullability** follows the schema. Entry fields are nullable, since drafts may lack required values, so handle `null` even for required fields. List fields are nullable lists of non-null items. A site that reads only published content can type required fields non-null with [`stage: "PUBLISHED"`](#published-reads).
- A query typegen hasn't seen yet, for example one you just edited, returns an untyped document (`unknown` data) until you run typegen again.
- The documents are `TypedDocumentString` objects: strings that carry `__apiType`, like graphql-codegen's, so other GraphQL clients (urql, graphql-request) accept them too. `ResultOf<typeof POST>` and `VariablesOf<typeof POST>` from `@zelto/client` name their types.

Each operation needs a name, and names must be unique, as must fragment names: typegen names the types after them.

## Scalars

| GraphQL                         | TypeScript                                                  |
| ------------------------------- | ----------------------------------------------------------- |
| `ID`, `String`                  | `string` (Color, Email, URL, Slug and text fields included) |
| `Int`, `Float`                  | `number`                                                    |
| `Boolean`                       | `boolean`                                                   |
| `Date`, `DateTime`              | `string` (`YYYY-MM-DD`, ISO 8601 UTC)                       |
| `Json`                          | `unknown`                                                   |
| A rich text field's `json`      | `RichTextDocument` (ProseMirror JSON)                       |
| `Location`                      | `{ latitude: number; longitude: number }` (an object type)  |
| Enumerations, `Locale`, `Stage` | a union of their values, like `"News" \| "Guides"`          |
| A remote source's own scalars   | `unknown`                                                   |

Override any of them with `typegen.scalars`; the value is a TypeScript type expression, so it can import:

```ts
typegen: {
  scalars: { Json: "import('./json').JsonValue", DateTime: "string" },
},
```

## Content types

For each model the file has an entry type as the REST API returns it, with its fields under `fields`:

```ts
import { createRestClient } from "@zelto/client";
import type { Post, RestCollections } from "./lib/zelto.gen";

const rest = createRestClient<RestCollections>({
  url: "https://your-deployment.convex.site",
  token,
});
const { data } = await rest.list("posts", {
  populate: 1,
  where: { category: "Guides" },
});
// string | Author | null: the author entry, populated one level
data[0]?.fields.author;
const settings = await rest.get("siteSettings"); // SiteSettings | null
```

- `Post` extends `RestEntry<"Post", PostFields>`: `id`, `model`, `stage`, `locale`, `createdAt`, `updatedAt`, `publishedAt`, `localizations`, `documentInStages`, and `fields`. Hierarchical models add `hierarchy`; models with [variants](./VARIANTS.md) add `variant` and `variants`.
- **Components** are `{ id; component: "Hero"; data: HeroData }`. A field that allows several components is a union discriminated by `component`, so a block list is `(Hero | Quote | Gallery)[] | null` and `block.component === "Hero"` narrows `block.data`.
- **References, assets and taxonomy terms** depend on `populate`: the types take the depth, `Post<0>` (the default) has ids, `Post<1>` has the referenced entries (or their ids when the reader can't see them), `RestAsset` and `RestTerm`, one level down.
- **Rich text** is `RichTextDocument`; render it with `richTextToHtml`. Locations are `LatLng` (`{ lat, lng }`); enumerations are unions of their values.
- Every field is `T | null`: a read returns `null` for an unset field (with `stage: "PUBLISHED"`, required fields are [non-null](#published-reads)). Field descriptions become TSDoc, with "Required to publish", "Unique" and "Localized" notes. Localized fields have the same shape in every locale: a read returns the value of the first locale in the chain that has one.
- `ContentModels` maps model apiIds to entry types and `RestCollections` maps REST collections (`posts`, `siteSettings`) to them at each `populate` depth, for `createRestClient`.

## Published reads

By default every entry field is nullable, since a draft may lack required values. A site that reads with a token limited to the `PUBLISHED` stage only sees entries that passed publish validation, so it can say so:

```ts
typegen: {
  documents: ["src/**/*.{ts,tsx}"],
  stage: "PUBLISHED",
},
```

or `zelto typegen --stage PUBLISHED`. The file's header then says `for PUBLISHED reads`. Required fields become non-null in the content types and in the operation results (`title: string`, `skills: string[]`, `roles: Role[]`), inside components too. These stay nullable, because a published read can still return `null` for them:

| Field                                                      | Why it can read as `null`                                                                                                |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Not required, or only required under `requiredWhen`        | Publishing doesn't check it (or the condition didn't hold).                                                              |
| Localized                                                  | An entry is listed in every locale; read in a locale chain without one it's published in, its localized fields are null. |
| Conditional (`showWhen`)                                   | A field its condition hides isn't required to publish.                                                                   |
| A single reference, asset or taxonomy term                 | The target may since be unpublished, deleted or hidden from the reader. Lists leave such items out, so they're non-null. |
| Inverse, remote and external reference fields              | They store nothing; the value comes from other entries or the remote source.                                             |
| A variant's values (`variants[].fields`, `…Variant` types) | A variant sets only some fields.                                                                                         |

Operation types need the models for this, since the GraphQL schema makes every field nullable: generate with a token, or keep the models in `zelto.config.ts`. Root fields (`post(…)`) stay nullable: the entry may not exist.

The types hold only for reads of published content:

- The reading token's role must not hide required fields: a hidden field is left out of REST answers and reads as `null` in GraphQL, and typegen doesn't know the role.
- A field made required after entries were published has no value in them until someone fills it and publishes again. Give it a [migration value](./SCHEMA.md#migration-values) when you make it required: it fills every stage.
- Draft and preview reads, and release perspectives (they read drafts), don't fit these types; generate a second file with `stage: "DRAFT"` for them.

## In CI

Commit the generated file and check it in CI, with a read-only token:

```sh
ZELTO_URL=… ZELTO_TOKEN=… zelto typegen --check
```

It exits with 1 when the queries or the schema changed since the file was generated. Without a token in CI, keep the schema in the repository (`typegen.schema`, refreshed from `/graphql/schema.graphql`) and the models in `zelto.config.ts`.

[`examples/starter`](../examples/starter) uses typegen for all its queries: `pnpm --filter @zelto/example-starter typegen`.
