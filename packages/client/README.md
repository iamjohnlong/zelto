# @zelto/client

The client for [Zelto](https://github.com/iamjohnlong/zelto)'s Content API: GraphQL over HTTP or live over Convex (results update when content is published), a REST client, typed documents from `zelto typegen`, webhook signature checks, and rich text rendering to HTML, Markdown and plain text, with React (`@zelto/client/react`), Solid (`@zelto/client/solid`) and Vue (`@zelto/client/vue`) components.

## Install

Install from Zelto's GitHub repository at a version tag, with `convex` beside it:

```sh
pnpm add git+ssh://git@github.com/iamjohnlong/zelto.git#client-v0.1.0 convex
bun add git+ssh://git@github.com/iamjohnlong/zelto.git#client-v0.1.0 convex
```

If the repository is public, `pnpm add github:iamjohnlong/zelto#client-v0.1.0` works too. Access to the private repository, upgrading and CI are in [Installing the packages](https://github.com/iamjohnlong/zelto/blob/main/docs/INSTALLING.md).

`convex` is a peer dependency (`^1.51.1`), so the client shares your app's copy. React, Solid and Vue are optional peer dependencies: install the one whose entry point you import.

## Usage

```ts
import { createClient, richTextToHtml } from "@zelto/client";

const zelto = createClient({
  url: "https://happy-otter-123.convex.cloud",
  token,
});

const { posts } = await zelto.request<{ posts: { title: string }[] }>(
  "query ($locales: [Locale!]) { posts(first: 5, locales: $locales) { title } }",
  { locales: ["de", "en"] },
);

// Live: called again whenever the result changes.
const subscription = zelto.subscribe("{ posts { title } }", undefined, (data) =>
  render(data),
);
subscription.unsubscribe();
```

## Writing content

`createHttpClient` sends mutations: pass a mutation document to `request` and it goes as a `POST` (queries go as cacheable `GET`s). The token needs the write permissions for what the mutation does, and draft read. The live client (`createClient`) only reads.

```ts
import { createHttpClient } from "@zelto/client";

const zelto = createHttpClient({
  url: "https://happy-otter-123.convex.site",
  token,
});

await zelto.request(
  "mutation ($title: String!) { createPost(data: { title: $title }) { id } }",
  {
    title: "Hello",
  },
);
```

Scripts that manage content can also use the `content` namespace of [`@zelto/management`](../management/README.md#content), over REST.

## Documentation

https://github.com/iamjohnlong/zelto/tree/main/docs

## License

MIT
