# MCP server

AI clients (Claude, Cursor, VS Code, the MCP Inspector, any MCP client) can work with an environment's content through the MCP server at `{CONVEX_SITE_URL}/mcp`. It uses Streamable HTTP, POST only (there's no server-sent stream), and speaks protocol versions `2025-11-25`, `2025-06-18`, `2025-03-26` and `2024-11-05`. It answers JSON-RPC batches of up to 20 messages, for clients of version `2025-03-26`; later versions send one message per request. Each message of a batch counts as a request against the token's [rate limit](./CONTENT-API.md#limits) and on the [usage dashboard](./USAGE.md), and a larger batch is refused. **Settings → API tokens → Endpoints** shows the URL.

## Connect

There are two ways to connect: by signing in with OAuth, which is what most clients do by themselves, or with an API token.

### Sign in (OAuth)

Give the client the URL only:

```json
{
  "mcpServers": {
    "zelto": { "url": "https://your-deployment.convex.site/mcp" }
  }
}
```

The connection then goes like this:

1. The client calls `/mcp` without a token. The server answers `401` with a `WWW-Authenticate` challenge that points to its protected resource metadata.
2. The client discovers the authorization server and registers itself.
3. Your browser opens on the Studio's consent page. Sign in if you need to, then choose the project, the environment and the access level, and press **Allow access**.
4. The client gets an access token for one hour and a refresh token for 30 days. Each refresh replaces both tokens.

There are three access levels:

| Level             | The client can                                                       |
| ----------------- | -------------------------------------------------------------------- |
| **Read content**  | read the schema, entries, assets and releases                        |
| **Edit content**  | also create, change, publish and delete entries, assets and releases |
| **Manage schema** | also propose schema changes, which a person reviews and applies      |

The client acts with your permissions, never more. A level your role doesn't fully cover isn't offered. A custom role's content rules, field access and publish stages apply to the client too. Your access is checked on every request: when your role changes or loses something, the client loses it at once, and when you lose access to the project, it gets `401` and the connection can't be refreshed. A permission or stage you gain within the access level reaches the client with its next refresh. The page shows the client's name and where the access goes: the host of the address the client asked to return to, "an app on this computer" for a local address, or the scheme of an app link (such as `cursor://`). Only allow it when that's the app you started from. When the client identifies itself with a metadata document (its client ID is an https URL), the page also shows the client's domain as verified; otherwise it's marked **Unverified**, because the client named itself.

Each connection is an API token named `MCP: <client>`. It's listed under **Settings → API tokens** with an **MCP** badge and its access level, and on your **Account** page under **Connected AI apps**. Revoking it there disconnects the client at once. The client can also revoke the token itself (`POST /oauth/revoke`).

The token is for the MCP server only: the GraphQL, REST and management APIs refuse it. A tool call beyond the token's level gets `403` with `WWW-Authenticate: Bearer error="insufficient_scope", scope="content:write"` (or whichever level is needed), and clients that support it ask you to approve the higher level.

The OAuth endpoints follow the [MCP authorization spec](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization):

| Endpoint                                      | Spec                                                                                      |
| --------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `/.well-known/oauth-protected-resource[/mcp]` | Protected resource metadata (RFC 9728)                                                    |
| `/.well-known/oauth-authorization-server`     | Authorization server metadata (RFC 8414)                                                  |
| `/oauth/authorize`                            | Redirects to the Studio's consent page                                                    |
| `/oauth/register`                             | Dynamic client registration (RFC 7591), for clients without a client ID metadata document |
| `/oauth/token`                                | `authorization_code` with PKCE (S256 only) and `refresh_token`                            |
| `/oauth/revoke`                               | Token revocation (RFC 7009)                                                               |

All clients are public clients: there are no client secrets, and PKCE protects the code. Codes last 5 minutes and work once. Every token is bound to the `resource` it was issued for (RFC 8707), the `/mcp` URL. Authorization responses carry `iss` (RFC 9207). Client ID metadata documents (an https `client_id`) are fetched without following redirects and cached for an hour. Registration is limited to 10 requests per minute per address.

**Setup.** OAuth needs two deployment environment variables, which `convex dev` sets for you locally:

- `CONVEX_SITE_URL`: where the deployment serves HTTP actions. This is the issuer and the MCP server's address.
- `SITE_URL`: the Studio's URL, where the consent page lives.

