---
"@zelto/cli": minor
"@zelto/management": minor
---

`zelto listen`, and `zelto apply` for webhooks that send entry data and preview URLs that take a token or a field, need a token with `content:read` in every stage as well as `settings:write`; a token that follows a role limited to some content can't use them, apply schema changes, change custom validators, or change which locales fall back to which. Removing a stage that holds entries takes `content:publish` in that stage and a token without such limits. Tokens without `settings:write` see only the origin of webhook URLs, so `zelto pull` leaves webhooks out for them.
