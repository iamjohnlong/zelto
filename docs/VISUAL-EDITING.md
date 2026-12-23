# Visual editing

Click a piece of text in the preview and the Studio opens that field. Focus a field in the
Studio and the preview highlights it. On pages built from blocks, the preview lets you add, move
and remove blocks. This covers PRV-04 and PRV-05 in [FEATURES.md](./FEATURES.md).

It has three parts:

1. **Content source maps.** A preview read can ask the Content API to mark where each value
   comes from. Text values carry the marker as invisible characters (stega). Other values are
   listed in a separate source map.
2. **The overlay**, `@zelto/visual-editing`. It's a small browser library with no framework
   dependency. It finds marked content on the page, outlines it on hover, and talks to the Studio.
3. **The Studio bridge.** The entry editor's Preview sheet runs the preview in a frame and
   answers the overlay.

## Content source maps

### Asking for them

| API                         | Stega in text values                                                               | Plain source map                                                                                                                                       |
| --------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| GraphQL over HTTP           | `X-Zelto-Stega: 1` header, or `extensions: { zelto: { stega: true } }` in the body | `X-Zelto-Source-Map: 1`, or `extensions.zelto.sourceMap: true`. Returned in `extensions.zeltoSourceMap`, keyed by response path (`posts.0.coverImage`) |
| `@zelto/client` (live)      | `createClient({ url, token, stega: true })`                                        | —                                                                                                                                                      |
| `graphql:live` Convex query | `stega: true` argument                                                             | `sourceMap: true` argument                                                                                                                             |
| REST                        | `?stega=1`                                                                         | `?sourceMap=1`. Returned as `sourceMap`, keyed by JSON path (`data[0].fields.coverImage`)                                                              |

Each source map entry is `{ entry, model, path, locale, type, href }`.

### When values are encoded

- Only reads made with an API token (preview tokens and draft tokens) are encoded.
- Only stages other than `PUBLISHED` are encoded. A published read is never encoded, whatever
  the request asks for, and neither is a public (tokenless) read.
- Only `string`, `text` and `markdown` fields are encoded. Every other type is left as it is,
  because its value is code rather than copy: slug, url, email, color, json, enum, ids, numbers,
  dates and rich text.
- Empty strings, URLs and ISO dates are never encoded, even in text fields. The invisible
  characters would make an empty value truthy, or break a link or a date.
- **Per-field opt-out.** Turn off **Visual editing** in the field's settings in the schema
  editor. In schema-as-code, set `stega: false`. In the API this is `config.stega: false`. Do this
  for text used as an id, a class name or an HTML attribute.

- **No other markers.** Stega that was typed or pasted into content is removed from a read that
  asks for stega or a source map, from every value: text, rich text, JSON, asset names. So each
  marker in the response is one Zelto wrote.

Source-mapped responses are never stored by caches: they're sent with `Cache-Control: no-store`.

### The format (Vercel Content Link compatible)

