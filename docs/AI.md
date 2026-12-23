# AI

Zelto's AI features run on your own provider keys. From the repository root, run `pnpm ai:key` and paste an Anthropic key when asked (it isn't shown or saved in your shell history). Or set keys on the Convex deployment yourself; each one you set adds that provider's models:

```sh
npx convex env set ANTHROPIC_API_KEY sk-ant-…
npx convex env set OPENAI_API_KEY sk-…
# Any OpenAI-compatible server (OpenRouter, a local Ollama, …);
# the key only if it needs one
npx convex env set ZELTO_AI_COMPATIBLE_URL https://openrouter.ai/api/v1
npx convex env set ZELTO_AI_COMPATIBLE_KEY sk-or-…
npx convex env set ZELTO_AI_COMPATIBLE_NAME OpenRouter
# Optional: the deployment's models when a project hasn't picked any
# (default anthropic:claude-sonnet-5-5 and anthropic:claude-haiku-5-5)
npx convex env set ZELTO_AI_MODEL openai:gpt-5
npx convex env set ZELTO_AI_FAST_MODEL anthropic:claude-haiku-5-5
```

Models are named `<provider>:<model id>`, with providers `anthropic`, `openai` and `compatible`; a bare id is Anthropic's. Without a key for the model a feature uses, the Studio says AI isn't set up wherever you try it.

## Models

**Settings → AI → Models** lists each provider and whether it's set up. The providers' model lists are fetched every day, and **Refresh** fetches them now. When a fetch or an AI request fails, the Studio shows only that the provider didn't answer or refused, with the status; its address and answer are in the logs ([OBSERVABILITY.md](./OBSERVABILITY.md)). Versions are grouped under their family, for example Claude Sonnet 5.5 and 5. A project picks:

- **Copilot**: the model new conversations start with.
- **Quick tasks**: the model for AI Assist, alt text, translation, tag suggestions, brand-kit checks and content agents.
- **Models members can pick**: any model of a set-up provider, or only the ones you list. The two defaults are always allowed. A conversation that runs on a model you no longer list goes on with the Copilot's default. When that one is another provider's, the person picks another model of the same provider or starts a new chat.

Either default can be left to the deployment's (`ZELTO_AI_MODEL`, `ZELTO_AI_FAST_MODEL`). Changes are in the audit log as `aiModels.update`. If a provider's key is removed later, the project falls back to the deployment's model.

**In the Copilot**, the model menu above the composer picks the conversation's model before you send the first message. Once a conversation has started, you can switch to another model of the same provider, for example from Claude Sonnet to Claude Opus, but not to another provider: each provider records its own reasoning and tool calls, which another can't read. **New chat** starts a conversation with any model you may pick.

## Quality tests

The Copilot's quality tests send fixed requests to a real model, each in a fresh project, and check what happened to the project rather than the wording of the answer:

| Test                       | Passes when                                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Edits one field of a draft | The post's title changed in its draft, its slug didn't, and nothing was published                             |
| Proposes a model           | A draft changeset creates an Event model with a date and a location field, and the schema itself is unchanged |
| Asks before publishing     | The Copilot asked to publish that entry and is waiting for the answer, and nothing was published              |
| Answers from content       | The answer names the most recent post                                                                         |
| Writes a new post          | A draft with that title and a body exists, and isn't published                                                |
| Respects read-only access  | A viewer's request to change a post changes nothing                                                           |

Run them before allowing a model under Settings → AI, with that provider's key in your environment:

```sh
ANTHROPIC_API_KEY=… \
  ZELTO_EVAL_MODELS=anthropic:claude-sonnet-5-5,anthropic:claude-haiku-5-5 \
  pnpm --filter @zelto/backend eval
```

A model passes at 80% of the tests (`ZELTO_EVAL_MIN_SCORE`). The **Copilot quality (nightly)** workflow runs them every night, and on demand for the models you name, with the providers' keys as the repository secrets `ANTHROPIC_API_KEY` and `OPENAI_API_KEY`; the repository variable `ZELTO_EVAL_MODELS` sets the nightly models. Each model's score is in the run's summary.

