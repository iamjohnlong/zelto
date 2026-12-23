import { sessionIdentity } from "@convex-dev/auth/test";
import { MINUTE } from "@convex-dev/rate-limiter";
import { exportJWK, type GenerateKeyPairResult, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  type Backend,
  errorCode,
  newBackend,
  setupProject,
  signUp,
  TEST_PASSWORD,
} from "../test/setup";
import { api, components, internal } from "./_generated/api";

const ISSUER = "https://idp.example.test";
/** The issuers of a provider the install moves to: another origin, and another path of the first. */
const NEW_ISSUER = "https://new-idp.example.test";
const TENANT_ISSUER = `${ISSUER}/tenant-b`;
const CLIENT_ID = "zelto-client";
const CLIENT_SECRET = "s3cret-value";
const STUDIO = "http://localhost:3000";

/**
 * The library's helpers for email links. The package ships them as TypeScript source that our
 * stricter compiler options reject, so they are loaded at run time with their types here.
 */
interface EmailTesting {
  registerEmail(t: Backend): void;
  registerResendStub(t: Backend): void;
  sentEmails(t: Backend): Promise<{ html?: string; text?: string }[]>;
}

type KeyPair = GenerateKeyPairResult;
let idpKey: KeyPair;
let otherKey: KeyPair;
/** What the stubbed token endpoint returns next. */
let nextIdToken = "";
/** The PKCE verifier the token endpoint received. */
let receivedVerifier: string | null = null;

