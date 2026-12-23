import { registerGithubOauth } from "@convex-dev/auth/components/github/test";
import { registerPasskey } from "@convex-dev/auth/components/passkey/test";
import { sessionIdentity } from "@convex-dev/auth/test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  errorCode,
  newBackend,
  setSignupPolicy,
  setupProject,
  signUp,
  TEST_PASSWORD,
} from "../test/setup";
import { api, components, internal } from "./_generated/api";
import * as authModule from "./auth";

function backend() {
  const t = newBackend();
  registerPasskey(t);
  registerGithubOauth(t);
  return t;
}

const githubProfile = (
  overrides: Partial<{ id: string; email: string; emailVerified: boolean }>,
) => ({
  id: "1001",
  login: "octo",
  email: "octo@example.com",
  emailVerified: true,
  ...overrides,
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("auth.methods", () => {
  test("shows only the providers whose env vars are set", async () => {
    const t = backend();
    expect(await t.query(api.auth.methods, {})).toEqual({
      password: true,
      passkey: true,
      emailLink: false,
      github: false,
      google: false,
      discord: false,
      apple: false,
      sso: false,
    });
    vi.stubEnv("AUTH_GITHUB_ID", "id");
    vi.stubEnv("AUTH_GITHUB_SECRET", "secret");
    vi.stubEnv("AUTH_RESEND_KEY", "re_key");
    vi.stubEnv("AUTH_GOOGLE_ID", "only-half");
    const methods = await t.query(api.auth.methods, {});
    expect(methods.github).toBe(true);
    // AUTH_EMAIL_FROM is missing, and Google lacks its secret.
    expect(methods.emailLink).toBe(false);
    expect(methods.google).toBe(false);
  });
});

describe("auth.account", () => {
  test("a password sign-up is recorded as the password method", async () => {
    const t = backend();
    const owner = await signUp(t, "owner");
    const account = await owner.query(api.auth.account, {});
    expect(account.username).toBe("owner");
    expect(account.hasPassword).toBe(true);
    expect(account.identities.map((identity) => identity.method)).toEqual(["usernamePassword"]);
    expect(account.passkeys).toEqual([]);
  });
});

describe("passkeys", () => {
  test("adding a first passkey requires the password and yields creation options", async () => {
    const t = backend();
    const owner = await signUp(t, "owner");
    const wrong = await owner.mutation(api.auth.startAddPasskeyWithPassword, {
      password: "not the password at all",
    });
    expect(wrong).toEqual({ success: false, userError: { error: "INVALID_CREDENTIALS" } });

    const started = await owner.mutation(api.auth.startAddPasskeyWithPassword, {
      password: TEST_PASSWORD,
    });
    if (!started.success) throw new Error(JSON.stringify(started.userError));
    expect(started.options.rp).toEqual({ id: "localhost", name: "Zelto" });
    expect(started.options.user.name).toBe("owner");
    expect(started.options.challenge).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(started.options.authenticatorSelection.userVerification).toBe("required");
  });

  test("username-first passkey sign-in picks register for a free name and authenticate otherwise", async () => {
    const t = backend();
    await signUp(t, "owner");
    const taken = await t.mutation(api.auth.startSignInWithUsernamePasskey, { username: "owner" });
    expect(taken).toMatchObject({ success: true, step: "authenticate" });
    const free = await t.mutation(api.auth.startSignInWithUsernamePasskey, { username: "newbie" });
    expect(free).toMatchObject({ success: true, step: "register" });
    if (free.success && free.step === "register") expect(free.options.rp.id).toBe("localhost");
  });

  test("removing a passkey with the password checks the password", async () => {
    const t = backend();
    const owner = await signUp(t, "owner");
    const result = await owner.mutation(api.auth.removePasskeyWithPassword, {
      passkeyId: "missing",
      password: TEST_PASSWORD,
    });
    expect(result).toEqual({ success: false, userError: { error: "PASSKEY_NOT_FOUND" } });
  });
});

describe("usernames stay private", () => {
  const signIn = (t: ReturnType<typeof backend>, username: string, password: string) =>
    t.mutation(api.auth.signInWithUsernamePassword, { username, password });
  const wrong = { status: "error", userError: { error: "INVALID_CREDENTIALS" } };

  test("an unknown username, a wrong password and an account without one get one answer", async () => {
    const t = backend();
    await signUp(t, "owner");
    // Came from GitHub: a username, but no password.
    const userId = await t.mutation(internal.users.createUser, {
      method: { name: "github", profile: githubProfile({}) },
    });
    await t.mutation(internal.users.onSignIn, {
      method: { name: "github", profile: githubProfile({}) },
      userId,
    });
    for (const username of ["owner", "stranger", "octo"]) {
      expect(await signIn(t, username, "not the right password")).toEqual(wrong);
      expect(await signIn(t, username, "short")).toEqual(wrong);
      expect(await signIn(t, username, "x".repeat(200))).toEqual(wrong);
    }
    expect((await signIn(t, "owner", TEST_PASSWORD)).status).toBe("complete");
  });

  test("attempts are limited by the username typed, whether or not it exists", async () => {
    vi.useFakeTimers();
    try {
      const t = backend();
      await signUp(t, "owner");
      const answers = async (names: string[]) => {
        const results = [];
        for (const name of names) results.push(await signIn(t, name, "not the right password"));
        return results;
      };
      // Case doesn't make another username.
      const known = await answers(["owner", "Owner", "OWNER", "owner", "owner", "owner"]);
      const unknown = await answers(["ghost", "Ghost", "GHOST", "ghost", "ghost", "ghost"]);
      expect(known).toEqual(unknown);
      expect(known.slice(0, 5)).toEqual(Array(5).fill(wrong));
      expect(known[5]).toMatchObject({ userError: { error: "RATE_LIMITED" } });
      vi.advanceTimersByTime(61_000);
      expect((await signIn(t, "owner", TEST_PASSWORD)).status).toBe("complete");
    } finally {
      vi.useRealTimers();
    }
  });

  test("a passkey sign-up is refused like any other before the username is looked up", async () => {
    const t = backend();
    const { owner, projectId } = await setupProject(t);
    await setSignupPolicy(t, "invite");
    const start = (username: string, invite?: string) =>
      t.mutation(api.auth.startSignInWithUsernamePasskey, {
        username,
        ...(invite ? { invite } : {}),
      });
    expect(await errorCode(start("owner"))).toBe("SIGNUPS_CLOSED");
    expect(await errorCode(start("newbie"))).toBe("SIGNUPS_CLOSED");
    const viewer = (await owner.query(api.roles.list, { projectId })).find(
      (role) => role.key === "viewer",
    );
    if (!viewer) throw new Error("no viewer role");
    const { secret } = await owner.mutation(api.invitations.create, {
      projectId,
      roleId: viewer._id,
    });
    expect(await start("newbie", secret)).toMatchObject({ success: true, step: "register" });
  });

  test("a passkey sign-up for the first account needs the setup code when one is set", async () => {
    const t = backend();
    vi.stubEnv("ZELTO_SETUP_TOKEN", "a-long-setup-code");
    const start = (setupCode?: string) =>
      t.mutation(api.auth.startSignInWithUsernamePasskey, {
        username: "first",
        ...(setupCode ? { setupCode } : {}),
      });
    expect(await errorCode(start())).toBe("SETUP_CODE_REQUIRED");
    expect(await start("a-long-setup-code")).toMatchObject({ success: true, step: "register" });
  });

  test("the methods' own mutations are internal and keep their validators", () => {
    const raw = Object.entries(authModule).filter(([name]) => name.startsWith("raw"));
    expect(raw).toHaveLength(9);
    for (const [name, registered] of raw) {
      expect(registered, name).toHaveProperty("isInternal", true);
      // Convex takes a function for public by the property alone, so it mustn't be there.
      expect(registered, name).not.toHaveProperty("isPublic");
      const { exportArgs } = registered as unknown as { exportArgs: () => string };
      expect(JSON.parse(exportArgs()).type, name).toBe("object");
    }
  });
});

describe("OAuth", () => {
  test("GitHub sign-in redirects to GitHub with the client id and the component callback", async () => {
    vi.stubEnv("CLIENT_ID", "gh-client");
    // convex-test doesn't apply the component's httpPrefix to its CONVEX_SITE_URL as Convex does.
    vi.stubEnv("CONVEX_SITE_URL", "https://zelto-test.convex.site/oauth/github");
    const t = backend();
    const { redirect, state } = await t.mutation(api.auth.startSignInWithGithub, {
      redirectTo: "http://localhost:3000/sign-in",
    });
    const url = new URL(redirect);
    expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe("gh-client");
    expect(url.searchParams.get("state")).toBe(state);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "https://zelto-test.convex.site/oauth/github/callback",
    );
  });

  test("redirects outside the Studio origin are refused", async () => {
    const t = backend();
    await expect(
      t.mutation(api.auth.startSignInWithGithub, { redirectTo: "https://evil.example/" }),
    ).rejects.toThrow(/allowedRedirectOrigins/);
  });
});

describe("account linking", () => {
  test("a verified OAuth email links to the user that already has it", async () => {
    const t = backend();
    // The third account below is a new user: open sign-ups (lib/signups.ts).
    await setSignupPolicy(t, "open");
    const first = await t.mutation(internal.users.createUser, {
      method: { name: "github", profile: githubProfile({}) },
    });
    await t.mutation(internal.users.onSignIn, {
      method: { name: "github", profile: githubProfile({}) },
      userId: first,
    });
    const again = await t.mutation(internal.users.createUser, {
      method: {
        name: "google",
        profile: { id: "g-1", email: "Octo@Example.com", emailVerified: true },
      },
    });
    expect(again).toBe(first);
    // An unverified email never links.
    const unverified = await t.mutation(internal.users.createUser, {
      method: { name: "github", profile: githubProfile({ id: "1002", emailVerified: false }) },
    });
    expect(unverified).not.toBe(first);
  });

  test("connecting a provider while signed in links it to the signed-in user", async () => {
    const t = backend();
    const owner = await signUp(t, "owner");
    const linked = await owner.mutation(internal.users.createUser, {
      method: { name: "github", profile: githubProfile({ emailVerified: false }) },
    });
    expect(linked).toBe(owner.userId);
    await owner.mutation(internal.users.onSignIn, {
      method: { name: "github", profile: githubProfile({ emailVerified: false }) },
      userId: linked,
    });
    const account = await owner.query(api.auth.account, {});
    expect(account.hasPassword).toBe(true);
    expect(account.identities.map((identity) => identity.method).sort()).toEqual([
      "github",
      "usernamePassword",
    ]);
  });

  test("OAuth accounts get a unique username from the profile", async () => {
    const t = backend();
    await signUp(t, "octo");
    const userId = await t.mutation(internal.users.createUser, {
      method: { name: "github", profile: githubProfile({}) },
    });
    await t.mutation(internal.users.onSignIn, {
      method: { name: "github", profile: githubProfile({}) },
      userId,
    });
    const username = await t.run((ctx) =>
      ctx.runQuery(components.authUsername.public.getUsername, { userId }),
    );
    expect(username).toBe("octo-2");
  });
});

describe("password reset links", () => {
  const NEW_PASSWORD = "a brand new pass phrase";
  const signIn = (t: ReturnType<typeof backend>, username: string, password: string) =>
    t.mutation(api.auth.signInWithUsernamePassword, { username, password });
  const redeem = (t: ReturnType<typeof backend>, secret: string, password = NEW_PASSWORD) =>
    t.mutation(api.auth.resetPassword, { secret, password });
  const invalid = { success: false, userError: { error: "INVALID_RESET_LINK" } };

  /** An owner and a member, "bob". */
  async function people() {
    const t = backend();
    const { owner } = await setupProject(t);
    const bob = await signUp(t, "bob");
    await bob.mutation(api.instance.ensureMember, {});
    const issue = async () =>
      (await owner.mutation(api.organization.resetPassword, { userId: bob.userId })).secret;
    return { t, owner, bob, issue };
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  test("set a new password once, end every session and are audited", async () => {
    const { t, owner, bob, issue } = await people();
    const secret = await issue();
    // A password the rules refuse leaves the link usable.
    expect(await redeem(t, secret, "short")).toMatchObject({
      success: false,
      userError: { error: "PASSWORD_TOO_SHORT" },
    });
    vi.advanceTimersByTime(1000);
    expect(await redeem(t, secret)).toEqual({ success: true });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await bob.query(api.auth.isAuthenticated, {})).toBe(false);
    expect(await owner.query(api.auth.isAuthenticated, {})).toBe(true);
    expect((await signIn(t, "bob", TEST_PASSWORD)).status).toBe("error");
    expect((await signIn(t, "bob", NEW_PASSWORD)).status).toBe("complete");
    expect(await redeem(t, secret)).toEqual(invalid);
    const log = await owner.query(api.instanceAudit.list, {
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(log.page.map(({ action, actor }) => [action, actor.name]).slice(0, 2)).toEqual([
      ["user.passwordReset", "bob"],
      ["user.passwordResetLink", "owner"],
    ]);
  });

  test("open sign-in again for a username whose attempts are used up", async () => {
    const { t, issue } = await people();
    for (let i = 0; i < 6; i++) await signIn(t, "bob", "not the right password");
    expect(await signIn(t, "bob", TEST_PASSWORD)).toMatchObject({
      userError: { error: "RATE_LIMITED" },
    });
    await redeem(t, await issue());
    // The password component counts too: it gives one attempt back a minute.
    vi.advanceTimersByTime(61_000);
    expect((await signIn(t, "bob", NEW_PASSWORD)).status).toBe("complete");
  });

  test("give one answer once replaced, expired or made up, and for a deactivated person", async () => {
    const { t, owner, bob, issue } = await people();
    const first = await issue();
    const second = await issue();
    expect(await redeem(t, first)).toEqual(invalid);
    expect(await redeem(t, "rst_made-up")).toEqual(invalid);
    vi.advanceTimersByTime(60 * 60 * 1000 + 1000);
    expect(await redeem(t, second)).toEqual(invalid);
    const third = await issue();
    await owner.mutation(api.organization.deactivate, { userId: bob.userId });
    expect(await redeem(t, third)).toEqual(invalid);
    expect(await errorCode(issue())).toBe("CONFLICT");
    expect((await t.run((ctx) => ctx.db.query("passwordResets").collect())).length).toBe(1);
  });

  test("don't get anyone past single sign-on", async () => {
    const { t, owner, bob, issue } = await people();
    const secret = await issue();
    await t.run(async (ctx) => {
      await ctx.db.insert("authIdentities", {
        userId: bob.userId,
        method: "github",
        accountId: "1",
        email: "bob@example.com",
        lastSignInAt: 1,
      });
      await ctx.db.insert("ssoConnections", {
        name: "Example IdP",
        issuer: "https://idp.example.test",
        clientId: "zelto-client",
        authorizationEndpoint: "https://idp.example.test/authorize",
        tokenEndpoint: "https://idp.example.test/token",
        jwksUri: "https://idp.example.test/jwks",
        tokenAuthMethod: "none",
        domains: ["example.com"],
        defaultRole: "member",
        requireSso: true,
        trustEmail: false,
        enabled: true,
        updatedBy: owner.userId,
        updatedAt: 0,
      });
    });
    expect(await redeem(t, secret)).toEqual({ success: true });
    vi.advanceTimersByTime(61_000);
    expect(await errorCode(signIn(t, "bob", NEW_PASSWORD))).toBe("FORBIDDEN");
    expect(await errorCode(issue())).toBe("CONFLICT");
  });

  test("come from instance owners, and for an owner only from the command line", async () => {
    const { t, owner, bob } = await people();
    const reset = (client: typeof owner, userId: string) =>
      client.mutation(api.organization.resetPassword, { userId });
    await t.run(async (ctx) => {
      const row = await ctx.db
        .query("instanceMembers")
        .withIndex("by_user", (q) => q.eq("userId", bob.userId))
        .unique();
      if (row) await ctx.db.patch(row._id, { role: "admin" });
    });
    expect(await errorCode(reset(bob, bob.userId))).toBe("FORBIDDEN");
    expect(await errorCode(reset(owner, owner.userId))).toBe("FORBIDDEN");
    const link = await t.mutation(internal.users.passwordResetLink, { username: "Owner" });
    expect(link).toMatch(/^http:\/\/localhost:3000\/reset\/rst_/);
    expect(await redeem(t, link.split("/").at(-1) ?? "")).toEqual({ success: true });
    vi.advanceTimersByTime(61_000);
    expect((await signIn(t, "owner", NEW_PASSWORD)).status).toBe("complete");
    expect(
      await errorCode(t.mutation(internal.users.passwordResetLink, { username: "nobody" })),
    ).toBe("NOT_FOUND");
  });

  test("need a username: an account without one has no password to set", async () => {
    const { t, owner } = await people();
    const userId = await t.run(async (ctx) => {
      const id = await ctx.db.insert("users", {});
      await ctx.db.insert("instanceMembers", { userId: id, role: "member" });
      return id;
    });
    expect(await errorCode(owner.mutation(api.organization.resetPassword, { userId }))).toBe(
      "CONFLICT",
    );
  });
});

describe("sessions", () => {
  test("past a hundred, signing in once more ends the person's oldest", async () => {
    vi.useFakeTimers();
    try {
      const t = backend();
      const first = await signUp(t, "owner");
      const signedIn = (client: typeof first) => client.query(api.auth.isAuthenticated, {});
      const again = async () => {
        vi.advanceTimersByTime(61_000);
        const result = await t.mutation(api.auth.signInWithUsernamePassword, {
          username: "owner",
          password: TEST_PASSWORD,
        });
        if (result.status !== "complete") throw new Error("sign-in failed");
        const client = t.withIdentity(sessionIdentity(result.tokens));
        return Object.assign(client, { userId: first.userId });
      };
      const second = await again();
      for (let i = 2; i < 100; i++) await again();
      expect(await signedIn(first)).toBe(true);
      await again();
      expect(await signedIn(first)).toBe(false);
      expect(await signedIn(second)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  }, 60_000);
});
