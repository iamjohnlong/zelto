---
"@zelto/app-sdk": minor
---

An app gets the open entry's data only with the `content:read` scope: without it, `sdk.entry.data()` is `undefined` and there are no `entry.data` events, while a field app still gets its field's value. The `assets:read` scope covers the asset picker only: an app that reads assets through the API asks for `content:read`.
