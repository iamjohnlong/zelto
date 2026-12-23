# Data warehouse export

Two ways to get Zelto content into a warehouse (OPS-05): Zelto's own export, which writes flattened JSON Lines to any S3-compatible bucket, and Convex's platform integrations, which copy the raw tables.

## Zelto's export (recommended)

Settings → Integrations → **Data export** (needs `settings:write`). Saving its settings also takes `content:read` and a role without [content rules or limited fields](./PERMISSIONS.md#what-a-limited-role-cant-set-up), since the export copies every entry whole.

**Settings:**

- **Endpoint, region, bucket, key prefix:** any S3-compatible storage. AWS S3 (`https://s3.<region>.amazonaws.com`, virtual-hosted URLs), Cloudflare R2 (`https://<account>.r2.cloudflarestorage.com`, region `auto`, path-style), MinIO (its API URL, path-style).
- **Access key ID and secret access key:** the secret is sealed with `ZELTO_ENCRYPTION_KEY` and never shown again. Give it a key that can only `PutObject` under the prefix. Enter it again when the endpoint's scheme, host or port changes: it's kept only for the address it was saved for. Requests are signed with AWS Signature Version 4; no AWS SDK is involved.
- **Address rules:** every request, the connection test included, is checked like [other outbound requests](./SECURITY.md#outbound-requests), and redirects are refused, so give the endpoint of the bucket's own region. A MinIO on a private address needs `ZELTO_REMOTE_ALLOW_PRIVATE=1` on the deployment.
- **Schedule:** every 15 minutes, hour, 6 hours or day; off means runs happen only when started by hand ("Export changes now", or "Export a full snapshot" in the ⋯ menu).
- **Environments and stages:** which environments are exported, and in which stages (e.g. only `PUBLISHED`).
- **Test connection** writes `<prefix>/<project>/_zelto/connection-test.json`.

**Files**, under `<prefix>/<project>/<environment>/`:

| Key                                         | What                                                                              |
| ------------------------------------------- | --------------------------------------------------------------------------------- |
| `snapshots/<time>/schema.json`              | Every model as a table: its columns (apiId, field id, type, list, localized).     |
| `snapshots/<time>/<Model>/part-NNNNN.jsonl` | The rows of one model; part numbers may skip.                                     |
| `snapshots/<time>/Asset/part-NNNNN.jsonl`   | Asset metadata (file name, MIME type, size, dimensions, alt, title, tags).        |
| `snapshots/<time>/manifest.json`            | Written last: the snapshot is complete. Holds the change feed `cursor` it covers. |
| `latest.json`                               | A copy of the latest snapshot's manifest.                                         |
| `changes/<day>/<from>-<to>.jsonl`           | The changes with change feed sequence numbers `from`–`to`.                        |

**Rows** are one entry in one stage and locale, flattened like the Content API returns it:

- System columns: `_id`, `_model`, `_stage`, `_locale`, `_createdAt`, `_updatedAt`, `_publishedAt`.
- Then each field by apiId, with the locale's values and the non-localized fields merged in. References are entry ids; components, rich text and JSON stay nested JSON. Components are `{ id, component, data }` items; in a shared block list each locale's row has the same items with that locale's own values of their [translated fields](./LOCALIZATION.md#translating-components) (none where the locale has no translation yet: rows don't apply fallbacks).

**How runs work:**

- The first run of an environment is a full snapshot. Later runs read the change feed ([CONTENT-API.md](./CONTENT-API.md), API-07) from where the last one stopped and write one change file per 200 changes.
- Each change row has `_op` (`upsert` or `delete`), `_sequence` and `_changedAt`. The upsert rows of an entry and stage replace all earlier rows of that `(_id, _stage)` (one per locale); a `delete` row means the entry is no longer in that stage. To load: take the latest snapshot, then apply change files in sequence order, keyed by `(_id, _stage, _locale)`.
- No file is over 3.5 MiB: more rows go to more parts (`<from>-<to>-part-NNNNN.jsonl` for changes), and a row is never split. The rows of one entry and stage can be in two parts of the same range; they share their `_sequence`, so load the parts of a range together. An entry whose row alone is larger fails the run, and the error names it.
- When the change feed no longer has the cursor (past `ZELTO_CHANGES_RETENTION_DAYS`), the run becomes a new snapshot automatically.
- Runs are actions that continue in new actions every 45 seconds, so environments of any size export. A run that stops making progress for 15 minutes is marked failed and the next one starts over from the last cursor. Failures show in Recent runs and on the Health page ([OBSERVABILITY.md](./OBSERVABILITY.md)).
- Format: JSON Lines only. CSV can't hold nested values without losing them, and every warehouse loads JSON Lines: Snowflake (`COPY INTO … FILE_FORMAT = (TYPE = JSON)`), BigQuery (`NEWLINE_DELIMITED_JSON`), Databricks/Spark (`read.json`), DuckDB (`read_json_auto('s3://…/Post/*.jsonl')`), Athena (JSON SerDe).

## Convex platform integrations

These copy Convex's own tables, not flattened content. They're Convex **Pro** features, so they aren't available on self-hosted Convex or the free plan.

- **Fivetran** (beta): streaming export of the deployment's tables to any Fivetran destination. Convex's Airbyte connector only _imports_ into Convex; it can't export.
- **S3 Export** (beta): near-real-time Apache Iceberg tables in your S3 bucket with an AWS Glue catalog, for Athena, Spark, Snowflake or DuckDB.

The tables that matter, and how to join them:

| Table                      | Holds                                                                                                                                                  |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `projects`, `environments` | Projects; environments with locales and stages.                                                                                                        |
| `models`, `enumerations`   | The schema per environment. `models.fields` lists each field's stable `id` and its `apiId`.                                                            |
| `entries`                  | One row per entry: `environmentId`, `modelId` (stable id), timestamps, `revision`, `deletedAt` (in the trash).                                         |
| `entryDocuments`           | The content: one row per entry, stage and locale. `locale` `"*"` holds the non-localized fields. **`data` is keyed by field id (`fld_…`), not apiId**. |
| `entryVersions`            | Every published version.                                                                                                                               |
| `assets`                   | Asset metadata.                                                                                                                                        |
| `contentChanges`           | The change feed.                                                                                                                                       |

To get readable columns, join `entryDocuments` to `models` on `(environmentId, modelId)` and map each `data` key through `models.fields[].id → apiId`. For a locale's full row, merge its document with the `"*"` document of the same entry and stage; a locale document's shared component fields hold translations by item id rather than items (see [LOCALIZATION.md](./LOCALIZATION.md#translating-components), Storage), so read those through Zelto's export. Leave out entries with `deletedAt` set. Zelto's own export does all of this for you.
