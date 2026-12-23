---
"@zelto/app-sdk": patch
---

`sdk.api.fetch` sends requests to the API's origin only: a path that leads anywhere else fails with `INVALID_REQUEST`.
