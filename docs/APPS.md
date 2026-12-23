# Apps

Apps extend the Studio (EXT-01, EXT-02). An app is a set of web pages that the Studio shows in sandboxed frames. It can show up as a custom field editor, a table cell, an entry sidebar panel, a page, a dashboard widget, an entry action or a bulk action. Apps talk to the Studio over `postMessage` through `@zelto/app-sdk`, and they call the Content and Management APIs with a short-lived token.

## Installing an app

Settings → **Apps** → **Install app**:

1. Enter the app's manifest URL. The server fetches it through the same SSRF guard as remote sources, so private and loopback addresses are refused. For local development, set `ZELTO_REMOTE_ALLOW_PRIVATE=1` on the deployment (`npx convex env set ZELTO_REMOTE_ALLOW_PRIVATE 1`); never set it in production.
2. Review the app: where it shows up, and the **permissions** it asks for. Scopes your role doesn't hold are marked and aren't granted.
3. Choose the environments it's available in, and fill in its settings.
4. Install. The app's own API token is shown once, for apps that have a server.

After installing, from the row's menu you can **Configure** the app (its settings and environments), **Issue new token** (the old token and every session stop working; you need every permission, content rule and publish stage the old token had), or **Uninstall** it. Uninstalling returns its fields to their built-in editors and revokes its tokens; content isn't changed.

### Field apps

To edit a field with an app, open the field in **Schema** and pick the app under **Appearance** → Editor. Only apps whose field location takes the field's type (and lists, for a list field) are offered. Saving is immediate and doesn't change the schema. An assignment applies in every environment where the field and the app both exist.

## Manifest

`manifest.json`, served next to the app's pages:

```json
{
  "id": "hello",
  "name": "Hello Zelto",
  "description": "Star ratings, a word count panel and text tools.",
  "version": "1.0.0",
  "icon": "icon.svg",
  "permissions": ["content:read", "content:update", "schema:read"],
  "locations": [
    {
      "type": "field",
      "path": "field.html",
      "fieldTypes": ["int", "float"],
      "height": 40
    },
    { "type": "fieldCell", "path": "cell.html" },
    { "type": "sidebar", "path": "sidebar.html", "title": "Word count" },
    { "type": "entryAction", "path": "action.html", "title": "Text tools" },
    { "type": "bulkAction", "path": "bulk.html", "title": "Selection summary" },
    { "type": "page", "path": "page.html", "title": "Schema overview" },
    {
      "type": "dashboard",
      "path": "page.html?view=widget",
      "title": "Schema at a glance"
    }
  ],
  "config": [
    {
      "key": "maxStars",
      "label": "Number of stars",
      "type": "number",
      "default": 5
    }
  ]
}
```

| Key                                      | Meaning                                                                                                                                                                                                                                                                 |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                                     | Lowercase letters, digits and dashes. One installation per app id and project.                                                                                                                                                                                          |
| `name`, `description`, `version`, `icon` | Shown in the Studio. `icon` is resolved against the manifest's URL.                                                                                                                                                                                                     |
| `baseUrl`                                | Where the pages are. Defaults to the manifest's directory.                                                                                                                                                                                                              |
| `permissions`                            | The scopes it asks for (below).                                                                                                                                                                                                                                         |
| `locations`                              | At most one of each type. `path` is resolved against `baseUrl` and must stay on its origin. `title` is required except for `field` and `fieldCell`. `height` is the starting frame height in pixels. `models` limits sidebar and action locations to some model apiIds. |
| `config`                                 | Settings asked for on install: `string`, `text`, `number`, `boolean` or `select` (with `options`), each optionally `required` with a `default`. Apps receive the values, so **never use config for secrets**.                                                           |

### Locations

