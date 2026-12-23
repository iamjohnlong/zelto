# Project home (dashboard)

A project opens on its home page, for the environment you're in. It greets you, shows the content at a glance (entries per model by status, assets, schema proposals, tokens and members for those who manage them) and then a column of widgets on each side:

| Widget             | What it shows                                                                                                  |
| ------------------ | -------------------------------------------------------------------------------------------------------------- |
| Waiting for you    | Entries in a [workflow](./WORKFLOWS.md) step you may move on (only where the environment has workflows)        |
| My tasks           | Your open [tasks](./COLLABORATION.md#tasks), soonest due first, with a checkbox to complete each               |
| Recently edited    | The latest edited entries                                                                                      |
| Recent activity    | The latest rows of the [activity feed](./COLLABORATION.md#activity-feed); **View all** opens the Activity page |
| Upcoming           | The next [scheduled](./PUBLISHING.md) publishes and releases                                                   |
| Getting started    | First steps, while the project is close to empty                                                               |
| Translation status | Per locale, how much content is translated, outdated or missing                                                |
| Content health     | Findings of the latest Content health agent run, overdue tasks and drafts nobody edited for a long time        |
| Quick actions      | Shortcuts to what you may do next                                                                              |
| Apps               | Dashboard widgets of [installed apps](./APPS.md)                                                               |

**Customize** (top right) hides and shows widgets. The choice is yours alone and is kept per project, on every device.

## Translation status

For each locale other than the default, over the models that have localized fields (localized fields inside their blocks count):

- **Up to date**: the entry has content in the locale, and the default locale's draft wasn't saved after it.
- **Outdated**: the entry has content in the locale, but the default locale's draft was saved after the locale's. The default locale may have changed something this locale should follow.
- **Missing**: the entry has no content in the locale yet ("Not translated" in the entry's Details).

These are the same statuses the entry's Details card shows per locale, counted over drafts. Trashed entries aren't counted, and entries your content permissions don't let you read are skipped.

The widget also counts **values**: how many localized values the sampled entries have in the default locale, and how many of those the locale has its own translation of. Each top-level localized field counts once, each localized field inside a shared block counts once per block, and a localized block list counts as one value.

**Accuracy.** To stay cheap enough for a live page, the widget looks at the 100 most recently edited drafts of those models (shared between them), and says "Based on the 100 most recently edited of N entries" when there are more. "Outdated" compares save times: any save of the default locale counts, even one that didn't change a localized field, so it can over-report; it never misses a change.

## Content health

- **Open findings** of the latest finished run of the **Content health** agent (Settings → AI agents): how many, by severity, and the most common kinds (empty required fields, images without alt text, brand kit issues, stale content). The widget leads to that run in **Suggestions**, where they're reviewed. Without a run yet, it says how to start one.
- **Overdue tasks**: open tasks past their due date, leading to the Tasks page's Overdue view.
- **Not edited for N+ days**: drafts nobody saved for the Content health agent's stale limit (180 days unless the agent is configured otherwise). This check needs no agent run.

Counts stop at 500 and read "500+". Entries your content permissions don't let you read, and fields hidden from you, aren't counted; for a role limited that way, each check looks at up to 300 rows.
