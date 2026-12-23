# Installing the packages

Zelto's packages install straight from its GitHub repository, [`iamjohnlong/zelto`](https://github.com/iamjohnlong/zelto). There is no package registry: each package's built copy lives on its own branch, `dist/<package>`, and every version is tagged `<package>-v<version>`, for example `client-v0.1.0`. You install a tag.

## What you can install

| Package                 | Tag prefix         | What it's for                                                                                                                                                     |
| ----------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@zelto/client`         | `client-v`         | Read content from a site or app: GraphQL over HTTP or live over Convex, REST, typed documents, webhook checks, rich text for HTML, Markdown, React, Solid and Vue |
| `@zelto/management`     | `management-v`     | Change a project from scripts and CI: schema and changesets, settings, API tokens, environments, releases ([Management API](./MANAGEMENT-API.md))                 |
| `@zelto/cli`            | `cli-v`            | The `zelto` command: schema as code, migrations, import and export, typegen ([schema as code](./SCHEMA-AS-CODE.md))                                               |
| `@zelto/app-sdk`        | `app-sdk-v`        | Build Studio apps that run in sandboxed frames ([apps](./APPS.md))                                                                                                |
| `@zelto/visual-editing` | `visual-editing-v` | Click-to-edit in previews: stega, the overlay and the Studio bridge ([visual editing](./VISUAL-EDITING.md))                                                       |

Zelto's shared schema code is bundled into the packages that use it, so there is nothing else to install. The backend and the Studio aren't packages: you run them from a checkout ([self-hosting](./SELF-HOSTING.md)).

## Access to the repository

While the repository is private, only its collaborators can install from it. The owner adds people under **Settings → Collaborators** on GitHub; read access is enough.

Installs then go over SSH, with the same key you use for `git clone`. If `ssh -T git@github.com` greets you by name, you're set; otherwise add a key as GitHub describes in [Connecting to GitHub with SSH](https://docs.github.com/en/authentication/connecting-to-github-with-ssh).

## Installing

Add the package at a tag, with `convex` beside it.

pnpm:

```sh
pnpm add git+ssh://git@github.com/iamjohnlong/zelto.git#client-v0.1.0 convex
```

Bun:

```sh
bun add git+ssh://git@github.com/iamjohnlong/zelto.git#client-v0.1.0 convex
```

npm:

```sh
npm i git+ssh://git@github.com/iamjohnlong/zelto.git#client-v0.1.0 convex
```

Several at once work the same way, one URL per package:

```sh
pnpm add git+ssh://git@github.com/iamjohnlong/zelto.git#client-v0.1.0 \
  git+ssh://git@github.com/iamjohnlong/zelto.git#visual-editing-v0.1.0 \
  convex
pnpm add -D git+ssh://git@github.com/iamjohnlong/zelto.git#cli-v0.1.0
```

If the repository is public, the shorter form works too, and needs no SSH key:

```sh
pnpm add github:iamjohnlong/zelto#client-v0.1.0
bun add github:iamjohnlong/zelto#client-v0.1.0
npm i github:iamjohnlong/zelto#client-v0.1.0
```

Your `package.json` keeps the URL, and the lockfile records the commit the tag pointed to:

```json
{
  "dependencies": {
    "@zelto/client": "git+ssh://git@github.com/iamjohnlong/zelto.git#client-v0.1.0",
    "convex": "^1.51.1"
  }
}
```

Nothing runs on install: the built copies have no install scripts and no dev dependencies.

The packages need Node.js 22.12 or later, odd versions included. Running Zelto itself from a checkout is narrower (22.12+, 24 or 26), because Convex's local backend deploys Node actions only on those major versions.

pnpm 11 and later refuse to finish an install while a dependency's build script hasn't been approved or denied. `convex` and the CLI depend on esbuild, which has one. Approve it once with `pnpm approve-builds`, or list it in `pnpm-workspace.yaml`:

```yaml
allowBuilds:
  esbuild: true