| Type          | Where                                                                                                                             | Context the app gets                                                   |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `field`       | Replaces the editor of fields assigned to the app. `fieldTypes` lists the types it takes; `lists: true` lets it edit list fields. | The field (value, errors, disabled, required, locale) and the entry\*. |
| `fieldCell`   | Content list cells of the same fields, read-only. Needs a `field` location.                                                       | The field's value and the row's entry\*.                               |
| `sidebar`     | A card beside the entry editor.                                                                                                   | The entry\*, live as it's edited.                                      |
| `page`        | A page under **Apps** in the navigation (the group only shows when an app has a page).                                            | Project, environment, locale.                                          |
| `dashboard`   | A card on the project's home.                                                                                                     | Project, environment.                                                  |
| `entryAction` | An item in the entry's ⋯ menu that opens the app in a dialog.                                                                     | The entry\*.                                                           |
| `bulkAction`  | A button in the content list's selection bar that opens the app in a dialog.                                                      | The selected entry ids and model.                                      |

\* The entry's id and model. Its data comes too when the app has the `content:read` scope and the person may read content; a field's own value needs no scope.

### Scopes

| Scope                                                 | Allows                                                     | Needs the person to hold |
| ----------------------------------------------------- | ---------------------------------------------------------- | ------------------------ |
| `content:read`                                        | Entry data and the entry picker; Content API reads.        | `content:read`           |
| `content:create`, `content:delete`, `content:publish` | The same Content API writes.                               | the same permission      |
| `content:update`                                      | Setting the open entry's fields; Content API draft writes. | `content:update`         |
| `assets:read`                                         | The asset picker. Nothing in the API: see below.           | `content:read`           |
| `schema:read`                                         | The Management API's schema.                               | `content:read`           |

The Content API has assets and entries under one permission. An app that reads assets there, by their ids from the picker for example, asks for `content:read`.

## SDK

