# @zelto/cli

The `zelto` command for [Zelto](https://github.com/iamjohnlong/zelto): the schema and settings as code (`zelto.config.ts` with `pull`, `plan` and `apply`), content migrations, environments and aliases, import and export (including other CMSs' exports), schema lint, a local webhook forwarder, translation files and TypeScript types (`typegen`).

## Install

Install from Zelto's GitHub repository at a version tag, with `convex` beside it:

```sh
pnpm add -D git+ssh://git@github.com/iamjohnlong/zelto.git#cli-v0.3.0 convex
pnpm exec zelto --help

bun add -d git+ssh://git@github.com/iamjohnlong/zelto.git#cli-v0.3.0 convex
bun x zelto --help
```

If the repository is public, `pnpm add -D github:iamjohnlong/zelto#cli-v0.3.0` works too. Access to the private repository, upgrading and CI are in [Installing the packages](https://github.com/iamjohnlong/zelto/blob/main/docs/INSTALLING.md). pnpm asks you to approve esbuild's build script once (`pnpm approve-builds`); the CLI uses esbuild to load `zelto.config.ts`.

`convex` is a peer dependency (`^1.51.1`), so the CLI uses your project's copy.

## Usage

```ts
// zelto.config.ts
import { defineConfig } from "@zelto/cli";

export default defineConfig({
  enumerations: [{ apiId: "Category", values: ["News", "Guides"] }],
  models: [
    {
      apiId: "Post",
      titleField: "title",
      fields: [
        { apiId: "title", type: "string", required: true, localized: true },
        { apiId: "slug", type: "slug", unique: true, slugSource: "title" },
      ],
    },
  ],
});
```

```sh
export ZELTO_URL=https://happy-otter-123.convex.site ZELTO_TOKEN=...
pnpm exec zelto plan    # the changes, as ops
pnpm exec zelto apply   # refuses a stale plan; asks before deleting content
```

## Documentation

https://github.com/iamjohnlong/zelto/tree/main/docs

## License

MIT
