# @zelto/visual-editing

Click-to-edit for [Zelto](https://github.com/iamjohnlong/zelto) previews: content source maps hidden in text (stega, in Vercel's format), the hover overlay that opens the matching field in the Studio, and the bridge between the preview and the Studio.

## Install

Install from Zelto's GitHub repository at a version tag:

```sh
pnpm add git+ssh://git@github.com/iamjohnlong/zelto.git#visual-editing-v0.1.0
bun add git+ssh://git@github.com/iamjohnlong/zelto.git#visual-editing-v0.1.0
```

If the repository is public, `pnpm add github:iamjohnlong/zelto#visual-editing-v0.1.0` works too. Access to the private repository, upgrading and CI are in [Installing the packages](https://github.com/iamjohnlong/zelto/blob/main/docs/INSTALLING.md).

## Usage

In preview mode only, read content with stega (`@zelto/client` with `stega: true`), then:

```ts
import { enableVisualEditing } from "@zelto/visual-editing";
import { clean } from "@zelto/visual-editing/stega";

// Your Studio: the only one that may drive the overlay, and the only one edit links open.
const overlay = enableVisualEditing({
  studioOrigins: ["https://studio.example.com"],
});
// overlay.disable() when leaving preview mode
clean(post.title); // the text without its source map, for comparisons and attributes
```

Without a bundler, serve `dist/zelto-visual-editing.js` from your site ([script files](https://github.com/iamjohnlong/zelto/blob/main/docs/INSTALLING.md#script-files)). The script starts by itself (`window.ZeltoVisualEditing` holds the API):

```html
<script src="/zelto-visual-editing.js" data-studio-origin="https://studio.example.com"></script>
```

## Documentation

https://github.com/iamjohnlong/zelto/tree/main/docs

## License

MIT
