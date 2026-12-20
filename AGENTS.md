# Agent notes

## ui-sdk

Before using ui-sdk, follow the ui-sdk skill if it's installed, and read `node_modules/@ui-sdk/solid/docs/llms.txt`. To build a new component, also search `node_modules/@ui-sdk/solid/docs/core.md` by heading, and read `rendering.md` next to it.

## Repo conventions

- The build plan is `ZELTO_PLAN.md`. Work goes in the chunks listed there; each chunk ends with its checks green.
- Every dependency version lives in the `catalog:` of `pnpm-workspace.yaml`. Packages depend on `"catalog:"`, never on a literal version.
- The Studio is Solid 2. Never add a package that pulls in Solid 1 or React.
- Every content write goes through `packages/backend/convex/lib/entryStore.ts`. Only `packages/backend/convex/lib/auth.ts` reads identity.
- Every change that adds or changes behavior updates the docs in the same commit, before it's committed: the `docs/` page that describes it, `docs/FEATURES.md`, the README's feature list, env var tables (`docs/SELF-HOSTING.md`, `docker/env.example`, `compose.yaml`) for new settings, and `docs/SECURITY.md` for new table rules. Then run `pnpm --filter @zelto/backend docs:bundle` (`pnpm lint` checks it). See CONTRIBUTING.md → Conventions → Docs.
