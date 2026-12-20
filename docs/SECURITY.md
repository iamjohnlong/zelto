# Security model

## Reporting a vulnerability

Please report security problems privately through GitHub's private vulnerability reporting: https://github.com/iamjohnlong/zelto/security/advisories/new. Don't open a public issue for them. Include what you found, how to reproduce it and which version or commit you used.

## How access is decided

There are three layers, and each assumes the ones above it might have a bug.

1. **Permissions** (`lib/access.ts` `requirePermission`). Every public function checks the caller's project permission first: instance owners and admins pass every check, non-members get `NOT_FOUND` (so private projects don't leak), members without the permission get `FORBIDDEN`. See [PERMISSIONS.md](./PERMISSIONS.md).
2. **Content rules and field access** (`lib/contentRules.ts`). A custom role, or a token following one, is limited to the entries, locales, stages and fields its rules allow. Every read and write of content goes through these guards.
3. **Row-level security (SEC-13)**, described below. It's defense in depth: correct code never trips it, and code that forgot a check still can't reach another project's rows.

API tokens also carry an optional **IP allowlist** (SEC-05). Every HTTP route that takes a token wraps its handler in `tokenIpGuarded` (`lib/tokenIp.ts`), which refuses a request from outside the list with `IP_NOT_ALLOWED` before the handler runs; new token routes must do the same. Queries can't see the client's address, so token-authenticated public queries (the live client) refuse restricted tokens. Which address counts behind proxies is configured per deployment: see [MANAGEMENT-API.md](./MANAGEMENT-API.md#ip-allowlists).

## Outbound requests

Requests to an address someone typed in the project (remote sources, webhooks, translation connectors, search adapters, link checks, app manifests, asset imports from a URL, Copilot URL reads, MCP client metadata, edge purges) go through one guard: `safeFetch` in `lib/remoteFetch.ts`, which runs the request in the Node action `outbound.ts`.

- **Address rules.** Only `http`/`https`, no credentials in the URL. Private, loopback, link-local (cloud metadata), carrier-grade NAT, unique-local, site-local and multicast addresses are refused, also when wrapped in NAT64, IPv4-mapped, IPv4-compatible or 6to4 form, and in any spelling the URL parser accepts (decimal, octal or hex numbers, short forms). Local names (`localhost`, `.local`, `.internal`…) are refused with or without a final dot.
- **DNS pinning.** Each request resolves the host name, refuses it when any answer is private, and connects to the checked address (Host and SNI stay the name), so a name can't be rebound to a private address between the check and the connection.
- **Redirects** are followed by hand, at most 3, and every hop is checked again.
- **Size caps and timeouts.** Bodies past the caller's limit fail with `REMOTE_TOO_LARGE` (or are truncated where the caller asks for it); every request has a timeout.
- **Escape hatch.** `ZELTO_REMOTE_ALLOW_PRIVATE=1` on the deployment turns the private-address rule off, for local development against mock servers. Never set it in production.
- **Warehouse exports** send through their own signed S3 client; the endpoint is checked when saved, and its resolved addresses are checked with the same rules (`outbound.vet`) right before every object is written.

Raw `fetch` calls left, and why:

- **Fixed provider APIs:** DeepL, Google Translate, Cloudflare. The host is in the code, not typed by a user.
- **Operator-set URLs:** `EMAIL_WEBHOOK_URL` and `ZELTO_OTEL_ENDPOINT` are deployment environment variables, which only the operator can set.
- **SSO identity providers** (`lib/oidc.ts`, `sso.ts`): set by the instance owner, and often on an intranet, which the private-address rule would block.
- **Storage** (`lib/assetStorage.ts`, `lib/sigv4.ts`, `lib/s3Multipart.ts`): R2/S3 for assets is configured by the operator; large signed binary bodies don't go through the guard.

## Deactivated users

Deactivating a user (instance settings) takes effect at once and isn't undone by reactivating them:

- They can't sign in or call anything: their instance role and project permissions read as none, and `ensureMember` refuses them.
- Every API token they created (playground, preview and app tokens included) and every MCP OAuth grant they approved is revoked, each with a `token.revoke` audit entry (reason `user.deactivate`). So is every SCIM token they created (`scimToken.revoke`), so a copy kept by a former owner can't reactivate them or grant roles through groups.
- Scheduled work on their behalf stops: their agent schedules skip, and their scheduled publishes and releases fail with "no longer has access". Warehouse exports run as the system and continue.
- Reactivating restores access to their memberships, but not their tokens or grants: they create new ones.

## Framing

No page may put the Studio in a frame: every Studio response carries `Content-Security-Policy: frame-ancestors 'none'` and `X-Frame-Options: DENY`, from `docker/serve.mjs`, the static hosts (`vercel.json`, `netlify.toml`, the `_headers` file the static build writes for Netlify and Cloudflare, and the Vercel output `pnpm deploy:cloud` stages) and the Vite dev server. The Studio frames the site (preview) and apps from their own origins, which this doesn't affect.

## Search engines

The Studio stays out of search engines: every Studio response carries `X-Robots-Tag: noindex, nofollow` from the same places as the framing headers, the root route's head has `<meta name="robots" content="noindex, nofollow">`, and `apps/studio/public/robots.txt` disallows everything. New accounts are invite-only by default ([AUTH.md](./AUTH.md#sign-up-policy)).

## Row-level security

Every public query and mutation is built with `query`/`mutation` from `convex/lib/functions.ts`, not from `_generated/server`. Their `ctx.db` checks the rules in `convex/lib/rlsRules.ts` on every row the function reads or writes (convex-helpers `wrapDatabaseReader`/`wrapDatabaseWriter`):

- A row the caller can't reach is left out of reads: `db.get` returns `null`, and queries and pages skip it.
- Inserting, patching, replacing or deleting a row the caller can't reach throws.
- A table without a rule is unreachable.

The caller reaches a project when they are a member of it, when they are an instance owner or admin, or when the function verified an API token of that project (`authenticateToken` in `lib/apiTokens.ts`). The live client, the change feed and `zelto listen` use tokens this way.

`ctx.rls` (`lib/rls.ts`) remembers who the caller is and the answer for each project during the call. A page of rows therefore costs one membership lookup per project, not one per row. On a 25-entry list it adds one read for an instance owner and two for a project member, and the signed-in user is resolved once per call instead of once per check. Access the caller had stays for the rest of the call: someone who leaves a project can still write the audit entry that records it. Access the call gains, by joining, being promoted or verifying a token, takes effect at once.

### Rules

Most tables need no rule of their own. Their rule follows from the column that ties their rows to a project, most direct first:

| Column          | A row is reachable when the caller reaches… |
| --------------- | ------------------------------------------- |
| `projectId`     | that project                                |
| `environmentId` | the project of that environment             |
| `entryId`       | the project of that entry                   |

Tables scoped differently have an explicit rule:

| Table                                                                                           | Rule                                                                                                                                        |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `projects`                                                                                      | the project itself; only instance owners and admins create projects                                                                         |
| `projectMembers`, `notifications`                                                               | your own rows, plus every row of projects you reach                                                                                         |
| `branding`                                                                                      | a project's theme: that project; the install's theme: readable by anyone (the sign-in page), changed by instance owners and admins          |
| `instanceMembers`                                                                               | anyone signed in (or holding a token) reads it; you join as a member, or as owner of an empty install; instance owners and admins change it |
| `users`, `authIdentities`                                                                       | anyone signed in (or holding a token) reads them; you change your own, instance owners and admins anyone's                                  |
| `ssoConnections`, `scimTokens`, `scimUsers`, `scimGroups`, `scimGroupMembers`, `savedTemplates` | instance owners and admins                                                                                                                  |
| `ssoAccounts`                                                                                   | your own, and instance owners and admins                                                                                                    |
| `ssoAuthRequests`, `telemetrySpans`                                                             | no public function (internal functions and `sso.start` only)                                                                                |
| `instanceAuditLog`                                                                              | read by instance owners and admins; written by the person acting; never changed                                                             |
| `projectClones`                                                                                 | the source or the target project                                                                                                            |
| `remoteCache`, `remoteDebugLogs`, `freezeOverrides`, `coEditCursors`                            | the project of their remote source, content freeze or co-edited document                                                                    |
| `assetUrlKeys`                                                                                  | the install's URL signing secret: any query that signs an asset URL reads it; never returned to clients                                     |
| `activitySources`                                                                               | the activity feed's dedupe keys (opaque source ids): open to the writes that record activity                                                |
| `cronHeartbeats`, `telemetryExporter`                                                           | readable by anyone signed in (project health pages); written by internal jobs only                                                          |
| `aiModelCatalog`                                                                                | the providers' model lists: readable by anyone signed in (every project's model pickers); written by the daily fetch only                   |
| `savedQueries`, `savedQueryVersions`                                                            | the playground's saved queries: shared ones for the project, personal ones for their owner alone                                            |
| `playgroundTokens`                                                                              | who created a temporary token in the playground: its creator alone                                                                          |