```

## Pinning and upgrading

A tag never moves, so the version you install is the version you keep. To upgrade, change the tag and install again:

```sh
pnpm add git+ssh://git@github.com/iamjohnlong/zelto.git#client-v0.2.0
```

Each package's changes are in its `CHANGELOG.md`, on its `dist/<package>` branch and in `packages/<package>/` on `main`. List the versions with `git ls-remote --tags git@github.com:iamjohnlong/zelto.git`.

The `dist/<package>` branch always holds the build of the latest `main`, including changes that haven't been released yet. You can install it (`#dist/client`) to try them, but pin a tag for anything you ship.

## The `convex` peer dependency

`@zelto/client`, `@zelto/management` and `@zelto/cli` take `convex` as a peer dependency (`^1.51.1`), so they use your app's copy instead of bringing their own. Add `convex` yourself, as in the commands above; if your app is a Convex app, it already has it.

React, Solid and Vue are optional peers of `@zelto/client` (and React and Solid of `@zelto/app-sdk`): install the one whose entry point you import, such as `@zelto/client/react`.

## In CI

A public repository needs nothing. For a private one, the CI runner needs read access to it:

- **A deploy key.** Create an SSH key pair, add the public key to the Zelto repository under **Settings → Deploy keys** (read-only), and store the private key as a secret in your project's CI. On GitHub Actions, [`webfactory/ssh-agent`](https://github.com/webfactory/ssh-agent) loads it before the install:

  ```yaml
  - uses: webfactory/ssh-agent@v0.9.0
    with:
      ssh-private-key: ${{ secrets.ZELTO_DEPLOY_KEY }}
  - run: pnpm install --frozen-lockfile
  ```

  The example names the action by version tag to stay readable; since it gets a key, pin it to a full commit SHA in your workflow, with the version in a comment.

- **A token.** A fine-grained personal access token with read access to the repository's contents works over HTTPS. Rewrite the SSH URLs to it before installing, so `package.json` keeps the SSH form:

  ```sh
  git config --global \
    url."https://x-access-token:${ZELTO_TOKEN}@github.com/iamjohnlong/zelto".insteadOf \
    "ssh://git@github.com/iamjohnlong/zelto"
  ```

## A token for scripts

`@zelto/management` and the CLI start from an API token, and only a signed-in member can create the first one, in the Studio under **Settings → API tokens**. [The first token](../packages/management/README.md#the-first-token) in the SDK's README lists the form's choices a script needs. Keep the secret in an environment variable or your CI's secrets, never in the repository.

## How releases happen

Versions are managed with [Changesets](https://github.com/changesets/changesets) in the Zelto repository (see [CONTRIBUTING.md](../CONTRIBUTING.md#changesets-and-releases)):

1. A change to a package comes with a changeset describing it.
2. A maintainer runs `pnpm version-packages`, which bumps the versions and writes the changelogs, and merges that to `main`.
3. On every push to `main`, the Dist workflow (`.github/workflows/dist.yml`) builds each package, commits the build to its `dist/<package>` branch when it changed, and tags `<package>-v<version>` the first time a version lands.

The five packages share one version number.

## Script files

`@zelto/visual-editing` and `@zelto/app-sdk` also ship single-file scripts for pages without a bundler:

| Package                 | File                           | Exposes                                                     |
| ----------------------- | ------------------------------ | ----------------------------------------------------------- |
| `@zelto/visual-editing` | `dist/zelto-visual-editing.js` | Starts by itself; `window.ZeltoVisualEditing` holds the API |
| `@zelto/app-sdk`        | `dist/zelto-app-sdk.js`        | `window.ZeltoApp`, with `ZeltoApp.connect()`                |

Serve the file from your own site. Either install the package and copy the file into your static folder as part of the build:

```sh
cp node_modules/@zelto/visual-editing/dist/zelto-visual-editing.js public/
```

or take it from the tag without installing anything:

```sh
git clone --depth 1 --branch visual-editing-v0.1.0 \
  git@github.com:iamjohnlong/zelto.git zelto-visual-editing
cp zelto-visual-editing/dist/zelto-visual-editing.js public/
```

Then load it from there:

```html
<script
  src="/zelto-visual-editing.js"
  data-studio-origin="https://studio.example.com"
></script>
```

While the repository is public, jsDelivr's GitHub CDN serves the files from a tag as well (`https://cdn.jsdelivr.net/gh/iamjohnlong/zelto@visual-editing-v0.1.0/dist/zelto-visual-editing.js`). It can't read a private repository.
