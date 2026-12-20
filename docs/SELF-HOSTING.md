# Self-hosting

Zelto runs on your own server with Docker Compose. The stack is three long-running containers:

| Service     | Image                                      | What it does                                                                       |
| ----------- | ------------------------------------------ | ---------------------------------------------------------------------------------- |
| `backend`   | `ghcr.io/convex/convex-backend`            | The open-source Convex backend: database, functions, file storage, HTTP APIs       |
| `dashboard` | `ghcr.io/convex/convex-dashboard`          | Convex's admin dashboard: data browser, logs, env vars (log in with the admin key) |
| `studio`    | built from this repo (`docker/Dockerfile`) | The Zelto Studio                                                                   |

Optional services sit behind compose profiles: `deploy` (pushes the backend functions), `backup` (scheduled exports, see [Backups and restore](BACKUPS.md)), `postgres`, `proxy` (Caddy with TLS) and `starter` (the example site).

By default the backend keeps everything, database and files, in SQLite on the `convex-data` volume. That is a good start for one server; Postgres and S3 are below.

## Requirements

- Docker Engine 24+ with Compose v2.20+ (Docker Desktop works too).
- A checkout of this repository: the Studio and the deploy tool are built from it.
- About 2 GB of free memory while the Studio image builds. Running, the stack needs much less.

## Quick start

```sh
cp docker/env.example .env   # optional: setup.sh does it when .env is missing
./docker/setup.sh
```

`setup.sh` is safe to run again (after an upgrade, for example). It:

1. starts the backend and waits until it is healthy;
2. generates an admin key with the backend's `generate_admin_key.sh` and stores it in `.env` as `CONVEX_SELF_HOSTED_ADMIN_KEY` (only when `.env` has none yet);
3. runs the one-shot `deploy` service, which copies your deployment settings (see below) to the backend and pushes the functions and schema with `npx convex deploy`;
4. builds the Studio image and starts the dashboard and the Studio.

