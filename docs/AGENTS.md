# Content agents

Content agents (AI-03, AI-05) work through entries and suggest changes: translations, SEO metadata, summaries, tags, link fixes and content health fixes. **An agent never changes content by itself.** It produces suggestions and findings; people review them field by field and approve or reject each one. Approved values are saved to the entry's draft as the person who approved them.

## The agents

Turn agents on and configure them in **Settings → AI agents**. Each environment has one configuration per agent.

| Agent            | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                  | AI                   |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| Translator       | Translates localized text fields (string, text, Markdown, rich text) from the default locale into the target locales, including the localized fields inside blocks (each block by its id; a localized block list as a whole). Follows the environment's glossary (approved translations, terms kept as written) and the brand kit for the target locale. Rich text keeps its structure: only text nodes are translated.                       | Yes                  |
| SEO & GEO expert | Writes meta titles and descriptions, or the fields of an SEO component. When the model has fields for them, also writes an answer-first summary or an FAQ for AI search engines (GEO).                                                                                                                                                                                                                                                        | Yes                  |
| Summarizer       | Writes excerpts and summaries from the entry's content.                                                                                                                                                                                                                                                                                                                                                                                       | Yes                  |
| Tagger           | Picks taxonomy terms (only terms the field allows: its taxonomy, subtree and leaf rules), enumeration values and free-form tags (string list fields named like `tags` or `keywords`).                                                                                                                                                                                                                                                         | Yes                  |
| Link checker     | Checks every link in URL, text, Markdown and rich text fields (and in components). Reports broken links (4xx/5xx, unreachable). A link that redirects gets a fix pointing at the new address; a link that's gone (404/410) in a URL or rich text field gets a fix that removes it. Links to private or local addresses aren't fetched (the same SSRF guards as remote sources).                                                               | No                   |
| Content health   | Reports images without alt text, entries not updated for a while ("stale"), required fields that are empty (publishing would fail) and brand kit issues, with a fix when the brand kit has one. Images and required fields inside blocks are checked too, per locale (alt text is per locale, so an image in a shared block is checked in every locale). Optionally asks the model for readability rewrites of long text and Markdown fields. | Only for readability |

### Configuration

- **Models** and **fields**: by default an agent works on every model where it finds fields by name and type (for example `excerpt`, `summary`, `metaTitle`, `seo`, `tags`). Pick fields to override that per model.
- **Locales**: the translator's target locales (default: every other locale); for the other writing agents, the locales localized fields are written in (default: the default locale).
- **Only fill empty fields**: on by default; turn it off to also get new values for fields that have one.
- **Instructions**: added to the agent's own instructions and the brand kit.
- **Schedule**: daily or weekly at a time (UTC).
- **Collect approved changes in a release** (see Guardrails).
- Content health: **stale after** (days, default 180) and the **readability pass**.

Changing agents needs `settings:write`; seeing them needs `settings:read`.

## Runs

A run is one agent working through a set of entries:

- one entry, a selection, all entries of a model, or the entries of a saved view;
- **at most 500 entries per run**; larger sets are refused, so pick a view or a selection;
- only what the person who starts it may read: entries and locales their [content rules](./PERMISSIONS.md#content-rules) leave out are skipped, and the agent doesn't see fields hidden from them. Their access is checked again before each batch, and the run stops when they can't change drafts any more.

Runs work in batches of scheduled actions (4–20 entries each, depending on the agent) and report their status, progress, cost and errors per entry (for entries your role can't read, only how many errors there were). Starting, cancelling and deleting runs needs `content:update`. **Suggestions** in the Tools section of the sidebar lists the recent runs; open one to see its progress, cost and errors and to review it.

A run stops when the project's AI budget is used up, the provider refuses, or AI isn't set up (`ANTHROPIC_API_KEY`); suggestions made until then stay. When the person's AI rate limit is hit, the run waits and picks up where it was.

## Reviewing

Each suggestion is one field of one entry in one locale, or one value inside a block of that field. The review shows it as a field-level diff, like comparing versions, with the agent's reasoning. A value inside a block is shown by where it is, such as "Blocks › Hero #2 › Heading" (the block's type and position); it's tracked by the block's id, so moving blocks doesn't misplace it, and approving a suggestion for a block that was removed since is refused. The SEO & GEO expert and the summarizer read the text inside blocks too.

- **Approve** saves the value to the entry's draft. **Approve all for this entry** and **Approve all valid** (for the whole run) approve in bulk.
- **Reject** records the decision. Findings without a fix (a broken link in plain text, missing alt text) are **dismissed** once handled.
- The entry editor's sidebar shows a **Suggestions** card when an entry has suggestions waiting, with the review in a dialog.
- A newer run's suggestion for the same field replaces an older one that's still waiting.

Approving goes through the same write path as editing: the draft is validated, and content rules, content freezes and workflow locks apply. If a value can't be saved, it stays pending and shows why; when it's your role that may not change it, only you are told, and it keeps waiting for someone who may. A member sees, counts and decides only the suggestions on entries and fields their role can read, and **Approve all valid** takes the ones they may also change. Approving is recorded in the audit log as `agent.approve` by the person who approved it, with the agent, the run and the field in its details. Rejecting is recorded as `agent.reject`.

## Guardrails (AI-05)

- **Agents never publish or delete.** They only create suggestions; drafts change only when a person approves.
- **Validated before approval.** Every suggested value is checked against the field's validations when the agent makes it. A value that fails (too long, wrong pattern, an enum value that doesn't exist) shows its problems and **can't be approved**. The draft is validated again on approval.
- **Changed since?** If someone edited the field after the agent read it, approving is refused, so an agent's suggestion never overwrites newer work. Run the agent again for a fresh suggestion.
- **Brand kit.** AI agents write with the brand kit's voice and terms in their instructions, and every suggested value is checked by the brand kit linter. Warnings are shown with the suggestion.
- **Content rules, freezes and workflows.** Approval happens as the approving person, so their role's content rules, any content freeze and a workflow step that locks drafts are respected.
- **Releases.** With **Collect approved changes in a release** on, each approval adds its entry to the agent's open release (`<Agent> suggestions`, created when needed) as a publish item. Nothing is published until someone who may publish reviews and runs the release.

## Triggers

- **By hand**: the **Run agent** button in Suggestions (a model, or one of its saved views), **Run agent…** in the content list's selection bar, and **Run agent…** in the entry editor's ⋯ menu.
- **On a schedule**: daily or weekly at a set time (UTC). A scheduled run covers the 500 most recently changed entries of the agent's models and runs as the person who last saved the agent's settings, as long as they may still edit content.
- **From a workflow step**: in **Settings → Workflows**, a step's **Run AI agents** lists agents to run when an entry enters the step. The run is on that entry, as the person who moved it, and its suggestions wait in the entry's sidebar. An agent that can't run (turned off, nothing to do in that model) never blocks the move. A step that locks drafts also blocks approving them until the entry moves on or back.

## Costs

AI agents call the project's quick-tasks model (Settings → AI, see [AI.md](./AI.md#models); Claude Haiku by default) with structured output: one call per entry (the translator: per entry and target locale). Each call is metered against the project's AI budgets as `agent:<agent>` for the person who started the run, and shows in **Settings → Usage**. A run's page shows its tokens in and out and the number of calls. The link checker and content health (without readability) make no AI calls.
