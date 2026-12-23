# @zelto/app-sdk

Build apps for the [Zelto](https://github.com/iamjohnlong/zelto) Studio. An app is a web page the Studio loads in a sandboxed iframe at a field, sidebar, page or dashboard location; this SDK speaks the Studio's postMessage protocol for it. It has no dependencies; React (`@zelto/app-sdk/react`) and Solid (`@zelto/app-sdk/solid`) bindings are optional peer dependencies.

## Install

Install from Zelto's GitHub repository at a version tag:

```sh
pnpm add git+ssh://git@github.com/iamjohnlong/zelto.git#app-sdk-v0.3.0
bun add git+ssh://git@github.com/iamjohnlong/zelto.git#app-sdk-v0.3.0
```

If the repository is public, `pnpm add github:iamjohnlong/zelto#app-sdk-v0.3.0` works too. Access to the private repository, upgrading and CI are in [Installing the packages](https://github.com/iamjohnlong/zelto/blob/main/docs/INSTALLING.md).

Without a bundler, serve `dist/zelto-app-sdk.js` from your app ([script files](https://github.com/iamjohnlong/zelto/blob/main/docs/INSTALLING.md#script-files)), load it with `<script src="/zelto-app-sdk.js"></script>`, then `await ZeltoApp.connect()`.

## Usage

```ts
import { connect } from "@zelto/app-sdk";

const sdk = await connect(); // handshakes with the Studio; rejects with TIMEOUT outside it
sdk.autoResize(); // keeps the frame as tall as the page

// Field locations
sdk.field?.value();
await sdk.field?.setValue(4); // the editor autosaves the draft
sdk.on("field.value", ({ value }) => render(value));

// The open entry's data; undefined without the content:read scope
sdk.entry?.data();
```

## Documentation

https://github.com/iamjohnlong/zelto/tree/main/docs

## License

MIT
