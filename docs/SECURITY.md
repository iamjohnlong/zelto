# Security model

## Reporting a vulnerability

Please report security problems privately through GitHub's private vulnerability reporting: https://github.com/iamjohnlong/zelto/security/advisories/new. Don't open a public issue for them. Include what you found, how to reproduce it and which version or commit you used.

## How access is decided

There are three layers, and each assumes the ones above it might have a bug.

1. **Permissions** (`lib/access.ts` `requirePermission`). Every public function checks the caller's project permission first: instance owners and admins pass every check, non-members get `NOT_FOUND` (so private projects don't leak), members without the permission get `FORBIDDEN`. See [PERMISSIONS.md](./PERMISSIONS.md).
2. **Content rules and field access** (`lib/contentRules.ts`). A custom role, or a token following one, is limited to the entries, locales, stages and fields its rules allow. Every read and write of content goes through these guards. What reads entries (`describeEntry`, `loadView` and the filters of `lib/contentQuery.ts`) takes the reader's guard as a required argument, so leaving it out doesn't compile. It's `null` only where nobody is reading: the write path, jobs that act on stored content, and requests without a token, which are limited to the public models and stages.
3. **Row-level security (SEC-13)**, described below. It's defense in depth: correct code never trips it, and code that forgot a check still can't reach another project's rows.

API tokens also carry an optional **IP allowlist** (SEC-05). Every HTTP route that takes a token wraps its handler in `tokenIpGuarded` (`lib/tokenIp.ts`), which refuses a request from outside the list with `IP_NOT_ALLOWED` before the handler runs; new token routes must do the same. Queries can't see the client's address, so token-authenticated public queries (the live client and the change feed) refuse restricted tokens (`liveRefusal`); a `zelto listen` session is checked over HTTP when it starts. Which address counts behind proxies is configured per deployment: see [MANAGEMENT-API.md](./MANAGEMENT-API.md#ip-allowlists).

## Outbound requests

Requests to an address someone typed in the project (remote sources, webhooks, translation connectors, search adapters, link checks, app manifests, asset imports from a URL, Copilot URL reads, MCP client metadata, edge purges, warehouse exports) go through one guard: `safeFetch` in `lib/remoteFetch.ts`, which runs the request in the Node action `outbound.ts`.

- **Address rules.** Only `http`/`https`, no credentials in the URL. Private, loopback, link-local, carrier-grade NAT, unique-local, multicast, documentation and the other addresses IANA lists as not globally reachable are refused, and so are cloud platforms' own (their metadata services, Azure's `168.63.129.16`), also when wrapped in NAT64, IPv4-mapped, IPv4-compatible or 6to4 form, and in any spelling the URL parser accepts (decimal, octal or hex numbers, short forms). Local names (`localhost`, `.local`, `.internal`…) are refused with or without a final dot.
- **DNS pinning.** Each request resolves the host name, refuses it when any answer is private, and connects to the checked address (Host and SNI stay the name), so a name can't be rebound to a private address between the check and the connection. A name that leads to a private address fails like one that doesn't exist (`REMOTE_UNREACHABLE`, "doesn't lead to a public address"), so an error never tells what a name inside the network resolves to.
- **Redirects** are followed by hand, at most 3, and every hop is checked again. One to another origin (scheme, host or port) gets only the request's `Accept`, `Accept-Language` and `User-Agent` headers, and is refused when it would send the body on. Webhooks, edge purges and warehouse exports follow none.
- **Size caps and timeouts.** Bodies past the caller's limit fail with `REMOTE_TOO_LARGE` (or are truncated where the caller asks for it); every request has a timeout.
- **The CLI** applies the same address rules (`blockedHostReason` in `@zelto/core`) to asset files `zelto import` downloads from the addresses in an export, unless it's run with `--allow-private-assets` ([IMPORT-EXPORT.md](./IMPORT-EXPORT.md#asset-files-from-urls)).
- **Escape hatch.** `ZELTO_REMOTE_ALLOW_PRIVATE=1` on the deployment turns the private-address rule off, for local development against mock servers. Never set it in production.
- **Headers.** The HTTP client sets `Host`, `Connection`, `Content-Length` and `Transfer-Encoding`; a caller's are dropped. Webhooks and remote sources refuse those names, `Content-Type` and `User-Agent` as custom headers (`RESERVED_HEADERS`).
- **Warehouse exports** sign their own S3 requests (`lib/sigv4.ts`) and send each through the guard. Node actions take at most 5 MiB of arguments, so files are capped at 3.5 MiB.
- **Remote paths.** A value filled into a remote source's path is URL-encoded, and the request is refused when the path would have a `.` or `..` segment.

