# Rich text

Rich text fields hold ProseMirror JSON (`{ "type": "doc", "content": [...] }`): headings, marks, links, lists, quotes, code, tables, and embeds. The Studio edits them with Tiptap; the Content API serves them as JSON, HTML, Markdown and plain text.

## Embeds

A field's settings decide what editors can embed (Schema → field → Configuration):

| Embed                   | Node                                                                         | Setting                                                                                  |
| ----------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| An entry                | `{ "type": "embed", "attrs": { "entryId" } }`                                | Embeddable models (`allowedModelIds`)                                                    |
| An asset                | `{ "type": "assetEmbed", "attrs": { "assetId", "alt", "caption" } }`         | Embed assets (`allowAssetEmbeds`), limited by Embeddable file types (`allowedMimeTypes`) |
| A component, as a block | `{ "type": "componentEmbed", "attrs": { "id", "component", "data" } }`       | Embeddable components (`allowedComponentIds`)                                            |
| A component, inline     | `{ "type": "inlineComponentEmbed", "attrs": { "id", "component", "data" } }` | the same                                                                                 |

- An asset embed's `alt` and `caption` belong to that use of the file; without `alt`, the asset's own alt text is used.
- An embedded component is an item like a component field's: `component` is the component's apiId, `data` its fields by apiId, and `id` a stable item id (`cmp_…`, given on write when absent, unique within the entry).
- **Localization:** a rich text field is localized as a whole, or shared. Embedded components are part of the text: in a localized field they're the locale's own content; in a shared field they're the same in every locale. Their inner `localized` flags have no effect there.
- **On every write** the API checks that embeds are allowed, that embedded assets are in the environment's library with an allowed file type, and validates embedded component data like a component field's (errors at `body.components[0].title`, counting the document's component embeds in order). `required` inside a component is enforced on publish.
- Embedded assets follow the field's asset rules (size, dimensions, aspect ratio; only newly embedded files are checked on save, every file on publish), and count in the asset's "Where used"; embedded components' searchable text is in full-text search; AI translation, the Translator agent and find & replace include their text fields.
- Schema-as-code: `components`, `models`, `assetEmbeds: true` and `mimeTypes` on a `richText` field.

## In the Studio

The toolbar and the `/` menu insert assets (from the library, or uploaded) and components (blocks or inline). Embeds show as cards: Edit opens the asset's alt text and caption, or the component's fields in a dialog. Pasted component embeds get new ids; ones the field doesn't allow are dropped.

## Content API

- **GraphQL:** a rich text field that embeds anything has its own type (`PostBodyRichText`) with `json`, `html`, `markdown`, `text`, and:
  - `references`: the embedded entries, in the stage and locales read;
  - `assets`: the embedded assets (`url(transform:)`, `srcSet(widths:, transform:)` for resized images);
  - `components`: the embedded component items, typed (a union when several components are allowed).
- `html` renders asset embeds as `<figure data-asset-id><img src alt srcset sizes width height loading="lazy"><figcaption>` (a link for non-images), and components as `<div data-component="Callout" data-id="cmp_…" data-props="{…}"></div>` (`<span>` inline) for a script or framework to hydrate. Embedded entries are left out. `markdown` renders images as `![alt](url)` and components as that HTML.
- **REST:** with `populate`, `embed` nodes get `attrs.entry`, `assetEmbed` nodes `attrs.asset`, and embedded components' `data` is populated like a component field's.

## Rendering on a site

`@zelto/client` renders rich text to HTML (`richTextToHtml(json, { assets, renderComponent, renderAsset, renderEmbed })`) and Markdown, and has React and Solid components that take the field as queried and override any node, mark or embed:

```tsx
// or "@zelto/client/react" (className)
import { RichText } from "@zelto/client/solid";

<RichText
  class="prose"
  content={post().body} // { json, references?, assets?, components? }
  renderers={{
    components: { Callout: (props) => <aside>{props.item.title}</aside> },
    entry: (props) => <AuthorCard author={props.entry} />,
    marks: {
      link: (props) => (
        <a href={String(props.mark.attrs?.href)}>{props.children}</a>
      ),
    },
  }}
/>;
```

Renderers are typed from the query: `components.Callout` gets the `Callout` item the query selected. React, `solid-js`, `@solidjs/web` and Vue are optional peer dependencies. The starter (`examples/starter`) renders post bodies this way.

**Vue** has the same component in `@zelto/client/vue`. A renderer is a function returning vnodes, or an SFC that declares the props it takes (`item` and `inline` for a component, `entry` for an entry, `asset`, `alt` and `caption` for an asset):

```vue
<RichText
  class="prose"
  :content="post.body"
  :renderers="{ entry: AuthorCard, components: { Callout } }"
/>
```

**Svelte, Astro and anything else:** `richTextTree(post.body)` returns the same markup as plain data: `{ kind: "element", tag, attrs, children }` and `{ kind: "text", text }` nodes, with embedded entries (`{ kind: "entry", entry }`) and components (`{ kind: "component", item, inline }`) as their own nodes carrying their data. Assets come as their default `figure`. One small recursive component renders it; the [SvelteKit](../examples/starter-sveltekit/src/lib/components/RichText.svelte) and [Astro](../examples/starter-astro/src/components/RichText.astro) starters each have one.
