#!/bin/sh
# First run of the self-hosted stack (docs/SELF-HOSTING.md): starts the backend, stores an
# admin key in .env, deploys the functions, then starts the dashboard and the Studio.
# Safe to re-run; after an upgrade it redeploys and rebuilds.
set -eu
# .env holds the admin key: only its owner may read it, or the temporary copy.
umask 077
cd "$(dirname "$0")/.."

# Reads a value from .env without sourcing it (values may contain spaces or `<`).
setting() {
  value=$(grep -E "^$1=" .env | tail -n 1 | cut -d= -f2-)
  echo "${value:-$2}"
}

# Sets a value in .env, replacing the lines that set it already.
store() {
  rm -f .env.tmp
  grep -v "^$1=" .env >.env.tmp || true
  printf '%s=%s\n' "$1" "$2" >>.env.tmp
  mv .env.tmp .env
}

if [ ! -f .env ]; then
  cp docker/env.example .env
  echo "Created .env from docker/env.example; review the URLs and ports in it."
fi
chmod 600 .env

# First run: the code the first account needs, so nobody else can take a new install.
if [ -z "$(setting CONVEX_SELF_HOSTED_ADMIN_KEY "")" ] && [ -z "$(setting ZELTO_SETUP_TOKEN "")" ]; then
  store ZELTO_SETUP_TOKEN "$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
fi

docker compose up -d --wait backend

if [ -z "$(setting CONVEX_SELF_HOSTED_ADMIN_KEY "")" ]; then
  key=$(docker compose exec -T backend ./generate_admin_key.sh | tail -n 1)
  store CONVEX_SELF_HOSTED_ADMIN_KEY "$key"
  echo "Stored a new admin key in .env."
fi

docker compose run --rm --build deploy
docker compose up -d --build --wait
code=$(setting ZELTO_SETUP_TOKEN "")
echo
echo "Studio:    http://localhost:$(setting STUDIO_PORT 3000)  (the first account to sign up owns the instance)"
if [ -n "$code" ]; then
  echo "           Setup code for that first account: $code"
fi
echo "Dashboard: http://localhost:$(setting DASHBOARD_PORT 6791)  (log in with CONVEX_SELF_HOSTED_ADMIN_KEY)"
echo "APIs:      $(setting CONVEX_SITE_ORIGIN http://127.0.0.1:3211)/graphql, /rest/v1, /mcp"