beforeEach(async () => {
  vi.stubEnv("SITE_URL", STUDIO);
  vi.stubEnv("ZELTO_ENCRYPTION_KEY", "test-encryption-key-0123456789abcdef");
  idpKey ??= await generateKeyPair("RS256", { extractable: true });
  otherKey ??= await generateKeyPair("RS256", { extractable: true });
  const jwk = { ...(await exportJWK(idpKey.publicKey)), kid: "idp-key", alg: "RS256", use: "sig" };
  receivedVerifier = null;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("//redirecting.example.test/")) {
        // What fetch does when the server answers with a redirect.
        if (init?.redirect === "error") throw new TypeError("unexpected redirect");
        return Response.json({ issuer: "http://internal.example.test" });
      }
      for (const issuer of [ISSUER, NEW_ISSUER, TENANT_ISSUER]) {
        if (url !== `${issuer}/.well-known/openid-configuration`) continue;
        return Response.json({
          issuer,
          authorization_endpoint: `${ISSUER}/authorize`,
          token_endpoint: `${ISSUER}/token`,
          jwks_uri: `${ISSUER}/jwks`,
          token_endpoint_auth_methods_supported: ["client_secret_basic"],
        });
      }
      if (url === `${ISSUER}/jwks`) return Response.json({ keys: [jwk] });
      if (url === `${ISSUER}/token`) {
        const headers = new Headers(init?.headers);
        if (headers.get("Authorization") !== `Basic ${btoa(`${CLIENT_ID}:${CLIENT_SECRET}`)}`) {
          return Response.json({ error: "invalid_client" }, { status: 401 });
        }
        receivedVerifier = new URLSearchParams(String(init?.body)).get("code_verifier");
        return Response.json({ id_token: nextIdToken, token_type: "Bearer" });
      }
      return new Response("not found", { status: 404 });
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const CONNECTION = {
  name: "Example IdP",
  issuer: `${ISSUER}/`,
  clientId: CLIENT_ID,
  domains: ["Example.com"],
  defaultRole: "member" as const,
  requireSso: false,
  trustEmail: false,
  enabled: true,
};

async function configure(t: Backend, overrides: Partial<typeof CONNECTION> = {}) {
  const { owner, projectId } = await setupProject(t);
  await owner.action(api.sso.saveConnection, {
    ...CONNECTION,
    clientSecret: CLIENT_SECRET,
    ...overrides,
  });
  return { owner, projectId };
}

interface IdTokenOptions {
  claims?: Record<string, unknown>;
  audience?: string;
  key?: KeyPair;
  nonce?: string;
  issuer?: string;
  subject?: string;
}

/** Runs the redirect half of a sign-in: start, IdP (an id_token we sign), callback. */
async function callback(t: Backend, email: string, options: IdTokenOptions = {}) {
  const { redirect, state } = await t.mutation(api.sso.start, {
    email,
    redirectTo: `${STUDIO}/sign-in`,
  });
  const authorize = new URL(redirect);
  nextIdToken = await new SignJWT({
    email,
    email_verified: true,
    name: "Jane Doe",
    nonce: options.nonce ?? authorize.searchParams.get("nonce"),
    ...options.claims,
  })
    .setProtectedHeader({ alg: "RS256", kid: "idp-key" })
    .setIssuer(options.issuer ?? ISSUER)
    .setAudience(options.audience ?? CLIENT_ID)
    .setSubject(options.subject ?? `sub-${email}`)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign((options.key ?? idpKey).privateKey);
  const response = await t.fetch(`/sso/oidc/callback?code=idp-code&state=${state}`);
  return { response, state, authorize };
}

/** A full sign-in; returns the result of `completeSignInWithSso`. */
async function signIn(t: Backend, email: string, options: IdTokenOptions = {}) {
  const { response, state } = await callback(t, email, options);
  const location = new URL(response.headers.get("Location") ?? "");
  const code = location.searchParams.get("convexAuthCode");
  if (!code) throw new Error(`callback failed: ${location.searchParams.get("convexAuthError")}`);
  return await t.mutation(api.auth.completeSignInWithSso, { code, state });
}

async function callbackError(t: Backend, email: string, options: IdTokenOptions) {
  const { response } = await callback(t, email, options);
  expect(response.status).toBe(302);
  return new URL(response.headers.get("Location") ?? "").searchParams.get("convexAuthError");
}

describe("SSO connection settings", () => {
  test("stores the client secret sealed and never returns it", async () => {
    const t = newBackend();
    const { owner } = await configure(t);
    const settings = await owner.query(api.sso.settings, {});
    expect(settings.connection).toMatchObject({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      hasClientSecret: true,
      domains: ["example.com"],
    });
    expect(JSON.stringify(settings)).not.toContain(CLIENT_SECRET);
    const stored = await t.run(async (ctx) => ctx.db.query("ssoConnections").first());
    expect(stored?.clientSecret).toMatch(/^v1\./);
    expect(stored?.clientSecret).not.toContain(CLIENT_SECRET);
    expect(stored?.tokenEndpoint).toBe(`${ISSUER}/token`);
  });

  test("only instance owners configure SSO", async () => {
    const t = newBackend();
    await configure(t);
    const member = await signUp(t, "member");
    await member.mutation(api.instance.ensureMember, {});
    expect(await errorCode(member.query(api.sso.settings, {}))).toBe("FORBIDDEN");
    expect(await errorCode(member.mutation(api.sso.removeConnection, {}))).toBe("FORBIDDEN");
  });

  test("only instance owners test a connection, and redirects aren't followed", async () => {
    const t = newBackend();
    const { owner } = await configure(t);
    const admin = await signUp(t, "admin");
    await admin.mutation(api.instance.ensureMember, {});
    await t.run(async (ctx) => {
      const row = await ctx.db
        .query("instanceMembers")
        .withIndex("by_user", (q) => q.eq("userId", admin.userId))
        .unique();
      if (row) await ctx.db.patch(row._id, { role: "admin" });
    });
    expect((await admin.query(api.sso.settings, {})).canEdit).toBe(false);
    expect(await errorCode(admin.action(api.sso.testConnection, { issuer: ISSUER }))).toBe(
      "FORBIDDEN",
    );
    expect(await owner.action(api.sso.testConnection, { issuer: ISSUER })).toMatchObject({
      ok: true,
      keys: 1,
    });
    const redirected = await owner.action(api.sso.testConnection, {
      issuer: "https://redirecting.example.test",
    });
    expect(redirected).toMatchObject({ ok: false });
    expect(redirected.ok ? "" : redirected.error).toContain("unexpected redirect");
  });

  test("the stored client secret is kept only while the issuer stays on its origin", async () => {
    const t = newBackend();
    const { owner } = await configure(t);
    expect(
      await errorCode(owner.action(api.sso.saveConnection, { ...CONNECTION, issuer: NEW_ISSUER })),
    ).toBe("VALIDATION_FAILED");
    expect((await owner.query(api.sso.settings, {})).connection?.issuer).toBe(ISSUER);
    await owner.action(api.sso.saveConnection, { ...CONNECTION, issuer: TENANT_ISSUER });
    expect((await owner.query(api.sso.settings, {})).connection).toMatchObject({
      issuer: TENANT_ISSUER,
      hasClientSecret: true,
    });
    await owner.action(api.sso.saveConnection, {
      ...CONNECTION,
      issuer: NEW_ISSUER,
      clientSecret: "another-secret",
    });
    expect((await owner.query(api.sso.settings, {})).connection?.issuer).toBe(NEW_ISSUER);
  });

  test("a connection can be turned off while the provider is down", async () => {
    const t = newBackend();
    const { owner } = await configure(t, { requireSso: true });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("unreachable");
      }),
    );
    const save = (changes: Partial<typeof CONNECTION>) =>
      owner.action(api.sso.saveConnection, { ...CONNECTION, ...changes });
    await save({ requireSso: false });
    const stored = await t.run(async (ctx) => ctx.db.query("ssoConnections").first());
    expect(stored).toMatchObject({
      requireSso: false,
      tokenEndpoint: `${ISSUER}/token`,
      tokenAuthMethod: "client_secret_basic",
      clientSecret: expect.stringMatching(/^v1\./),
    });
    await save({ enabled: false });
    expect((await owner.query(api.sso.settings, {})).connection?.enabled).toBe(false);
    // Another issuer is read before it is stored.
    expect(await errorCode(save({ issuer: TENANT_ISSUER }))).toBe("VALIDATION_FAILED");
  });

  test("another issuer starts without account links or pending sign-ins; users stay", async () => {
    const t = newBackend();
    const { owner } = await configure(t);
    const jane = await signIn(t, "jane@example.com", { subject: "5" });
    if (jane.status !== "complete") throw new Error(JSON.stringify(jane));
    await t.mutation(api.sso.start, {
      email: "jane@example.com",
      redirectTo: `${STUDIO}/sign-in`,
    });
    const rows = () =>
      t.run(async (ctx) => ({
        accounts: (await ctx.db.query("ssoAccounts").collect()).length,
        requests: (await ctx.db.query("ssoAuthRequests").collect()).length,
      }));
    // The same issuer, written without its slash, changes nothing.
    await owner.action(api.sso.saveConnection, { ...CONNECTION, issuer: ISSUER });
    expect(await rows()).toEqual({ accounts: 1, requests: 1 });

    await owner.action(api.sso.saveConnection, { ...CONNECTION, issuer: TENANT_ISSUER });
    expect(await rows()).toEqual({ accounts: 0, requests: 0 });
    const audit = await t.run(async (ctx) =>
      ctx.db.query("instanceAuditLog").order("desc").first(),
    );
    expect(audit).toMatchObject({
      action: "sso.update",
      details: { issuer: TENANT_ISSUER, previousIssuer: ISSUER, unlinkedAccounts: 1 },
    });

    // The same subject at the new issuer is someone else; a verified email still links.
    const next = { issuer: TENANT_ISSUER };
    const other = await signIn(t, "omar@example.com", { ...next, subject: "5" });
    const again = await signIn(t, "jane@example.com", { ...next, subject: "6" });
    if (other.status !== "complete" || again.status !== "complete") throw new Error("refused");
    expect(other.tokens.userId).not.toBe(jane.tokens.userId);
    expect(again.tokens.userId).toBe(jane.tokens.userId);
  });

  test("removing the connection deletes its account links and pending sign-ins", async () => {
    const t = newBackend();
    const { owner } = await configure(t);
    await signIn(t, "jane@example.com");
    await t.mutation(api.sso.start, {
      email: "jane@example.com",
      redirectTo: `${STUDIO}/sign-in`,
    });
    await owner.mutation(api.sso.removeConnection, {});
    const left = await t.run(async (ctx) => [
      ...(await ctx.db.query("ssoAccounts").collect()),
      ...(await ctx.db.query("ssoAuthRequests").collect()),
    ]);
    expect(left).toEqual([]);
  });

  test("the sign-in page sees SSO only for the connection's domains", async () => {
    const t = newBackend();
    expect((await t.query(api.auth.methods, {})).sso).toBe(false);
    await configure(t);
    expect((await t.query(api.auth.methods, {})).sso).toBe(true);
    expect(await t.query(api.sso.lookup, { email: "jane@EXAMPLE.com" })).toEqual({
      name: "Example IdP",
    });
    expect(await t.query(api.sso.lookup, { email: "jane@other.com" })).toBeNull();
    expect(
      await errorCode(
        t.mutation(api.sso.start, { email: "jane@other.com", redirectTo: `${STUDIO}/sign-in` }),
      ),
    ).toBe("NOT_FOUND");
    expect(
      await errorCode(
        t.mutation(api.sso.start, { email: "jane@example.com", redirectTo: "https://evil.test/" }),
      ),
    ).toBe("FORBIDDEN");
  });
});