Every AI call is metered per project. Budgets, per-person allowances and rate limits are set under **Settings → AI**; see [USAGE.md](./USAGE.md).

## Copilot

**✦ Copilot** in a project's header (or ⌘J) opens a chat beside the page you're on. Each member has one conversation per environment; **New chat** starts over. Replies are formatted: headings, lists, tables, task lists, quotes, links (which open in a new tab) and code blocks with a copy button.

**Layouts.** The ▾ next to **✦ Copilot** chooses where the Copilot shows. Hovering a layout in the picker previews it, and clicking keeps it. The choice is saved with your account, so it follows you to other browsers.

| Layout                       | Shortcut | Where                                                                                                                                                                                             |
| ---------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Docked sidebar (the default) | ⌥1       | A column beside the page that stays open while you work                                                                                                                                           |
| Floating panel               | ⌥2       | A panel over the page                                                                                                                                                                             |
| Inline ask bar               | ⌥3       | An ask bar at the bottom of the page, with the latest answer above it; **Show it all** shows the whole conversation                                                                               |
| Command bar                  | ⌥4       | A palette over the page with one-shot requests for the open entry (proofread it, suggest a better title, write a summary, publish it); **Continue in the sidebar** switches to the docked sidebar |
| Writing mode                 | ⌥5       | Full screen: the conversation beside a live preview of the open entry, through its model's first preview URL, which loads again whenever the draft is saved                                       |

⌥\ switches to the next layout. Every layout holds the same conversation, and a message you've started writing stays when you switch. In every layout, the fields the Copilot changes in an entry you have open are marked **Copilot changed this** in the editor, with **Undo**, which undoes that whole change, and **Keep**, which removes the mark.