Behind a proxy or a custom domain, set `CONVEX_SITE_URL` to the public address clients use.

### API token

Create a token under **Settings → API tokens**, then give the client the URL and the token as a bearer token:

```json
{
  "mcpServers": {
    "zelto": {
      "url": "https://your-deployment.convex.site/mcp",
      "headers": { "Authorization": "Bearer zlt_…" }
    }
  }
}
```

The token decides what the agent may do. Creating, changing, deleting and publishing entries, and every release tool, need a token that reads the `DRAFT` stage. Without `content:read`, tools that write answer only the id of what they changed. A read-only token lists only the read tools, and a token that can't publish to any stage doesn't list the ones that publish.

## Tools

| Tool                               | Needs   | Does                                                                                                                                                                                                                          |
| ---------------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `get_schema`                       | read    | Models, fields, enumeration values, reference targets (and the two sides of [two-way references](SCHEMA.md#two-way-references)), taxonomies with their first 100 terms, hierarchical models, and the ids schema proposals use |
| `list_terms`                       | read    | Every term of a [taxonomy](TAXONOMIES.md); agents read terms and tag entries with them, but people edit terms in the Studio                                                                                                   |
| `find_entries`                     | read    | Lists a model's entries, with `where`, `orderBy`, `first`, `skip`, `stage`, `locale`, `select` and `populate`, as in the [REST API](CONTENT-API.md#rest-api)                                                                  |
| `get_entry`                        | read    | Reads one entry, or a singleton's                                                                                                                                                                                             |
| `create_entry`                     | create  | Creates a draft (a singleton's entry is created or changed)                                                                                                                                                                   |
| `update_entry`                     | update  | Changes a draft; fields left out keep their value. The change can be undone from the entry's draft history ([AI.md](AI.md#agents-on-the-page))                                                                                |
| `publish_entry`, `unpublish_entry` | publish | Publishes or unpublishes, in every locale or the ones given, to `to` / from `from` (`PUBLISHED` by default; the tool lists the stages the token may publish to)                                                               |
| `delete_entry`                     | delete  | Deletes an entry                                                                                                                                                                                                              |
| `list_releases`                    | read    | The environment's [releases](PUBLISHING.md), newest first, with their items (at most 500 each; `truncated` when there are more than one request reads), status and errors                                                     |
| `create_release`                   | publish | Creates an open release                                                                                                                                                                                                       |
| `add_to_release`                   | publish | Adds up to 100 entries with one action (publish to, or unpublish from, a stage; `PUBLISHED` by default), in every locale or the ones given, if you may do that yourself. A release someone else scheduled goes back to open   |
| `schedule_release`                 | publish | Runs a release at a time (ISO 8601); scheduling again moves it                                                                                                                                                                |
| `run_release`                      | publish | Runs a release now; `list_releases` shows when it's done                                                                                                                                                                      |
| `list_assets`                      | read    | Lists or searches the [asset library](ASSETS.md) (`search`, `kind`, `folder`, `tags`, `first`), with each asset's URL (signed for private ones), size, texts and tags                                                         |
| `get_asset`                        | read    | Reads one asset                                                                                                                                                                                                               |
| `upload_asset_from_url`            | create  | Downloads a file from an http(s) URL into the library, optionally into a folder; a file that's already there returns the existing asset                                                                                       |
| `update_asset`                     | update  | Changes an asset's file name, alt text and title (per locale), tags or folder                                                                                                                                                 |
| `propose_schema_change`            | schema  | Stores schema ops as a draft changeset; nothing changes until someone applies it                                                                                                                                              |

Writes go through the same validation, permissions, audit log (as `token:<id>`) and webhooks as the Content APIs and the Studio. A release runs, and a scheduled one later runs, with the token's permissions. For an OAuth connection, that's as long as the connection lasts and you may still publish yourself: if you leave the project or lose the permission, the release fails. A failed call returns the API's error (`{ error: { code, message, details } }`) with `isError` set, so the agent can correct itself.

Schema proposals appear under **Schema → Proposed changes** for people who can change the schema, listing each change. Applying one takes a role without [content rules or limited fields](./PERMISSIONS.md#what-a-limited-role-cant-set-up). **Apply** asks first when the change deletes content; a proposal made against an older schema can only be discarded.