Raw `fetch` calls left, and why:

- **Fixed provider APIs:** DeepL and Google Translate (`lib/machineTranslation.ts`), Cloudflare's purge API (`lib/delivery.ts`), and the model lists of Anthropic and OpenAI (`lib/aiProviders.ts`). The host is in the code, not typed by a user.
- **Operator-set URLs:** `EMAIL_WEBHOOK_URL` (`emailDelivery.ts`), `ZELTO_OTEL_ENDPOINT` (`telemetry.ts`) and `ZELTO_AI_COMPATIBLE_URL` (`lib/aiProviders.ts`) are deployment environment variables, which only the operator can set.
- **SSO identity providers** (`lib/oidc.ts`, `sso.ts`): only an instance owner sets or tests them, and they are often on an intranet, which the private-address rule would block. Redirects are refused.
- **Storage** (`lib/assetStorage.ts`, `lib/s3Multipart.ts`): R2/S3 for assets is configured by the operator; large signed binary bodies don't go through the guard.
- **imgproxy** (`lib/assetsHttp.ts`): transforms of private images are fetched from `IMGPROXY_INTERNAL_URL` or `IMGPROXY_URL`, which only the operator can set and which is often a private address. Redirects are refused, the request times out after 30 seconds, and nothing imgproxy says in an error is passed on.

## Stored secrets and their addresses

A stored secret goes only to the origin (scheme, host and port) it was saved for. When an edit moves the address to another origin, every secret it keeps has to be entered again, else it fails with `VALIDATION_FAILED` naming the field (`checkKeptSecret` in `lib/secrets.ts`); the Studio's forms ask for it. It applies to remote sources (URL and token URL), webhook headers, the search engine's keys, the edge purge secret, the warehouse export's secret key and the SSO client secret. A new integration that keeps a secret next to an address does the same. A webhook's signing secret isn't sent, so it stays.

## Deactivated users

Deactivating a user (instance settings) takes effect at once and isn't undone by reactivating them. What they leave behind stops working with the deactivation itself; jobs then delete it in batches, so it doesn't matter how much there is:

- They can't sign in or call anything, and their sessions end: their instance role and project permissions read as none, and `ensureMember` refuses them.
- Every API token they created (playground, preview and app tokens included) and every MCP OAuth grant they approved is revoked, each with a `token.revoke` audit entry (reason `user.deactivate`). So is every SCIM token they created (`scimToken.revoke`), so a copy kept by a former owner can't reactivate them or grant roles through groups.
- The invitations they sent and nobody used yet are deleted, in every project (`invitation.revoke`).
- Scheduled work on their behalf stops: their agent schedules skip, and their scheduled publishes and releases fail with "no longer has access". Warehouse exports run as the system and continue.
- Reactivating restores access to their memberships, but not their tokens or grants: they create new ones.

## Members who leave or change role

A session-type token (preview, preview link, app session, playground token, and any token one of those makes) records the membership it was made under (`apiTokens.actsFor`, `membershipKey` in `lib/access.ts`). Every use checks that this is still the person's membership, so the changes below take effect with the change itself, and jobs only delete what no longer works (`endMemberAccess` in `lib/directory.ts`). A person has at most 50 previews, 50 preview links and 50 app sessions in a project, and 10 playground tokens: one more ends the oldest. They have at most 100 signed-in sessions.

