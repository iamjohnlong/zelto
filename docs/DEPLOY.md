# Deploying to Convex Cloud

Zelto's backend runs on a [Convex Cloud](https://www.convex.dev) deployment, and the Studio is a static site that any static host can serve. One command deploys both:

```sh
export CONVEX_DEPLOY_KEY='prod:…'          # production deploy key, see below
pnpm deploy:cloud --host vercel            # or netlify, or cloudflare
```

To run everything on your own server instead, see [Self-hosting](SELF-HOSTING.md).

## What you need

- A checkout of this repository with `pnpm install` done (Node and pnpm as in the [README](../README.md)).
- A Convex project and a way to push to its production deployment, either of:
  - **A deploy key** (best for CI): create the project in the [Convex dashboard](https://dashboard.convex.dev), open its **production** deployment, then **Settings → Deploy keys → Generate production deploy key**. Export it as `CONVEX_DEPLOY_KEY`. A production key looks like `prod:<deployment-name>|…`; keep it secret, it can push code to the deployment.
  - **Your Convex login** (command line only, no dashboard): link `packages/backend` to a new or existing project once, then run `pnpm deploy:cloud` without `CONVEX_DEPLOY_KEY`. It pushes to that project's production deployment with your login:

    ```sh
    cd packages/backend
    # once per machine
    pnpm exec convex login
    # or: --configure existing --project <name>
    pnpm exec convex dev --configure new --project zelto --once
    ```

    Linking writes the project's development deployment into `packages/backend/.env.local`, so `pnpm dev` then runs against that cloud deployment instead of a local backend. To keep a local backend for development, deploy from a second checkout (`git worktree add ../zelto-deploy main`). With a login, `convex env` commands for production take `--prod`.
- An account with the host, and its CLI logged in or a token in the environment:

| Host                 | Token variable                                      | Or log in with                                         | Optional                                                                                                              |
| -------------------- | --------------------------------------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| Vercel               | `VERCEL_TOKEN` (Account settings → Tokens)          | `pnpm dlx vercel@68.6.0 login`                         | `VERCEL_ORG_ID` + `VERCEL_PROJECT_ID` to target an existing project                                                   |
| Netlify              | `NETLIFY_AUTH_TOKEN` (User settings → Applications) | `pnpm --package=netlify-cli@27.23.0 dlx netlify login` | `NETLIFY_SITE_ID` of an existing site; otherwise `--project <name>` creates one (names are global, pick a unique one) |
| Cloudflare (Workers) | `CLOUDFLARE_API_TOKEN` ("Edit Cloudflare Workers")  | `pnpm dlx wrangler@4.171.0 login`                      | `CLOUDFLARE_ACCOUNT_ID` when the token can see several accounts                                                       |

The provider CLIs are pinned and run through `pnpm dlx`; nothing is installed into the workspace. (`npx` isn't used because npm refuses to run in this repository on any Node version other than the one in the root `package.json`'s `devEngines`, while pnpm downloads that runtime itself.)

## `pnpm deploy:cloud`

```text
pnpm deploy:cloud --host vercel|netlify|cloudflare [--project <name>]
  [--dry-run]
```

| Option             | Meaning                                                                                                                            |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------- |
| `--host`           | `vercel`, `netlify` or `cloudflare`                                                                                                |
| `--project <name>` | Vercel project, Netlify site or Cloudflare Worker name. Default `zelto-studio` (Netlify: required unless `NETLIFY_SITE_ID` is set) |
| `--scope <team>`   | Vercel team slug (`vercel teams ls`), needed when your login can see more than one team                                            |
| `--dry-run`        | Print the commands and the missing prerequisites without running anything                                                          |
| `--build-only`     | Deploy the backend and build the Studio, without uploading it. Used by hosted Git builds (below)                                   |

It first checks `CONVEX_DEPLOY_KEY` and the host login and stops with a list of what is missing, before anything is deployed. When the deployment has no `ZELTO_SETUP_TOKEN` yet, it sets one to a random value: the [setup code](AUTH.md#setup-code) a new install's first account needs. The code is printed at the end; in CI, where others may read the logs, the command that shows it is printed instead. (A preview deploy key sets none.) Then:

1. **Backend and Studio build, against the same deployment.** In `packages/backend`:

   ```sh
   pnpm exec convex deploy \
     --cmd 'node ../../scripts/deploy/build-studio.mjs' \
     --cmd-url-env-var-name VITE_CONVEX_URL
   ```

   `convex deploy` typechecks and pushes the functions and schema to the deployment of `CONVEX_DEPLOY_KEY`, and runs the `--cmd` with the deployment's URL in `VITE_CONVEX_URL` and its HTTP actions URL in `VITE_CONVEX_SITE_URL` (the CLI picks that name because the backend package uses Vite). [`scripts/deploy/build-studio.mjs`](../scripts/deploy/build-studio.mjs) builds the Studio as a static site with those two URLs inlined; it derives the `.convex.site` URL from a `.convex.cloud` one if the second variable is ever missing. If the build fails, nothing is pushed.

2. **Upload of `apps/studio/dist/client`:**

   | Host       | Command                                                                                                                                                                                                                                                        |
   | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | Vercel     | Copies the build into `apps/studio/dist/vercel/.vercel/output` ([Build Output API](https://vercel.com/docs/build-output-api/v3), with the SPA rewrite in its `config.json`), then `vercel deploy --prebuilt --prod --yes --project <name> --create-if-missing` |
   | Netlify    | `netlify deploy --filter @zelto/studio --prod --no-build --dir <repo>/apps/studio/dist/client --json --site <id>` (or `--site-name <name>`), from the repository root so `netlify.toml` applies                                                                |
   | Cloudflare | `wrangler deploy --config wrangler.toml` (`--name <name>` with `--project`): a Worker with [static assets](https://developers.cloudflare.com/workers/static-assets/) only, no script                                                                           |

3. **The Studio URL and the next steps**, printed at the end:

   ```sh
   # CONVEX_DEPLOY_KEY still set
   cd packages/backend
   pnpm exec convex env set SITE_URL https://studio.example.com
   # optional: Model Copilot, AI Assist
   pnpm exec convex env set ANTHROPIC_API_KEY sk-ant-…
   # optional: OAuth, see AUTH.md
   pnpm exec convex env set AUTH_GITHUB_ID …
   ```

   `SITE_URL` is the Studio's public origin. Convex Auth needs it for OAuth redirects, email sign-in links and passkeys ([Sign-in methods](AUTH.md)); username and password sign-in works without it. Set it to the Studio's final origin: on Vercel that is the project's production domain (`https://<project>.vercel.app` or your own), not the per-deployment URL the CLI prints. After adding a custom domain, set it again. OAuth callbacks go to `https://<deployment>.convex.site/oauth/<provider>/callback`, and OAuth credentials take effect on the next push, so run `pnpm deploy:cloud` again after setting them.

Then open the Studio and create an account with the setup code. **The first account becomes the instance owner.** To see the code again, run `pnpm exec convex env get ZELTO_SETUP_TOKEN` in `packages/backend` (with `--prod` when you deploy with your login).

### Upgrading

Run the same command for every release: it pushes the backend and the matching Studio together. It doesn't touch the [edge Worker](CACHING.md#the-edge-worker): if you run one, redeploy it for every release as well, with `npx wrangler deploy` in `packages/edge` (your own `ORIGIN_URL` and KV id in `wrangler.jsonc`).

Data from before the upgrade is [brought in line by itself](SELF-HOSTING.md#upgrading), within a day. To do it right away, run `pnpm exec convex run maintenance:upgrade` in `packages/backend` (with `--prod` when you deploy with your login).

A `--dry-run` shows exactly what would run:

```text
$ pnpm deploy:cloud --host cloudflare --dry-run

# set ZELTO_SETUP_TOKEN to a new random code, unless the deployment has one
$ (cd packages/backend && pnpm exec convex env get ZELTO_SETUP_TOKEN)
$ (cd packages/backend && pnpm exec convex env set ZELTO_SETUP_TOKEN)   # the code goes in on stdin

$ (cd packages/backend && pnpm exec convex deploy --cmd 'node ../../scripts/deploy/build-studio.mjs' --cmd-url-env-var-name VITE_CONVEX_URL)

$ pnpm dlx wrangler@4.171.0 deploy --config wrangler.toml
…
```

## How the Studio is served: a static site

Every Studio route is `ssr: false`: pages render in the browser, and the server only ever sends the document shell. So the cloud build skips the server entirely. With `STUDIO_STATIC=1`, `apps/studio/vite.config.ts` turns on TanStack Start's [SPA mode](https://tanstack.com/start/latest/docs/framework/solid/guide/spa-mode), which prerenders that shell once at build time into `dist/client/index.html`. The output is plain files: the shell, the fingerprinted bundles in `/assets`, and the icons.

Each host serves a file when the path is one and the shell otherwise, so deep links like `/projects/demo/schema?env=main` and reloads land in the client router:

| Host       | Rewrite to the shell                                                      | Cache rules                                                  |
| ---------- | ------------------------------------------------------------------------- | ------------------------------------------------------------ |
| Vercel     | `vercel.json` `rewrites` (Git builds), `.vercel/output/config.json` (CLI) | `/assets/*` immutable, in the same files                     |
| Netlify    | `netlify.toml` `[[redirects]]` `/* → /index.html 200`                     | `_headers`, written into `dist/client` by `build-studio.mjs` |
| Cloudflare | `wrangler.toml` `not_found_handling = "single-page-application"`          | `_headers`, as for Netlify                                   |

Files take precedence over the rewrite on all three, and all three revalidate the shell on every load, so a new deploy reaches open browsers on their next navigation.

Why static rather than the server build that [Docker](SELF-HOSTING.md#how-the-studio-is-served) uses: the server build's only job is to send that same shell. Running it in Vercel Functions, Netlify Functions or a Worker script would add cold starts, a server runtime and per-host adapter code for no difference in what the browser gets, while a static site works on any host and any CDN. The normal `pnpm --filter @zelto/studio build` (without `STUDIO_STATIC`) is unchanged and is still what the Docker image runs with `docker/serve.mjs`.

Every URL gets a 200 response with the shell, so a URL that matches no Studio route shows the Studio's "Page not found" page (the catch-all route `apps/studio/src/routes/$.tsx`) rather than an HTTP 404.

### Trying the static build locally

```sh
VITE_CONVEX_URL=http://127.0.0.1:3210 \
  VITE_CONVEX_SITE_URL=http://127.0.0.1:3211 \
  node scripts/deploy/build-studio.mjs
# Cloudflare's asset rules, locally; no account needed
pnpm dlx wrangler@4.171.0 dev --port 8787
```

Open http://127.0.0.1:8787 (against the `pnpm dev` backend). `pnpm dlx wrangler@4.171.0 deploy --dry-run` checks `wrangler.toml` and the build without uploading.

## Deploy buttons and Git-connected hosts

Instead of running the command, you can connect the repository to the host and let it build on every push. `vercel.json` and `netlify.toml` hold those settings: install pnpm 12, `pnpm install --frozen-lockfile`, then `node scripts/deploy/deploy.mjs --build-only` (the backend deploy and the static build, nothing else), publishing `apps/studio/dist/client`. Add `CONVEX_DEPLOY_KEY` to the host project's environment variables. With a [Convex preview deploy key](https://docs.convex.dev/production/hosting/preview-deployments) in the host's preview environment, each branch gets its own backend as well.

Replace `<owner>/<repo>` with your fork:

```markdown
[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2F<owner>%2F<repo>&project-name=zelto-studio&env=CONVEX_DEPLOY_KEY&envDescription=Production%20deploy%20key%20of%20your%20Convex%20project&envLink=https%3A%2F%2Fdocs.convex.dev%2Fproduction%2Fhosting%2Fvercel)

[![Deploy to Netlify](https://www.netlify.com/img/deploy/button.svg)](https://app.netlify.com/start/deploy?repository=https://github.com/<owner>/<repo>)
```

On Netlify, add `CONVEX_DEPLOY_KEY` under Site configuration → Environment variables before the first build. On Cloudflare, connect the repository under Workers & Pages → Create → Import a repository, with build command `npm install --global pnpm@12.27.0 && pnpm install --frozen-lockfile && node scripts/deploy/deploy.mjs --build-only`, deploy command `pnpm dlx wrangler@4.171.0 deploy`, and `CONVEX_DEPLOY_KEY` as a build variable.

The hosts' own build machines come with older pnpm versions than this repository needs, which is why the settings install pnpm 12 first. These hosted builds couldn't be tried without accounts; when one fails at the install step, deploy from GitHub Actions (next section) instead, which builds on a runner you control and only uploads the result.

## GitHub Actions

An example workflow that deploys on every push to `main`. Save it as `.github/workflows/deploy.yml` and add the secrets for your host under the repository's Settings → Secrets and variables → Actions:

```yaml
name: Deploy
on:
  push:
    branches: [main]
  workflow_dispatch:

concurrency: deploy-production

jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: production
    steps:
      - uses: actions/checkout@v5
      # the version comes from package.json's packageManager
      - uses: pnpm/action-setup@v4
      - uses: actions/setup-node@v5
        with:
          node-version: 26.14.0 # the root package.json's devEngines runtime
          cache: pnpm
      - run: pnpm install --frozen-lockfile
      - run: pnpm deploy:cloud --host vercel
        env:
          CONVEX_DEPLOY_KEY: ${{ secrets.CONVEX_DEPLOY_KEY }}
          VERCEL_TOKEN: ${{ secrets.VERCEL_TOKEN }}
          # Netlify:    NETLIFY_AUTH_TOKEN, NETLIFY_SITE_ID     (--host netlify)
          # Cloudflare: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID
          #             (--host cloudflare)
```

The example names actions by version tag to stay readable. For a workflow that holds deploy keys, pin each one to a full commit SHA, with the version in a comment.

Set `SITE_URL` and the other deployment variables once, as in step 3 above; they stay on the deployment between deploys.

## Troubleshooting

- **"Can't deploy yet"**: the listed prerequisite is missing. `--dry-run` shows the same list without stopping.
- **`Invalid Convex deploy key`**: the key was revoked or copied incompletely; generate a new one.
- **The Studio loads but can't connect or sign in**: it was built for another deployment. Deploy again with the right `CONVEX_DEPLOY_KEY`; the Studio and the backend always ship together.
- **OAuth sign-in returns to the wrong place, or passkeys fail**: `SITE_URL` doesn't match the Studio's origin.
- **A deep link returns the host's 404 page**: the rewrite didn't apply. On Netlify, deploy from the repository root (where `netlify.toml` is); on Vercel Git builds, check that the project's root directory is the repository root.
