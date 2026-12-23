# Content migrations and CI

`zelto migrate` runs TypeScript scripts that change content in batches: backfill a new field, reshape values after a schema change, create entries. Every change goes through the same write path as an edit in the Studio (validation, content permissions, freezes, workflows, webhooks), as the API token. The [GitHub Action](#github-action) plans config changes on pull requests and applies them, with the migrations, on merge.

## A migration

```ts
// migrations/2026-12-add-reading-time.ts
import { defineMigration } from "@zelto/cli";

export default defineMigration({
  name: "2026-12-add-reading-time", // default: the file name
  model: "Post",
  filter: (entry) => entry.data.readingMinutes == null,
  transform: (entry) => {
    const words = String(entry.data.excerpt ?? "").split(/\s+/).length;
    return { readingMinutes: Math.max(1, Math.round(words / 200)) };
  },
});
```

- `transform(entry)` runs once per entry and locale. `entry` has `id`, `model`, `locale`, `data` (the DRAFT in that locale, by apiId, locale-neutral fields included), `stages`, `unchanged`, `createdAt` and `updatedAt`.
- It returns the fields to change (`null` clears one), or nothing to leave the entry alone. Values equal to the current ones are dropped, so running a migration twice changes nothing the second time.
- `locales: ["en"]` visits only those locales; by default every locale an entry has. Locale-neutral fields are shared, so set them the same way in every locale.
- Changes are saved to drafts. With `republish: true` (or `--republish`), an entry is published again to each stage that held exactly its draft before the migration; entries with unpublished edits stay as they are.

### Scripts

For more than one model, or to create entries, export `run` instead and use the helpers:

```ts
import { defineMigration } from "@zelto/cli";

export default defineMigration({
  name: "2026-12-default-author",
  async run({ createEntry, forEachEntry, log, dryRun }) {
    const authorId = await createEntry(
      "Author",
      { name: "Editorial team" },
      { publish: true },
    );
    await forEachEntry("Post", (entry) =>
      entry.data.author ? null : { author: authorId },
    );
    log(
      dryRun
        ? "Would link posts to the new author."
        : `Linked posts to ${authorId}.`,
    );
  },
});
```

| Helper                                            | Does                                                                                                                      |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `forEachEntry(model, fn, { filter?, locales? })`  | Like a `transform` migration, for one model.                                                                              |
| `createEntry(model, data, { locale?, publish? })` | Creates an entry and returns its id (`null` in a dry run). `publish: true` publishes it to PUBLISHED, or pass the stages. |
| `log(message)`                                    | Prints a line.                                                                                                            |
| `dryRun`                                          | Whether nothing is being written.                                                                                         |

## Running

```sh
zelto migrate migrations/2026-12-add-reading-time.ts --dry-run
zelto migrate migrations/            # every .ts/.js file, in name order
zelto migrate --status               # what ran in this environment
```

- **Dry run.** `--dry-run` reads the same entries and prints, per entry, each field that would change (`+` set, `~` changed, `-` cleared) and the entries `createEntry` would make. It writes nothing and records nothing.
- **Once per environment.** A run is recorded in the environment with the migration's name, the SHA-256 of its file, when it ran and the token that ran it (and in the audit log). Running an applied migration again skips it; `--force` runs it anyway.
- **Resumable.** Entries are read and written a batch at a time (`--batch`, default 25, at most 50), and each batch is checkpointed. If a run is interrupted, running the same file again resumes after the last checkpoint; entries `createEntry` already made aren't made again. Changing the file starts a new run.
- **Failures.** An entry whose change fails (a validation error, a permission) is reported with the reason and the run goes on; the command then exits with 1.
- **Token.** Migrations work on drafts, so the token must read the `DRAFT` stage (**Published and draft content**); without it, reading and writing entries fail with `FORBIDDEN`. `stages` and `unchanged` name only stages the token reads. Permissions: content:read and content:update; content:create for `createEntry`; content:publish to publish or republish.

## GitHub Action

`.github/actions/zelto` is a composite action that runs the CLI:

| Input               | Default                  |                                                                                                   |
| ------------------- | ------------------------ | ------------------------------------------------------------------------------------------------- |
| `command`           |                          | `plan`, `apply` (runs `apply --yes`) or `migrate`.                                                |
| `url`, `token`      |                          | The deployment's HTTP actions URL and an API token; keep both in secrets.                         |
| `working-directory` | `.`                      | Where the config and migrations are.                                                              |
| `config`            | `zelto.config.ts`        |                                                                                                   |
| `migrations`        | `migrations`             | Files or a folder for `migrate`; nothing to run when it doesn't exist.                            |
| `cli`               | `npx --no-install zelto` | How to run the CLI (add `@zelto/cli` as a dev dependency).                                        |
| `comment`           | `true`                   | `plan` on a pull request posts the plan as a comment, and updates that one comment on every push. |

[examples/zelto-github-workflow.yml](./examples/zelto-github-workflow.yml) is a complete workflow: plan on pull requests that touch the config or the migrations, apply and migrate on pushes to `main`. Merging is the confirmation, so `apply` runs with `--yes`; a GitHub environment with required reviewers can gate production. Give the plan job `pull-requests: write` for the comment.

Environments and aliases (`zelto env list|clone|promote|rollback|diff`) and persisted queries (`zelto queries push`) are CLI commands too; `zelto --help` lists them. A workflow that promotes or rolls back an alias, or clones an environment other than its token's, needs a token with `settings:write` and `environments:manage` ([environment scope](./MANAGEMENT-API.md#tokens-and-permissions)); keep that token in its own secret, used only by the job that promotes.