- **Leaving a project** (removed, left by themselves, or out of the SCIM group that granted it) revokes the person's preview tokens and links, playground tokens, app session tokens and MCP grants in that project, and deletes the invitations they sent for it (`revokeMemberAccess` in `lib/directory.ts`). Ordinary API tokens belong to the project and stay.
- **Another role** ends the same short-lived tokens: previews, preview links, playground tokens and app sessions. MCP grants and invitations stay.
- **An edit that may limit a role** (a permission or publish stage taken away, other content rules or field access) ends those tokens for every member who holds it.
- **A role that loses a permission** takes it from the API tokens that follow it: a token never does more than its role allows now (`currentPermissions` in `lib/apiTokens.ts`).
- **An invitation** works only while its sender may still manage members and give its role (`invitationStands` in `lib/roles.ts`), for joining and for creating an account.

## Signed-out callers

Sign-in never tells whether a username exists, wrong passwords are limited by the username typed, and a new install can require a setup code for its first account, which owns it. A [password reset link](./AUTH.md#password-reset) is single-use, stored as a hash, valid for an hour and signs nobody in. See [AUTH.md](./AUTH.md#setup-code).

## Accounts and the identity provider

People choose their own usernames, so a username proves nothing about who someone is. SCIM manages an account only when it created it, when the account has a verified email the identity provider names, or when an instance owner linked it; an owner can unlink it again. For anyone else in a SCIM group, the provider can only end their access. Accounts at the identity provider are remembered per issuer: saving another issuer forgets them. Requiring SSO for a domain also signs out the people it newly covers, except instance owners. See [SSO.md](./SSO.md).

`sso.start` runs signed out, and mutations can't see the client's address. Its limit bounds the pending sign-ins of the whole install and replaces the oldest instead of refusing, so nobody can be kept out by someone else typing their email.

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
| `ssoAuthRequests`, `telemetrySpans`, `upgradeJobs`                                              | no public function (internal functions and `sso.start` only)                                                                                |
| `passwordResets`                                                                                | instance owners and admins; only owners have a function that makes one, and `auth.resetPassword` reads it signed out by the link's secret   |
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
- **Library-built functions.** Convex Auth's functions in `convex/auth.ts` (`setupUsernamePassword` and the others) run before anyone is signed in. The ones that create accounts or look up a typed username are internal (`auth.raw…`); clients call Zelto's wrappers. The rich text sync API in `convex/richTextSync.ts` (all but `submitSteps`) is built by the ProseMirror Sync component; its permission callbacks wrap their own `ctx` with row-level security (`secureQueryCtx`/`secureMutationCtx`).
- **Exemptions.** These public functions build with `unguardedQuery`/`unguardedMutation`, listed with their reasons in `RLS_EXEMPTIONS` (`lib/functions.ts`):

| Function                                    | Why                                                                   |
| ------------------------------------------- | --------------------------------------------------------------------- |
| `auth.methods`, `sso.lookup`, `sso.start`   | the sign-in page calls them signed out                                |
| `invitations.preview`, `invitations.accept` | the invitee isn't a member yet: the invitation's secret grants access |
| `instance.signupPolicy`                     | the sign-in page calls it signed out                                  |
| the sign-in and sign-up functions of `auth` | they run before anyone is signed in, around Convex Auth's own         |

## MCP connections

An MCP connection never does more than the person who approved it can do now. `authenticateToken` (`lib/apiTokens.ts`) returns its token with only the permissions that person still holds, and refuses it when none are left. `restrictionsOf` (`lib/contentRules.ts`) and `lib/stages.ts` read that person's current role the same way, so nothing waits for a refresh. `findToken` returns the row as stored: use it only to look a token up, never to decide access.

## What a token reads

Every function that takes a token checks its permission and its stages: whatever shows or changes a stage's content needs a token that reads that stage, DRAFT for whatever works on drafts (`requireStage` in `lib/apiTokens.ts`). A write answers content only to a token with `content:read`, else the id of what it changed.

## API token stage limits

An API token publishes, unpublishes and schedules only in the stages it lists (DRAFT aside), and within the publish stages its creator had (`apiTokens.publishStages`), those of the role it follows and, for an MCP connection, those of the person who approved it. `lib/stages.ts` checks this in one place for every path: GraphQL and REST publish and unpublish, the MCP tools, scheduled actions (when they're scheduled and again when they run), release runs and workflow moves. A token that no longer exists can't publish anywhere, so pending jobs it scheduled fail. A token can't start or schedule a release that has an item outside its stages: the error names the item and the stage.

## Rate limiting

The token is checked before the limiter is charged. A known token is limited by its id (`ZELTO_RATE_LIMIT_TOKEN`, `ZELTO_RATE_LIMIT_MANAGEMENT`). An unknown or invalid bearer string is charged to the client IP's bucket (`bad-token:<ip>`, at `ZELTO_RATE_LIMIT_PUBLIC`), so made-up tokens can't open new buckets. An MCP batch holds at most 20 messages, and each counts as a request. Requests without a token are limited per IP too. These routes have per-IP limits as well:

- `/email/unsubscribe`, `/email/confirm`, `/oauth/token` and `/oauth/revoke`: each at the public rate;
- `/oauth/register`: 10 a minute;
- semantic search (`_similar`, `related`) without a token: `ZELTO_RATE_LIMIT_PUBLIC_SEMANTIC` lookups, default 60 a minute, and ten times that for all addresses together per environment, since each may use the project's AI budget;
- `/assets/*`, signed links included, and `/branding/*`: `ZELTO_RATE_LIMIT_ASSETS`, default 600 a minute.

On the asset routes, the limit and the bandwidth metering share one mutation per request, so the limit adds no transaction. Bucket keys are token ids and client IPs, so the limiter's table stays bounded. A daily cron also clears rows created more than a day ago.

## How uploaded files are served

Uploaders choose the MIME type, so asset URLs never let a file act as a page:

- Raster images (JPEG, PNG, GIF, WebP, AVIF), PDF, audio and video are served `Content-Disposition: inline`.
- Everything else is served as `attachment`: HTML, SVG, XML and unknown types.
- Files the asset routes stream also get `X-Content-Type-Options: nosniff` and a `Content-Security-Policy` of `sandbox; default-src 'none'` that allows only styles, images and fonts inside the file itself.
- Convex storage URLs carry no headers of ours, so public files of the `attachment` types are streamed too, and so are SVG logos and favicons of a theme (`/branding/…`).
- Objects of the `attachment` types are stored with that disposition (`objectHeaders` in `lib/fileHeaders.ts`), whoever writes them: presigned PUTs sign it, and multipart uploads, server writes and copies set it. A bucket address serves them as downloads too.
- R2 presigned GETs follow the same rule through `response-content-disposition`. They set `response-content-type` only for the inline types. Files of the `attachment` types never use `R2_PUBLIC_URL`.

SVGs still show in the Studio, because images inside `<img>` don't run scripts.

Files of assets that aren't public have no public address:

- With `R2_PUBLIC_URL`, they're kept in `R2_PRIVATE_BUCKET`. The object key decides the bucket for every operation (`bucketOf` in `lib/s3Multipart.ts`), and `newObjectKey` refuses to make a key for such a file while the only bucket is public.
- An asset that stops being public gets its files copied to new addresses, and the old ones deleted ([ASSETS.md](./ASSETS.md#private-assets)).
- Convex storage URLs never expire, so no function returns one for an asset that isn't public. imgproxy URLs don't expire either, so they name the stable URL of such an asset, never its file.
- Clones share files. When an asset lets go of a file that had a public address, every other asset that uses it without being public gets a copy at an address of its own (`retireShared` in `assetMigration.ts`).
- The presigned URL behind a signed link never outlives the link.

Image transforms of private assets go through signed URLs: the signature covers the asset, the transform and the expiry, so a link can't be changed to another size or asset. Only images go to the image server, and only within the transform size limits, checked again when the link is used (the file may have been replaced since). An image whose dimensions couldn't be read from its file counts as over the megapixel limit. The image server only ever fetches originals from addresses Zelto builds; a request can't name a source. The route fetches the image itself and streams it, so the address of the original stays on the server.

## CSV exports

Every CSV writer uses `csvCell` from `@zelto/core`: translations, the audit logs and usage. A cell starting with `=`, `+`, `-`, `@`, a tab or a CR gets a leading `'`, so spreadsheets show it as text instead of running it as a formula. Translation CSV imports remove exactly that prefix, so files round-trip unchanged.

## Presigned uploads

- **Whole-file R2 upload URLs:** they sign the declared `Content-Length`, `Content-Type` and, for types that must download, `Content-Disposition`, and expire after 5 minutes.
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