Values are encoded with [`@vercel/stega`](https://www.npmjs.com/package/@vercel/stega)
(MPL-2.0, used unmodified as a dependency, so it fits Zelto's MIT licence). Each payload is
Vercel's own `{ origin, href }`:

```json
{
  "origin": "zelto",
  "href": "https://studio.example.com/projects/demo/content/Post/<entryId>?env=main&locale=en&focus=blocks%5B2%5D.heading"
}
```

`href` opens the field in the Studio, so Vercel's Content Link (toolbar → Edit) works with no
extra setup. The overlay reads the project, environment, model, entry, field path and locale
back out of that URL. The Studio URL is the deployment's `SITE_URL` environment variable, the
same one sign-in uses (default `http://localhost:3000`).

Field paths are written the way the API reports validation errors (`title`, `seo.metaTitle`,
`tags[1]`), except that a block of a component list is named by its item id:
`blocks[id=cmp_k3j9x0abc123].heading`. Clicking a block's text after the blocks were reordered
(in the Studio or by someone else) still opens that block. The Studio also accepts positions
(`blocks[2].heading`) in its `focus` URL parameter and in `focus` messages.

### Cleaning values

Stega characters are invisible, but they are still part of the string. Strip them wherever text
is compared, used as a key or URL, or put in `<title>` or meta tags:

```ts
import { clean, split } from "@zelto/visual-editing/stega";
clean(post.title); // also works on whole objects and arrays
split(post.title); // { cleaned, encoded }
```

The overlay also strips them from text copied off the page.

## Setting up a frontend

1. In preview mode only, ask for stega in reads. With `@zelto/client`, create the preview
   client with `stega: true`. Keep the published client as it is.
2. In preview mode only, start the overlay in the browser:

   ```ts
   import { enableVisualEditing } from "@zelto/visual-editing";
   // overlay.disable() when leaving preview mode
   const overlay = enableVisualEditing({
     studioOrigins: ["https://studio.example.com"],
   });
   ```

   `studioOrigins` is your Studio's address (or several). The overlay works with those only, and
   the edit links it shows outside the Studio open nowhere else. Without it the overlay still
   works in the Studio's preview frame, but shows no edit links: a page can't tell by itself
   which Studio is yours.

   Without a bundler, serve `dist/zelto-visual-editing.js` from your site
   ([script files](./INSTALLING.md#script-files)) and load it with a script tag. It starts by
   itself, and `window.ZeltoVisualEditing` holds the API:

   ```html
   <script
     src="/zelto-visual-editing.js"
     data-studio-origin="https://studio.example.com"
   ></script>
   ```

3. Mark what stega can't carry, again in preview mode only:

   | Attribute                                                  | Where it goes                                                                                                                                    |
   | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
   | `data-zelto-entry="<id>"` and `data-zelto-model="<Model>"` | The element holding an entry's content, or any ancestor of it                                                                                    |
   | `data-zelto-field="coverImage"`                            | Images and other values that aren't text                                                                                                         |
   | `data-zelto-block="blocks[2]"`                             | Each block of a block list, so the preview can show block controls                                                                               |
   | `data-zelto-block-type="Hero"`                             | Beside `data-zelto-block`: the block's component apiId. The toolbar shows its name, and the Studio checks it before moving or removing the block |
   | `data-zelto-locale="de"`                                   | Optional. Defaults to the locale the text was read in, or the page's `lang`                                                                      |

The starter (`examples/starter`) does all three: `src/lib/zelto.ts`, the overlay in
`src/routes/__root.tsx`, and `src/lib/visualEditing.ts` (the `useSourceAttributes` helper used by
`Blocks`, `PostCard` and the post page). Its published site has no stega and no attributes.
Every starter reads its Studio's address from an environment variable
(`VITE_ZELTO_STUDIO_URL`, `NEXT_PUBLIC_ZELTO_STUDIO_URL`, …).

## In the Studio

Open an entry and press **Preview**. Once the overlay in the frame has connected, the sheet shows
**Click to edit**.

- **Hover** content to see an outline with the field's name.
- **Click** to focus that field in the editor. The editor first opens its tab and expands the
  blocks around it, then scrolls to the field and highlights it. If the field belongs to another
  entry, or to another locale, the Studio opens that entry with the preview still open and then
  focuses the field. Hold **Alt (⌥)** while clicking to use the page normally, for example to
  follow a link.
- **Focusing a field in the editor** highlights the matching content in the preview and scrolls
  the preview to it.
- **Block controls.** Hovering a block of the entry being edited shows a toolbar labelled with
  the block's type and position (`Hero · 1/4`):
  - Move up (↑) and move down (↓);
  - Add (+): a menu of block types, added before or after this block;
  - Remove (✕).

  Each change is applied to the form the same way the editor's own block controls apply it.
  Autosave then saves it, and the live preview updates. Each change also shows a toast with
  **Undo**. Until the page shows the change, the list's controls wait (`saving…`), so the next
  change never acts on old positions. The Studio also refuses a move or removal when the form
  holds a different block type at that position than the preview showed.
- Outside the Studio (a shared preview link, or the preview opened in its own tab), the hover
  label links to the field instead: **Edit in Zelto ↗**. This needs `studioOrigins`.

## The bridge protocol

The overlay and the Studio talk with `postMessage`. Every message is a plain object of the form
`{ source, version: 1, type, … }`, where `source` is `zelto-preview` or `zelto-studio`.
Both sides validate every message with the parsers in `@zelto/visual-editing/protocol` and
drop anything else.

| Direction        | Message     | Contents                                                                                                                   |
| ---------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------- |
| preview → Studio | `ready`     | `url`. Posted to the parent window only, once for each Studio origin the overlay trusts                                    |
| Studio → preview | `hello`     | A new `session`, plus `context`: the entry, its model and locale, its block lists with their block types, and field labels |
| Studio → preview | `highlight` | `session` and `target: { entry, path } \| null`                                                                            |
| preview → Studio | `focus`     | `session` and `target: { entry, path, model, locale }`                                                                     |
| preview → Studio | `block`     | `session` and `op`: `move {from, to}`, `remove {index}` or `insert {index, component}`, each with its `entry` and `field`  |

## Security

- The Studio accepts messages only when they come from its own preview frame's window, with
  that frame's origin. After `ready`, it also requires the session it handed out.
- The overlay sends `ready` only to its parent window, and only to the Studio origins it trusts.
  These are `studioOrigins` (or `data-studio-origin` on the script tag) when given, otherwise
  the Studio origins named in the page's own stega. It accepts `hello` and `highlight` only from
  the parent window and a trusted origin. After the handshake it accepts messages only from that
  origin with that session.
- With `studioOrigins`, content whose stega names another origin isn't outlined or linked.
  Without it there are no edit links at all, since text on the page may come from anywhere.
- Block operations apply only to the entry open in the editor, and only to its block list
  fields. Indices and block types are checked against the form. Every change then goes through
  the normal save path, with the editor's permissions, content freezes and workflow locks.
- Stega never leaves a preview: published and public reads aren't encoded. The source map
  contains only Studio URLs, which need a signed-in member to open.
