#!/bin/sh
# Entrypoint of the `convex` image (docker/Dockerfile): runs the Convex CLI against the
# self-hosted backend in CONVEX_SELF_HOSTED_URL with CONVEX_SELF_HOSTED_ADMIN_KEY.
#
#   deploy        copy the DEPLOYMENT_ENV vars to the deployment, then push the functions and schema
#   backup        one snapshot export (data + file storage) into BACKUP_DIR, pruned to BACKUP_KEEP
#   backup-loop   `backup` every BACKUP_INTERVAL_SECONDS, forever
#   <anything>    passed to the Convex CLI, e.g. `import --replace-all -y /backups/x.zip`
set -eu

convex=/repo/packages/backend/node_modules/.bin/convex

if [ -z "${CONVEX_SELF_HOSTED_ADMIN_KEY:-}" ]; then
  echo "CONVEX_SELF_HOSTED_ADMIN_KEY is not set. Generate one with:" >&2
  echo "  docker compose exec backend ./generate_admin_key.sh" >&2
  echo "and put it in .env (see docs/SELF-HOSTING.md)." >&2
  exit 1
fi

backup() {
  dir=${BACKUP_DIR:-/backups}
  keep=${BACKUP_KEEP:-7}
  name="zelto-$(date -u +%Y%m%dT%H%M%SZ).zip"
  # `set -e` has no effect in backup-loop's `backup || …`, so each step stops the run itself.
  # A backup holds password and token hashes: only its owner may open the folder and the files.
  chmod 700 "$dir" || return 1
  # Export to a temporary name so a failed run never looks like a finished backup.
  "$convex" export --include-file-storage --path "$dir/.partial-$name" || return 1
  chmod 600 "$dir/.partial-$name" || return 1
  mv "$dir/.partial-$name" "$dir/$name" || return 1
  echo "Backup written: $dir/$name"
  # Keep the newest $keep backups (names sort by time).
  ls -1 "$dir" | grep -E '^zelto-.*\.zip$' | sort -r | tail -n +"$((keep + 1))" | while read -r old; do
    rm -f "$dir/$old"
    echo "Backup pruned: $dir/$old"
  done
}

case "${1:-deploy}" in
  deploy)
    # Env first: Convex Auth binds OAuth credentials into its components when the code is pushed.
    for name in ${DEPLOYMENT_ENV:-}; do
      value=$(printenv "$name" || true)
      if [ -n "$value" ]; then
        printf '%s' "$value" | "$convex" env set "$name" >/dev/null
        echo "Deployment env set: $name"
      fi
    done
    "$convex" deploy --typecheck disable
    ;;
  backup)
    backup
    ;;
  backup-loop)
    while true; do
      backup || echo "Backup failed; retrying in ${BACKUP_INTERVAL_SECONDS:-86400}s" >&2
      rm -f "${BACKUP_DIR:-/backups}"/.partial-*
      sleep "${BACKUP_INTERVAL_SECONDS:-86400}"
    done
    ;;
  *)
    exec "$convex" "$@"
    ;;
esac
