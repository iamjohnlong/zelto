# Content lifecycle

## Content freeze

A content freeze stops changes during a time window, such as a launch, an audit or the holidays. For example: "Freeze publishing for all models from Dec 24 to Jan 2".

Manage freezes under **Settings → Content freeze** (it needs _Change settings_; anyone with _See settings_ can view them). A freeze has:

- **Name:** shown wherever the freeze blocks something, e.g. "Launch freeze".
- **Block:** any of _Editing drafts_ (creating, editing and deleting entries), _Publishing_ and _Unpublishing_.
- **Models:** the models it applies to. Leave it empty to freeze every model.
- **Stages:** the stages publishing to and unpublishing from are blocked for. Leave it empty for every stage. Editing drafts is blocked whatever the stages.
- **Starts / Ends:** in your time zone. Without a start it begins at once; without an end it lasts until someone ends it.
- **Roles that can override:** members with these roles may go ahead anyway (see below).

The list shows active freezes first, highlighted, then scheduled ones, then ended ones. The ⋯ menu has **End now** (or **Cancel** for a freeze that hasn't started) and **Delete freeze**. Creating, editing, ending, deleting and overriding a freeze are all recorded in the audit log.

### What a freeze blocks

While a freeze is in force, every way of changing content refuses the blocked changes: the Studio, bulk actions, find & replace, the GraphQL and REST APIs, MCP tools, imports, schedules and releases. Deleting an entry counts as editing its draft and as unpublishing it from every stage it's in.

A blocked change fails with the code `CONTENT_FROZEN` (HTTP 423 in REST). Its message names the freeze and when it ends, e.g. "Publishing is frozen until 2027-01-02 09:00 UTC (Launch freeze)". Its details carry `freezeId`, `name`, `action`, `stage`, `endsAt` (null when open-ended) and `canOverride`. In bulk actions and find & replace, each blocked entry is reported and the others go ahead.

In the Studio, the content list and the entry editor of a frozen model show a banner, e.g. "Publishing is frozen until Jan 2, 09:00 for Post (Launch freeze)". The controls the freeze blocks are disabled, with the reason as their tooltip. When editing is frozen, the editor is read-only and doesn't autosave.

### Overriding a freeze

Members whose role a freeze lists under **Roles that can override** see the controls enabled, and the banner tells them they can override. When their change runs into the freeze, the Studio asks them to confirm and to give a reason. Confirming lets them through that freeze for 15 minutes. The reason is recorded in the audit log (`freeze.override`), and so is every change made through the override (`freeze.bypass`). Cancelling leaves the change undone.

API tokens have no role, so they can't override a freeze.

## Find and replace

**Find & replace** (under Content in the sidebar) searches the drafts of your entries and replaces text in them.

1. Type what to **Find** and what to **Replace with**. Turn on **Regular expression** to search with a JavaScript regular expression; the replacement can then use `$1`, `$<name>` and `$&`. **Match case** decides whether case matters. Regular expressions can also use the flags `m`, `s` and `u`.
2. Narrow the search, or leave the defaults:
   - **Models:** every model by default.
   - **Fields:** text-like fields (single-line text, multi-line text, Markdown and rich text, plus slugs if you choose them) and component fields. Inside components, single, lists and modular blocks alike, every text field is searched, however deeply nested, except slugs. By default every field except top-level slugs.
   - **Locales:** for localized fields, the locales to search. Fields shared by all locales are searched once. In shared blocks, localized fields (see [Localization](./LOCALIZATION.md#translating-components)) are searched in each chosen locale: a match shows the locale and is replaced in that locale only.
3. **Find matches** lists every match by entry, with the field, the locale and the text around it: the match struck through, the replacement highlighted. Matches inside blocks show where they are by block type and position, such as `Hero #3 › Heading`; matches in other lists show their path, such as `tags[1]`.
4. Tick the matches to change (all are ticked at first), then **Replace**. The replacements are saved in batches, with progress, as draft edits.

Things to know:

- **Drafts only.** Find & replace searches and changes drafts. A published entry shows as _Changed_ afterwards; publish it when you're ready. Nothing is published for you.
- **Rich text keeps its formatting.** Text is replaced inside text nodes, so headings, lists, links and marks stay as they are. A match that spans formatting (e.g. half of it bold) is listed with a note but isn't replaced: edit it in the entry.
- **Nothing is overwritten by surprise.** A match is replaced only if the draft still holds it unchanged. If someone edited it since the search, it's skipped.
- **Freezes and permissions apply.** Replacing needs _Change drafts_. Only entries, locales and fields your role can read are searched, and only there text is replaced. Matches in models whose drafts are frozen are listed with a _Frozen_ badge and aren't replaced.
- **Validation applies.** An entry whose replacement would make it invalid (e.g. a slug with spaces) is left as it was, and the page lists why.
- **Limits.** One search lists at most 500 matches; narrow it to see the rest. Patterns are at most 200 characters. Patterns that can take very long to run (nested repetition like `(a+)+`, backreferences, or patterns that match empty text) are refused, and values longer than 200,000 characters are skipped.
- Each replace is recorded in the audit log (`content.replace`, with the search and the entries changed), and changed entries fire `entry.update` webhooks.

## History, compare and restore

An entry's **History** tab (in the editor's side column) lists its published versions, one per publish with its revision number, stage and locales, and its draft history: one snapshot per author per 5 minutes of editing.

**Compare versions** opens a side-by-side diff of any two of them: the current draft, a published revision, or a draft snapshot. It compares the locale you're editing plus the shared (non-localized) fields, and shows only the fields that differ:

- **Text** fields show a word diff: added words in green, removed ones struck through in red.
- **Rich text** is compared as text, with notes on structure, e.g. "Added 1 table", "Removed 2 headings", "Formatting changed".
- **References and assets** list the entries (by title) and files (by name) added and removed. **Lists** show the items added and removed, and whether the order changed.
- **Components** list what changed inside, e.g. "SEO: metaTitle changed" or "Added Hero".
- **Other values** show before → after.

A revision that published only some locales shows the other locales as they were last published before it.

**Restore** puts the left-hand version back into the draft: a single field with its row's **Restore** button, or every field with **Restore this version** (fields the version didn't have are cleared). Restoring never publishes: it saves the draft like an edit, so validation, the draft history and the audit log (`entry.restoreVersion`) apply, and the editor shows the restored values at once. Publish when you're ready. Restoring needs _Change drafts_.

## Trash

Deleting an entry, from the editor, the bulk actions, GraphQL (`delete…`, `deleteMany…`), REST (`DELETE`) or MCP, moves it to the trash. It's a soft delete:

- The entry disappears from every read at once: content lists, GraphQL and REST, search, pickers and the live SDK. References to it resolve as missing (`null`), and new references to it are refused.
- Its unique values (e.g. its slug) are free again for other entries.
- It keeps its id, published versions, draft history and comments, so restoring brings it back as it was and references to it work again.

Right after deleting, a toast offers **Undo**. Later, open **Trash** under _Content_ in the project sidebar. It lists deleted entries with their model, who deleted them, when, and when they'll be purged; entries that were published are marked _Was published_.

- **Restore** brings the draft back, and the published state (every stage it was in) exactly as it was. Bringing the published state back takes what publishing does: _Publish_, a role that may publish to those stages, and no freeze on publishing. Under a [review workflow](./WORKFLOWS.md), the entry must also be in a step that publishes to those stages (it comes back in the step it was deleted in), or your role must be able to override. When that's refused, or without _Publish_, you can still restore the draft only. If another entry took one of its unique values meanwhile, publishing it again fails with `UNIQUE_VIOLATION`, and the toast offers **Restore as draft** instead.
- **Restore as draft only** (in the row's ⋯ menu) brings back only the draft. If one of its unique values is now used by a published entry, the toast says which, so you can change it before publishing.
- **Delete forever** removes the entry, its versions, history and comments for good.

Content for locales removed since the delete is left out when restoring, and fields deleted from the model meanwhile are dropped. A singleton can't be restored while its model has another entry. An entry whose model was deleted is purged with the model.

Entries stay in the trash for **30 days**, then an hourly job deletes them for good. Self-hosters can change the window with the `ZELTO_TRASH_RETENTION_DAYS` environment variable on the Convex deployment. Restoring and deleting forever need _Delete content_, and a freeze on editing drafts blocks restoring. For a custom role with [content rules](./PERMISSIONS.md#content-rules), the trash lists only the entries it can read, and restoring and deleting forever follow its Delete rules. Both are recorded in the audit log as `entry.restore` and `entry.purge`. A restore fires `entry.create` (the draft) and `entry.publish` (each restored stage) webhooks.

## Duplicate, copy and templates

**Duplicate** (the editor's ⋯ menu, or the bulk actions bar) creates a new draft with the same values in every locale. The title gets " (copy)", slugs are made again from it (e.g. `hello-copy`, then `hello-copy-2`), other unique text gets " (copy)", and other unique values are cleared. Singletons can't be duplicated. For a custom role, the copy holds only the locales it can read, without the fields hidden from it.

**Copy to…** (the ⋯ menu) creates a draft of the entry in another environment of the project, or in another project where you can create content. The target needs a model with the same API ID; fields are matched by API ID. Whatever the target can't take is left out and listed when the copy is done:

- fields it doesn't have, or has with another type;
- enum values it doesn't have;
- references and rich text embeds of entries that don't exist there;
- assets that aren't in its library (an asset with the same file content is used when there is one);
- locales it doesn't have (if it has none of the entry's locales, the default locale's content goes into its default locale);
- locales your role can't read, and fields hidden from it, in the environment you copy from.

**Templates** save an entry's values to start new entries from. Choose **Save as template…** in the ⋯ menu, and name it. It saves the draft in the locale you're editing (shared fields included), without slugs and unique values, and is shared with everyone in the project, in every environment. Start an entry from one with the template button next to **New entry** on the content list; **Manage templates…** there lists and deletes them. Values the environment's schema doesn't take are left out. Saving and starting from templates need _Create content_.