### What isn't wrapped

- **Internal functions.** Clients can't call them. Their callers authorized the work: an HTTP route that verified a token (GraphQL, REST, MCP, SCIM), a mutation that scheduled a job, or the auth callbacks.
- **Actions.** They have no `ctx.db`; whatever they read or write goes through queries and mutations.
- **Library-built functions.** Convex Auth's sign-in endpoints in `convex/auth.ts` (`setupUsernamePassword` and the others) run before anyone is signed in. The rich text sync API in `convex/richTextSync.ts` is built by the ProseMirror Sync component; its permission callbacks wrap their own `ctx` with row-level security (`secureQueryCtx`/`secureMutationCtx`).
- **Exemptions.** These public functions build with `unguardedQuery`/`unguardedMutation`, listed with their reasons in `RLS_EXEMPTIONS` (`lib/functions.ts`):

| Function                                    | Why                                                                   |
| ------------------------------------------- | --------------------------------------------------------------------- |
| `auth.methods`, `sso.lookup`, `sso.start`   | the sign-in page calls them signed out                                |
| `invitations.preview`, `invitations.accept` | the invitee isn't a member yet: the invitation's secret grants access |

## API token stage limits

An API token publishes, unpublishes and schedules only in the stages it lists (DRAFT aside). `lib/stages.ts` checks this in one place for every path: GraphQL and REST publish and unpublish, the MCP tools, scheduled actions (when they're scheduled and again when they run), release runs and workflow moves. A token that no longer exists can't publish anywhere, so pending jobs it scheduled fail. A token can't start or schedule a release that has an item outside its stages: the error names the item and the stage.

## Rate limiting

The token is checked before the limiter is charged. A known token is limited by its id (`ZELTO_RATE_LIMIT_TOKEN`, `ZELTO_RATE_LIMIT_MANAGEMENT`). An unknown or invalid bearer string is charged to the client IP's bucket (`bad-token:<ip>`, at `ZELTO_RATE_LIMIT_PUBLIC`), so made-up tokens can't open new buckets. Requests without a token are limited per IP too. These routes have per-IP limits as well:

- `/email/unsubscribe`, `/email/confirm`, `/oauth/token` and `/oauth/revoke`: each at the public rate;
- `/oauth/register`: 10 a minute;
- `/assets/*`, signed links included: `ZELTO_RATE_LIMIT_ASSETS`, default 600 a minute.

On the asset routes, the limit and the bandwidth metering share one mutation per request, so the limit adds no transaction. Bucket keys are token ids and client IPs, so the limiter's table stays bounded. A daily cron also clears rows created more than a day ago.

## How uploaded files are served

Uploaders choose the MIME type, so asset URLs never let a file act as a page:

- Raster images (JPEG, PNG, GIF, WebP, AVIF), PDF, audio and video are served `Content-Disposition: inline`.
- Everything else is served as `attachment`: HTML, SVG, XML and unknown types.
- The streamed signed route also sends `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox; default-src 'none'`.
- R2 presigned GETs follow the same rule through `response-content-disposition`. They set `response-content-type` only for the inline types.

SVGs still show in the Studio, because images inside `<img>` don't run scripts.

Image transforms of private assets go through signed URLs: the signature covers the asset, the transform and the expiry, so a link can't be changed to another size or asset. Only images go to the image server, and only within the transform size limits, checked again when the link is used (the file may have been replaced since). An image whose dimensions couldn't be read from its file counts as over the megapixel limit. The image server only ever fetches originals from addresses Zelto builds; a request can't name a source.

## CSV exports

Every CSV writer uses `csvCell` from `@zelto/core`: translations, the audit logs and usage. A cell starting with `=`, `+`, `-`, `@`, a tab or a CR gets a leading `'`, so spreadsheets show it as text instead of running it as a formula. Translation CSV imports remove exactly that prefix, so files round-trip unchanged.

## Presigned uploads

- **Whole-file R2 upload URLs:** they sign the declared `Content-Length` and `Content-Type` and expire after 5 minutes.
- **Multipart part URLs:** each signs its exact size and also expires after 5 minutes.
- **After `finish`:** a single-PUT upload is copied server-side to a new key that no client URL points at, then hashed there. Writing to the old URL afterwards can't change the committed file. A completed multipart upload accepts no more parts, so it keeps its key.
- **Object keys** are a random folder plus the file name reduced to letters, digits, `.`, `_` and `-`, so a file name can't reach another folder. Keys with `.` or `..` segments are refused when signing, and warehouse export prefixes can't contain them.

## Rendered Markdown and rich text

- **HTML output** (`richTextToHtml`, the React, Solid and Vue `RichText` components): text and attributes are escaped, links and asset URLs must be http(s), mailto or a path (`javascript:` and `data:` are dropped), code block languages are limited to letters, digits and `+ # - _`, and there's no way to put raw HTML in.
- **Markdown output** (`richTextToMarkdown`): text is escaped, code spans and code blocks use fences longer than any backtick run in them, a code span's line breaks become spaces, languages follow the HTML rule, and link targets have parentheses and spaces encoded. A rendered document's code stays code, even with a renderer that allows raw HTML.
- **The starter** renders Markdown fields with raw HTML shown as text and links and images limited to http(s), mailto and relative URLs.
- The Studio doesn't set `innerHTML` from content.

## Adding a table or a function

- **A table** with a required `projectId`, `environmentId` or `entryId` column needs nothing more. Any other table needs a rule in `EXPLICIT` (`lib/rlsRules.ts`), with a comment saying why. `rls.test.ts` fails for a table without a rule.
- **A public function** imports `query`/`mutation` from `./lib/functions`, and still calls `requirePermission` first. `rls.test.ts` fails for a module that imports them from `_generated/server`. A function that must run without row-level security uses `unguardedQuery`/`unguardedMutation` and gets an `RLS_EXEMPTIONS` entry; the test checks that the two match.
- **A token-authenticated function** verifies its token with `authenticateToken` before reading project rows. The verification is what lets the call reach the token's project.

## Review history

Three security passes have reviewed the backend. The third covered image transforms of private assets, SCIM, S3/R2 request signing, the HTML and Markdown renderers, search refreshes, the webhook address check and the "changed" flag on entries. It fixed:

- transforms of images of unknown size, and of files that stopped being images after a signed link was made, reaching the image server without the size limits;
- SCIM tokens surviving their creator's deactivation;
- `.` and `..` segments in object keys and warehouse prefixes, which could make a request go to another key or bucket;
- Markdown output in which crafted code, code languages or link targets could break out into live Markdown or HTML;
- local names with a final dot (`localhost.`) getting past the webhook address check on save (they were refused when sending);
- the "changed" flag telling roles that can't read drafts, or have hidden fields, that a draft changed;
- a malformed SCIM URL causing a server error instead of a 400.
