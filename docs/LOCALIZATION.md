# Localization

Each environment has its own locales, set in **Settings → Locales**: a default locale and any number of others, each with an ordered list of fallbacks. A field marked **localized** in the schema holds a value per locale; the other fields are shared by every locale. When a locale has no value of its own for a localized field, readers (and the editor) get the value of the first fallback locale that has one.

## Editing a locale

The locale menu above an entry's fields switches the locale you edit. A localized field shows its locale beside its name; **Fallback** next to it means this locale has no value of its own yet and you're seeing a fallback locale's. Typing a value makes it this locale's own.

In a locale other than the default:

- **Copy from English** (beside a localized field, shown on hover) replaces the field's value with the default locale's. Rich text keeps its formatting.
- **⋯ → Fill empty fields from English** copies the default locale's values into every localized field this locale has no value of its own for. Fields you've typed into since the last save are left alone.

Copied values are saved as this locale's own by autosave.

In the default locale, values go the other way:

- **Copy to all locales** (beside a localized field, shown on hover) writes the field's value into the other locales' drafts.
- **⋯ → Copy all fields to every locale…** does the same for every localized field.

Both ask first. The dialog lists the target locales and what happens in each. You choose **Only fill empty values** (the default for the whole entry) or **Overwrite** (the default for one field); locales that would lose a value of their own are flagged. Fields without a default-locale value are skipped. Unsaved changes are saved first. Copying needs a role that can read the entry in the default locale and the fields copied. The `localization.copyToLocales` mutation does the copying and needs `content:update`.

## Side by side

**Compare locale** (the columns button in the entry bar) shows another locale's values to the right of the fields, field by field, for reference. Choose the locale in the **Compare with** menu next to the locale menu. Shared fields say so instead of repeating their value; a value that comes from a fallback locale is marked **Fallback**. While comparing, the entry's side column is hidden so the two columns fit on a laptop screen. The choice stays in the URL (`?compare=de`), so it survives switching the edited locale and reloading.

## Publishing locales

**Publish** publishes every locale that has content. The arrow next to it offers **Publish all locales** and **Publish selected locales…**, which lists each locale with its status and publishes only the ones you check (locales with unpublished changes start checked). The entry's **⋯** menu has **Unpublish all locales** and **Unpublish selected locales…**.

Fields shared by every locale are published with any locale, and they stay published while any locale is. Unpublishing every published locale takes the entry out of PUBLISHED entirely.

The **Details** card lists each locale's status (the `localization.localeStatus` query, which also lists the values each locale has of its own: `translated` for localized fields, `translatedInner` for translated fields inside shared blocks, by item id):

| Status         | Meaning                                                                                               |
| -------------- | ----------------------------------------------------------------------------------------------------- |
| Published      | Live, and the draft hasn't changed since it was published.                                            |
| Changed        | Live, but the draft differs: this locale's values, or the shared fields, which every publish carries. |
| Draft          | Has content that was never published.                                                                 |
| Not translated | The draft has no content in this locale.                                                              |

Changes in fields hidden from your role don't count.

The Content API's `publish` and `unpublish` mutations take the same `locales` argument.

## Translating components

Component fields (blocks, page builders) are translated in one of two ways, chosen per component field in the schema (**Schema → model → field → Localized**):

|                   | Shared items, translated fields                                                    | Items per locale                                                           |
| ----------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Schema            | the component field isn't localized (the default); the component's text fields are | the component field is localized                                           |
| Items and order   | the same in every locale                                                           | each locale's own                                                          |
| Translated        | each item's localized fields, per locale                                           | everything in the items                                                    |
| Shared by locales | the items' other fields: images, links, settings, references                       | nothing                                                                    |
| Good for          | one page in every language: the same layout, translated text                       | content that differs by market: other blocks, another order, more or fewer |

**Which to choose.** Start with shared items: editors build a page once, translators only touch text, a layout change reaches every locale at once and locales can't drift apart. Make the component field localized only when locales really need different blocks. The same component can serve both kinds of field (a `Hero` in a shared `blocks` field and in a localized `promos` field); its `localized` flags count only in shared fields. Nested components follow the same rule: inside shared items, a nested component field is shared again (its items' localized fields translated) unless it's localized itself. References are never localized. **Schema health** notes a localized component field whose component has localized fields (they do nothing there) and one whose components hold no text at all (each locale would keep a copy of the same items).

### In the editor

