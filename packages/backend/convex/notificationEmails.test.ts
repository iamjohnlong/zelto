import resendTest from "@convex-dev/resend/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addMember,
  type Backend,
  changeSchema,
  errorCode,
  newBackend,
  postModel,
  setupProject,
} from "../test/setup";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { BATCH_WINDOW_MS } from "./notificationEmails";

const START = Date.UTC(2026, 11, 9, 9, 0, 0);
const WEBHOOK_URL = "https://mail-relay.example/send";

interface SentEmail {
  to: string;
  subject: string;
  html: string;
  text: string;
  headers?: { name: string; value: string }[];
}

/** Emails the webhook transport POSTed and those sent to Resend's batch API. */
let sent: SentEmail[];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  sent = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "null"));
      if (url === WEBHOOK_URL) {
        sent.push(body);
        return new Response("ok");
      }
      if (url === "https://api.resend.com/emails/batch") {
        const emails: (SentEmail & { to: string[] })[] = body;
        for (const email of emails) sent.push({ ...email, to: email.to[0] ?? "" });
        return Response.json({ data: emails.map((_, index) => ({ id: `re_${index}` })) });
      }
      return new Response("unexpected", { status: 500 });
    }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

/** Email through the webhook transport. */
function enableWebhookEmail() {
  vi.stubEnv("EMAIL_FROM", "Zelto <notify@example.com>");
  vi.stubEnv("EMAIL_WEBHOOK_URL", WEBHOOK_URL);
}

/** Runs what's due now (and what that schedules), without jumping to future jobs. */
async function settle(t: Backend) {
  for (let i = 0; i < 6; i += 1) {
    vi.advanceTimersByTime(1);
    await t.finishInProgressScheduledFunctions();
  }
}

async function setup(options?: { limits: boolean }) {
  const t = newBackend(options);
  resendTest.register(t);
  const project = await setupProject(t);
  const { owner, projectId, environmentId } = project;
  await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
  const editor = await addMember(t, projectId, "editor", "editor");
  // The editor signed in with a verified email address (lib/users records it).
  await t.run((ctx) =>
    ctx.db.insert("authIdentities", {
      userId: editor.userId,
      method: "github",
      email: "editor@example.com",
      lastSignInAt: START,
    }),
  );
  const post = async (title: string) =>
    (await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Post",
      locale: "en",
      data: { title },
    })) as Id<"entries">;
  const mention = (entryId: Id<"entries">, text = "have a look") =>
    owner.mutation(api.comments.add, { entryId, body: `@editor ${text}` });
  await settle(t);
  sent = [];
  return { t, ...project, owner, editor, post, mention };
}

