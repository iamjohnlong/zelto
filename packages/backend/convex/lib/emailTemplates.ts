import type { EmailBrand, EmailItem, NotificationKind } from "./emailSchema";

/**
 * Email templates (docs/NOTIFICATIONS.md): plain HTML plus a text part, in the install's or
 * project's branding (name, logo, accent; EXT-07), light or dark following the reader's mail
 * client. Every string comes from `MESSAGES`, per locale, so emails can follow a person's UI
 * language once the Studio has more than English.
 */

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

export type EmailLocale = "en";

interface Messages {
  kinds: Record<NotificationKind, { label: string; headline: (actor: string) => string }>;
  someone: string;
  open: (productName: string) => string;
  moreSubject: (headline: string, more: number) => string;
  batchIntro: (count: number) => string;
  digestSubject: (productName: string, count: number) => string;
  digestHeading: string;
  digestIntro: (count: number) => string;
  footer: (productName: string, label: string) => string;
  digestFooter: (productName: string) => string;
  manage: string;
  unsubscribe: string;
  unsubscribeAll: string;
  invitation: {
    subject: (inviter: string, project: string, productName: string) => string;
    heading: (project: string) => string;
    body: (inviter: string, project: string, role: string) => string;
    action: string;
    expiry: (date: string) => string;
    ignore: string;
  };
  confirm: {
    subject: (productName: string) => string;
    heading: string;
    body: (productName: string) => string;
    action: string;
    ignore: string;
  };
  /** The pages unsubscribe and confirmation links open (lib/emailHttp.ts). */
  pages: {
    unsubscribeTitle: string;
    unsubscribeAsk: (label: string | null) => string;
    unsubscribeOne: (label: string) => string;
    unsubscribeAll: string;
    unsubscribed: (label: string | null) => string;
    resubscribe: string;
    invalid: string;
    confirmedTitle: string;
    confirmed: (email: string) => string;
    back: (productName: string) => string;
  };
}

const MESSAGES: Record<EmailLocale, Messages> = {
  en: {
    kinds: {
      mention: { label: "Mentions", headline: (actor) => `${actor} mentioned you` },
      reply: { label: "Replies", headline: (actor) => `${actor} replied in a thread you're in` },
      workflow: {
        label: "Workflow steps",
        headline: (actor) => `${actor} moved an entry for you to act on`,
      },
      taskAssigned: {
        label: "Task assignments",
        headline: (actor) => `${actor} assigned you a task`,
      },
      taskDue: { label: "Tasks due soon", headline: () => "A task is due within a day" },
      taskOverdue: { label: "Overdue tasks", headline: () => "A task is overdue" },
      taskCompleted: {
        label: "Completed tasks",
        headline: (actor) => `${actor} completed your task`,
      },
      publishFailed: {
        label: "Failed scheduled publishing",
        headline: () => "A scheduled publish failed",
      },
      scheduleChanged: {
        label: "Changed schedules",
        headline: () => "Something you scheduled was changed",
      },
      aiBudget: { label: "AI budget warnings", headline: () => "AI usage is almost used up" },
    },
    someone: "Someone",
    open: (productName) => `Open in ${productName}`,
    moreSubject: (headline, more) => `${headline} (and ${more} more)`,
    batchIntro: (count) => `${count} updates in the last few minutes:`,
    digestSubject: (productName, count) =>
      `Your ${productName} digest: ${count} ${count === 1 ? "notification" : "notifications"}`,
    digestHeading: "Your daily digest",
    digestIntro: (count) =>
      `${count} ${count === 1 ? "notification" : "notifications"} since your last digest.`,
    footer: (productName, label) =>
      `You get this email because your ${productName} notification settings send ${label.toLowerCase()} by email.`,
    digestFooter: (productName) =>
      `You get this digest because your ${productName} notification settings collect emails into one a day.`,
    manage: "Notification settings",
    unsubscribe: "Unsubscribe",
    unsubscribeAll: "Unsubscribe from all",
    invitation: {
      subject: (inviter, project, productName) =>
        `${inviter} invited you to ${project} on ${productName}`,
      heading: (project) => `Join ${project}`,
      body: (inviter, project, role) =>
        `${inviter} invited you to the ${project} project as ${role}.`,
      action: "Accept the invitation",
      expiry: (date) => `The link works once and expires on ${date}.`,
      ignore: "If you weren't expecting this invitation, you can ignore this email.",
    },
    confirm: {
      subject: (productName) => `Confirm your email for ${productName} notifications`,
      heading: "Confirm your email address",
      body: (productName) => `Confirm this address to get your ${productName} notifications here.`,
      action: "Confirm address",
      ignore: "If you didn't ask for this, you can ignore this email; nothing will be sent.",
    },
    pages: {
      unsubscribeTitle: "Unsubscribe",
      unsubscribeAsk: (label) =>
        label
          ? `Stop emails about ${label.toLowerCase()}? You'll still see them in the app.`
          : "Stop all notification emails? You'll still see notifications in the app.",
      unsubscribeOne: (label) => `Unsubscribe from ${label.toLowerCase()}`,
      unsubscribeAll: "Unsubscribe from all notification emails",
      unsubscribed: (label) =>
        label
          ? `You won't get emails about ${label.toLowerCase()} anymore.`
          : "You won't get notification emails anymore.",
      resubscribe: "Changed your mind? Turn emails back on in your notification settings.",
      invalid: "This link isn't valid. It may have been changed or have expired.",
      confirmedTitle: "Address confirmed",
      confirmed: (email) => `Your notifications will be emailed to ${email}.`,
      back: (productName) => `Open ${productName}`,
    },
  },
};

