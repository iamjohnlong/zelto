# Review workflows

A workflow is a series of review steps that entries of some models move through before they go live, such as Draft → Review → Approved (WF-01). Moving an entry fires the `entry.transition` webhook (WF-02). Workflows belong to an environment and are managed in **Settings → Workflows**, which needs `settings:write`.

## Setting up a workflow

- **Models:** a workflow covers one or more models. A model follows at most one workflow.
- **Steps:** an ordered list with at least 2 and at most 20 steps. Each step has:
  - **Name**, **API ID** (upper case, e.g. `IN_REVIEW`) and **color**;
  - **Roles** and **API tokens** that may move entries _into_ the step. When both are empty, anyone who can edit content may;
  - **Allow editing**. When it's off, drafts are locked while entries are in the step;
  - **Send back to**: the step that "Send back" moves an entry to, e.g. when a reviewer rejects it;
  - **Publish to**: stages that moving into the step publishes the draft to.
- **Override roles** (owner and admin by default) may move entries to any step and publish outside the workflow.
- A new workflow starts with three steps: Draft (editable) → In review (locked, sends back to Draft) → Approved (locked, publishes to Published, sends back to Draft).
- The first step must allow editing, because new entries start there.

Approval counts (N reviewers before a step can be left) aren't supported yet.

## How entries move

- An entry has one current step. The step belongs to the entry as a whole, not to each locale, as in Hygraph.
- New entries, and entries created before the workflow existed, are in the first step. Entries in a step that's later deleted also go back to the first step.
- Without an override role, an entry can move only:
  - **on** to the next step, by whoever may move entries into that step;
  - **back** to its current step's "Send back to" step, by whoever may enter that step or the next one (whoever can approve can also reject).
- Moving also needs `content:update`, the content rules' `transition` permission (see [PERMISSIONS](./PERMISSIONS.md)), and `content:publish` when the target step publishes.
- **Publishing steps are atomic.** Moving into a step with "Publish to" stages publishes the draft in the same transaction. If publishing fails (a required field is empty, a unique value is taken, a content freeze), the move fails too and the entry stays in its step.

## What a workflow enforces

- **Locked steps:** saving a draft of an entry in a step that doesn't allow editing fails with `WORKFLOW_LOCKED`. This applies to everyone, override roles included: move the entry back first. It covers every write path (Studio, GraphQL, REST, MCP, bulk actions, imports, translation, find & replace).
- **Publishing happens through steps.** When a model has a workflow, publishing to a stage succeeds only if:
  - the entry is in a step whose "Publish to" includes that stage; or
  - the publisher has an override role.

  Anything else fails with `WORKFLOW_REQUIRED`. This covers the Publish button, the APIs, bulk publish, scheduled publishes and releases.
  - Schedules and releases are checked **when they run**, as the person who planned them. A scheduled publish of an entry that's still in review fails at its time with `WORKFLOW_REQUIRED`, and the failure is recorded on the schedule (or release item).
  - Unpublishing isn't restricted by workflows.

## In the Studio

- **Entry editor:**
  - The bar shows the step as a colored pill. Clicking it shows the workflow's steps and the entry's history.
  - **Move to <next step>** replaces Publish, with **Send back to <step>** and, for override roles, every other step plus **Publish outside the workflow** in its menu.
  - Each move asks for an optional comment.
  - In a locked step, a banner explains why the fields are read-only.
- **Content list:** a **Step** column and a Step filter (Columns / Filters) for models with a workflow.
- **Dashboard:** **Waiting for you** lists up to 20 entries in a step past the first that you can read and whose next step you may move them into.
- **Notifications:** when an entry is moved, the members who may move it on from its new step get a notification (not the person who moved it).

## Locales

A workflow can be limited to some locales, and can move each locale on its own (**Edit workflow → Locales**).

- **Locales:** the locales the workflow governs. The others are edited and published as if there were no workflow. Empty means every locale (what existing workflows do).
- **Each locale moves on its own:** an entry's locales are in their own steps, so German can be in review while English is published.
  - Moving a locale into a step that publishes publishes that locale only.
  - A locale in a locked step can't be edited; the other locales can.
  - Values every locale shares (fields that aren't localized, the items of shared block lists) belong to each governed locale's content: they can't change while any governed locale is in a locked step.
  - Steps can apply to some locales only (**Edit step → Locales**), e.g. a legal review for German. The other locales skip them. The first step applies to every locale.
  - When the setting is turned on, each locale starts in the entry's current step.
- **Studio:** the step pill shows the editor locale's step (`In review · DE`); its popover lists every locale's step and the moves by locale. "Waiting for you" lists locales.
- **APIs:** every move operation names the locales to move (see [APIs](#apis)). For a per-locale workflow, leaving them out fails with `VALIDATION_FAILED`, naming the workflow's locales (also in `details.locales`). Workflows that move entries as a whole refuse a locale. The Convex `workflows.move` mutation takes `locale`, and `workflows.entryState` takes `locale` and returns `localeSteps`. Publishing (any path) checks each published locale's step.
- **Several locales in one request:** all or nothing. The locales move in order inside one transaction. If any of them can't move, publishing included, nothing moves: no steps change, nothing is published, audited or sent to webhooks. The error's message starts with the failing locale (`fr: …`), and `details.locale` names it.
- `entry.transition` webhooks carry `transition.locale` for per-locale moves. The move's comment is in `transition.comment`, for webhooks with **Include entry data** on.

## APIs

- **GraphQL:**
  - `moveTo<Model>Step(where: <Model>WhereUniqueInput!, step: String!, comment: String, locales: [Locale!]): <Model>` moves an entry by the step's API ID and returns its draft (in the first locale moved). It needs a token with `content:update`.
  - Entries have `workflowStep { apiId name color workflow }`. It is null when the model has no workflow, and it isn't part of the public (tokenless) schema.
- **REST:** `POST /rest/v1/<collection>/<id>/transition` (or `/<singleton>/transition`) with `{ "step": "REVIEW", "comment": "…" }` returns `{ "data": { "from", "to", "publishedTo" } }`. Per-locale workflows add `"locale": "de"` or `"locales": ["de", "fr"]`, and the response lists each locale's move in `data.locales`. `WORKFLOW_LOCKED` is HTTP 423 and `WORKFLOW_REQUIRED` is 409.
- **MCP:** the `move_entry_step` tool takes `{ model, id?, step, comment?, locales? }`.
- **API tokens** may move entries only into steps that list them. They can never override.

## Webhooks

`entry.transition` is sent on every move. Model filters apply. Stage filters don't, because a move isn't in a stage. Besides the usual fields, the payload carries:

```json
{
  "type": "entry.transition",
  "entry": { "id": "…", "model": "Post", "stage": null },
  "transition": {
    "workflow": { "id": "…", "name": "Editorial" },
    "from": { "apiId": "DRAFT", "name": "Draft" },
    "to": { "apiId": "REVIEW", "name": "Review" },
    "comment": "Ready for a look",
    "publishedTo": []
  }
}
```

Moves in a per-locale workflow add `"locale": "de"` to `transition`.

A move into a publishing step also sends `entry.publish` for each stage.