- **Shared items.** The blocks are the same in every locale: adding, removing, reordering or duplicating a block in any locale changes it everywhere, as editing any shared field does. Outside the default locale the block list says so (**Blocks are shared across locales**). A localized field inside a block shows its locale beside its name and **Fallback** while this locale has no value of its own (you see the fallback locale's); typing makes the value this locale's own, and **Reset to English** (beside it, shown on hover) takes that value away so the fallback shows again. Only the locale's own values are saved: a value shown through a fallback never becomes a translation by being saved. A translation stays with its block when blocks are reordered. A duplicated block, or one added from a preset, is new (new ids): its text is this locale's own, and other locales start without. **Compare locale** shows another locale's value of each block's translated fields, block by block, marking fallbacks.
- **Items per locale.** Each locale edits its own blocks. While a locale has none, the editor shows the fallback locale's blocks, read-only, with **Copy blocks from English**, which copies them (their values, keeping their ids: see [Item ids](#item-ids)) as the locale's own start; adding a block starts the locale's own list instead. A locale whose list is empty gets the same offer when the fallback locale has blocks.
- **Translating.** Copy from the default locale, **Fill empty fields**, **Copy to all locales** and AI translation cover the translated fields inside shared blocks, block by block, as well as top-level fields and localized component fields. AI Assist works on the text fields inside blocks too, writing this locale's value.
- **Two people in one block.** Saves merge field by field inside blocks: two people editing different fields of the same block (in the same locale) both keep their changes, and a change to the block list (adding, moving, removing) merges with edits inside blocks, even when both save in the same second (see [Blocks merge block by block](./COLLABORATION.md#real-time-co-editing)). The same field edited by both is last-save-wins, as for top-level fields. Rich text inside blocks isn't co-edited live.
- Content rules limited to some locales treat shared blocks like other shared fields.

### Fallback and publishing

A translated field inside a shared block falls back field by field, like a top-level localized field: a German reader of a block without its own German heading gets the first fallback locale's heading, while the block's other translated fields can be German. An empty (`null` or left out) value means "no value of my own". A localized component field falls back as a whole: a locale without blocks of its own reads the fallback locale's blocks.

Publishing a locale publishes the shared blocks with that locale's translations; publishing requires the locale's own values for required translated fields, as for top-level fields. The shared blocks (which blocks, their order and shared values) are published with any locale, like shared fields: after reordering blocks, publishing German publishes the new order for every locale, each with the translations it last published, so blocks new to a locale show its fallback (or nothing) until that locale is published.

### Item ids

Every component item has an id (`cmp_…`), unique within its entry and the same in every locale: it's how a block keeps its translations when blocks move. The Content API returns it (`id: ID!` on component types in GraphQL, `id` in REST, the live SDK and MCP). Writes may leave it out: a new item gets one. Send it back unchanged for existing items: an item without its id is a new item, and the old one's translations are dropped with it. Two items with the same id in one locale's value of an entry are a validation error (`duplicateId`).

In a localized block list each locale has its own items, so the same id may appear in several locales: copying blocks to another locale (**Copy blocks from English**, copying to locales, AI translation) keeps their ids, so the copies stay the same blocks. When the field is made shared again, a locale's text stays with the blocks it copied. Only a copy within one list gets new ids: duplicating a block, or inserting a preset.

### In the API

Reads resolve translations the same way as top-level fields. With `locales: [de, en]`:

```graphql
{
  page(where: { slug: "home" }, locales: [de, en]) {
    title
    blocks {
      ... on Hero {
        id
        heading
        image {
          url
        }
      }
    }
  }
}
```

```json
{
  "title": "Startseite",
  "blocks": [
    {
      "id": "cmp_k3j9x0abc123",
      "heading": "Willkommen",
      "image": { "url": "…" }
    },
    {
      "id": "cmp_7fz1m2qq0d9w",
      "heading": "Our story",
      "image": { "url": "…" }
    }
  ]
}
```

The second block has no German heading yet, so it reads the English one. Writing in a locale sends a shared field's full item list with the ids, the shared values and that locale's translations; translations of other locales stay with their items:

```graphql
mutation {
  updatePage(
    where: { slug: "home" }
    locale: de
    data: {
      blocks: [
        {
          id: "cmp_k3j9x0abc123"
          component: "Hero"
          data: { heading: "Willkommen", image: "…" }
        }
        {
          id: "cmp_7fz1m2qq0d9w"
          component: "Hero"
          data: { heading: "Unsere Geschichte", image: "…" }
        }
      ]
    }
  ) {
    id
  }
}
```

Leaving a translated field out (or sending `null`) leaves the locale without a value of its own there. Removing an item removes its translations in every locale. A localized component field is written like any localized field: the locale's own items.

**Filtering.** Component filters (`blocks_some: { text_contains: "…" }`) and `_search` match what a reader of the requested locales sees: a localized inner value is compared as read through the fallback chain. With `locales: [de, en]`, an item without its own German text matches on its English text; with `locales: [de]` it has no text to match.

**Moving content.** Bundles (`zelto export`/`import`, from format version 4 on) keep the shared items in the shared document and each locale's translations in its own, by item id; the importers map other CMSs' translated blocks onto the two patterns (see [IMPORT-EXPORT.md](./IMPORT-EXPORT.md#translated-components)). Warehouse rows hold each locale's own view of the blocks, with ids ([DATA-EXPORT.md](./DATA-EXPORT.md)).

### Changing `localized` later

Toggling `localized` on a component field or on a field inside a component moves content for every entry using the field, in every stage (published versions stay as they were), so it needs confirmation:

| Change                                       | What happens to content                                                                                                                                         |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A field inside a component becomes localized | Its shared value becomes the default locale's; other locales fall back to it.                                                                                   |
| A field inside a component becomes shared    | The default locale's value (else the shared one) becomes the shared value; other locales' values are dropped.                                                   |
| A component field becomes localized          | Every locale with content gets its own copy of the items, with missing translations filled from its fallbacks, so nothing visible changes. Item ids stay.       |
| A component field becomes shared             | The default locale's items become the shared items. Other locales keep their translations of items with the same id; items only another locale had are dropped. |

**Upgrading.** Data saved before item ids existed gets them from a one-off backfill (documents in every stage, published versions, draft history and trash). It's idempotent: `npx convex run itemIds:start`.

**Storage** (for contributors). An entry has a shared document (`"*"`) and one per locale in each stage. A shared component field keeps its items in the shared document, without localized inner values. Each locale's document holds, under the same field id, an overlay of that locale's localized inner values keyed by item id, for the field's items at every depth: `{ "<itemId>": { "<innerFieldId>": value } }`. Item ids are valid Convex field names, and overlays count toward the locale document's size limit (about 900 KB). Only `packages/core/src/localizedData.ts` reads or writes overlays: `splitLocalized`, `mergeLocalized` (and `mergeLocalizedWithSources`), `localeDocumentValues`, `pruneOverlays`, `withItemIds`, and for schema changes `relocalizeStage`, `replayLocalizedToggles`, `localizationDrift` (trash restore) and `normalizeStage`.

## AI translation

With an Anthropic key set up (see [AI](AI.md)), Zelto translates localized text fields (string, text, Markdown and rich text) from the default locale:

- **✦ AI → Translate from English** on a field, or **⋯ → Translate entry** for all of them.
- A review dialog shows each field's source next to the suggestion. **Accept** or **Reject** each one, then **Apply**; accepted translations go into the form and autosave saves them. Nothing changes until you apply.
- The source is the default locale's saved draft.
- Rich text is translated text node by text node, so headings, lists, links, marks, tables and embedded entries keep their structure. Code blocks and inline code aren't translated.
- Blocks are translated inside. In shared blocks, the localized fields of each block are translated, and the suggestion holds the target locale's own values for those blocks; the blocks themselves stay shared. A localized block list is translated whole: the source locale's blocks (same ids), with every text field translated. The review lists each translated text by block, such as "Blocks › Hero #2 › Heading".
- Each field's description is passed to the model as its purpose, and its maximum length as a limit.
- Translating needs the `content:update` permission.

### Glossary and brand voice

**Settings → Locales → Glossary** holds, per environment:

- **Terms**: terms written in the default locale, each with the translation to use in each other locale. An empty translation leaves the choice to the model.
- **Keep as written**: product names and other terms that stay untranslated, one per line.

Each request sends the terms and kept terms that appear in the text being translated. Editing the glossary needs `settings:write`; everyone who can read content can see it.

The voice translations are written in comes from the [brand kit](./BRAND-KIT.md) (**Settings → Brand kit**), with the target locale's override applied: its voice, banned and preferred terms, and style rules. The brand voice used to live in the glossary; it moved to the brand kit, so there is one voice for every AI feature.

## Right-to-left locales

When the locale being edited is written right to left (Arabic `ar`, Hebrew `he`, Persian `fa`, Urdu `ur`, Pashto, Sindhi, Yiddish, Dhivehi, Central Kurdish and Uyghur, including regional variants like `ar-EG`), localized text fields and the rich text editor are right to left. Shared fields such as slugs and URLs, the labels and the toolbars stay left to right. Settings → Locales marks these locales **Right to left**.

## Translation files and connectors

XLIFF and CSV export and import for translation vendors, the translation memory, and DeepL, Google Translate and webhook connectors for translate-from-locale: see [TRANSLATION-FILES.md](./TRANSLATION-FILES.md). Per-locale review workflows: see [WORKFLOWS.md](./WORKFLOWS.md#locales).
