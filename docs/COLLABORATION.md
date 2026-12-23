# Collaboration

Zelto is built for teams editing together: people see each other on an entry, edit rich text at the same time, discuss content in comments, hand work to each other as tasks, and follow what happened in the activity feed.

## Real-time co-editing

Several people can edit the same entry at once. What they change shows up for the others while they work, and their edits merge instead of overwriting each other.

**Rich text is co-edited.** A rich text field of a saved entry is edited in a shared document, built on the [ProseMirror Sync](https://www.convex.dev/components/prosemirror-sync) component. Everyone's typing is merged keystroke by keystroke, by operational transformation, so two people can write in the same paragraph. Each person's caret and selection show in the text with their name, in the colour of their avatar, while they're in the field.

- About 1.5 seconds after typing pauses, the text is saved into the entry's draft, through the same draft update as any other edit. That save is validated: if it fails (for example an embed the field doesn't allow), the error shows on the field and the draft keeps its last valid text. Saving with ⌘S, publishing or a workflow move saves the shared text first, so they never use an older draft.
- The draft is the source of truth. If it changes outside the editor (a write through the Content API, a restored version, an approved agent suggestion), the shared document is replaced with the new draft value, and open editors reload it with a notice. Typing that hadn't reached the server yet is dropped. A save from an editor that hasn't reloaded yet is refused, so it can't overwrite the outside change.
- The shared document counts its versions itself. Edits, snapshots and saves name the version they start from or hold, and one the document hasn't reached is refused.
- A field that isn't localized has one shared document for every locale. A localized field has one per locale; a locale with no text of its own starts from the text its fallback locale shows.
- Co-editing needs `content:read` to read, and `content:read` and `content:update` to write. The content rules and field access of your role apply to both: to edit a text you must be allowed to read it. Trash, content freezes and workflow locks apply too. People who can only read see the text update as it's saved.

**Other fields merge field by field.** The editor saves only the fields you changed, so two people editing different fields of the same entry both keep their changes. Changes others save come into your form as they land, except in the field you're in: those wait until you leave it. A field someone else just changed shows **Updated by …** for a few seconds.

**Blocks merge block by block.** A block list (a component field) merges finer than a whole field: by block id, and inside each block field by field, nested block lists included. Two people can edit different fields of the same block, or one can reorder, add or remove blocks while the other edits text, and both keep their changes, even when they save in the same second: each save sends what the editor last saw of the block list, and the server applies only what that person changed onto what it holds now.

- **Order.** Blocks you moved or added go right after the block before them in your list; every other block stays where the other save put it. So your reorder and their reorder of other blocks both apply. A block both of you moved goes where the later save put it.
- **Removed blocks.** A block one person removed is gone, unless the other changed it meanwhile: then the later save decides (a later edit keeps the block, a later removal removes it).
- Saves through the Content API, imports and other tools send whole fields and replace what's there, as before; `entries.update` takes the merge bases as `bases` (component field apiId → the value last read, the locale's own view).

**Same-field conflicts: the last save wins.** If someone saves a field you're also changing (or the same field of the same block), your version stays in the form and replaces theirs when it saves. The field shows **Updated by …** in amber, so you know whose change you're replacing.

**Limits**

- Only rich text fields at the top level of an entry are co-edited. Rich text inside components and block lists, and every other field type, merges field by field.
- A new entry is co-edited from its first save on.
- A shared document can't grow beyond Convex's 1 MiB document limit, which is the same limit as the entry itself (about 900 KB per locale).
- An editor session (its caret, and who has the entry open) belongs to the person who started it; nobody else can move or end it.
- Carets show where someone was at their last update. They disappear after 30 seconds without one, or when that person leaves the field.
- The shared documents of entries deleted for good are cleaned up within an hour.

## Tasks

A task is a to-do in an environment: a title, an optional description, any number of assignees and an optional due date. A task can be about an entry, and narrow that to one of its fields and a locale.

**Creating tasks.** Anyone who can edit content (`content:update`) creates tasks:

- on an entry, from the **Tasks** card in its side column (**Add task**);
- from a comment thread, with **Turn into task**: the thread's text becomes the task's title and description, and the task stays linked to the thread and its field;
- for the project, with **New task** on the **Tasks** page (**Tools → Tasks**).

`@username` in a description notifies that member, as in comments. A due date means the end of that day in your time zone.

**The Tasks page** shows **My tasks** (assigned to you), **All** or **Overdue**, open or done, and filters by assignee and model. Each row links to its entry; the checkbox completes it. Edit and Delete are in the row's **⋯** menu.

**Who can do what.**

| Action                                | Who                                          |
| ------------------------------------- | -------------------------------------------- |
| See tasks                             | Anyone who can read content (`content:read`) |
| Create, edit, assign and delete tasks | `content:update`                             |
| Mark a task done, or reopen it        | Its assignees and its creator                |
| Be assigned                           | Project members who can read content         |

Tasks on entries your [content permissions](./PERMISSIONS.md) don't let you read, or on fields hidden from you, are left out of every list.

**Notifications** (the bell):

| Notification             | Who gets it                                                            |
| ------------------------ | ---------------------------------------------------------------------- |
| Assigned you a task      | Each new assignee (not when you assign yourself)                       |
| Task is due within a day | The assignees (the creator when nobody is assigned), once per due date |
| Task is overdue          | The same people, once per due date                                     |
| Completed your task      | The creator, when someone else completes it                            |

Each person chooses, per kind, whether notifications reach them in the bell, also by email, or not at all, and can get emails as a daily digest: see [NOTIFICATIONS.md](./NOTIFICATIONS.md).

Due-date reminders come from a daily job at 07:00 UTC: it reminds of open tasks due in the next 24 hours and of those already past due. Moving a due date earns its reminders again.

Creating, editing, completing, reopening and deleting tasks are recorded in the audit log (**Settings → Audit log**, `task.*` actions), and the `task.create` and `task.complete` [webhook events](./WEBHOOKS.md) go out for them. The functions are `tasks.create`, `tasks.update`, `tasks.setDone`, `tasks.remove`, `tasks.list` and `tasks.forEntry`.

## Activity feed

The activity feed is a readable timeline of what people did to content:

- **an entry's**: the **Activity** tab in its side column;
- **a model's**: the history button next to the stage switch on the model's entry list;
- **the project's** (in the current environment): **Recent activity** on the project home, and the full **Activity** page (**Tools → Activity**), which can narrow to one model.

It shows entries created, draft edits, publishes and unpublishes, moves between workflow steps, scheduled actions (created, moved, cancelled, failed), agent suggestions approved or rejected, versions restored, entries trashed, restored, duplicated, copied and moved in a tree, comments, and tasks created, completed and reopened.

**Grouping.** Saves (autosave included) by one person on one entry, with less than 30 minutes between them, are one row: "edited the draft 12 times (en, de)". Approving several agent suggestions in a row reads the same way.

**Permissions.** Reading the feed needs `content:read`. Entries your content permissions don't let you read are left out, as are comments and tasks on fields hidden from you; an entry you can't read has no timeline for you. Entries deleted for good show as "Deleted entry" to people whose rules don't limit reading.

**How it's stored.** The feed has a table of its own (`activity`), indexed by entry, by model and by environment, newest first, so each timeline is one index range. It's fed where things happen: every entry action recorded in the audit log adds a row (`lib/audit.ts` hands them over), and draft saves, comments and tasks, which the audit log doesn't record, add theirs. Consecutive saves are grouped as they're written, so autosave adds no rows. Deleting a comment or a task removes its rows; everything else is kept like the audit log. A timeline reads at most 200 rows at a time (**Show more** loads 30 more).

**Upgrading (self-hosted).** Installs that had content before the activity feed start with empty timelines. Fill them once after upgrading:

```sh
cd packages/backend && npx convex run activityBackfill:start
```

It runs in the background, in batches, for every environment. It adds the entry actions from the audit log, comments, and publishes from entry versions (the ones the audit log doesn't have), each at its original time. Draft saves from before the upgrade aren't in it, because they were never recorded. Every source (an audit row, a comment, a publish) is recorded once, so running it again, or while people work, adds nothing twice.
