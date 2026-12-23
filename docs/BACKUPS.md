# Backups and restore

Everything Zelto stores lives in its Convex deployment: the content, schema, versions, assets, accounts and sessions (Convex Auth keeps them in its components' tables), comments and AI threads. `npx convex export` writes all of it to one ZIP snapshot, and `npx convex import` restores one. Add `--include-file-storage` to also include the uploaded files (assets); without it the snapshot has their records but not the files.

A snapshot holds password hashes and API token hashes, so store and move backups encrypted.

Not in a snapshot:

- the deployment's environment variables (`ANTHROPIC_API_KEY`, sign-in provider secrets and so on). Self-hosted, they come from `.env`; elsewhere, list them with `npx convex env list` and keep a copy with your secrets;
- a self-hosted backend's instance secret and admin key, which live in the `convex-data` volume and `.env`. A restore onto a new backend works without them; it just gets a new admin key.

## Local development

The dev deployment of `pnpm dev` is the one in `packages/backend/.env.local`:

```sh
cd packages/backend
npx convex export --include-file-storage \
  --path ../../backups/dev-$(date +%F).zip
```

To restore into it, which **replaces all of its data**:

```sh
npx convex import --replace-all ../../backups/dev-2026-12-06.zip
```

## Self-hosted (Docker Compose)

The `backup` service ([Self-hosting](SELF-HOSTING.md)) runs the Convex CLI against the stack's backend with the admin key from `.env`, and writes to `./backups` (`BACKUP_HOST_DIR`).

Backups are readable by their owner only: each run sets the folder to mode 700 and the new file to 600. The container runs as root, so on a Linux host use `sudo` to open or copy them, and give the folder to backups alone.

A backup now:

```sh
docker compose --profile backup run --rm backup backup
# Backup written: /backups/zelto-20261206T231500Z.zip
```

### Scheduled backups

```sh
docker compose --profile backup up -d backup
```

The service takes a backup when it starts and then every `BACKUP_INTERVAL_SECONDS` (default 86400, once a day), and keeps the newest `BACKUP_KEEP` (default 7). It writes to a temporary name first, so an interrupted run never looks like a finished backup. Add `backup` to `COMPOSE_PROFILES` in `.env` to have `docker compose up -d` start it every time. Settings in `.env`:

```sh
BACKUP_HOST_DIR=./backups
BACKUP_KEEP=14
BACKUP_INTERVAL_SECONDS=21600   # every 6 hours
```

Prefer the host's cron? Run the one-shot command from it instead of the service, and let the service's pruning do the retention:

```cron
15 3 * * * cd /srv/zelto && docker compose --profile backup run --rm backup backup >> /var/log/zelto-backup.log 2>&1
```

Copy `./backups` off the server as well (rclone, restic, a storage bucket): a backup on the same disk doesn't survive losing the disk.

### From your own machine

The CLI can also export a self-hosted deployment directly. It refuses to run when `CONVEX_DEPLOYMENT` (from `packages/backend/.env.local`) is set too, so give it its own env file:

```sh
cat > selfhosted.env <<'EOF'
CONVEX_SELF_HOSTED_URL=https://api.cms.example.com
CONVEX_SELF_HOSTED_ADMIN_KEY=convex-self-hosted|…
EOF
cd packages/backend
npx convex export --env-file ../../selfhosted.env --include-file-storage \
  --path backup.zip
```

## Restore

Import into a deployment that already has Zelto's functions deployed, so the schema exists.

**Self-hosted, onto the same or a new server:**

1. On a new server: check out the same Zelto version as the backup, copy your `.env` (without `CONVEX_SELF_HOSTED_ADMIN_KEY`, which belongs to the old backend), and run `./docker/setup.sh`.
2. Put the snapshot in `./backups` and import it, replacing everything in the deployment:

   ```sh
   docker compose --profile backup run --rm backup \
     import --replace-all -y /backups/zelto-20261206T231500Z.zip
   ```

3. Sign in to the Studio with an account from the backup and check the projects and assets.

A large snapshot with many files takes a while to import. `--replace-all` also clears tables that aren't in the snapshot; use `--replace` (only the tables in the snapshot) or `--append` for partial restores.

**From the host's CLI**, the same with `npx convex import --env-file ../../selfhosted.env --replace-all backup.zip` in `packages/backend`.

**Into Convex Cloud or another deployment**, deploy the functions there first (`npx convex deploy`), then `npx convex import --replace-all` with that deployment selected.

Accounts, passwords and sessions are in the snapshot, so people keep their sign-ins even on a new backend: the Studio's stored session is refreshed against the restored session table and gets a token signed by the new backend's key. (Tested: a snapshot of one backend imported into a newly created one, then the open Studio reloaded, still signed in, with its project.)