/** The strings of a locale; English only for now. */
export const emailMessages = (locale: EmailLocale = "en") => MESSAGES[locale];

export const escapeHtml = (text: string) =>
  text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

interface Layout {
  brand: EmailBrand;
  /** The inbox preview line. */
  preheader: string;
  heading: string;
  /** Trusted HTML: built from escaped parts. */
  body: string;
  action?: { label: string; url: string };
  /** Trusted HTML. */
  footer: string;
}

/** The shared frame: header (logo or name), a card, an accent button and a footer. */
function layout(page: Layout): string {
  const { brand } = page;
  const name = escapeHtml(brand.productName);
  const header = brand.logoUrl
    ? `<img src="${escapeHtml(brand.logoUrl)}" alt="${name}" height="28" style="height:28px;width:auto;border:0;display:block">`
    : `<span class="ink" style="font-size:16px;font-weight:600;color:#18181b">${name}</span>`;
  const action = page.action
    ? `<p style="margin:24px 0 0"><a class="button" href="${escapeHtml(page.action.url)}" style="display:inline-block;padding:10px 18px;border-radius:8px;background:${brand.accent.light};color:#ffffff;font-weight:600;text-decoration:none">${escapeHtml(page.action.label)}</a></p>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${escapeHtml(page.heading)}</title>
<style>
  a { color: ${brand.accent.light}; }
  @media (prefers-color-scheme: dark) {
    .canvas { background: #0b0b0d !important; }
    .card { background: #141416 !important; border-color: #27272a !important; }
    .ink { color: #f4f4f5 !important; }
    .muted { color: #a1a1aa !important; }
    .excerpt { border-color: #3f3f46 !important; color: #d4d4d8 !important; }
    .rule { border-color: #27272a !important; }
    a { color: ${brand.accent.dark} !important; }
    a.button { background: ${brand.accent.dark} !important; color: #0b0b14 !important; }
  }
</style>
</head>
<body class="canvas" style="margin:0;padding:0;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif">
<div style="display:none;max-height:0;overflow:hidden">${escapeHtml(page.preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="canvas" style="background:#f4f4f5">
<tr><td align="center" style="padding:32px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px">
<tr><td style="padding:0 4px 16px">${header}</td></tr>
<tr><td class="card" style="background:#ffffff;border:1px solid #e4e4e7;border-radius:12px;padding:28px">
<h1 class="ink" style="margin:0 0 12px;font-size:20px;line-height:28px;font-weight:600;color:#18181b">${escapeHtml(page.heading)}</h1>
<div class="ink" style="font-size:14px;line-height:22px;color:#18181b">${page.body}</div>
${action}
</td></tr>
<tr><td class="muted" style="padding:16px 4px 0;font-size:12px;line-height:18px;color:#71717a">${page.footer}</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;
}

const paragraph = (html: string, muted = false) =>
  muted
    ? `<p class="muted" style="margin:12px 0 0;color:#71717a">${html}</p>`
    : `<p style="margin:12px 0 0">${html}</p>`;

/** One notification: who did what, where, and what they wrote. */
function itemHtml(item: EmailItem, messages: Messages, withLink: boolean): string {
  const headline = messages.kinds[item.kind].headline(item.actor ?? messages.someone);
  const context = [item.subject, item.projectName].filter(Boolean).join(" · ");
  const title = withLink
    ? `<a href="${escapeHtml(item.url)}" style="font-weight:600;text-decoration:none">${escapeHtml(headline)}</a>`
    : `<strong>${escapeHtml(headline)}</strong>`;
  const excerpt = item.excerpt
    ? `<div class="excerpt" style="margin:8px 0 0;padding:2px 0 2px 12px;border-left:3px solid #e4e4e7;color:#3f3f46">${escapeHtml(item.excerpt)}</div>`
    : "";
  return `<div style="margin:16px 0 0">${title}<div class="muted" style="font-size:13px;color:#71717a">${escapeHtml(context)}</div>${excerpt}</div>`;
}

const itemText = (item: EmailItem, messages: Messages) =>
  [
    `- ${messages.kinds[item.kind].headline(item.actor ?? messages.someone)}`,
    `  ${[item.subject, item.projectName].filter(Boolean).join(" · ")}`,
    ...(item.excerpt ? [`  "${item.excerpt}"`] : []),
    `  ${item.url}`,
  ].join("\n");

interface NotificationLinks {
  /** Unsubscribes from this kind (or, for the digest, from all notification email). */
  unsubscribeUrl: string;
  unsubscribeAllUrl: string;
  preferencesUrl: string;
}

function notificationFooter(
  intro: string,
  links: NotificationLinks,
  messages: Messages,
): { html: string; text: string } {
  const anchor = (url: string, label: string) =>
    `<a href="${escapeHtml(url)}" class="muted" style="color:#71717a">${escapeHtml(label)}</a>`;
  return {
    html: `${escapeHtml(intro)}<br>${anchor(links.preferencesUrl, messages.manage)} · ${anchor(links.unsubscribeUrl, messages.unsubscribe)} · ${anchor(links.unsubscribeAllUrl, messages.unsubscribeAll)}`,
    text: `${intro}\n${messages.manage}: ${links.preferencesUrl}\n${messages.unsubscribe}: ${links.unsubscribeUrl}\n${messages.unsubscribeAll}: ${links.unsubscribeAllUrl}`,
  };
}

/**
 * A notification email about one kind and entry: one item, or several gathered in the
 * 10-minute batching window (oldest first).
 */
export function renderNotification(
  items: readonly EmailItem[],
  options: { brand: EmailBrand; links: NotificationLinks; locale?: EmailLocale },
): RenderedEmail {
  const messages = MESSAGES[options.locale ?? "en"];
  const latest = items[items.length - 1];
  if (!latest) throw new Error("Nothing to email");
  const kind = messages.kinds[latest.kind];
  const headline = kind.headline(latest.actor ?? messages.someone);
  const subject = items.length === 1 ? headline : messages.moreSubject(headline, items.length - 1);
  const footer = notificationFooter(
    messages.footer(options.brand.productName, kind.label),
    options.links,
    messages,
  );
  const single = items.length === 1;
  const body = single
    ? itemHtml(latest, messages, false)
    : paragraph(escapeHtml(messages.batchIntro(items.length))) +
      items.map((item) => itemHtml(item, messages, true)).join("");
  return {
    subject,
    html: layout({
      brand: options.brand,
      preheader: latest.excerpt ?? headline,
      heading: single ? headline : subject,
      body,
      action: { label: messages.open(options.brand.productName), url: latest.url },
      footer: footer.html,
    }),
    text: [
      subject,
      "",
      ...(single ? [] : [messages.batchIntro(items.length), ""]),
      items.map((item) => itemText(item, messages)).join("\n\n"),
      "",
      "--",
      footer.text,
    ].join("\n"),
  };
}

/** The daily digest: everything queued for it, grouped by kind. */
export function renderDigest(
  items: readonly EmailItem[],
  options: { brand: EmailBrand; links: NotificationLinks; locale?: EmailLocale },
): RenderedEmail {
  const messages = MESSAGES[options.locale ?? "en"];
  const groups = new Map<NotificationKind, EmailItem[]>();
  for (const item of items) groups.set(item.kind, [...(groups.get(item.kind) ?? []), item]);
  const sections = [...groups].map(([kind, group]) => ({
    label: messages.kinds[kind].label,
    group,
  }));
  const footer = notificationFooter(
    messages.digestFooter(options.brand.productName),
    options.links,
    messages,
  );
  const subject = messages.digestSubject(options.brand.productName, items.length);
  return {
    subject,
    html: layout({
      brand: options.brand,
      preheader: messages.digestIntro(items.length),
      heading: messages.digestHeading,
      body:
        paragraph(escapeHtml(messages.digestIntro(items.length)), true) +
        sections
          .map(
            ({ label, group }) =>
              `<h2 class="ink rule" style="margin:24px 0 0;padding:0 0 6px;border-bottom:1px solid #e4e4e7;font-size:13px;font-weight:600;color:#18181b">${escapeHtml(label)}</h2>${group.map((item) => itemHtml(item, messages, true)).join("")}`,
          )
          .join(""),
      footer: footer.html,
    }),
    text: [
      subject,
      "",
      ...sections.map(
        ({ label, group }) =>
          `${label}\n\n${group.map((item) => itemText(item, messages)).join("\n\n")}\n`,
      ),
      "--",
      footer.text,
    ].join("\n"),
  };
}

/** The invitation to join a project (SEC-11). */
export function renderInvitation(
  invitation: {
    inviter: string;
    projectName: string;
    roleName: string;
    url: string;
    expiresAt: number;
  },
  options: { brand: EmailBrand; locale?: EmailLocale },
): RenderedEmail {
  const messages = MESSAGES[options.locale ?? "en"].invitation;
  const { inviter, projectName, roleName, url } = invitation;
  const expiry = messages.expiry(new Date(invitation.expiresAt).toUTCString().slice(0, 16));
  const body = messages.body(inviter, projectName, roleName);
  return {
    subject: messages.subject(inviter, projectName, options.brand.productName),
    html: layout({
      brand: options.brand,
      preheader: body,
      heading: messages.heading(projectName),
      body: paragraph(escapeHtml(body)) + paragraph(escapeHtml(expiry), true),
      action: { label: messages.action, url },
      footer: escapeHtml(messages.ignore),
    }),
    text: `${body}\n\n${messages.action}: ${url}\n\n${expiry}\n\n--\n${messages.ignore}`,
  };
}

/** The link that confirms a notification address someone typed in. */
export function renderConfirmAddress(
  url: string,
  options: { brand: EmailBrand; locale?: EmailLocale },
): RenderedEmail {
  const messages = MESSAGES[options.locale ?? "en"].confirm;
  const body = messages.body(options.brand.productName);
  return {
    subject: messages.subject(options.brand.productName),
    html: layout({
      brand: options.brand,
      preheader: body,
      heading: messages.heading,
      body: paragraph(escapeHtml(body)),
      action: { label: messages.action, url },
      footer: escapeHtml(messages.ignore),
    }),
    text: `${body}\n\n${messages.action}: ${url}\n\n--\n${messages.ignore}`,
  };
}

/** A small branded page for the unsubscribe and confirmation links (lib/emailHttp.ts). */
export function renderPage(page: {
  brand: EmailBrand;
  title: string;
  /** Trusted HTML. */
  body: string;
}): string {
  return layout({
    brand: page.brand,
    preheader: page.title,
    heading: page.title,
    body: page.body,
    footer: "",
  });
}