describe("SSO sign-in", () => {
  test("repeated starts for an email don't keep its owner from signing in", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); // The limit doesn't refill while the test runs.
    const t = newBackend();
    await configure(t);
    const begin = () =>
      t.mutation(api.sso.start, { email: "jane@example.com", redirectTo: `${STUDIO}/sign-in` });
    for (let index = 0; index < 20; index++) await begin();
    expect((await signIn(t, "jane@example.com")).status).toBe("complete");

    // Past the install's limit, a start replaces the oldest request instead of adding one.
    await t.run(async (ctx) => {
      await ctx.runMutation(components.rateLimiter.lib.rateLimit, {
        name: "ssoStart",
        config: { kind: "token bucket", rate: 600, period: MINUTE },
        count: 570,
      });
    });
    for (let index = 0; index < 15; index++) await begin();
    const pending = () =>
      t.run(async (ctx) => (await ctx.db.query("ssoAuthRequests").collect()).length);
    const before = await pending();
    for (let index = 0; index < 5; index++) await begin();
    expect(await pending()).toBe(before);
    expect((await signIn(t, "jane@example.com")).status).toBe("complete");
  });

  test("provisions a user just in time, with PKCE, and signs the same IdP account back in", async () => {
    const t = newBackend();
    await configure(t);
    const { authorize } = await callback(t, "jane@example.com");
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("redirect_uri")).toBe(
      "https://zelto-test.convex.site/sso/oidc/callback",
    );

    const first = await signIn(t, "jane@example.com");
    if (first.status !== "complete") throw new Error(JSON.stringify(first));
    expect(receivedVerifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const jane = t.withIdentity(sessionIdentity(first.tokens));
    expect(await jane.query(api.instance.me, {})).toMatchObject({
      userId: first.tokens.userId,
      username: "jane",
      role: "member",
    });

    const again = await signIn(t, "jane@example.com");
    if (again.status !== "complete") throw new Error(JSON.stringify(again));
    expect(again.tokens.userId).toBe(first.tokens.userId);
    const audit = await t.run(async (ctx) => ctx.db.query("instanceAuditLog").collect());
    expect(audit.map((row) => row.action)).toEqual(
      expect.arrayContaining(["sso.update", "user.provision", "sso.signIn"]),
    );
  });

  test("the first user of an empty install becomes its owner", async () => {
    const t = newBackend();
    await t.run(async (ctx) => {
      await ctx.db.insert("ssoConnections", {
        name: "Example IdP",
        issuer: ISSUER,
        clientId: CLIENT_ID,
        authorizationEndpoint: `${ISSUER}/authorize`,
        tokenEndpoint: `${ISSUER}/token`,
        jwksUri: `${ISSUER}/jwks`,
        tokenAuthMethod: "client_secret_post",
        domains: ["example.com"],
        defaultRole: "member",
        requireSso: false,
        trustEmail: false,
        enabled: true,
        updatedBy: "setup",
        updatedAt: 0,
      });
    });
    // client_secret_post without a stored secret: the stub's Basic check fails, so allow it here.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url = String(input instanceof Request ? input.url : input);
        if (url === `${ISSUER}/jwks`) {
          const jwk = { ...(await exportJWK(idpKey.publicKey)), kid: "idp-key", alg: "RS256" };
          return Response.json({ keys: [jwk] });
        }
        return Response.json({ id_token: nextIdToken });
      }),
    );
    const result = await signIn(t, "first@example.com");
    if (result.status !== "complete") throw new Error(JSON.stringify(result));
    const first = t.withIdentity(sessionIdentity(result.tokens));
    expect((await first.query(api.instance.me, {})).role).toBe("owner");
  });

  test("links to the user who already has the verified email", async () => {
    const t = newBackend();
    await configure(t);
    const existing = await signUp(t, "jane-local");
    await existing.mutation(api.instance.ensureMember, {});
    await t.run(async (ctx) => {
      await ctx.db.insert("authIdentities", {
        userId: existing.userId,
        method: "github",
        accountId: "42",
        email: "jane@example.com",
        lastSignInAt: 1,
      });
    });
    const result = await signIn(t, "jane@example.com");
    expect(result.status === "complete" && result.tokens.userId).toBe(existing.userId);
  });

  test("an unknown or replayed state is refused", async () => {
    const t = newBackend();
    await configure(t);
    const unknown = await t.fetch("/sso/oidc/callback?code=x&state=forged");
    expect(unknown.status).toBe(400);

    const { response, state } = await callback(t, "jane@example.com");
    expect(response.status).toBe(302);
    const replay = await t.fetch(`/sso/oidc/callback?code=idp-code&state=${state}`);
    expect(replay.status).toBe(400);
  });

  test("the one-time code only works with the tab's state", async () => {
    const t = newBackend();
    await configure(t);
    const { response } = await callback(t, "jane@example.com");
    const code = new URL(response.headers.get("Location") ?? "").searchParams.get("convexAuthCode");
    const result = await t.mutation(api.auth.completeSignInWithSso, {
      code: code ?? "",
      state: "another-tab",
    });
    expect(result).toEqual({ status: "error", userError: { error: "INVALID_CODE" } });
  });

  test("rejects an id_token with the wrong nonce", async () => {
    const t = newBackend();
    await configure(t);
    expect(await callbackError(t, "jane@example.com", { nonce: "replayed" })).toBe(
      "INVALID_ID_TOKEN",
    );
  });

  test("rejects an id_token signed by another key", async () => {
    const t = newBackend();
    await configure(t);
    expect(await callbackError(t, "jane@example.com", { key: otherKey })).toBe("INVALID_ID_TOKEN");
  });

  test("rejects an id_token for another audience", async () => {
    const t = newBackend();
    await configure(t);
    expect(await callbackError(t, "jane@example.com", { audience: "someone-else" })).toBe(
      "INVALID_ID_TOKEN",
    );
  });

  test("rejects an unverified email, and one outside the connection's domains", async () => {
    const t = newBackend();
    await configure(t);
    expect(await callbackError(t, "jane@example.com", { claims: { email_verified: false } })).toBe(
      "EMAIL_NOT_VERIFIED",
    );
    expect(
      await callbackError(t, "jane@example.com", { claims: { email: "jane@evil.test" } }),
    ).toBe("DOMAIN_NOT_ALLOWED");
    expect(await t.run(async (ctx) => ctx.db.query("ssoAccounts").collect())).toEqual([]);
  });
});

