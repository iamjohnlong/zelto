# Authentication

Zelto signs people in to the Studio with [Convex Auth](https://docs.convex.dev/auth/convex-auth) 2.x (`@convex-dev/auth` 2.1.0). In 2.x every sign-in method is a Convex component; Zelto mounts all of them in `packages/backend/convex/convex.config.ts` and wires them in `convex/auth.ts`.

| Method                  | Needs                                                                                | Shown on the sign-in page                 |
| ----------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------- |
| Username + password     | nothing                                                                              | always                                    |
| Passkeys (WebAuthn)     | nothing (uses `SITE_URL`)                                                            | always, in browsers that support passkeys |
| GitHub                  | `AUTH_GITHUB_ID`, `AUTH_GITHUB_SECRET`                                               | when both are set                         |
| Google                  | `AUTH_GOOGLE_ID`, `AUTH_GOOGLE_SECRET`                                               | when both are set                         |
| Discord                 | `AUTH_DISCORD_ID`, `AUTH_DISCORD_SECRET`                                             | when both are set                         |
| Apple                   | `AUTH_APPLE_ID`, `AUTH_APPLE_TEAM_ID`, `AUTH_APPLE_KEY_ID`, `AUTH_APPLE_PRIVATE_KEY` | when all four are set                     |
| Email link (magic link) | `AUTH_RESEND_KEY`, `AUTH_EMAIL_FROM`                                                 | when both are set                         |
| Enterprise SSO (OIDC)   | a connection on the Organization page; `ZELTO_ENCRYPTION_KEY` for its secret         | "Sign in with SSO", when it is enabled    |

Enterprise SSO (OIDC, SAML through a bridge) and SCIM provisioning are set up per install on the Organization page; see [SSO.md](./SSO.md).

The public query `auth.methods` reports which methods are configured; the sign-in page and the Account page read it, so a method without its variables never shows a button.

## Deployment variables

Set them on the Convex deployment (not in the Studio's environment):

```sh
cd packages/backend
pnpm exec convex env set SITE_URL https://cms.example.com
pnpm exec convex env set AUTH_GITHUB_ID <client id>
pnpm exec convex env set AUTH_GITHUB_SECRET <client secret>
```

| Variable                                                                             | Meaning                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SITE_URL`                                                                           | The Studio's origin, e.g. `https://cms.example.com`. Default `http://localhost:3000`. OAuth sign-ins may only return to this origin, email links land on `<SITE_URL>/sign-in`, and passkeys are bound to its host name. |
| `AUTH_GITHUB_ID`, `AUTH_GITHUB_SECRET`                                               | A GitHub OAuth app's client id and secret.                                                                                                                                                                              |
| `AUTH_GOOGLE_ID`, `AUTH_GOOGLE_SECRET`                                               | A Google OAuth client (type "Web application").                                                                                                                                                                         |
| `AUTH_DISCORD_ID`, `AUTH_DISCORD_SECRET`                                             | A Discord application's OAuth2 client id and secret.                                                                                                                                                                    |
| `AUTH_APPLE_ID`, `AUTH_APPLE_TEAM_ID`, `AUTH_APPLE_KEY_ID`, `AUTH_APPLE_PRIVATE_KEY` | Sign in with Apple: the Services ID, your team id, the key id, and the key's `.p8` contents (PEM, with its line breaks).                                                                                                |
| `AUTH_RESEND_KEY`, `AUTH_EMAIL_FROM`                                                 | A [Resend](https://resend.com) API key and the From address, e.g. `Zelto <auth@example.com>`, on a domain verified with Resend.                                                                                         |
| `ZELTO_SETUP_TOKEN`                                                                  | The code the install's first account must present ([Setup code](#setup-code)). No effect once an account exists.                                                                                                        |
| `ZELTO_ENCRYPTION_KEY`                                                               | At least 32 random characters. Seals the SSO client secret the Studio stores ([SSO.md](./SSO.md#secrets)); keep it, or re-enter the secret after changing it.                                                           |

**Redeploy after changing an OAuth credential.** Each OAuth component declares its credentials as required component variables, and Convex can't bind a required component variable to an optional deployment variable. So that every provider stays optional, `convex.config.ts` reads the credentials when the deployment is pushed and binds their values (an unset one becomes empty). Changing a credential therefore takes effect on the next push: `pnpm exec convex deploy`, or any change while `convex dev` runs. The other variables (`SITE_URL`, the Resend ones, and what `auth.methods` reports) are read at run time.

## Callback URLs

OAuth providers send people back to the deployment's **HTTP actions URL** (the "site" URL, port 3211 for a local deployment, `https://<name>.convex.site` on Convex Cloud), not to the Studio. Each provider's component is mounted under its own prefix:

| Provider | Callback URL to register                   |
| -------- | ------------------------------------------ |
| GitHub   | `<CONVEX_SITE_URL>/oauth/github/callback`  |
| Google   | `<CONVEX_SITE_URL>/oauth/google/callback`  |
| Discord  | `<CONVEX_SITE_URL>/oauth/discord/callback` |
| Apple    | `<CONVEX_SITE_URL>/oauth/apple/callback`   |

For local development that is e.g. `http://127.0.0.1:3211/oauth/github/callback`. The component exchanges the code, then redirects to the Studio page that started the sign-in with a one-time `convexAuthCode`; the Studio redeems it (with the PKCE state it kept in the tab) for a session.

### GitHub

1. GitHub → Settings → Developer settings → OAuth Apps → New OAuth App.
2. Homepage URL: your `SITE_URL`. Authorization callback URL: `<CONVEX_SITE_URL>/oauth/github/callback`.
3. Set `AUTH_GITHUB_ID` and `AUTH_GITHUB_SECRET` (generate a client secret), then redeploy.

Zelto asks for `read:user user:email`, and uses the primary verified email for account linking.

### Google

1. Google Cloud console → APIs & Services → Credentials → Create credentials → OAuth client ID → Web application.
2. Authorized redirect URI: `<CONVEX_SITE_URL>/oauth/google/callback`.
3. Set `AUTH_GOOGLE_ID` and `AUTH_GOOGLE_SECRET`, then redeploy.

Scopes: `openid email profile`. The id_token is validated against Google's issuer.

### Discord

1. Discord Developer Portal → Applications → New Application → OAuth2.
2. Add the redirect `<CONVEX_SITE_URL>/oauth/discord/callback`.
3. Set `AUTH_DISCORD_ID` and `AUTH_DISCORD_SECRET`, then redeploy.

### Apple

1. Apple Developer → Certificates, Identifiers & Profiles: create a Services ID with "Sign in with Apple", and a key with "Sign in with Apple" enabled.
2. Return URL: `<CONVEX_SITE_URL>/oauth/apple/callback`. Apple only accepts HTTPS return URLs on a real domain, so Apple can't be tested against a local `http://127.0.0.1` deployment.
3. Set `AUTH_APPLE_ID` (the Services ID), `AUTH_APPLE_TEAM_ID`, `AUTH_APPLE_KEY_ID` and `AUTH_APPLE_PRIVATE_KEY`, then redeploy.

Apple sends the person's name only on the first sign-in; their email may be a private relay address.

### Email link (magic link)

1. Create a Resend API key and verify the sending domain.
2. Set `AUTH_RESEND_KEY` and `AUTH_EMAIL_FROM`.

The sign-in page then offers "Email me a sign-in link". A link is valid for 10 minutes, works once, and only in the browser that asked for it (it holds a secret the link needs). Opening the link lands on `<SITE_URL>/sign-in`, which finishes the sign-in and continues where the person was going (e.g. an invitation). Sending is rate limited per address and per client. A new address gets a new account; one form serves both sign-up and sign-in.

## Passkeys

Passkeys need no external service. The relying party is the host of `SITE_URL` (`localhost` in development) and the accepted origin is `SITE_URL` itself, so passkeys made on one host don't work on another.

- **Sign in:** "Sign in with a passkey" lets the browser offer any passkey for this site; the passkey identifies the account.
- **Create an account:** on "Create account", type a username and choose "Create account with a passkey". The account has no password.
- **Account page:** list, add and remove passkeys (up to 20). Adding or removing asks you to confirm: with your password when the account has one, otherwise with another of your passkeys. An account's last passkey can only be removed when it has a password.

Passkeys use the same usernames as passwords, so an account with a password can add passkeys and sign in with either.

## Accounts, linking and the first user

Every method creates or finds an app user (`users` table). Zelto's user callbacks (`convex/users.ts`) decide when a new identity belongs to an existing user. Convex Auth 2.x doesn't link accounts by itself; each method creates a new user unless the app's `createUser` callback returns an existing one, which is what Zelto does in two cases:

1. **Connect while signed in.** On the Account page, "Connect GitHub" (or another provider) or an email link sent from there links the new identity to the signed-in user. If that provider account or email address already belongs to another user, you are signed in as that user instead; nothing is merged.
2. **Same verified email.** When an OAuth provider attests a _verified_ email (GitHub's verified primary email, Google/Apple/Discord `email_verified`) that matches the verified email of a user who already signed in with another provider or an email link, the identity is linked to that user. Unverified emails never link. Username + password and passkey sign-ups never link.

Every sign-in is recorded in `authIdentities` (method, provider account, verified email, last use); the Account page lists them. Accounts that come from OAuth or an email link get a username derived from the profile (GitHub login, Discord username, name, or the email's local part, with `-2`, `-3`… on collisions), so they appear by name in member lists and can add passkeys once they have a password or passkey to confirm with.

Membership doesn't depend on the method: after any sign-in the Studio calls `instance.ensureMember`, which makes the first user of the install its **owner** and everyone after a member. Enterprise SSO creates the membership itself, with the connection's default role (the first user is still the owner), and links a first SSO sign-in by verified email the same way, including to people SCIM provisioned ([SSO.md](./SSO.md)).

When a connection requires SSO for a domain, people with a username or known email in it can sign in no other way, email links included, and the ones it newly covers are signed out ([Requiring SSO](./SSO.md#requiring-sso)). An instance owner can give an account another username on the Organization page, when its username belongs to someone SCIM provisions ([SSO.md](./SSO.md#scim-provisioning)).

**Deactivated users** (by SCIM or on the Organization page) can't sign in with any method: `users.onSignIn` refuses them, and their sessions are revoked when they are deactivated.

## Sign-up policy

Who may create an account is an instance setting: **Organization → Sign-ups**, for instance owners and admins (audited as `signups.update` in the Organization activity). It is **Invite-only** by default; **Open** lets anyone who reaches the Studio create one. Whatever the setting, a new account may be created when:

1. the install has no user and no member yet: the first account, which becomes the owner (with the [setup code](#setup-code) when the deployment has one);
2. it is created while accepting a valid project invitation (unexpired, not revoked, and no account was created from it yet: a link creates one account). The person who sent it must still be able to: once they can't manage the project's members or give the invitation's role any more, the link stops working, for signing up and for joining, and leaving the project or being deactivated deletes the invitations they sent;
3. sign-ups are open;
4. it comes from enterprise SSO or SCIM, which the identity provider controls ([SSO.md](./SSO.md)).

The server enforces it in `users.createUser`, the callback every Convex Auth method (password, passkey, email link, GitHub, Google, Discord, Apple, SSO) calls to create a user, so no method gets around it. A refused sign-up fails with `SIGNUPS_CLOSED`. Signing in to an existing account, and connecting a provider to it, are never affected.

The invitation reaches the server with the sign-up: the sign-up mutations (`auth.signUpWithUsernamePassword`, `auth.finishSignUpWithUsernamePasskey`) and the ones that finish an OAuth or email-link sign-in (`auth.completeSignInWith…`, `auth.signInWithEmailMagicLink`) take an optional `invite` (the link's secret), and run the method's own mutation (`auth.raw…`, internal functions that clients can't call) with that invitation granted, in one transaction. The two sign-up mutations and the start of a passkey sign-up (`auth.startSignInWithUsernamePasskey`, which takes `invite` too) check the policy before the username is looked up, so a refusal reads the same whether or not the username exists. The sign-in page passes the invitation when it was opened from an invitation link (for OAuth it is kept with the flow; for email links with the link's destination).

The sign-in page reads `instance.signupPolicy` (the policy, whether the next account is the first, and whether it needs the setup code). When sign-ups are invite-only and the page wasn't opened from an invitation, it hides **Create account** and says accounts are created from an invitation; OAuth and email-link buttons stay, for people who already have an account.

### Setup code

The first account owns the install, so a deployment that others can reach should say who may create it. Set `ZELTO_SETUP_TOKEN` on the deployment to a long random value. While it's set and no account exists, the sign-up form shows a **Setup code** field, and creating the account with a password or a passkey needs that value; without it the sign-up fails with `SETUP_CODE_REQUIRED`. A `ZELTO_SETUP_TOKEN` shorter than 16 characters creates no account at all: the sign-up fails with `SETUP_CODE_TOO_SHORT` until the deployment has a longer one (`openssl rand -hex 16` makes 32). The other methods can't create the first account then, and the page says so.

`./docker/setup.sh` and `pnpm deploy:cloud` make up a code for a new install and print it ([Self-hosting](./SELF-HOSTING.md#quick-start), [Convex Cloud](./DEPLOY.md)). Without the variable, as in local development, the first account needs no code. Once an account exists the variable has no effect.

## Usernames stay private

Someone who isn't signed in can't find out whether a username exists:

- **Password sign-in** gives one answer ("Incorrect username or password") for an unknown username, an account without a password and a wrong password. It does the same work and applies the same limit in each case.
- **Passkey sign-in** takes no username: the passkey says which account it is.
- **Creating an account** has to say when a username is taken. Only someone who may create one gets that far: anyone when sign-ups are open, and otherwise the holder of a valid invitation link or, before the first account, of the setup code.

## Too many wrong passwords

Password sign-in allows 5 attempts for a username at once, then one a minute, whoever makes them and whether or not the username exists. So when someone keeps guessing a person's password, password sign-in pauses for that account, for its owner as well, until the guessing stops for a minute or more. The person can still sign in with a passkey, an email link, a connected OAuth account or SSO, and stays signed in where they are. Add a passkey on the Account page to have a second way in. An instance owner can also [reset the password](#password-reset).

## Password reset

An instance owner can let someone set a new password: **Organization → Members → ⋯ → Reset password** makes a link and shows it once. Zelto doesn't send it, so the owner hands it over. The link:

- works once, for an hour, and a new one replaces it;
- lets whoever opens it choose a new password, and signs nobody in. The person then signs in with their username;
- ends the person's sessions everywhere once the password is set, and starts their sign-in attempts over (after many wrong passwords it can still take a minute until the next attempt is taken);
- gives the same answer when it's used, replaced, expired or made up, so it says nothing about who has an account.

It's for accounts with a username that aren't deactivated. People who have to use [single sign-on](./SSO.md#requiring-sso) get no link, and a password never lets them past it. Making a link and using one are both in the Organization activity (`user.passwordResetLink`, `user.passwordReset`).

An instance owner's password, your own included, is reset only on the deployment. This also helps a sole owner who is locked out:

```sh
cd packages/backend
npx convex run users:passwordResetLink '{"username":"ada"}'
```

It prints the link once. Add `--prod` for a production deployment; with Docker Compose, run `docker compose run --rm deploy run users:passwordResetLink '{"username":"ada"}'`. The link starts with `SITE_URL`.

## Account page

The Account page (account menu → Account, `/account`) shows the username and workspace role, the linked sign-in methods with their last use, buttons to connect the configured providers that aren't linked yet, the passkeys, a change-password form (for accounts with a password), and Sign out.

**Signing out** clears what the browser keeps for you: preview, app and playground tokens, playground drafts and history, recent entries and unfinished uploads. The page then loads anew. The same happens when your session ends on its own (it expired, was revoked, or you signed out in another tab) and when someone else signs in to the same browser. The theme and the interface language stay.

## Methods not wired

| Method in `@convex-dev/auth` 2.1.0                    | Why not                                                                                                                                                                                                                                                                      |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Email + password (`methods/email-password`)           | Zelto's password method is username-based, and the email path is passwordless (email link). Mounting both would give an account two independent password stores and two recovery stories.                                                                                    |
| Anonymous, TOTP, generic OAuth/OIDC (`methods/oauth`) | Not exported as public, stable methods in 2.1.0 (the generic OAuth setup is marked internal until its API is stable), so there's no supported way to wire them yet. Enterprise OIDC is Zelto's own relying party on Convex Auth's session core instead ([SSO.md](./SSO.md)). |

## Self-hosting notes

- Everything above works on the open-source Convex backend. Point `SITE_URL` at the Studio's public origin and register callbacks on the backend's public HTTP actions origin (`CONVEX_SITE_ORIGIN`). See [SELF-HOSTING.md](./SELF-HOSTING.md).
- Access tokens are signed by the deployment itself (`convexAuthProvider()` in `convex/auth.config.ts`); there are no JWT keys to configure.
- Set the OAuth variables before the first `convex deploy`, or deploy again after setting them.
