# Translation files, memory and connectors

Zelto exchanges content with translation vendors as XLIFF or CSV files, remembers approved translations, and can translate with DeepL, Google Translate or your own service instead of the AI model. See [LOCALIZATION.md](./LOCALIZATION.md) for locales and translate-from-locale.

## Exporting for translation

Open **Export for translation** from:

- the content list (select entries, then **Translations** in the bulk bar);
- an entry's **⋯** menu;
- **Settings → Translations**.

Choose:

- **Entries:** the selected ones, every entry of a model (optionally only those a saved view's filters match), or the entries of an open or scheduled release. One file holds at most 200 entries; the toast says when there were more.
- **From** and **Into:** the source and target locales.
- **Format:**
  - **XLIFF 2.0** (recommended). Every current translation tool reads it.
  - **XLIFF 1.2**, for older tools.
  - **CSV**, for spreadsheets. It's UTF-8 with a byte order mark.
- **Only texts not yet translated:** leaves out texts the target locale already has.
- **Pre-fill from the translation memory:** exact matches of approved translations start translated. XLIFF marks them `state="translated"` with `subState="tsr:memory"`.

### What's in a file

A file holds one **unit** per text of the draft in the source locale (the locale's own values, not fallbacks):

- a localized text field (string, text, Markdown or rich text);
- a text inside a block: a shared block list's localized fields, by item id, or every text field of a localized block list (see [Translating components](./LOCALIZATION.md#translating-components)).

Hidden fields, and fields your role can't read, are left out.

Each unit has an id: `<fieldId>`, or `<fieldId>.<itemId>.<innerFieldId>` inside a block. It also carries the hash of its source text (`tsr:hash`, the `source_hash` column), which import uses to notice later changes.

Units are split into **segments**: a plain text is one segment, and rich text has one segment per paragraph or heading (code blocks aren't translated). Inside a segment, rich text formatting and embeds travel as **inline codes**, so translators can't break the document:

| In the document                                          | XLIFF 2.0                                                    | XLIFF 1.2                         | CSV        |
| -------------------------------------------------------- | ------------------------------------------------------------ | --------------------------------- | ---------- |
| Bold, italic, underline, strikethrough, link around text | `<pc id="1">…</pc>` (`<sc>`/`<ec>` when formatting overlaps) | `<g id="1">…</g>` (`<bx>`/`<ex>`) | `{1}…{/1}` |
| Line break, inline code, inline component embed          | `<ph id="2"/>`                                               | `<x id="2"/>`                     | `{2/}`     |

In CSV, a literal brace is written twice: `{{` and `}}`.

Formatting codes may move, be repeated or be dropped. Standalone codes (line breaks, embeds, code) must appear exactly once. A translation with a code the source doesn't have is refused.

XLIFF 2.0 files keep each code's ProseMirror mark or node in `<originalData>`, and describe the unit in `<notes>`: its location (e.g. "Blocks › Hero #2 › Heading"), its type and maximum length, and its codes.

## Importing translations

Open **Import translations** from the same places and choose the file (XLIFF 2.x, XLIFF 1.2 or CSV). The preview lists every unit before anything is saved, with its current target text and the imported one. Each unit has a status:

| Status         | Meaning                                                                        |
| -------------- | ------------------------------------------------------------------------------ |
| Ready          | It will be written.                                                            |
| Unchanged      | The target already has this text.                                              |
| Outdated       | The source text changed since the export: the translation is of an older text. |
| Not translated | The file has no translation for it.                                            |
| Invalid        | The translation breaks the codes, or segments are missing.                     |
| Missing        | The entry, field or block no longer exists, or you can't read it.              |

**Import** writes the ready units into the target locale's drafts, one save per entry, through the normal draft path. Validation, content freezes, workflow locks and content permissions apply. A unit that can't be saved is reported with the reason, and the others go on.

Outdated translations are skipped unless you turn on **Also import the outdated translations**. Translations from up-to-date units are added to the translation memory; outdated ones aren't.

## Translation memory

The project keeps approved segment pairs per source and target locale. They come from:

- imported files;
- suggestions you accept in translate-from-locale.

A segment matches when its text and formatting are the same (codes are compared by order, so the same sentence matches in any field). Exact matches pre-fill exports, and translate-from-locale takes texts whose every segment matches from the memory without asking any provider ("From translation memory").

Each pair records the model, field and entry it came from. Someone whose custom role limits content sees only pairs from models, fields and locales they can read, and only those pre-fill their exports and translations. Pairs saved before this was recorded don't say where they came from, so only roles without content rules see and use them.

**Settings → Translations → Translation memory** shows the count per pair of locales and the recent pairs. You can forget a pair, clear a pair of locales, or clear it all (settings:write).

## Connectors

Translate-from-locale (**⋯ → Translate entry**) can use these instead of the AI model; pick one in **Translate with**:

| Connector         | Set up                                                                                                               |
| ----------------- | -------------------------------------------------------------------------------------------------------------------- |
| DeepL             | Set `DEEPL_API_KEY` on the deployment (`npx convex env set DEEPL_API_KEY …`). Keys ending in `:fx` use the free API. |
| Google Translate  | Set `GOOGLE_TRANSLATE_API_KEY` (Cloud Translation v2).                                                               |
| Webhook connector | **Settings → Translations → Connectors → Add a webhook connector** with a name and URL.                              |

Machine connectors translate paragraph by paragraph with formatting as tags (DeepL `tag_handling=xml`, Google `format=html`). The glossary's "don't translate" terms are protected. Texts inside components embedded in rich text are only translated by the AI model.

### Webhook connectors

Zelto POSTs JSON to the connector's URL, signed like webhooks (`Zelto-Signature: t=…,v1=…`, HMAC-SHA256 of `<t>.<body>` with the connector's secret; verify it with `verifyWebhook` from `@zelto/core`, see [WEBHOOKS.md](./WEBHOOKS.md)):

```json
{
  "type": "translation.request",
  "sourceLocale": "en",
  "targetLocale": "de",
  "segments": [
    {
      "id": "body#s1",
      "text": "Read {1}the docs{/1}{2/}today",
      "xml": "Read <pc id=\"1\">the docs</pc><ph id=\"2\"></ph>today"
    }
  ],
  "doNotTranslate": ["Zelto"],
  "terms": [{ "term": "Pricing", "translation": "Preise" }]
}
```

Answer with HTTP 200 and `{ "translations": [{ "id": "body#s1", "text": "Lies {1}die Doku{/1}{2/}heute" }] }`, or with `xml` instead of `text`. Leave out segments you can't translate. The request times out after 30 seconds. The URL must be public; for local development set `ZELTO_REMOTE_ALLOW_PRIVATE=1` on the deployment.

## CLI

```sh
zelto translations export --from en --to de --model Post \
  --format xliff2 --out post-de.xlf
zelto translations export --from en --to fr --release <releaseId> \
  --only-missing --out fr.csv --format csv
zelto translations import post-de.xlf --dry-run
zelto translations import post-de.xlf --apply-outdated --yes
```

Selection: `--model <apiId>` (with `--view <id>`), `--entries <id,…>` or `--release <id>`. `--no-memory` skips pre-filling. Export needs a token with `content:read`; preview and import need `content:read` and `content:update`, since both answer the texts of drafts. All of them need a token that reads the `DRAFT` stage. The management API endpoints are `POST /management/v1/translations/export`, `/preview` and `/import`.

## Permissions and audit

- Exporting needs `content:read`; importing and accepting translations need `content:update`.
- Connectors and clearing the memory need `settings:write`. Adding a connector also takes `content:read` and a role without [content rules or limited fields](./PERMISSIONS.md#what-a-limited-role-cant-set-up), since it receives the texts others translate. Without `settings:write`, a connector shows only its URL's origin.
- Every export and import is in the audit log (`translations.export`, `translations.import`), as are connector changes and memory clears.