describe("domain-enforced SSO", () => {
  test("refuses password sign-in for usernames in an SSO-only domain; owners are exempt", async () => {
    const t = newBackend();
    const { owner } = await configure(t);
    const jane = await signUp(t, "jane@example.com");
    await jane.mutation(api.instance.ensureMember, {});
    await signUp(t, "bob");

    await owner.action(api.sso.saveConnection, {
      name: "Example IdP",
      issuer: ISSUER,
      clientId: CLIENT_ID,
      domains: ["example.com"],
      defaultRole: "member",
      requireSso: true,
      trustEmail: false,
      enabled: true,
    });
    expect(
      await errorCode(
        t.mutation(api.auth.signInWithUsernamePassword, {
          username: "jane@example.com",
          password: TEST_PASSWORD,
        }),
      ),
    ).toBe("FORBIDDEN");
    const bob = await t.mutation(api.auth.signInWithUsernamePassword, {
      username: "bob",
      password: TEST_PASSWORD,
    });
    expect(bob.status).toBe("complete");
    const ownerAgain = await t.mutation(api.auth.signInWithUsernamePassword, {
      username: "owner",
      password: TEST_PASSWORD,
    });
    expect(ownerAgain.status).toBe("complete");
    // SSO itself still works for the domain.
    expect((await signIn(t, "jane@example.com")).status).toBe("complete");
  });

  test("a first email-link sign-in for an address in the domain is refused", async () => {
    const { registerEmail, registerResendStub, sentEmails } = await vi.importActual<EmailTesting>(
      "@convex-dev/auth/components/email/test",
    );
    const t = newBackend();
    registerEmail(t);
    registerResendStub(t);
    await configure(t, { requireSso: true });
    const visitor = t.withRequestMetadata({ ip: "203.0.113.7" });
    const openLink = async (email: string) => {
      const sent = await visitor.mutation(api.auth.sendEmailMagicLink, { email });
      if (!sent.success) throw new Error(JSON.stringify(sent));
      const mail = (await sentEmails(t)).at(-1);
      const emailCode = /[?&]code=([^\s"&]+)/.exec(mail?.text ?? mail?.html ?? "")?.[1] ?? "";
      return await visitor.mutation(api.auth.signInWithEmailMagicLink, {
        emailCode,
        browserSecret: sent.browserSecret,
      });
    };
    expect(await errorCode(openLink("Jane@example.com"))).toBe("FORBIDDEN");
    const identities = await t.run(async (ctx) => ctx.db.query("authIdentities").collect());
    expect(identities.some((identity) => identity.method === "emailMagicLink")).toBe(false);
    // An address outside the domain still signs in with a link.
    expect((await openLink("jane@example.org")).status).toBe("complete");
  });

  test.each([
    ["requiring SSO", {}, { requireSso: true }],
    ["adding the domain", { requireSso: true, domains: ["example.org"] }, { requireSso: true }],
    ["enabling the connection", { requireSso: true, enabled: false }, { requireSso: true }],
  ])("%s signs out the people it covers, except instance owners", async (_how, from, to) => {
    const t = newBackend();
    const { owner } = await configure(t, from);
    const jane = await signUp(t, "jane@example.com");
    const provider = await signUp(t, "sam");
    const bob = await signUp(t, "bob");
    const ownerId = (await owner.query(api.instance.me, {})).userId;
    await t.run(async (ctx) => {
      for (const userId of [provider.userId, ownerId]) {
        await ctx.db.insert("authIdentities", {
          userId,
          method: "github",
          accountId: userId,
          email: `${userId}@example.com`,
          lastSignInAt: 1,
        });
      }
    });

    vi.useFakeTimers();
    await owner.action(api.sso.saveConnection, { ...CONNECTION, ...to });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    vi.useRealTimers();
    expect(await errorCode(jane.query(api.instance.me, {}))).toBe("UNAUTHENTICATED");
    expect(await errorCode(provider.query(api.instance.me, {}))).toBe("UNAUTHENTICATED");
    expect((await bob.query(api.instance.me, {})).userId).toBe(bob.userId);
    expect((await owner.query(api.instance.me, {})).role).toBe("owner");
  });

  test("a person whose sessions can't be ended doesn't keep the others signed in", async () => {
    const t = newBackend();
    const { owner } = await configure(t);
    const broken = await signUp(t, "broken@example.com");
    const jane = await signUp(t, "jane@example.com");
    await t.run(async (ctx) => {
      for (let index = 0; index < 2; index++) {
        // Two SCIM resources for one person: reading "the" one throws.
        await ctx.db.insert("scimUsers", {
          userId: broken.userId,
          userName: "broken@example.com",
          userNameKey: "broken@example.com",
          emails: [],
          active: true,
          updatedAt: 0,
        });
      }
    });
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    await owner.action(api.sso.saveConnection, { ...CONNECTION, requireSso: true });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    vi.useRealTimers();
    expect(await errorCode(jane.query(api.instance.me, {}))).toBe("UNAUTHENTICATED");
  });

  test("the upgrade job ends password sessions and keeps the ones started with SSO", async () => {
    const t = newBackend();
    const { owner } = await configure(t);
    const passwordJane = await signUp(t, "jane@example.com");
    const bob = await signUp(t, "bob");
    await t.run(async (ctx) => {
      await ctx.db.insert("authIdentities", {
        userId: passwordJane.userId,
        method: "github",
        accountId: "42",
        email: "jane@example.com",
        lastSignInAt: 1,
      });
    });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 60_000 });
    const signedIn = await signIn(t, "jane@example.com");
    if (signedIn.status !== "complete") throw new Error(JSON.stringify(signedIn));
    expect(signedIn.tokens.userId).toBe(passwordJane.userId);
    const ssoJane = t.withIdentity(sessionIdentity(signedIn.tokens));
    const run = async () => {
      vi.useFakeTimers();
      await t.mutation(internal.sso.endOtherSessions, {});
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      vi.useRealTimers();
    };
    await run();
    expect((await passwordJane.query(api.instance.me, {})).userId).toBe(passwordJane.userId);

    await t.run(async (ctx) => {
      const connection = await ctx.db.query("ssoConnections").first();
      if (connection) await ctx.db.patch(connection._id, { requireSso: true });
    });
    for (let times = 0; times < 2; times++) {
      await run();
      expect(await errorCode(passwordJane.query(api.instance.me, {}))).toBe("UNAUTHENTICATED");
      expect((await ssoJane.query(api.instance.me, {})).userId).toBe(passwordJane.userId);
      expect((await bob.query(api.instance.me, {})).userId).toBe(bob.userId);
      expect((await owner.query(api.instance.me, {})).role).toBe("owner");
    }
  });

  test("the upgrade job deletes account links made at another issuer", async () => {
    const t = newBackend();
    await configure(t);
    await signIn(t, "jane@example.com");
    const old = await signUp(t, "omar");
    await t.run(async (ctx) => {
      const connection = await ctx.db.query("ssoConnections").first();
      if (!connection) throw new Error("no connection");
      await ctx.db.insert("ssoAccounts", {
        connectionId: connection._id,
        subject: "5",
        userId: old.userId,
        email: "omar@example.com",
      });
      await ctx.db.insert("authIdentities", {
        userId: old.userId,
        method: "sso",
        accountId: `${NEW_ISSUER}#5`,
        email: "omar@example.com",
        lastSignInAt: 1,
      });
    });
    for (let times = 0; times < 2; times++) {
      await t.mutation(internal.sso.forgetOldAccounts, {});
      const left = await t.run(async (ctx) => ctx.db.query("ssoAccounts").collect());
      expect(left.map((account) => account.email)).toEqual(["jane@example.com"]);
    }
  });

  test("saving an unchanged rule leaves sessions open", async () => {
    const t = newBackend();
    const { owner } = await configure(t, { requireSso: true });
    const signedIn = await signIn(t, "jane@example.com");
    if (signedIn.status !== "complete") throw new Error(JSON.stringify(signedIn));
    const jane = t.withIdentity(sessionIdentity(signedIn.tokens));
    vi.useFakeTimers();
    await owner.action(api.sso.saveConnection, { ...CONNECTION, requireSso: true });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    vi.useRealTimers();
    expect((await jane.query(api.instance.me, {})).userId).toBe(signedIn.tokens.userId);
  });

  test("a new password account named after an SSO-only address is signed out at once", async () => {
    const t = newBackend();
    await configure(t, { requireSso: true });
    vi.useFakeTimers();
    const squatter = await signUp(t, "ceo@example.com");
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    vi.useRealTimers();
    expect(await errorCode(squatter.query(api.instance.me, {}))).toBe("UNAUTHENTICATED");
  });
});
