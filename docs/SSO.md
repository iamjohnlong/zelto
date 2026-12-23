# Enterprise SSO and SCIM

Zelto signs people in with your identity provider over **OpenID Connect**, supports **SAML** through a SAML-to-OIDC bridge, and lets the identity provider create, update and deactivate people with **SCIM 2.0**. Everything is configured per install by its owners, on the **Organization** page (account menu → Organization), and is free like every other feature.

| What                  | Where                                                                         |
| --------------------- | ----------------------------------------------------------------------------- |
| OIDC connection       | Organization → Single sign-on                                                 |
| OIDC redirect URI     | `<CONVEX_SITE_URL>/sso/oidc/callback` (shown on the page, with a copy button) |
| SCIM base URL         | `<CONVEX_SITE_URL>/scim/v2` (shown on the page)                               |
| SCIM tokens           | Organization → User provisioning (SCIM)                                       |
| Members, deactivation | Organization → Members                                                        |

Instance **owners** change and test the SSO connection, manage the SCIM tokens, link accounts to SCIM or unlink them, and free usernames; instance **admins** can see the settings. Both can deactivate and reactivate members (only owners can deactivate another owner).

## How single sign-on works

1. On the sign-in page, "Sign in with SSO" asks for the work email. Zelto routes by its domain to the connection that lists it; when none does, the page says so.
2. The browser goes to the identity provider (authorization code flow with PKCE, a `state` the tab keeps, and a `nonce`; `login_hint` is the email).
3. The provider sends the browser to Zelto's redirect URI. Zelto redeems the code with the client secret and the PKCE verifier, then validates the id_token: its signature against the issuer's JWKS (RS/PS/ES/EdDSA algorithms only), `iss`, `aud` (and `azp`), `exp`/`iat`, and the `nonce`. The email must be verified (`email_verified: true`) and in one of the connection's domains.
4. The browser returns to the Studio with a one-time code that only the tab that started the sign-in can redeem (it must present the same `state`). Convex Auth then creates the session.