Then open the Studio (http://localhost:3000 by default) and sign up. **The first account becomes the instance owner**; everyone after that joins as a member, and only owners and admins can create projects.

The same steps by hand:

```sh
docker compose up -d --wait backend
docker compose exec backend ./generate_admin_key.sh   # put the key in .env: CONVEX_SELF_HOSTED_ADMIN_KEY=…
docker compose run --rm --build deploy                # env vars + `npx convex deploy`
docker compose up -d --build --wait                   # dashboard + Studio
```

Keep `.env` private: the admin key gives full access to the deployment. It is in `.gitignore`.

## Ports and URLs

| Port (`.env`)    | Default | Serves                                                                                 |
| ---------------- | ------- | -------------------------------------------------------------------------------------- |
| `STUDIO_PORT`    | 3000    | The Studio                                                                             |
| `BACKEND_PORT`   | 3210    | Convex client API and WebSocket sync, used by the Studio and live queries              |
| `SITE_PORT`      | 3211    | HTTP actions: the Content and Management APIs, MCP and sign-in callbacks (table below) |
| `DASHBOARD_PORT` | 6791    | The Convex dashboard                                                                   |

Routes on the HTTP actions port (`CONVEX_SITE_ORIGIN`):

| Route                                                  | What                                                       |
| ------------------------------------------------------ | ---------------------------------------------------------- |
| `/graphql`                                             | GraphQL Content API ([docs](CONTENT-API.md))               |
| `/rest/v1/…`                                           | REST Content API ([docs](CONTENT-API.md#rest-api))         |
| `/management/v1/schema`, `/management/v1/schema/apply` | Management API used by the CLI ([docs](SCHEMA-AS-CODE.md)) |
| `/mcp`                                                 | MCP server ([docs](MCP.md))                                |
| `/oauth/<provider>/callback`                           | OAuth sign-in callbacks (GitHub, Google, Discord, Apple)   |

`CONVEX_CLOUD_ORIGIN` and `CONVEX_SITE_ORIGIN` are the URLs browsers and API clients use to reach ports 3210 and 3211. The backend puts them in file URLs and sign-in tokens, and the Studio image has them **built in** (Vite inlines `VITE_CONVEX_URL` and `VITE_CONVEX_SITE_URL` at build time). After changing them, rebuild and restart: `docker compose up -d --build`. Changing `CONVEX_CLOUD_ORIGIN` also changes the token issuer, so everyone signs in again.

`BIND_ADDRESS` (default `0.0.0.0`) is the host address the ports are published on. Behind a reverse proxy on the same host, set it to `127.0.0.1`.

## Deployment settings

Convex functions read their configuration from the deployment's environment variables, not from the containers. The `deploy` service copies the variables below from `.env` to the deployment **before** it pushes the code (empty ones are skipped), so after changing one run `docker compose run --rm deploy` again.

| Variable                                                                               | Used for                                                                                             |
| -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `ANTHROPIC_API_KEY`                                                                    | Model Copilot and AI Assist ([AI](AI.md)); without it the Studio says AI isn't set up                |
| `ZELTO_AI_MODEL`, `ZELTO_AI_FAST_MODEL`                                                | Optional: the deployment's models when a project hasn't picked any (`provider:model`)                |
| `OPENAI_API_KEY`                                                                       | Optional: OpenAI's models for AI features ([AI](AI.md)), and OpenAI embeddings                       |
| `ZELTO_AI_COMPATIBLE_URL`, `ZELTO_AI_COMPATIBLE_KEY`, `ZELTO_AI_COMPATIBLE_NAME`       | Optional: an OpenAI-compatible server's models for AI features ([AI](AI.md))                         |
| `IMGPROXY_URL`, `IMGPROXY_KEY`, `IMGPROXY_SALT`, `IMGPROXY_SOURCE_URL`                 | Image transforms ([Content API](CONTENT-API.md)); in compose the source URL is `http://backend:3210` |
| `SITE_URL`                                                                             | The Studio's public URL: OAuth redirects, magic-link pages, passkeys                                 |
| `AUTH_GITHUB_ID`, `AUTH_GITHUB_SECRET` (and the Google, Discord and Apple equivalents) | OAuth sign-in                                                                                        |
| `AUTH_RESEND_KEY`, `AUTH_EMAIL_FROM`                                                   | Magic-link email sign-in                                                                             |
| `RESEND_API_KEY` or `EMAIL_WEBHOOK_URL` (+ `EMAIL_WEBHOOK_SECRET`), `EMAIL_FROM`       | Notification and invitation emails ([NOTIFICATIONS.md](NOTIFICATIONS.md)); off when unset            |
| `ZELTO_ENCRYPTION_KEY`                                                                 | Seals secrets the Studio stores, like the SSO client secret ([SSO.md](SSO.md#secrets)); keep it      |

To set anything else, or to look: `docker compose run --rm deploy env set NAME value`, `docker compose run --rm deploy env list` (any arguments after `deploy` go to the Convex CLI).

## Sign-in on a self-hosted deployment

Zelto uses Convex Auth 2.x. Username and password sign-in needs **no configuration**: the auth component signs its access tokens with the deployment's own key (`ctx.auth.signJwt`), and `convex/auth.config.ts` accepts them through `convexAuthProvider()`, which derives the issuer (`<CONVEX_CLOUD_ORIGIN>/components/auth`) and the key set (`<CONVEX_CLOUD_ORIGIN>/.well-known/jwks.json`) from the deployment's URL. There is no `JWT_PRIVATE_KEY`, `JWKS` or `CONVEX_SITE_URL` to set, unlike Convex Auth 0.x/1.x, and the Convex CLI's auth setup command (which doesn't support self-hosted deployments) isn't needed.

**The backend must reach its own `CONVEX_CLOUD_ORIGIN`.** To check a token it fetches `<CONVEX_CLOUD_ORIGIN>/.well-known/jwks.json` from inside its container. When it can't, accounts are created but never signed in, and `docker compose logs backend` shows `Could not fetch JWKS from URL …`. Inside the container the backend listens on 3210, so:

- **On one machine with `127.0.0.1` URLs**, keep `BACKEND_PORT=3210`: `http://127.0.0.1:3210` then means the backend both outside and inside the container. With another host port, `127.0.0.1:<port>` leads nowhere inside the container.
- **Behind the `proxy` profile**, the Caddy container answers to `API_DOMAIN` on the compose network as well, so the backend reaches `https://<API_DOMAIN>` through Caddy without leaving the server.
- **Behind another proxy**, the server must be able to reach its own public API URL (DNS and firewall allowing "hairpin" connections), or give the backend container an `extra_hosts` entry that points `API_DOMAIN` at the proxy.

Password hashing (Argon2id) runs inside the sign-up and sign-in mutations, which Convex limits to 1 second. On a heavily loaded machine a sign-up can fail with "Function execution timed out (maximum duration: 1s)"; trying again once the load drops works.

The other sign-in methods (magic links, GitHub, Google, Discord, Apple, passkeys; see [Sign-in methods](AUTH.md)) are switched on by their variables in the table above; each shows on the sign-in page only when its variables are set. OAuth credentials are bound into the Convex Auth components when the code is pushed, so set them before `deploy` (or deploy again after changing them). Register the callback URL `<CONVEX_SITE_ORIGIN>/oauth/<provider>/callback` with the provider; Apple requires HTTPS. Passkeys need no variables beyond `SITE_URL`.

**Enterprise SSO and SCIM** ([SSO.md](SSO.md)) are configured in the Studio (account menu → Organization), not with variables, except `ZELTO_ENCRYPTION_KEY`. The OIDC redirect URI is `<CONVEX_SITE_ORIGIN>/sso/oidc/callback` and the SCIM base URL `<CONVEX_SITE_ORIGIN>/scim/v2`. For SAML identity providers, the `saml-bridge` profile runs Ory Polis as a SAML-to-OIDC bridge (its variables are in `docker/env.example`): `docker compose --profile saml-bridge up -d`.

## Production: TLS with Caddy

Give the Studio, the client API and the HTTP actions one hostname each, point their DNS records at the server, and let the `proxy` profile's Caddy fetch certificates. In `.env`:

```sh
STUDIO_DOMAIN=cms.example.com
API_DOMAIN=api.cms.example.com
SITE_DOMAIN=site.cms.example.com
DASHBOARD_DOMAIN=dashboard.cms.example.com

CONVEX_CLOUD_ORIGIN=https://api.cms.example.com
CONVEX_SITE_ORIGIN=https://site.cms.example.com
SITE_URL=https://cms.example.com
BIND_ADDRESS=127.0.0.1
```

Then:

```sh
./docker/setup.sh                      # rebuilds the Studio for the new URLs
docker compose --profile proxy up -d   # Caddy on ports 80 and 443
```

`docker/Caddyfile`:

```caddyfile
{$STUDIO_DOMAIN} {
	encode zstd gzip
	reverse_proxy studio:3000
}

{$API_DOMAIN} {
	reverse_proxy backend:3210
}

{$SITE_DOMAIN} {
	encode zstd gzip
	reverse_proxy backend:3211
}

{$DASHBOARD_DOMAIN} {
	reverse_proxy dashboard:6791
}
```

The dashboard has full admin access to the data (with the admin key). If it shouldn't be reachable from the internet, delete its block from `docker/Caddyfile` (each block needs its `*_DOMAIN` set) or restrict it by IP as the file's comment shows. Check the file with `docker compose --profile proxy run --rm --no-deps caddy caddy validate --config /etc/caddy/Caddyfile`.

Another proxy (nginx, Traefik, a cloud load balancer) works the same way: three or four hostnames to the four ports. The API hostname carries the Studio's **WebSocket**, so allow connection upgrades and long-lived connections there, and make sure the backend can reach the API hostname (see [Sign-in](#sign-in-on-a-self-hosted-deployment)).

## Asset storage: R2

Asset files are kept in Convex file storage unless you choose a bucket. For Cloudflare R2 (or any S3-compatible store), create a bucket and an API token with Object Read & Write on it, then set on the deployment:

```sh
npx convex env set R2_BUCKET zelto-assets
npx convex env set R2_ENDPOINT https://<account-id>.r2.cloudflarestorage.com
npx convex env set R2_ACCESS_KEY_ID …
npx convex env set R2_SECRET_ACCESS_KEY …
npx convex env set ZELTO_ASSET_STORAGE r2
```

Optional: `R2_PUBLIC_URL` (a custom domain on the bucket, for cached public files), `ZELTO_ASSET_MAX_BYTES` (default 5 GB), `ZELTO_MULTIPART_THRESHOLD_BYTES` (default 64 MB), `ZELTO_MULTIPART_PART_BYTES` (default 16 MB, at least 5 MB), `R2_FORCE_PATH_STYLE=true` for stores that only take `endpoint/bucket/key` URLs (IP endpoints use it already).

The Studio uploads straight to the bucket, so the bucket needs a CORS rule for the Studio's origin:

```json
[
  {
    "AllowedOrigins": ["https://studio.example.com"],
    "AllowedMethods": ["GET", "PUT", "HEAD"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

To try it locally, run an S3-compatible server and point `R2_ENDPOINT` at `http://127.0.0.1:9000` (an IP, so path-style URLs are used). The MinIO images are no longer on Docker Hub; RustFS works the same way:

```sh
docker run -d --name zelto-s3 -p 9000:9000 -e RUSTFS_ACCESS_KEY=zelto -e RUSTFS_SECRET_KEY=… rustfs/rustfs
```

Create the bucket and its CORS rule with any S3 client (region `us-east-1` for the bucket). Existing files move with `npx convex run assetMigration:start '{"to":"r2"}'` ([ASSETS.md](./ASSETS.md#moving-files-between-storages)).

## Postgres instead of SQLite

Start the bundled Postgres with the `postgres` profile, or point `POSTGRES_URL` at a managed one (in the same region as the server). In `.env`:

```sh
COMPOSE_PROFILES=postgres          # makes `docker compose up` include it
POSTGRES_PASSWORD=change-me
POSTGRES_URL=postgresql://postgres:change-me@postgres:5432
DO_NOT_REQUIRE_SSL=1               # only for the bundled, unencrypted Postgres
```

`POSTGRES_URL` has no database name: the backend uses the database named after `INSTANCE_NAME` (default `convex-self-hosted`, so `convex_self_hosted`, which the bundled container creates). MySQL works the same with `MYSQL_URL`. Switching an existing install moves no data: [export a backup](BACKUPS.md) first, switch, run `./docker/setup.sh`, then import it.

To keep files, exports and search indexes in S3 or an S3-compatible store (R2, MinIO), set `AWS_REGION`, the credentials and all six `S3_STORAGE_*_BUCKET` variables (plus `S3_ENDPOINT_URL` for non-AWS stores); see Convex's [S3 storage guide](https://github.com/get-convex/convex-backend/blob/main/self-hosted/advanced/s3_storage.md).

## Upgrading

```sh
docker compose --profile backup run --rm backup backup   # a backup first
git pull
./docker/setup.sh                                        # deploys the new functions, rebuilds the Studio
```

The backend and dashboard images are pinned to a tested Convex release in `compose.yaml`; set `CONVEX_VERSION` in `.env` to another commit tag of `ghcr.io/convex/convex-backend` to move on. Read Convex's [upgrade notes](https://github.com/get-convex/convex-backend/blob/main/self-hosted/advanced/upgrading.md) before changing it; they recommend an export and import across some versions.

## How the Studio is served

`pnpm --filter @zelto/studio build` produces `dist/client` (static assets) and `dist/server/server.js`, whose default export is TanStack Start's `{ fetch }` request handler (the build has no nitro server preset). `docker/serve.mjs` is a small production server around it, using only Node built-ins: files under `dist/client` are served directly (with year-long caching for Vite's fingerprinted `/assets` and Brotli or gzip compression), and every other request goes to the handler, which renders the document. It honours `PORT` and `HOST` and stops cleanly on `SIGTERM`.

This was chosen over `vite preview`, which is meant for checking a build locally, needs the full build toolchain at runtime and takes Vite's dev-server code paths, and over adding nitro, which would add another build layer for what is a page shell: the signed-in Studio renders in the browser, so the server's job is mostly static files.

The image (`docker/Dockerfile`, target `app`) installs the workspace with pnpm, builds the app, and keeps only its production dependencies (`pnpm deploy --prod`), so the runtime image has no compilers or dev tools. To run the Studio without Docker:

```sh
VITE_CONVEX_URL=https://api.cms.example.com VITE_CONVEX_SITE_URL=https://site.cms.example.com \
  pnpm --filter @zelto/studio build
PORT=3000 pnpm --filter @zelto/studio start
```

## The example site

The `starter` profile builds [examples/starter](../examples/starter) the same way. Create an API token that reads published content in the Studio (Settings → API tokens), set `STARTER_TOKEN` in `.env`, then `docker compose --profile starter up -d --build starter` (port `STARTER_PORT`, 3001). The starter renders pages on its server too, so `CONVEX_CLOUD_ORIGIN` must be reachable from inside its container: a real hostname works, `127.0.0.1` doesn't.

## Troubleshooting

- **`setup.sh` stops at "container … is unhealthy"**: `docker compose logs backend`. An invalid value in `.env` (for example an empty boolean the backend can't parse) shows up there.
- **The Studio loads but never signs in**: the browser can't reach `CONVEX_CLOUD_ORIGIN`, or the Studio was built for other URLs. Check the browser console, then `docker compose up -d --build studio`.
- **The functions changed but the Studio shows errors**: run `docker compose run --rm deploy`; the Studio and the backend must come from the same checkout.
- **`deploy` fails with "Function execution timed out (maximum duration: 4s)"**: the backend loads all the functions while checking a push and allows 4 seconds for it, which a slow or busy server can miss. Set `ISOLATE_ANALYZE_USER_TIMEOUT_SECONDS=30` in `.env`, then `docker compose up -d backend` and deploy again.
- **Logs**: `docker compose logs -f backend studio`, or the dashboard's Logs page.