`@zelto/app-sdk` has no dependencies. Its core is framework-agnostic; `@zelto/app-sdk/react` and `@zelto/app-sdk/solid` add bindings. Install it from the repository at a version tag ([installing the packages](./INSTALLING.md)). A script-tag build (`dist/zelto-app-sdk.js`) exposes `ZeltoApp.connect()`: serve the file from your app ([script files](./INSTALLING.md#script-files)) and load it with `<script src="/zelto-app-sdk.js"></script>`.

```ts
import { connect } from "@zelto/app-sdk";

// handshakes with the Studio; rejects with TIMEOUT outside it
const sdk = await connect();
sdk.autoResize(); // keeps the frame as tall as the page
sdk.on(
  "theme",
  ({ theme }) => (document.documentElement.dataset.theme = theme),
);

// Field locations
sdk.field?.value();
await sdk.field?.setValue(4); // the editor autosaves the draft
sdk.on("field.value", ({ value }) => render(value));

// The open entry
sdk.entry?.data(); // undefined without the content:read scope
await sdk.entry?.setField("title", "Hello");

// Dialogs, toasts, pickers, navigation
const result = await sdk.dialog.open("pick.html", {
  title: "Pick",
  params: { n: 1 },
});
// inside the dialog; last, since it removes the frame
await sdk.dialog.close({ picked: 1 });
await sdk.toast("Saved", { tone: "success" });
const entryIds = await sdk.pickEntries({ models: ["Post"], multiple: true });
const assetIds = await sdk.pickAssets({ mimeTypes: ["image/*"] });
await sdk.navigate({ to: "entry", modelApiId: "Post", entryId });

// The APIs, with a short-lived token for this app and person
const data = await sdk.api.graphql("{ posts { id title } }");
const response = await sdk.api.fetch("/management/v1/schema");
```

React: `useAppSdk()`, `useFieldValue(sdk)`, `useFieldState(sdk)`, `useEntryData(sdk)`, `useConfig(sdk)`, `useTheme(sdk)`, `useLocale(sdk)`, `useAutoResize(sdk)`. React is an optional peer dependency, needed only by that entry point.

Solid: `createAppSdk()`, `createFieldValue(sdk)`, `createFieldState(sdk)`, `createEntryData(sdk)`, `createTheme(sdk)`, `createLocale(sdk)`, `createAutoResize(sdk)`; config is `sdk.config`.

### Protocol

Every message is `{ source, version: 1, … }`, with `source` either `zelto-app` or `zelto-host`, and both sides drop anything that doesn't validate (`@zelto/app-sdk/protocol`):

- The app sends `ready` with a nonce. The host answers `init` with the context and a session id; a reloaded frame gets a new session.
- `request` messages carry an id, a method and params. The host answers each with a `response` holding a result, or an error `{ code, message }`. Codes: `INVALID_REQUEST`, `UNSUPPORTED`, `FORBIDDEN`, `NOT_FOUND`, `FAILED`, plus `TIMEOUT` and `CLOSED` on the app side.
- The host pushes `event`s: `field.value`, `field.errors`, `field.disabled`, `entry.data`, `locale` and `theme`. `entry.data` only goes to apps with `content:read`.

Methods: `frame.resize`, `field.setValue`, `entry.getData`, `entry.setField`, `dialog.open`, `dialog.close`, `toast.show`, `picker.entry`, `picker.asset`, `navigate`, `api.session`. `@zelto/app-sdk/host` implements the host side (the Studio uses it), checking each request's params and scope before a handler runs.

## Security model

- Frames are sandboxed with `allow-scripts allow-forms allow-popups`, never `allow-same-origin`. The frame's origin is opaque, so it can't read the Studio's storage or session. The host recognises it by its window.
- Because the origin is opaque, the app's **module scripts are CORS requests from origin `null`**: serve them with `Access-Control-Allow-Origin: null` (or `*`), or use classic scripts. The example's Vite config does this.
- **Installing and configuring take full access to content.** Everyone who uses an app lends it their own access, and its settings can say where it sends things. So a role with [content rules or limited fields](./PERMISSIONS.md#what-a-limited-role-cant-set-up) can use apps but not install them, change their settings or add environments.
- **What an app can do is an intersection.** An installation is granted only the scopes its installer holds. In the Studio, an app can only do what both its scopes and the signed-in person's permissions allow. Field writes go through the editor, so they also pass content rules, freezes and workflow locks, then autosave through the normal draft write path.
- **API access uses short-lived session tokens.** On the first API call, the Studio mints a token for the app, the person and the environment. It holds the app's scopes that the person also holds, capped by the installation's own token, follows the person's content-rules role, publishes only to stages both the person and the installation's token may publish to, and expires after an hour. The SDK sends it only in the `Authorization` header of requests to the API's origin, never in URLs, and `sdk.api.fetch` refuses a path that leads to another origin. Revoking the installation's token (API tokens, or **Issue new token**) ends every session, and so does the person leaving the project or [getting another role](./PERMISSIONS.md#when-someone-leaves-a-project). A person has at most 50 sessions in a project; one more ends the oldest.
- **Entry data needs `content:read`.** Without it, the host sends an empty `data` in the context, sends no `entry.data` events and refuses `entry.getData`, at every location.
- **What an app opens says whose it is.** Its dialogs always show the app's name and icon beside the title the app chose, its toasts start with the app's name, and its pickers name it. An app in a table cell can't open dialogs (`UNSUPPORTED`).
- The installation's own token is listed under API tokens as "App: <name>", audited, and revocable. Only its hash is stored.
- Manifests are fetched by the server through the SSRF guard, with a 200 KB cap, and checked by `parseManifest`. Location paths can't leave the app's origin. Install re-fetches the manifest and refuses if the permissions differ from what you reviewed.
- Audit log actions: `app.install`, `app.configure`, `app.uninstall`, `app.assignField`, plus `token.create` and `token.revoke` for the app's token.

## Example

`examples/app-hello` is a plain TypeScript + Vite app with every location: a star rating for number fields (and its table cell), a word-count and search-preview sidebar, a text-tools entry action, a selection summary bulk action, and a schema overview page and dashboard widget that read the Management API.

```sh
pnpm --filter @zelto/app-hello dev   # http://localhost:3004
```

Then install `http://localhost:3004/manifest.json`. On a local deployment, set `ZELTO_REMOTE_ALLOW_PRIVATE=1` first. `pnpm dev` also runs it, since the package has a `dev` script.