describe("notification emails", () => {
  it("are off without a transport: invitations stay links and nothing is sent", async () => {
    const { t, owner, editor, projectId, post, mention } = await setup();
    const viewer = (await owner.query(api.roles.list, { projectId })).find(
      (role) => role.key === "viewer",
    );
    const invitation = await owner.mutation(api.invitations.create, {
      projectId,
      roleId: viewer?._id as Id<"roles">,
      email: "new@example.com",
      sendEmail: true,
    });
    expect(invitation.emailed).toBe(false);
    expect(await owner.query(api.notificationEmails.status, {})).toEqual({ configured: false });
    const settings = await editor.query(api.notificationEmails.settings, {});
    expect(settings).toMatchObject({
      emailConfigured: false,
      address: { email: "editor@example.com", source: "signIn" },
    });
    // A mention still reaches the bell.
    await mention(await post("Hello"));
    await settle(t);
    expect(await editor.query(api.notifications.unreadCount, {})).toBe(1);
    expect(sent).toEqual([]);
    // Another address needs a confirmation email, which can't be sent.
    expect(
      await errorCode(editor.mutation(api.notificationEmails.setAddress, { email: "me@x.io" })),
    ).toBe("VALIDATION_FAILED");
    const [row] = await owner.query(api.invitations.list, { projectId });
    expect(row?.emailedAt).toBeNull();
  });

  it("send an invitation through Resend", async () => {
    vi.stubEnv("RESEND_API_KEY", "re_test");
    vi.stubEnv("EMAIL_FROM", "Zelto <invites@example.com>");
    const { t, owner, projectId } = await setup();
    const editorRole = (await owner.query(api.roles.list, { projectId })).find(
      (role) => role.key === "editor",
    );
    expect(await owner.query(api.notificationEmails.status, {})).toEqual({ configured: true });
    const { secret, emailed } = await owner.mutation(api.invitations.create, {
      projectId,
      roleId: editorRole?._id as Id<"roles">,
      email: "new@example.com",
      sendEmail: true,
    });
    expect(emailed).toBe(true);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(sent).toHaveLength(1);
    const [email] = sent;
    expect(email).toMatchObject({
      to: "new@example.com",
      subject: "owner invited you to Demo on Zelto",
    });
    expect(email?.html).toContain(`http://localhost:3000/invite/${secret}`);
    expect(email?.text).toContain("as Editor");
    const [row] = await owner.query(api.invitations.list, { projectId });
    expect(row?.emailedAt).toBeGreaterThanOrEqual(START);
    // Without `sendEmail`, nothing is sent.
    await owner.mutation(api.invitations.create, {
      projectId,
      roleId: editorRole?._id as Id<"roles">,
      email: "other@example.com",
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(sent).toHaveLength(1);
  });

  it("follow the recipient's channel for mentions", async () => {
    enableWebhookEmail();
    const { t, editor, post, mention } = await setup();
    const entryId = await post("Hello");
    await mention(entryId, "first");
    await settle(t);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ to: "editor@example.com", subject: "owner mentioned you" });
    expect(sent[0]?.html).toContain("first");
    expect(sent[0]?.headers?.[0]?.name).toBe("List-Unsubscribe");

    // In-app only: notified, not emailed.
    await editor.mutation(api.notificationEmails.updatePreferences, {
      channels: { mention: "inApp" },
    });
    await mention(await post("Second"));
    await settle(t);
    expect(sent).toHaveLength(1);
    expect(await editor.query(api.notifications.unreadCount, {})).toBe(2);

    // Off: not even notified.
    await editor.mutation(api.notificationEmails.updatePreferences, {
      channels: { mention: "off" },
    });
    await mention(await post("Third"));
    await settle(t);
    expect(await editor.query(api.notifications.unreadCount, {})).toBe(2);
    const settings = await editor.query(api.notificationEmails.settings, {});
    expect(settings.channels.find((row) => row.kind === "mention")?.channel).toBe("off");
  });

  it("batch a kind and entry into one email per 10 minutes", async () => {
    enableWebhookEmail();
    const { t, post, mention } = await setup();
    const entryId = await post("Hello");
    await mention(entryId, "one");
    await settle(t);
    await mention(entryId, "two");
    await mention(entryId, "three");
    // Another entry isn't held back.
    await mention(await post("Elsewhere"), "four");
    await settle(t);
    expect(sent.map((email) => email.html.includes("four"))).toEqual([false, true]);

    vi.advanceTimersByTime(BATCH_WINDOW_MS);
    await settle(t);
    expect(sent).toHaveLength(3);
    const batch = sent[2];
    expect(batch?.subject).toBe("owner mentioned you (and 1 more)");
    expect(batch?.text.indexOf("two")).toBeLessThan(batch?.text.indexOf("three") ?? 0);
  });

  it("collect into a daily digest", async () => {
    enableWebhookEmail();
    const { t, editor, post, mention } = await setup();
    await editor.mutation(api.notificationEmails.updatePreferences, { digest: true });
    await mention(await post("Hello"), "for the digest");
    await mention(await post("Again"), "and this");
    await settle(t);
    expect(sent).toEqual([]);

    await t.mutation(internal.notificationEmails.sendDigests, {});
    await settle(t);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.subject).toBe("Your Zelto digest: 2 notifications");
    expect(sent[0]?.text).toContain("for the digest");
    expect(sent[0]?.text).toContain("and this");
    // The queue is empty afterwards.
    await t.mutation(internal.notificationEmails.sendDigests, {});
    await settle(t);
    expect(sent).toHaveLength(1);
  });

  it("unsubscribe through their signed link, and only on POST", async () => {
    enableWebhookEmail();
    const { t, editor, post, mention } = await setup();
    await mention(await post("Hello"));
    await settle(t);
    const link = sent[0]?.headers?.[0]?.value.slice(1, -1) ?? "";
    const path = link.replace("https://zelto-test.convex.site", "");
    expect(path).toMatch(/^\/email\/unsubscribe\?token=/);

    const page = await t.fetch(path, { method: "GET" });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Unsubscribe from mentions");
    const mentionChannel = async () =>
      (await editor.query(api.notificationEmails.settings, {})).channels.find(
        (row) => row.kind === "mention",
      )?.channel;
    expect(await mentionChannel()).toBe("email");

    const done = await t.fetch(path, { method: "POST" });
    expect(done.status).toBe(200);
    expect(await mentionChannel()).toBe("inApp");

    // A tampered token does nothing.
    const forged = await t.fetch(`${path.slice(0, -3)}abc`, { method: "POST" });
    expect(forged.status).toBe(400);

    // "All" turns every emailed kind to in-app.
    await t.fetch(`${path}&scope=all`, { method: "POST" });
    const settings = await editor.query(api.notificationEmails.settings, {});
    expect(settings.channels.every((row) => row.channel !== "email")).toBe(true);
  });

  it("stop for someone who left the project, lost access or was deactivated", async () => {
    enableWebhookEmail();
    const { t, owner, editor, projectId, post } = await setup();
    const entryId = await post("Plan");
    const parentId = await editor.mutation(api.comments.add, { entryId, body: "When?" });
    const reply = async (body: string) => {
      await owner.mutation(api.comments.add, { entryId, parentId, body });
      await settle(t);
      // Out of the batching window, so each reply is emailed on its own.
      vi.advanceTimersByTime(BATCH_WINDOW_MS);
      await settle(t);
    };
    await reply("Friday");
    expect(sent.map((email) => email.to)).toEqual(["editor@example.com"]);
    expect(sent[0]?.text).toContain("Friday");

    const setDeactivated = (deactivatedAt: number | undefined) =>
      t.run(async (ctx) => {
        const row = await ctx.db
          .query("instanceMembers")
          .withIndex("by_user", (q) => q.eq("userId", editor.userId))
          .unique();
        if (row) await ctx.db.patch(row._id, { deactivatedAt });
      });
    await setDeactivated(Date.now());
    await reply("Deactivated");
    await setDeactivated(undefined);
    await reply("Back");
    expect(sent).toHaveLength(2);

    await owner.mutation(api.members.remove, { projectId, userId: editor.userId });
    await reply("Removed");
    expect(sent).toHaveLength(2);
    // Nor does the bell count what it no longer shows them.
    expect(await editor.query(api.notifications.unreadCount, {})).toBe(0);
  });

  it("follow what the recipient's role lets them read, field included", async () => {
    enableWebhookEmail();
    const { t, owner, editor, projectId, post } = await setup();
    const entryId = await post("Plan");
    const roleId = await owner.mutation(api.roles.create, {
      projectId,
      name: "No body",
      permissions: ["content:read"],
      fieldAccess: [{ modelId: postModel.id, fieldId: "fld_body", access: "hidden" }],
    });
    await owner.mutation(api.members.changeRole, { projectId, userId: editor.userId, roleId });
    const mention = async (body: string, field?: string) => {
      await owner.mutation(api.comments.add, {
        entryId,
        body: `@editor ${body}`,
        ...(field ? { field } : {}),
      });
      await settle(t);
    };
    await mention("about the body", "body");
    expect(sent).toEqual([]);
    expect(await editor.query(api.notifications.unreadCount, {})).toBe(0);
    await mention("about the title", "title");
    expect(sent.map((email) => email.text.includes("about the title"))).toEqual([true]);

    await owner.mutation(api.roles.update, {
      roleId,
      name: "Other models",
      permissions: ["content:read"],
      contentRules: [{ actions: ["read"], stages: ["PUBLISHED"] }],
    });
    vi.advanceTimersByTime(BATCH_WINDOW_MS);
    await mention("about the draft");
    expect(sent).toHaveLength(1);
  });

  it("check again when a batch or digest goes out", async () => {
    enableWebhookEmail();
    const { t, owner, editor, projectId, post, mention } = await setup();
    const entryId = await post("Hello");
    // Held back by the batching window, then for the digest.
    await mention(entryId, "first");
    await settle(t);
    await mention(entryId, "second");
    await settle(t);
    const colleague = await addMember(t, projectId, "colleague", "editor");
    await t.run((ctx) =>
      ctx.db.insert("authIdentities", {
        userId: colleague.userId,
        method: "github",
        email: "colleague@example.com",
        lastSignInAt: START,
      }),
    );
    await colleague.mutation(api.notificationEmails.updatePreferences, { digest: true });
    const kept = await post("Kept");
    const other = await post("Other");
    await owner.mutation(api.comments.add, { entryId: kept, body: "@colleague stays" });
    const deleted = await owner.mutation(api.comments.add, {
      entryId: other,
      body: "@colleague taken back",
    });
    await settle(t);
    expect(sent).toHaveLength(1);

    await owner.mutation(api.members.remove, { projectId, userId: editor.userId });
    await owner.mutation(api.comments.remove, { commentId: deleted });
    vi.advanceTimersByTime(BATCH_WINDOW_MS);
    await settle(t);
    expect(sent).toHaveLength(1);
    await t.mutation(internal.notificationEmails.sendDigests, {});
    await settle(t);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.to).toBe("colleague@example.com");
    expect(sent[1]?.text).toContain("stays");
    expect(sent[1]?.text).not.toContain("taken back");

    // Nothing left to say: no email.
    await owner.mutation(api.comments.add, { entryId: kept, body: "@colleague last one" });
    await settle(t);
    await owner.mutation(api.members.remove, { projectId, userId: colleague.userId });
    await t.mutation(internal.notificationEmails.sendDigests, {});
    await settle(t);
    expect(sent).toHaveLength(2);
  });

  it("send every digest, however much one person's takes to check", async () => {
    enableWebhookEmail();
    const { t, owner, editor, projectId, environmentId, post } = await setup({ limits: true });
    const roleId = await owner.mutation(api.roles.create, {
      projectId,
      name: "Posts",
      permissions: ["content:read"],
      contentRules: [{ actions: ["read"], modelIds: [postModel.id] }],
    });
    await owner.mutation(api.members.changeRole, { projectId, userId: editor.userId, roleId });
    const colleague = await addMember(t, projectId, "colleague", "editor");
    await t.run((ctx) =>
      ctx.db.insert("authIdentities", {
        userId: colleague.userId,
        method: "github",
        email: "colleague@example.com",
        lastSignInAt: START,
      }),
    );
    const keep = (userId: string, entryId: Id<"entries">, excerpt: string) =>
      t.run(async (ctx) => {
        const notificationId = await ctx.db.insert("notifications", {
          userId,
          projectId,
          kind: "workflow",
          entryId,
          message: excerpt,
          actorId: owner.userId,
        });
        await ctx.db.insert("emailQueue", {
          userId,
          projectId,
          key: `workflow:${entryId}`,
          digest: true,
          notificationId,
          item: {
            kind: "workflow",
            projectName: "Demo",
            excerpt,
            url: "https://studio.example.com",
            at: START,
          },
        });
      });
    for (let index = 0; index < 190; index += 1) {
      const entryId = await owner.mutation(api.entries.create, {
        environmentId,
        modelApiId: "Post",
        data: { title: `Long ${index}`, body: "x".repeat(60_000) },
      });
      await keep(editor.userId, entryId, `Item ${index}.`);
    }
    await keep(colleague.userId, await post("Short"), "Only one.");
    sent = [];
    await t.mutation(internal.notificationEmails.sendDigests, {});
    await settle(t);
    const byAddress = new Map(sent.map((email) => [email.to, email]));
    expect(sent).toHaveLength(2);
    expect(byAddress.get("colleague@example.com")?.text).toContain("Only one.");
    expect(byAddress.get("editor@example.com")?.subject).toBe(
      "Your Zelto digest: 190 notifications",
    );
    expect(byAddress.get("editor@example.com")?.text).toContain("Item 189.");
  });

  it("confirm a few addresses an hour, whatever they are", async () => {
    enableWebhookEmail();
    const { t, owner, editor } = await setup();
    const ask = (email: string | null) =>
      editor.mutation(api.notificationEmails.setAddress, { email });
    for (let i = 0; i < 5; i += 1) {
      expect(await ask(`person${i % 2}@example.org`)).toBe("confirmationSent");
      await ask(null);
    }
    expect(await errorCode(ask("another@example.org"))).toBe("RATE_LIMITED");
    await settle(t);
    expect(sent).toHaveLength(5);
    // A sign-in's own address needs no email, and others aren't held up.
    expect(await ask("editor@example.com")).toBe("set");
    expect(
      await owner.mutation(api.notificationEmails.setAddress, { email: "owner@example.org" }),
    ).toBe("confirmationSent");
    vi.advanceTimersByTime(60 * 60_000);
    expect(await ask("another@example.org")).toBe("confirmationSent");
  });

  it("confirm another address before using it", async () => {
    enableWebhookEmail();
    const { t, editor } = await setup();
    expect(
      await editor.mutation(api.notificationEmails.setAddress, { email: "work@example.com" }),
    ).toBe("confirmationSent");
    await settle(t);
    expect(sent[0]?.to).toBe("work@example.com");
    const link = /https:\/\/zelto-test\.convex\.site(\/email\/confirm\?token=[^\s]+)/.exec(
      sent[0]?.text ?? "",
    )?.[1];
    expect(link).toBeDefined();
    let settings = await editor.query(api.notificationEmails.settings, {});
    expect(settings).toMatchObject({
      address: { email: "editor@example.com", source: "signIn" },
      pendingEmail: "work@example.com",
    });
    // Opening the link (as a mail scanner would) doesn't confirm it; the button does.
    await t.fetch(link ?? "", { method: "GET" });
    expect((await editor.query(api.notificationEmails.settings, {})).pendingEmail).toBe(
      "work@example.com",
    );
    await t.fetch(link ?? "", { method: "POST" });
    settings = await editor.query(api.notificationEmails.settings, {});
    expect(settings).toMatchObject({
      address: { email: "work@example.com", source: "custom" },
      pendingEmail: null,
    });
  });
});
