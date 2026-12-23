import { Resend } from "@convex-dev/resend";
import { accentTheme } from "@zelto/core";
import { type Infer, v } from "convex/values";
import { validate } from "convex-helpers/validators";
import { components, internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { themeImageUrl } from "./assetUrls";
import type { EmailBrand } from "./emailSchema";
import { notificationKindV } from "./emailSchema";

/**
 * Sending email (COL-05 notifications, SEC-11 invitations; docs/NOTIFICATIONS.md).
 *
 * Two transports, chosen by deployment variables:
 * - **Resend** (`RESEND_API_KEY`, or the magic-link `AUTH_RESEND_KEY`), through the Convex
 *   Resend component: durable, batched, retried.
 * - **Webhook** (`EMAIL_WEBHOOK_URL`, optional `EMAIL_WEBHOOK_SECRET`): each email is POSTed as
 *   JSON to a relay you run (an SMTP bridge, Postmark, SES...), signed like Zelto's webhooks.
 *
 * Both need the From address (`EMAIL_FROM`, or `AUTH_EMAIL_FROM`). Without a transport, email
 * is off: nothing is queued, invitations are shared as links, and the Studio says so.
 */

export type EmailTransport = "resend" | "webhook";

export interface EmailSettings {
  transport: EmailTransport;
  from: string;
}

/** The email settings the deployment's variables give, or null when email isn't configured. */
export function emailSettings(): EmailSettings | null {
  const env = process.env;
  const from = env.EMAIL_FROM || env.AUTH_EMAIL_FROM;
  if (!from) return null;
  if (env.RESEND_API_KEY || env.AUTH_RESEND_KEY) return { transport: "resend", from };
  if (env.EMAIL_WEBHOOK_URL) return { transport: "webhook", from };
  return null;
}

export const emailMessageV = v.object({
  from: v.string(),
  to: v.string(),
  subject: v.string(),
  html: v.string(),
  text: v.string(),
  headers: v.optional(v.array(v.object({ name: v.string(), value: v.string() }))),
});
export type EmailMessage = Infer<typeof emailMessageV>;

/**
 * Queues an email through the configured transport, in the caller's transaction: it goes out
 * only if the mutation commits. Returns false (and sends nothing) when email isn't configured.
 */
export async function sendEmail(
  ctx: MutationCtx,
  message: Omit<EmailMessage, "from">,
): Promise<boolean> {
  const settings = emailSettings();
  if (!settings) return false;
  const email = { ...message, from: settings.from };
  if (settings.transport === "resend") {
    const resend = new Resend(components.resend, {
      apiKey: process.env.RESEND_API_KEY || process.env.AUTH_RESEND_KEY || "",
      // The component's test mode only delivers to Resend's test addresses.
      testMode: process.env.RESEND_TEST_MODE === "true",
    });
    await resend.sendEmail(ctx, email);
  } else {
    await ctx.scheduler.runAfter(0, internal.emailDelivery.postWebhook, {
      message: email,
      attempt: 0,
    });
  }
  return true;
}

/** The Studio's origin, where email links lead: the same `SITE_URL` sign-in uses. */
export const studioUrl = () =>
  (process.env.SITE_URL ?? "http://localhost:3000").replace(/\/+$/, "");

/** The Studio's default accent (packages/ui styles.css). */
const DEFAULT_ACCENT = "#4f46e5";

/** The theme emails wear: the project's branding over the install's (EXT-07, convex/branding.ts). */
export async function emailBrand(
  ctx: QueryCtx,
  projectId: Id<"projects"> | undefined,
): Promise<EmailBrand> {
  const rowOf = (id: Id<"projects"> | undefined) =>
    ctx.db
      .query("branding")
      .withIndex("by_project", (q) => q.eq("projectId", id))
      .unique();
  const [instance, project] = await Promise.all([
    rowOf(undefined),
    projectId ? rowOf(projectId) : null,
  ]);
  const accent = accentTheme(project?.accentColor ?? instance?.accentColor ?? DEFAULT_ACCENT);
  return {
    productName: project?.productName ?? instance?.productName ?? "Zelto",
    accent: { light: accent.light.primary, dark: accent.dark.primary },
    logoUrl: await themeImageUrl(ctx, project?.logoStorageId ? project : instance, "logo"),
  };
}

// ---- Signed links: unsubscribe and address confirmation ----

/** What a signed email link does: unsubscribe from a kind (or all), or confirm an address. */
export const linkClaimsV = v.union(
  v.object({
    purpose: v.literal("unsubscribe"),
    userId: v.string(),
    scope: v.union(notificationKindV, v.literal("all")),
  }),
  v.object({
    purpose: v.literal("confirm"),
    userId: v.string(),
    email: v.string(),
    expiresAt: v.number(),
  }),
);
export type LinkClaims = Infer<typeof linkClaimsV>;

/** How long an address confirmation link works. */
export const CONFIRM_TTL_MS = 3 * 24 * 60 * 60 * 1000;

const encoder = new TextEncoder();

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

/** The link-signing secret: `ZELTO_EMAIL_SECRET`, or one made and kept on first use. */
async function signingSecret(ctx: MutationCtx): Promise<string> {
  const configured = process.env.ZELTO_EMAIL_SECRET ?? "";
  if (configured.length >= 32) return configured;
  const row = await ctx.db.query("emailSigningKeys").first();
  if (row) return row.secret;
  const secret = base64url(crypto.getRandomValues(new Uint8Array(32)));
  await ctx.db.insert("emailSigningKeys", { secret });
  return secret;
}

async function hmac(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  // The `tessera-email` label predates the rename to Zelto. Changing it would invalidate every
  // sign-in and invitation link already sent.
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(`tessera-email\n${message}`),
  );
  return base64url(new Uint8Array(signature));
}

/** A token carrying `claims`, signed: `<base64url JSON>.<HMAC>`. */
export async function signLink(ctx: MutationCtx, claims: LinkClaims): Promise<string> {
  const body = base64url(encoder.encode(JSON.stringify(claims)));
  return `${body}.${await hmac(await signingSecret(ctx), body)}`;
}

/** The claims of a genuine, unexpired token; null for anything else. */
export async function verifyLink(ctx: MutationCtx, token: string): Promise<LinkClaims | null> {
  const [body, signature, ...rest] = token.split(".");
  if (!body || !signature || rest.length > 0) return null;
  const expected = await hmac(await signingSecret(ctx), body);
  if (expected.length !== signature.length) return null;
  let difference = 0;
  for (let i = 0; i < expected.length; i += 1) {
    difference |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  }
  if (difference !== 0) return null;
  let claims: unknown;
  try {
    const binary = atob(body.replace(/-/g, "+").replace(/_/g, "/"));
    claims = JSON.parse(new TextDecoder().decode(Uint8Array.from(binary, (c) => c.charCodeAt(0))));
  } catch {
    return null;
  }
  if (!validate(linkClaimsV, claims)) return null;
  if (claims.purpose === "confirm" && claims.expiresAt < Date.now()) return null;
  return claims;
}
