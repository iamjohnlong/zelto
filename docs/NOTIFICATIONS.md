# Notifications and email

Zelto notifies people in the Studio's bell (live) and, when the deployment can send email, by email. Invitations to a project can be emailed too.

## What people are notified of

| Kind                        | Who gets it                                                                                      |
| --------------------------- | ------------------------------------------------------------------------------------------------ |
| Mentions                    | Members `@mentioned` in a comment or a task                                                      |
| Replies                     | Everyone in a comment thread when someone replies                                                |
| Workflow steps              | The people who act on an entry's new [workflow](./WORKFLOWS.md) step                             |
| Task assignments            | Each new assignee ([tasks](./COLLABORATION.md))                                                  |
| Tasks due soon, overdue     | The assignees (the creator when nobody is assigned)                                              |
| Completed tasks             | The task's creator                                                                               |
| Failed scheduled publishing | Whoever scheduled the publish or unpublish, or ran the [release](./PUBLISHING.md), when it fails |
| Changed schedules           | Whoever [scheduled](./PUBLISHING.md#scheduling) it, when someone else changes, moves or stops it |
| AI budget warnings          | Project owners, when AI usage reaches 80% of the monthly [budget](./USAGE.md)                    |

A notification goes only to someone who may read what it's about at that moment: an active member of the project with `content:read`, whose [content rules](./PERMISSIONS.md) let them read the entry and whose role doesn't hide the field a comment or task is on. Others aren't notified, and nobody is told. A workflow notification names the entry only to people who can read its title. AI budget warnings aren't about content, so they only take being a member.

The bell counts what it shows: the unread ones among your latest 30 notifications, without those you can no longer read. **Mark all read** marks every notification you have, shown or not.

## Preferences

**Account → Notifications** sets, for each kind, where it goes:

- **In app**: the bell only.
- **Email**: the bell, and an email.
- **Off**: nowhere.

By default every kind is emailed except completed tasks. Turning on the **daily digest** collects the emails into one a day, sent at 08:00 UTC; the bell is unchanged. One digest holds at most 200 notifications; more come in further emails.

Emails go to the verified email address of one of your sign-in methods (OAuth, magic link, SSO). To use another address, add it on the Account page: Zelto emails it a confirmation link, and nothing else goes there until the link's button is pressed (the link works for 3 days). A person can ask for 5 confirmation emails an hour, whatever the addresses.

## Batching

Nobody gets more than one email per kind and entry (or task, or project for project-wide kinds) every 10 minutes. The first notification is emailed at once; the ones that follow within 10 minutes wait and go out together, as one email ("… and 2 more"), when the window ends.

Whether the recipient may still read each item is checked again when an email or digest goes out. Items about a comment or task deleted in the meantime are left out too, and an email with nothing left to say isn't sent.

## Unsubscribing

Every notification email has, in its footer and in the `List-Unsubscribe` header (with one-click unsubscribe, RFC 8058), signed links that:

- turn that kind's emails off (it stays in the bell);
- turn all notification emails off, the digest included.

The links are signed with a secret of the install (`ZELTO_EMAIL_SECRET`, or one generated and kept in the database) and don't expire. Opening one shows what it does with a button; only the button (a POST) changes anything, so mail scanners that open links don't unsubscribe anyone. People can turn emails back on in their notification settings.

## Invitations

In **Settings → Members → Invite people**, entering an email address offers **Send invitation email** (on by default when email is set up). The invitee gets an email with the project, the role, who invited them and the link; the inviter still sees the link once, to copy. Pending invitations that were emailed show an **Emailed** badge. Without email set up the form says so and the invitation is a link to share, as before. The management API and SCIM/SSO provisioning are unchanged.

Opening the link signed out leads to the sign-in page, which offers **Create account** even when sign-ups are invite-only: the new account is created from the invitation (one account per link, while it is unexpired and not revoked, and its sender may still invite people with that role), then joins the project when the invite page accepts it. See [AUTH.md](./AUTH.md#sign-up-policy).

## Setting up email

Email is off until the deployment has a transport and a From address. Set these deployment variables (`npx convex env set NAME value`, or in `.env` for [Docker Compose](./SELF-HOSTING.md)):

| Variable                                    | Meaning                                                                                                                                                                                                    |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `EMAIL_FROM`                                | The From address, e.g. `Zelto <notifications@example.com>`. `AUTH_EMAIL_FROM` is used when it's unset.                                                                                                     |
| `RESEND_API_KEY`                            | Sends through [Resend](https://resend.com) (the Convex Resend component: queued, batched and retried). `AUTH_RESEND_KEY`, the magic-link key, is used when it's unset. Verify the From domain with Resend. |
| `EMAIL_WEBHOOK_URL`, `EMAIL_WEBHOOK_SECRET` | Instead of Resend: each email is POSTed to this URL, for a relay of your own (SMTP, SES, Postmark…).                                                                                                       |
| `SITE_URL`                                  | The Studio's URL, which links in emails lead to.                                                                                                                                                           |
| `ZELTO_EMAIL_SECRET`                        | Optional: 32+ characters to sign unsubscribe and confirmation links. Generated when unset.                                                                                                                 |
| `RESEND_TEST_MODE`                          | `true` sends only to Resend's test addresses (`delivered@resend.dev`), for trying it out.                                                                                                                  |

Resend wins when both transports are configured.

### The webhook transport

Zelto has no SMTP client: Convex functions can't open SMTP connections. Self-hosters who'd rather not use Resend run a small relay and point `EMAIL_WEBHOOK_URL` at it. Each email is one request:

```http
POST <EMAIL_WEBHOOK_URL>
Content-Type: application/json
Zelto-Signature: t=1765360800,v1=<hex HMAC-SHA256>

{
  "type": "email.send",
  "from": "Zelto <notifications@example.com>",
  "to": "editor@example.com",
  "subject": "owner mentioned you",
  "html": "<!doctype html>…",
  "text": "owner mentioned you…",
  "headers": [
    {
      "name": "List-Unsubscribe",
      "value": "<https://…/email/unsubscribe?token=…>"
    }
  ]
}
```

With `EMAIL_WEBHOOK_SECRET` set, the request is signed like Zelto's [webhooks](./WEBHOOKS.md); check it with `verifyWebhook` from `@zelto/core`. Answer with any 2xx. Other answers and network errors are retried 4 times, after 30 s, 1, 2 and 4 minutes. A relay to SMTP with Nodemailer:

```ts
import { verifyWebhook } from "@zelto/core";
import { createServer } from "node:http";
import nodemailer from "nodemailer";

const smtp = nodemailer.createTransport(process.env.SMTP_URL);
createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  const genuine = await verifyWebhook({
    secret: process.env.EMAIL_WEBHOOK_SECRET ?? "",
    body,
    headers: request.headers,
  });
  if (!genuine) return void response.writeHead(401).end();
  const email = JSON.parse(body);
  await smtp.sendMail({
    from: email.from,
    to: email.to,
    subject: email.subject,
    html: email.html,
    text: email.text,
    headers: Object.fromEntries(
      (email.headers ?? []).map((h) => [h.name, h.value]),
    ),
  });
  response.writeHead(204).end();
}).listen(8787);
```

## What the emails look like

Plain HTML with a text part, in the install's [theme](./THEMING.md) (product name or logo, and accent colour); invitations and project emails use the project's theme. They follow the reader's mail client into dark mode where it supports `prefers-color-scheme`. All wording is English for now; the templates (`convex/lib/emailTemplates.ts`) keep every string in one table per language, ready for more.

## Functions

- `notificationEmails.settings`, `notificationEmails.updatePreferences`, `notificationEmails.setAddress`: the Account page.
- `notificationEmails.status`: whether email is set up (the invite form reads it).
- `invitations.create` takes `sendEmail: true` to email the invitation and returns `emailed`.
- HTTP: `GET`/`POST /email/unsubscribe?token=…` and `/email/confirm?token=…` on the deployment's site URL.