**Who the person becomes.** Zelto remembers each identity provider account (issuer + `sub`). On the first sign-in it links the account to an existing user with the same verified email (from another provider, an email link, or a SCIM-provisioned user), following the [linking rules](./AUTH.md#accounts-linking-and-the-first-user); otherwise it creates the user **just in time**. New users join the install with the connection's default role (member or admin); the very first user of an empty install still becomes its owner. Project access comes from invitations or from SCIM groups.

**Limits.** Anyone can start a sign-in, so Zelto bounds how many can be pending. The limit covers the whole install (600 starts a minute), not one email or address: nobody can use up a colleague's attempts. Past it, a new sign-in still starts and replaces the oldest pending one. The trade-off is that during a sustained flood, someone who stays at the identity provider for long may have to start again.

**Why Zelto implements OIDC itself.** Convex Auth 2.1.0 has no public generic OIDC method: its `methods/oauth` module is internal ("not public until the API for custom OAuth providers is stable"), and its provider catalog is fixed at deploy time, while Zelto's connection is configured in the Studio. So Zelto is the OIDC relying party (`convex/lib/oidc.ts`, with [`jose`](https://github.com/panva/jose) for JWT validation, and the callback route in `convex/lib/ssoHttp.ts`), and hands the verified identity to Convex Auth's session core through the same method binding every built-in sign-in method uses (`convex/lib/sso.ts`). Sessions, refresh, sign-out and revocation are Convex Auth's; Zelto never signs a token.

### Set up a connection

1. Create an OIDC application (web, confidential client, authorization code) at your identity provider, with the redirect URI from the Organization page and the scopes `openid email profile`.
2. Set `ZELTO_ENCRYPTION_KEY` on the deployment (see [Secrets](#secrets)) if you haven't yet.
3. Organization → Single sign-on → **Set up SSO**: the issuer URL, the client ID and secret, and the email domains people sign in with. **Test connection** reads the issuer's discovery document and key set. Saving a new issuer or client secret reads the discovery document again and stores the endpoints; enter the secret again to refresh them. Other changes don't contact the provider.
4. Sign in from a private window with an address in one of the domains.

| Setting                             | Meaning                                                                                                                                                                                                         |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Issuer URL                          | The provider's issuer; Zelto reads `<issuer>/.well-known/openid-configuration` and requires it to name the same issuer. Must be `https://` (plain `http://` only on `localhost`/`127.0.0.1`).                   |
| Client ID, client secret            | From the provider's application. The secret is encrypted before it is stored and is never sent back to the Studio; leave the field empty to keep it. Without a secret, Zelto acts as a public client with PKCE. |
| Email domains                       | Who uses this connection. Addresses outside them are refused (`DOMAIN_NOT_ALLOWED`).                                                                                                                            |
| New people join as                  | The instance role of people created on their first SSO sign-in: member (no project access until granted) or admin (every project).                                                                              |
| Enabled                             | Shows "Sign in with SSO" on the sign-in page.                                                                                                                                                                   |
| Require SSO for these domains       | Refuses every other sign-in method for these people (below).                                                                                                                                                    |
| Trust emails without email_verified | Accepts the `email` claim when the provider sends no `email_verified` claim at all (Microsoft Entra ID, SAML bridges). A provider that sends `email_verified: false` is still refused.                          |

Zelto doesn't follow redirects when it calls the identity provider, so enter the issuer's final address.

**Changing the issuer.** An identity provider account means nothing at another issuer, so saving another issuer URL forgets the links between users and their provider accounts, and any sign-in under way. The users stay: each is linked again by verified email (or the email SCIM sent) when they next sign in. If the new issuer is on another origin (scheme, host or port), enter its client secret too: Zelto doesn't send the stored one to another address. The audit entry records the previous issuer and how many links went.

Removing the connection (⋯ → Remove connection) turns SSO off and forgets the same links; the users stay.

### Requiring SSO

With **Require SSO for these domains** on, a person whose username or any known email (a verified email from another provider or an email link, or the `userName` and emails SCIM provisioned) is in one of the domains can't sign in with a password, a passkey, an email link or another OAuth provider; they get "example.com accounts sign in with single sign-on". **Instance owners are exempt**, so a broken identity provider can't lock everyone out of the install: an owner can turn the requirement or the connection off while the provider is down.

The rule also ends open sessions. When you turn it on, enable a connection that has it, or add a domain, everyone it newly covers is signed out, whichever way they had signed in. When SCIM gives someone a `userName` or email in one of the domains and the rule didn't cover them before, that person is signed out. Instance owners stay signed in.

Usernames are not verified emails, which matters in two ways:

- Zelto can only recognise someone as belonging to a domain from what it knows: a username that _is_ an address in the domain (`jane@example.com`), a verified email, or SCIM's email. A password account named `jane` with no email isn't covered. Provision people with SCIM (whose `userName` is usually the work email) to cover everyone.
- Someone can still create a new password account whose username looks like an enforced address; it is signed out right after sign-up, can't sign in again, and is never linked to the real person's SSO identity (only verified emails link).

### Identity providers

**Okta.** Applications → Create App Integration → OIDC, Web Application. Sign-in redirect URI: the one from the Organization page. Issuer: `https://<your-org>.okta.com` (the org authorization server) or `https://<your-org>.okta.com/oauth2/default` (a custom one); use the same value Okta shows as the issuer. Assign the people or groups who may sign in. Okta sends `email_verified`.

**Microsoft Entra ID.** App registrations → New registration, platform Web, redirect URI from the Organization page; create a client secret under Certificates & secrets. Issuer: `https://login.microsoftonline.com/<tenant-id>/v2.0` (single tenant). Add the optional `email` claim to the ID token (Token configuration). Entra sends no `email_verified` claim, so turn on **Trust emails without email_verified**: only do so for a single-tenant app whose users' addresses your organization owns.

**Google Workspace.** Google Cloud console → APIs & Services → Credentials → OAuth client ID → Web application, redirect URI from the Organization page; consent screen type Internal. Issuer: `https://accounts.google.com`. Domains: your Workspace domains. (The separate "Google" sign-in method in [AUTH.md](./AUTH.md) accepts any Google account; this connection limits sign-in to your domains and can require it.)

## SAML through a bridge

Zelto doesn't speak SAML itself. Put a SAML-to-OIDC bridge in front of the OIDC connection: [Ory Polis](https://www.ory.com/docs/polis) (formerly BoxyHQ SAML Jackson) talks SAML to your identity provider and OIDC to Zelto. The compose file has it as the `saml-bridge` profile, with its own Postgres.

1. In `.env`, set the bridge's variables (they are listed in `docker/env.example`):

   ```sh
   # its public URL = the OIDC issuer
   SAML_BRIDGE_URL=https://sso.example.com
   # Admin Portal sign-in
   SAML_BRIDGE_ADMIN=admin@example.com:<password>
   SAML_BRIDGE_API_KEY=$(openssl rand -hex 24)
   SAML_BRIDGE_NEXTAUTH_SECRET=$(openssl rand -base64 32)
   SAML_BRIDGE_DB_PASSWORD=$(openssl rand -hex 16)
   SAML_BRIDGE_DB_ENCRYPTION_KEY=$(openssl rand -base64 32)
   # The key that signs the id_tokens Zelto validates:
   openssl genrsa -out bridge.pem 3072
   openssl pkcs8 -topk8 -nocrypt -in bridge.pem -out bridge-pkcs8.pem
   openssl rsa -in bridge-pkcs8.pem -pubout -out bridge-public.pem
   SAML_BRIDGE_OIDC_PRIVATE_KEY=<base64 of bridge-pkcs8.pem, on one line>
   SAML_BRIDGE_OIDC_PUBLIC_KEY=<base64 of bridge-public.pem, on one line>
   ```

2. Start it: `docker compose --profile saml-bridge up -d`. Behind the `proxy` profile, add a site for `SAML_BRIDGE_URL` to the Caddyfile that proxies to `saml-bridge:5225`. The issuer must be reachable both by browsers and by the Convex backend, so use a real hostname with HTTPS in production (`http://localhost:5225` only works when the backend runs on the same host, not in a container).
3. In the bridge's Admin Portal (`<SAML_BRIDGE_URL>`), add a SAML SSO connection: paste your identity provider's metadata, set the allowed redirect URL to Zelto's redirect URI and the default redirect URL to the same. In the identity provider, the SAML app's ACS URL is `<SAML_BRIDGE_URL>/api/oauth/saml` and its entity ID is `SAML_BRIDGE_AUDIENCE` (default `https://saml.zelto.local`); send the `email`, `firstName` and `lastName` attributes.
4. In Zelto, set up the SSO connection with issuer `<SAML_BRIDGE_URL>`, and the client ID and secret the Admin Portal shows for the connection. Turn on **Trust emails without email_verified**: the bridge passes on the email your SAML identity provider asserts, without an `email_verified` claim.

## SCIM provisioning

Zelto implements the core of SCIM 2.0 ([RFC 7643](https://www.rfc-editor.org/rfc/rfc7643), [RFC 7644](https://www.rfc-editor.org/rfc/rfc7644)) at `<CONVEX_SITE_URL>/scim/v2`.

1. Organization → User provisioning → **Create SCIM token**. Copy it: it is shown once and stored only as a hash. Name it after the identity provider so you can revoke it alone.
2. In the identity provider's provisioning settings: base URL `<CONVEX_SITE_URL>/scim/v2`, authentication "HTTP header" / bearer token, the token; unique identifier `userName`.
3. Assign people and push groups.

| Endpoint                                                     | Supports                                                                                                                                                                                                                                        |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /ServiceProviderConfig`, `/ResourceTypes`, `/Schemas`   | Discovery                                                                                                                                                                                                                                       |
| `GET /Users`                                                 | The accounts SCIM manages (below). `filter` with one equality: `userName eq "…"` (case-insensitive), `externalId eq "…"`, `emails.value eq "…"`, `id eq "…"`; `startIndex`, `count` (≤ 200)                                                     |
| `POST /Users`                                                | Create (`userName` required and unique: 409 `uniqueness` otherwise)                                                                                                                                                                             |
| `GET`, `PUT`, `PATCH`, `DELETE /Users/{id}`                  | PATCH ops `add`/`replace`/`remove` on `active`, `userName`, `displayName`, `externalId`, `name.*`, `emails`, `emails[type eq "work"].value`; also Okta's path-less form and Entra's `"Replace"`/`"False"` values. Other attributes are ignored. |
| `GET /Groups`                                                | `filter` `displayName eq "…"` or `externalId eq "…"`; `excludedAttributes=members`                                                                                                                                                              |
| `POST /Groups`, `GET`, `PUT`, `PATCH`, `DELETE /Groups/{id}` | Members add/remove/replace (including `members[value eq "…"]`), rename                                                                                                                                                                          |

Not supported: bulk operations, sorting, ETags, password changes, and filters other than a single `eq`. Every request runs in one transaction, so a request that fails changes nothing.

**Users.** A SCIM user is a Zelto user: `userName` becomes the username, and the person signs in with SSO (a provisioned user has no password). New users join the install with the SSO connection's default role (member without one); the email SCIM sends links their first SSO sign-in to them. A `POST` with the `userName` of a deleted user brings that user back.

**People who joined before provisioning.** SCIM sees, changes and adds to groups only the accounts it manages:

- accounts it created;
- accounts whose **verified email** is the `userName` or an email the identity provider sends (upper and lower case don't matter). A filter finds them, so the provider takes them over instead of creating duplicates. Someone with several verified emails is named by the one the provider asked for, else by one in the SSO connection's domains. They keep their username until the provider sends a `userName` that isn't one of their verified emails;
- accounts an instance owner linked by hand.

People choose their own usernames, so a username never matches by itself, even when it looks like a work email. Such an account doesn't exist for SCIM (404), and a `POST` with its username as `userName` gets a 409 that says so. An instance owner then settles it under Organization → Members → ⋯:

- **Link to SCIM**, when the account really belongs to that person. Check with them first: whoever signs in to the account gets the roles the identity provider grants. Enter the `userName` the provider has for them; Zelto suggests a verified email, or the username. The next sync finds the account by it and takes it over. A name another account has is refused.
- **Free username**, when it doesn't. The account gets another username (`cfo@example.com` becomes `cfo-2`) and signs in with that from then on, and provisioning can create the person's own account. Tell the account's owner the new name, or deactivate the account if you don't know whose it is.

**An account linked to the wrong person.** Members marks a SCIM account **Check owner** when its person hasn't verified the `userName` or any email SCIM has for it. Accounts SCIM created that nobody has signed in to aren't marked. If the account isn't that person's, an instance owner chooses **Unlink from SCIM**: the account is signed out everywhere and loses its SCIM groups, the project roles they granted, its SSO link and the emails SSO sign-ins verified. After that it counts as an account SCIM doesn't manage: the provider can't reactivate it or find it, unless its person verified the address another way. The account stays; free its username so provisioning can create the right person's account.

**Members of groups.** Someone can be in a SCIM group without being an account SCIM manages. The provider can still end their access: `PATCH active=false` deactivates them and `DELETE` also takes them out of their groups. Any other request for them gets a 404.

**Deprovisioning.** `PATCH active=false` or `DELETE` deactivates the user: every session is revoked (open Studio tabs sign out at once), sign-in is refused, and every project membership is removed. The user record stays, so content, comments and the audit log keep naming them. After `DELETE`, the SCIM resource and the group memberships are gone (404) but the deactivated user remains. After `PATCH active=false`, `PATCH active=true` reactivates and restores the roles their groups grant. The last active instance owner can't be deactivated (409). Deactivating a user also revokes the SCIM tokens they created, so create SCIM tokens from an owner account that stays.

**Groups → project roles.** A group named `zelto:<project slug>:<role key>` grants its members that role in that project, e.g. `zelto:demo:editor`. Role keys are `owner`, `admin`, `developer`, `editor`, `contributor`, `viewer`, or a custom role's key. Someone in several groups for one project gets the role with the most permissions. Removing them from the group (or deleting it) removes the role it granted, and [what acted for them](./PERMISSIONS.md#when-someone-leaves-a-project) in the project; memberships added in the Studio are never removed by SCIM, though a group takes over the role of an existing membership. Groups with other names are kept but grant nothing. A convention instead of a mapping table keeps the configuration in the identity provider, where the groups are managed.

**Rate limits.** SCIM requests count against the per-token Content API limit (`ZELTO_RATE_LIMIT_TOKEN`, 600 per minute by default; see [CONTENT-API.md](./CONTENT-API.md)).

**Errors** are SCIM error responses (`urn:ietf:params:scim:api:messages:2.0:Error`) with the RFC's `scimType` where one applies.

## Audit

Instance-level events go to the instance audit log (`instanceAuditLog`): `sso.update`, `sso.remove`, `sso.signIn`, `user.provision`, `user.update`, `user.deactivate`, `user.reactivate`, `user.delete`, `user.scimLink`, `user.scimUnlink`, `user.freeUsername`, `user.passwordResetLink`, `user.passwordReset`, `scimToken.create`, `scimToken.revoke`, `group.create`, `group.update`, `group.delete`. Actors are the user, or `scim:<token id>` for SCIM requests. Project membership changes made by SCIM or deactivation are also recorded in each project's audit log (`member.join`, `member.role`, `member.remove` with `source: "scim"` or a `reason`).

## Secrets

`ZELTO_ENCRYPTION_KEY` (deployment variable, at least 32 random characters, e.g. `openssl rand -base64 36`) seals the secrets the Studio stores, today the SSO client secret, with AES-256-GCM. Set it before saving a client secret and keep it: if it changes, re-enter the secret. The Studio says when it is missing.

```sh
cd packages/backend
pnpm exec convex env set ZELTO_ENCRYPTION_KEY "$(openssl rand -base64 36)"
```

On a self-hosted install, put it in `.env`; the `deploy` service copies it to the deployment ([SELF-HOSTING.md](./SELF-HOSTING.md)).