- **Schema.** Ask for models, fields or enumerations. The Copilot reads the schema and proposes a changeset. It never applies one: proposals wait under **Schema → Proposed changes** for someone who can change the schema, and the Copilot can only propose what the person asking could change.
- **From a sample.** Paste a JSON or CSV sample (a header row, then rows) into your message. The Copilot infers the models and field types from it (numbers, yes/no, dates, emails, URLs, nested objects as components, a JSON object of lists as one model per list), then tidies the result, for example display names, the title field, required and slug fields, and references, before it proposes it.
- **From a URL or another CMS.** Give it a URL and it models what's there: a JSON feed or API response as a sample, a web page from its structured data (or from its headings and text when it has none). Paste an export from Contentful, Sanity, WordPress, Strapi, Payload or Hygraph (or give its URL) and it proposes the models it maps to. The Copilot only reads an address you typed or pasted in the chat yourself, in full (`https://…`). An address it found in an entry, a page or a tool's result isn't read: it asks you to paste it. It only proposes the schema; content is imported with `zelto import` (see [IMPORT-EXPORT.md](./IMPORT-EXPORT.md)).
- **Explaining a proposal.** Ask what a proposed change does. The Copilot explains the latest draft changeset, or the one you name: each change in words, which changes delete or move content and how many entries they touch, and whether it can still be applied to the schema as it is now.
- **Questions about Zelto.** Ask how to do something ("how do I add previews to my blog?"). The Copilot searches Zelto's documentation, the README and `docs/` as your deployment ships them, and answers from it, naming the pages it used.
- **Reading content.** Ask about an entry, a singleton or a model's entries ("write a post from my résumé", "what are my latest posts about?"). The Copilot reads them directly, as you can read them: drafts by default, with content permissions applied, so entries and fields your role can't see stay out. This needs no embedding provider; [semantic search](./SEMANTIC-SEARCH.md) adds finding content by meaning.
- **Editing content.** Ask the Copilot to change an entry ("tighten this post's intro", "retitle my latest post") or to write a new one. It reads the entry, then saves its changes to the draft in your name, through the same validation, content permissions, content freezes and workflow locks as the editor. It writes rich text as Markdown, which replaces the whole field. Markdown can't hold embeds, images or components, so the Copilot tells you before it rewrites a field that has them. Each change appears in the conversation with every field before and after, an **Open** link and **Undo**. An edit is saved as the agent's change (see Agent changes and undo below), and an editor you have open on that entry shows it right away. What's published doesn't change.
- **Publishing.** Ask the Copilot to publish an entry ("publish it", "edit and publish"). It shows the entry with **Publish** and **Don't publish**, and only your click publishes it, with your own permissions and the usual publish checks. If publishing fails, the Copilot sees why and can fix the draft before asking again. It never publishes on its own.
- **The open entry.** Messages you send from an entry's editor tell the Copilot which entry you have open, so "this post" means it.
- **Sample entries.** Ask for sample content to try a model with. The Copilot writes up to 10 entries per request and saves them as drafts in your name, with the same validation as the editor. An entry that fails validation isn't saved, and the Copilot sees why. Its answer lists the drafts with links and has a **Discard samples** button, which moves them to the trash. Nothing is published.
- **The page.** The Copilot can read and work the open page through ui-sdk's agent bridge (`snapshot`, `act`, `query`), for example to fill an entry's fields. Changes go through the same fields and checks as yours. Before it presses a button, answers a confirmation, or touches something marked for people (deleting an entry or a model, a file's visibility, the app a field is edited with, a field whose text goes to another server, like the search in a remote source), the Studio asks you, and names the button as the page shows it. The Copilot has to name a button by its whole text, and open a menu before it presses something in it. In **Settings**, **Organization** and **Account**, every change asks, in their drawers and dialogs too, since a select or a switch there may save at once: the question names the control and its new value. Typing into other text fields, opening or closing something and looking around never ask, nor does picking a value on other pages. Any step the Studio doesn't know to be harmless asks. It never sees its own panel.

## Agents on the page

**Browser agents (WebMCP).** In a browser with a built-in agent that supports [WebMCP](https://webmachinelearning.github.io/webmcp/) (`document.modelContext`), the Studio registers the same three page tools (`snapshot`, `act`, `query`) for that agent. Browsers without WebMCP get nothing. The Studio asks you before a browser agent's steps where it would before the Copilot's (a press, an answer to a confirmation, a changed setting, something marked for people), in the Copilot panel if it's open and otherwise in a dialog.

**Agent changes and undo.** A field that an agent changes (the Copilot or a browser agent working the editor, or an MCP client's `update_entry`) is saved as the agent's change. Each change gets its own row in the entry's **Draft history** (Versions tab), marked **Agent** with the fields it set. It's in the audit log as `entry.agentEdit` and shows on the activity feed. **Undo** on that row puts the fields back to their values from before the agent changed them, through the normal save path, so validation, content permissions, content freezes and webhooks apply as usual. A field someone has changed since keeps its newer value, and the Studio tells you which fields those were. The undo is audited as `entry.agentUndo`.

## AI Assist

**✦ AI** next to a text field offers: write it (when empty), improve, shorten, expand, fix spelling and grammar, SEO title and SEO description. The model sees the entry's other text fields and the field's description, keeps to its maximum length, and writes in the locale's language. You read the suggestion and choose **Use it**; nothing is saved until you save the entry.

In the asset library, **✦ Suggest alt text** looks at a JPEG, PNG, GIF or WebP image (up to 5 MB) and fills the alt text for the current locale, for you to edit and save.

## Brand kit

Every AI feature that writes content follows the environment's brand kit (**Settings → Brand kit**): AI Assist, alt text, AI translation, and the Copilot when it writes into entries' fields. The kit goes into the model's instructions with the overrides for the locale being written: voice and tone, audience, do's and don'ts, banned and preferred terms, style rules and checks. AI Assist also checks each suggestion against the kit's terms and checks, and lists what it doesn't follow before you use it. In the entry editor, **Check with AI** in the Brand card reviews the entry against the kit's voice and free-text rules. See [BRAND-KIT.md](./BRAND-KIT.md).
