import { afterEach, describe, expect, test, vi } from "vitest";
import {
  type Backend,
  errorCode,
  newBackend,
  type SessionClient,
  setupProject,
  signUp,
  TEST_PASSWORD,
} from "../test/setup";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";

const PATCH_OP = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
const CONNECTION = {
  name: "Example IdP",
  issuer: "https://idp.example.test",
  clientId: "zelto-client",
  authorizationEndpoint: "https://idp.example.test/authorize",
  tokenEndpoint: "https://idp.example.test/token",
  jwksUri: "https://idp.example.test/jwks",
  tokenAuthMethod: "none" as const,
  domains: ["example.com"],
  defaultRole: "member" as const,
  requireSso: false,
  trustEmail: false,
  enabled: true,
  updatedBy: "setup",
  updatedAt: 0,
};

afterEach(() => {
  vi.unstubAllEnvs();
});

async function setup() {
  const t = newBackend();
  const { owner, projectId } = await setupProject(t);
  const { token } = await owner.mutation(api.scim.createToken, { name: "Okta" });
  const scim = async (method: string, path: string, body?: unknown, bearer = token) => {
    const response = await t.fetch(`/scim/v2${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${bearer}`,
        ...(body === undefined ? {} : { "Content-Type": "application/scim+json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  return { t, owner, projectId, token, scim };
}

async function membership(t: Backend, projectId: Id<"projects">, userId: string) {
  return await t.run(async (ctx) => {
    const member = await ctx.db
      .query("projectMembers")
      .withIndex("by_project_user", (q) => q.eq("projectId", projectId).eq("userId", userId))
      .unique();
    const role = member ? await ctx.db.get(member.roleId) : null;
    return role?.key ?? null;
  });
}

/** Records `email` as verified for the user, as a sign-in with a provider or an email link does. */
async function verifyEmail(t: Backend, userId: string, email: string) {
  await t.run(async (ctx) => {
    await ctx.db.insert("authIdentities", {
      userId,
      method: "github",
      accountId: email,
      email,
      lastSignInAt: 1,
    });
  });
}

/** Runs `call`, then the jobs it scheduled. */
async function withJobs<T>(t: Backend, call: () => Promise<T>): Promise<T> {
  vi.useFakeTimers();
  try {
    const result = await call();
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    return result;
  } finally {
    vi.useRealTimers();
  }
}

const byUserName = (userName: string) =>
  `/Users?filter=${encodeURIComponent(`userName eq "${userName}"`)}`;

describe("SCIM token auth", () => {
  test("requires a valid, unrevoked SCIM token", async () => {
    const { owner, scim, token } = await setup();
    expect((await scim("GET", "/ServiceProviderConfig")).status).toBe(200);
    expect((await scim("GET", "/Users/%E0%A4%A")).status).toBe(400);
    expect((await scim("GET", "/Users", undefined, "zscim_wrong-token-value")).status).toBe(401);
    expect((await scim("GET", "/Users", undefined, "zlt_an-api-token")).status).toBe(401);
    const missing = await scim("GET", "/Users", undefined, "");
    expect(missing.status).toBe(401);
    expect(missing.body.schemas).toEqual(["urn:ietf:params:scim:api:messages:2.0:Error"]);

    const { tokens } = await owner.query(api.scim.settings, {});
    expect(tokens).toHaveLength(1);
    expect(JSON.stringify(tokens)).not.toContain(token);
    await owner.mutation(api.scim.revokeToken, { tokenId: tokens[0]?._id as Id<"scimTokens"> });
    expect((await scim("GET", "/Users")).status).toBe(401);
  });

  test("only instance owners manage SCIM tokens", async () => {
    const { t } = await setup();
    const member = await signUp(t, "member");
    await member.mutation(api.instance.ensureMember, {});
    expect(await errorCode(member.mutation(api.scim.createToken, { name: "x" }))).toBe("FORBIDDEN");
  });

  test("deactivating the token's creator revokes it, so it can't reactivate them", async () => {
    const { t, owner } = await setup();
    const second = await signUp(t, "second-owner");
    await second.mutation(api.instance.ensureMember, {});
    await t.run(async (ctx) => {
      const row = await ctx.db
        .query("instanceMembers")
        .withIndex("by_user", (q) => q.eq("userId", second.userId))
        .unique();
      if (row) await ctx.db.patch(row._id, { role: "owner" });
    });
    const { token } = await second.mutation(api.scim.createToken, { name: "Kept copy" });
    const call = (method: string, path: string, body?: unknown) =>
      t.fetch(`/scim/v2${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/scim+json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    expect((await call("GET", "/Users")).status).toBe(200);

    await owner.mutation(api.organization.deactivate, { userId: second.userId });
    const reactivate = await call("PATCH", `/Users/${second.userId}`, {
      schemas: [PATCH_OP],
      Operations: [{ op: "replace", path: "active", value: true }],
    });
    expect(reactivate.status).toBe(401);
    const deactivated = await t.run(async (ctx) => {
      const row = await ctx.db
        .query("instanceMembers")
        .withIndex("by_user", (q) => q.eq("userId", second.userId))
        .unique();
      return row?.deactivatedAt !== undefined;
    });
    expect(deactivated).toBe(true);
  });
});

describe("SCIM Users", () => {
  test("create, filter by userName, uniqueness, replace", async () => {
    const { t, scim } = await setup();
    const created = await scim("POST", "/Users", {
      schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
      userName: "jane@example.com",
      externalId: "00u1",
      name: { givenName: "Jane", familyName: "Doe" },
      emails: [{ value: "Jane@Example.com", type: "work", primary: true }],
      active: true,
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      userName: "jane@example.com",
      externalId: "00u1",
      active: true,
      name: { givenName: "Jane", familyName: "Doe" },
    });
    const id: string = created.body.id;
    const username = await t.run(async (ctx) =>
      ctx.db
        .query("instanceMembers")
        .withIndex("by_user", (q) => q.eq("userId", id))
        .unique(),
    );
    expect(username?.role).toBe("member");

    const found = await scim(
      "GET",
      `/Users?filter=${encodeURIComponent('userName eq "JANE@example.com"')}`,
    );
    expect(found.body.totalResults).toBe(1);
    expect(found.body.Resources[0].id).toBe(id);
    const none = await scim("GET", `/Users?filter=${encodeURIComponent('userName eq "nobody"')}`);
    expect(none.body).toMatchObject({ totalResults: 0, Resources: [] });
    const bad = await scim("GET", `/Users?filter=${encodeURIComponent('title co "x"')}`);
    expect(bad).toMatchObject({ status: 400, body: { scimType: "invalidFilter" } });

    const duplicate = await scim("POST", "/Users", { userName: "jane@example.com" });
    expect(duplicate).toMatchObject({ status: 409, body: { scimType: "uniqueness" } });
    expect((await scim("POST", "/Users", { userName: "owner" })).status).toBe(409);

    const replaced = await scim("PUT", `/Users/${id}`, {
      userName: "jane.doe@example.com",
      displayName: "Jane D.",
      emails: [{ value: "jane.doe@example.com", primary: true }],
      active: true,
    });
    expect(replaced.body).toMatchObject({
      userName: "jane.doe@example.com",
      displayName: "Jane D.",
    });
    expect(replaced.body.externalId).toBeUndefined();
  });

  test("PATCH active=false deactivates; reactivation restores group access", async () => {
    const { t, projectId, scim } = await setup();
    const bob: SessionClient = await signUp(t, "bob");
    await bob.mutation(api.instance.ensureMember, {});
    await verifyEmail(t, bob.userId, "bob@example.com");
    const group = await scim("POST", "/Groups", {
      displayName: "zelto:demo:viewer",
      members: [{ value: bob.userId }],
    });
    expect(group.status).toBe(201);
    expect(await membership(t, projectId, bob.userId)).toBe("viewer");

    // Entra ID's PATCH style: capitalized op, string boolean.
    const patched = await withJobs(t, () =>
      scim("PATCH", `/Users/${bob.userId}`, {
        schemas: [PATCH_OP],
        Operations: [{ op: "Replace", path: "active", value: "False" }],
      }),
    );
    expect(patched).toMatchObject({ status: 200, body: { active: false } });
    expect(await membership(t, projectId, bob.userId)).toBeNull();
    expect(await errorCode(bob.query(api.instance.me, {}))).toBe("UNAUTHENTICATED");
    expect(
      await errorCode(
        t.mutation(api.auth.signInWithUsernamePassword, {
          username: "bob",
          password: TEST_PASSWORD,
        }),
      ),
    ).toBe("FORBIDDEN");
    const audit = await t.run(async (ctx) => ctx.db.query("auditLog").collect());
    expect(audit.filter((row) => row.targetId === bob.userId).map((row) => row.action)).toEqual([
      "member.join",
      "member.remove",
    ]);

    // Okta's PATCH style: no path, an object value.
    await scim("PATCH", `/Users/${bob.userId}`, {
      schemas: [PATCH_OP],
      Operations: [{ op: "replace", value: { active: true } }],
    });
    expect(await membership(t, projectId, bob.userId)).toBe("viewer");
    const again = await t.mutation(api.auth.signInWithUsernamePassword, {
      username: "bob",
      password: TEST_PASSWORD,
    });
    expect(again.status).toBe("complete");
  });

  test("DELETE deprovisions: 404 for SCIM, the user record stays deactivated", async () => {
    const { t, scim } = await setup();
    const created = await scim("POST", "/Users", { userName: "temp@example.com" });
    const id: string = created.body.id;
    expect((await scim("DELETE", `/Users/${id}`)).status).toBe(204);
    expect((await scim("GET", `/Users/${id}`)).status).toBe(404);
    const record = await t.run(async (ctx) => {
      const user = await ctx.db.get(id as Id<"users">);
      const member = await ctx.db
        .query("instanceMembers")
        .withIndex("by_user", (q) => q.eq("userId", id))
        .unique();
      return { user: user !== null, deactivated: member?.deactivatedAt !== undefined };
    });
    expect(record).toEqual({ user: true, deactivated: true });
  });

  test("the last active instance owner can't be deprovisioned", async () => {
    const { t, owner, scim } = await setup();
    const me = await owner.query(api.instance.me, {});
    await verifyEmail(t, me.userId, "owner@example.com");
    const result = await scim("PATCH", `/Users/${me.userId}`, {
      schemas: [PATCH_OP],
      Operations: [{ op: "replace", path: "active", value: false }],
    });
    expect(result.status).toBe(409);
    expect((await owner.query(api.instance.me, {})).role).toBe("owner");
  });
});

describe("accounts that joined before provisioning", () => {
  /** Someone who signed up with the username `cfo@example.com` and nothing else. */
  async function withUsernameOnly() {
    const context = await setup();
    const person = await signUp(context.t, "cfo@example.com");
    await person.mutation(api.instance.ensureMember, {});
    return { ...context, person };
  }

  test("a username alone matches nobody and gets no role", async () => {
    const { projectId, scim, person, t } = await withUsernameOnly();
    const id = person.userId;
    expect((await scim("GET", byUserName("cfo@example.com"))).body.totalResults).toBe(0);
    for (const filter of ['emails.value eq "cfo@example.com"', `id eq "${id}"`]) {
      const found = await scim("GET", `/Users?filter=${encodeURIComponent(filter)}`);
      expect(found.body.totalResults).toBe(0);
    }
    const everyone = await scim("GET", "/Users");
    expect(everyone.body.Resources.map((user: { id: string }) => user.id)).not.toContain(id);

    expect((await scim("GET", `/Users/${id}`)).status).toBe(404);
    expect((await scim("PUT", `/Users/${id}`, { userName: "cfo@example.com" })).status).toBe(404);
    const patch = {
      schemas: [PATCH_OP],
      Operations: [{ op: "replace", path: "active", value: false }],
    };
    expect((await scim("PATCH", `/Users/${id}`, patch)).status).toBe(404);
    expect((await scim("DELETE", `/Users/${id}`)).status).toBe(404);

    const members = [{ value: id }];
    const created = await scim("POST", "/Groups", { displayName: "zelto:demo:admin", members });
    expect(created.status).toBe(400);
    const group = await scim("POST", "/Groups", { displayName: "zelto:demo:admin" });
    const added = await scim("PATCH", `/Groups/${group.body.id}`, {
      schemas: [PATCH_OP],
      Operations: [{ op: "add", path: "members", value: members }],
    });
    expect(added.status).toBe(400);
    expect(await membership(t, projectId, id)).toBeNull();
    expect(await errorCode(person.query(api.members.list, { projectId }))).toBe("NOT_FOUND");

    const post = await scim("POST", "/Users", { userName: "cfo@example.com" });
    expect(post).toMatchObject({ status: 409, body: { scimType: "uniqueness" } });
    expect(post.body.detail).toContain("instance owner");
  });

  test("a verified email matches, whatever its case, and keeps the person's username", async () => {
    const { t, projectId, scim } = await setup();
    const jane = await signUp(t, "jane-local");
    await jane.mutation(api.instance.ensureMember, {});
    await verifyEmail(t, jane.userId, "jane@example.com");

    const found = await scim("GET", byUserName("Jane@Example.com"));
    expect(found.body.Resources).toMatchObject([{ id: jane.userId, userName: "jane@example.com" }]);
    expect((await scim("POST", "/Users", { userName: "jane@example.com" })).status).toBe(409);
    // The first write has to be about the address that matched.
    expect((await scim("PUT", `/Users/${jane.userId}`, { userName: "x@example.com" })).status).toBe(
      404,
    );
    const taken = await scim("PUT", `/Users/${jane.userId}`, {
      userName: "jane@example.com",
      externalId: "00u7",
    });
    expect(taken).toMatchObject({ status: 200, body: { externalId: "00u7" } });
    await scim("POST", "/Groups", {
      displayName: "zelto:demo:editor",
      members: [{ value: jane.userId }],
    });
    expect(await membership(t, projectId, jane.userId)).toBe("editor");
    expect((await jane.query(api.instance.me, {})).username).toBe("jane-local");
  });

  test("a chosen username is never shown as the userName of a verified account", async () => {
    const { t, scim } = await setup();
    const person = await signUp(t, "cfo@example.com");
    await person.mutation(api.instance.ensureMember, {});
    await verifyEmail(t, person.userId, "someone@example.org");
    expect((await scim("GET", byUserName("cfo@example.com"))).body.totalResults).toBe(0);
    const everyone = await scim("GET", "/Users");
    expect(JSON.stringify(everyone.body)).not.toContain("cfo@example.com");
    // Managed by its own address, it still doesn't answer to the username.
    await scim("PUT", `/Users/${person.userId}`, { userName: "someone@example.org" });
    expect((await scim("GET", byUserName("cfo@example.com"))).body.totalResults).toBe(0);
  });

  test("the next sync finds an account an instance owner linked", async () => {
    const { t, owner, projectId, scim, person } = await withUsernameOnly();
    const link = { userId: person.userId, userName: "cfo@example.com" };
    await owner.mutation(api.organization.linkToScim, link);
    const found = await scim("GET", byUserName("cfo@example.com"));
    expect(found.body.Resources).toMatchObject([{ id: person.userId, active: true }]);
    const saved = await scim("PUT", `/Users/${person.userId}`, {
      userName: "cfo@example.com",
      emails: [{ value: "cfo@example.com", primary: true }],
    });
    expect(saved.status).toBe(200);
    await scim("POST", "/Groups", {
      displayName: "zelto:demo:editor",
      members: [{ value: person.userId }],
    });
    expect(await membership(t, projectId, person.userId)).toBe("editor");

    expect(await errorCode(owner.mutation(api.organization.linkToScim, link))).toBe("CONFLICT");
    const { members } = await owner.query(api.organization.members, {});
    expect(members.find((member) => member.userId === person.userId)).toMatchObject({
      scim: true,
      scimUsername: true,
    });
    expect(
      await errorCode(owner.mutation(api.organization.freeUsername, { userId: person.userId })),
    ).toBe("CONFLICT");
    const audit = await t.run(async (ctx) => ctx.db.query("instanceAuditLog").collect());
    expect(audit.find((row) => row.action === "user.scimLink")).toMatchObject({
      targetId: person.userId,
      details: { userName: "cfo@example.com" },
    });
  });

  test("a linked account is still found by its verified email until the first sync", async () => {
    const { t, owner, scim } = await setup();
    const jane = await signUp(t, "jane-local");
    await jane.mutation(api.instance.ensureMember, {});
    await verifyEmail(t, jane.userId, "jane@example.com");
    await owner.mutation(api.organization.linkToScim, {
      userId: jane.userId,
      userName: "jane-local",
    });
    expect((await scim("GET", byUserName("jane@example.com"))).body.totalResults).toBe(1);
    await scim("PUT", `/Users/${jane.userId}`, { userName: "jane.doe@example.com" });
    // From then on the identity provider's own userName counts: the old address may move on.
    expect((await scim("GET", byUserName("jane@example.com"))).body.totalResults).toBe(0);
    expect((await scim("GET", byUserName("jane.doe@example.com"))).body.totalResults).toBe(1);
  });

  test("freeing the username lets provisioning create the person's own account", async () => {
    const { t, owner, projectId, scim, person } = await withUsernameOnly();
    const freed = await owner.mutation(api.organization.freeUsername, { userId: person.userId });
    expect(freed).toEqual({ username: "cfo-2" });
    expect((await person.query(api.instance.me, {})).username).toBe("cfo-2");
    const signedIn = await t.mutation(api.auth.signInWithUsernamePassword, {
      username: "cfo-2",
      password: TEST_PASSWORD,
    });
    expect(signedIn.status).toBe("complete");

    const created = await scim("POST", "/Users", { userName: "cfo@example.com" });
    expect(created.status).toBe(201);
    expect(created.body.id).not.toBe(person.userId);
    await scim("POST", "/Groups", {
      displayName: "zelto:demo:admin",
      members: [{ value: created.body.id }],
    });
    expect(await membership(t, projectId, created.body.id)).toBe("admin");
    expect(await membership(t, projectId, person.userId)).toBeNull();
    const audit = await t.run(async (ctx) => ctx.db.query("instanceAuditLog").collect());
    expect(audit.find((row) => row.action === "user.freeUsername")).toMatchObject({
      targetId: person.userId,
      details: { from: "cfo@example.com", to: "cfo-2" },
    });
  });

  test("an account is linked by the provider's userName, unless another account has it", async () => {
    const { t, owner, scim } = await setup();
    const jane = await signUp(t, "jane");
    await jane.mutation(api.instance.ensureMember, {});
    const other = await signUp(t, "taken-name");
    await other.mutation(api.instance.ensureMember, {});
    await verifyEmail(t, other.userId, "verified@example.com");
    await scim("POST", "/Users", { userName: "provisioned@example.com" });
    const link = (userName: string) =>
      owner.mutation(api.organization.linkToScim, { userId: jane.userId, userName });
    for (const name of ["Taken-Name", "Verified@example.com", "provisioned@example.com"]) {
      expect(await errorCode(link(name))).toBe("CONFLICT");
    }
    expect(await errorCode(link("  "))).toBe("VALIDATION_FAILED");

    await link(" jane.doe@example.com ");
    const found = await scim("GET", byUserName("Jane.Doe@example.com"));
    expect(found.body.Resources).toMatchObject([{ id: jane.userId }]);
    const body = { userName: "Jane.Doe@example.com" };
    expect((await scim("POST", "/Users", body)).status).toBe(409);
    expect((await scim("PUT", `/Users/${jane.userId}`, body)).status).toBe(200);
    expect((await jane.query(api.instance.me, {})).username).toBe("jane");
  });

  test("the member list suggests a verified email, else the username, for linking", async () => {
    const { t, owner } = await withUsernameOnly();
    const jane = await signUp(t, "jane");
    await jane.mutation(api.instance.ensureMember, {});
    await verifyEmail(t, jane.userId, "jane@example.com");
    const { members } = await owner.query(api.organization.members, {});
    const suggestion = (username: string) =>
      members.find((member) => member.username === username)?.suggestedUserName;
    expect(suggestion("jane")).toBe("jane@example.com");
    expect(suggestion("cfo@example.com")).toBe("cfo@example.com");
  });

  test("unlinking takes an account back from SCIM", async () => {
    const { t, owner, projectId, scim, person } = await withUsernameOnly();
    const args = { userId: person.userId };
    expect(await errorCode(owner.mutation(api.organization.unlinkFromScim, args))).toBe("CONFLICT");
    await owner.mutation(api.organization.linkToScim, { ...args, userName: "cfo@example.com" });
    await scim("PUT", `/Users/${person.userId}`, {
      userName: "cfo@example.com",
      emails: [{ value: "cfo@example.com", primary: true }],
    });
    await scim("POST", "/Groups", {
      displayName: "zelto:demo:admin",
      members: [{ value: person.userId }],
    });
    expect(await membership(t, projectId, person.userId)).toBe("admin");
    await t.run(async (ctx) => {
      const connectionId = await ctx.db.insert("ssoConnections", CONNECTION);
      await ctx.db.insert("ssoAccounts", {
        connectionId,
        subject: "5",
        userId: person.userId,
        email: "cfo@example.com",
      });
      await ctx.db.insert("authIdentities", {
        userId: person.userId,
        method: "sso",
        accountId: `${CONNECTION.issuer}#5`,
        email: "cfo@example.com",
        lastSignInAt: 1,
      });
    });

    await owner.mutation(api.organization.unlinkFromScim, args);
    expect(await membership(t, projectId, person.userId)).toBeNull();
    expect(await errorCode(person.query(api.instance.me, {}))).toBe("UNAUTHENTICATED");
    expect((await scim("GET", byUserName("cfo@example.com"))).body.totalResults).toBe(0);
    const activate = {
      schemas: [PATCH_OP],
      Operations: [{ op: "replace", path: "active", value: true }],
    };
    expect((await scim("PATCH", `/Users/${person.userId}`, activate)).status).toBe(404);
    const left = await t.run(async (ctx) => [
      ...(await ctx.db.query("ssoAccounts").collect()),
      ...(await ctx.db.query("scimUsers").collect()),
      ...(await ctx.db.query("scimGroupMembers").collect()),
    ]);
    expect(left).toEqual([]);
    const audit = await t.run(async (ctx) => ctx.db.query("instanceAuditLog").collect());
    expect(audit.find((row) => row.action === "user.scimUnlink")).toMatchObject({
      targetId: person.userId,
      details: { userName: "cfo@example.com" },
    });

    // The account itself stays, and its username can go to the person SCIM means.
    const signedIn = await t.mutation(api.auth.signInWithUsernamePassword, {
      username: "cfo@example.com",
      password: TEST_PASSWORD,
    });
    expect(signedIn.status).toBe("complete");
    await owner.mutation(api.organization.freeUsername, args);
    expect((await scim("POST", "/Users", { userName: "cfo@example.com" })).status).toBe(201);
  });

  test("the member list marks SCIM accounts whose names the person never verified", async () => {
    const { t, owner, scim, person } = await withUsernameOnly();
    const jane = await signUp(t, "jane");
    await jane.mutation(api.instance.ensureMember, {});
    await verifyEmail(t, jane.userId, "jane@example.com");
    await scim("PUT", `/Users/${jane.userId}`, { userName: "Jane@example.com" });
    const created = await scim("POST", "/Users", { userName: "new@example.com" });
    const marked = async () => {
      const { members } = await owner.query(api.organization.members, {});
      return members.filter((member) => member.scimUnverified).map((member) => member.userId);
    };
    expect(await marked()).toEqual([]);
    await owner.mutation(api.organization.linkToScim, {
      userId: person.userId,
      userName: "cfo@example.com",
    });
    expect(await marked()).toEqual([person.userId]);
    expect(created.status).toBe(201);
    await verifyEmail(t, person.userId, "cfo@example.com");
    expect(await marked()).toEqual([]);
  });

  test("someone SCIM knows only through a group can be deactivated and deleted, no more", async () => {
    const { t, projectId, scim, person } = await withUsernameOnly();
    const id = person.userId;
    const group = await scim("POST", "/Groups", { displayName: "zelto:demo:editor" });
    const joinGroup = () =>
      t.run(async (ctx) => {
        const role = await ctx.db
          .query("roles")
          .withIndex("by_project_key", (q) => q.eq("projectId", projectId).eq("key", "editor"))
          .unique();
        await ctx.db.insert("scimGroupMembers", { groupId: group.body.id, userId: id });
        await ctx.db.insert("scimMemberships", { projectId, userId: id });
        if (role)
          await ctx.db.insert("projectMembers", { projectId, userId: id, roleId: role._id });
      });
    await joinGroup();
    const patch = (...Operations: object[]) =>
      scim("PATCH", `/Users/${id}`, { schemas: [PATCH_OP], Operations });
    const off = { op: "Replace", path: "active", value: "False" };
    expect((await scim("GET", `/Users/${id}`)).status).toBe(404);
    expect((await scim("PUT", `/Users/${id}`, { userName: "x", active: false })).status).toBe(404);
    expect((await patch({ op: "replace", path: "active", value: true })).status).toBe(404);
    expect((await patch(off, { op: "replace", path: "userName", value: "x" })).status).toBe(404);
    expect((await patch({ op: "replace", value: {} })).status).toBe(404);
    expect(await membership(t, projectId, id)).toBe("editor");

    const deactivated = await withJobs(t, () => patch(off));
    expect(deactivated).toMatchObject({ status: 200, body: { id, active: false } });
    expect(JSON.stringify(deactivated.body)).not.toContain("cfo@example.com");
    expect(await membership(t, projectId, id)).toBeNull();
    expect(await errorCode(person.query(api.instance.me, {}))).toBe("UNAUTHENTICATED");

    expect((await scim("DELETE", `/Users/${id}`)).status).toBe(204);
    const rows = await t.run(async (ctx) => ctx.db.query("scimGroupMembers").collect());
    expect(rows).toEqual([]);
    expect((await scim("DELETE", `/Users/${id}`)).status).toBe(404);
  });

  test("only instance owners link and unlink accounts and free usernames", async () => {
    const { t, person } = await withUsernameOnly();
    const admin = await signUp(t, "admin");
    await admin.mutation(api.instance.ensureMember, {});
    await t.run(async (ctx) => {
      const row = await ctx.db
        .query("instanceMembers")
        .withIndex("by_user", (q) => q.eq("userId", admin.userId))
        .unique();
      if (row) await ctx.db.patch(row._id, { role: "admin" });
    });
    const args = { userId: person.userId };
    const link = { ...args, userName: "cfo@example.com" };
    expect(await errorCode(admin.mutation(api.organization.linkToScim, link))).toBe("FORBIDDEN");
    expect(await errorCode(admin.mutation(api.organization.unlinkFromScim, args))).toBe(
      "FORBIDDEN",
    );
    expect(await errorCode(admin.mutation(api.organization.freeUsername, args))).toBe("FORBIDDEN");
  });
});

describe("SCIM and required SSO", () => {
  async function requireSso(t: Backend) {
    await t.run(async (ctx) => {
      await ctx.db.insert("ssoConnections", { ...CONNECTION, requireSso: true });
    });
  }

  test("someone with several verified emails is named by the one asked for, else the work one", async () => {
    const { t, scim } = await setup();
    await t.run(async (ctx) => {
      await ctx.db.insert("ssoConnections", CONNECTION);
    });
    const jane = await signUp(t, "jane");
    await jane.mutation(api.instance.ensureMember, {});
    await verifyEmail(t, jane.userId, "jane@home.test");
    await verifyEmail(t, jane.userId, "jane@example.com");
    const read = await scim("GET", `/Users/${jane.userId}`);
    expect(read.body.userName).toBe("jane@example.com");
    const asked = await scim("GET", byUserName("Jane@home.test"));
    expect(asked.body.Resources).toMatchObject([{ id: jane.userId, userName: "jane@home.test" }]);

    // A PATCH without a userName doesn't settle which one the provider uses.
    await scim("PATCH", `/Users/${jane.userId}`, {
      schemas: [PATCH_OP],
      Operations: [{ op: "add", path: "externalId", value: "00u9" }],
    });
    expect((await scim("GET", byUserName("jane@home.test"))).body.Resources).toMatchObject([
      { id: jane.userId, userName: "jane@home.test", externalId: "00u9" },
    ]);
    await scim("PUT", `/Users/${jane.userId}`, { userName: "jane@home.test" });
    expect((await scim("GET", byUserName("jane@home.test"))).body.totalResults).toBe(1);
    expect((await scim("GET", byUserName("jane@example.com"))).body.totalResults).toBe(0);
    expect((await jane.query(api.instance.me, {})).username).toBe("jane");
  });

  test.each([
    ["an email", { userName: "sam@example.org", emails: [{ value: "Sam@example.com" }] }],
    ["a userName", { userName: "sam@example.com", emails: [{ value: "sam@example.org" }] }],
  ])("%s in a domain that requires SSO ends the user's sessions", async (_what, body) => {
    const { t, scim } = await setup();
    await requireSso(t);
    const sam = await signUp(t, "sam");
    await sam.mutation(api.instance.ensureMember, {});
    await verifyEmail(t, sam.userId, "sam@example.org");
    await scim("PUT", `/Users/${sam.userId}`, { userName: "sam@example.org" });
    expect((await sam.query(api.instance.me, {})).userId).toBe(sam.userId);

    expect((await scim("PUT", `/Users/${sam.userId}`, body)).status).toBe(200);
    expect(await errorCode(sam.query(api.instance.me, {}))).toBe("UNAUTHENTICATED");
  });

  test("a sync that changes nothing about SSO leaves sessions open", async () => {
    const { t, scim } = await setup();
    const jane = await signUp(t, "jane");
    await jane.mutation(api.instance.ensureMember, {});
    await verifyEmail(t, jane.userId, "jane@example.com");
    await requireSso(t);
    const body = { userName: "jane@example.com", displayName: "Jane" };
    expect((await scim("PUT", `/Users/${jane.userId}`, body)).status).toBe(200);
    expect((await jane.query(api.instance.me, {})).userId).toBe(jane.userId);
  });
});

describe("SCIM Groups", () => {
  test("membership changes follow the group; Studio memberships are left alone", async () => {
    const { t, projectId, scim } = await setup();
    const alice = await scim("POST", "/Users", { userName: "alice@example.com" });
    const carol = await signUp(t, "carol");
    await carol.mutation(api.instance.ensureMember, {});
    await verifyEmail(t, carol.userId, "carol@example.com");
    await t.run(async (ctx) => {
      const editor = await ctx.db
        .query("roles")
        .withIndex("by_project_key", (q) => q.eq("projectId", projectId).eq("key", "editor"))
        .unique();
      if (editor)
        await ctx.db.insert("projectMembers", {
          projectId,
          userId: carol.userId,
          roleId: editor._id,
        });
    });

    const group = await scim("POST", "/Groups", { displayName: "zelto:demo:viewer" });
    const groupId: string = group.body.id;
    await scim("PATCH", `/Groups/${groupId}`, {
      schemas: [PATCH_OP],
      Operations: [{ op: "add", path: "members", value: [{ value: alice.body.id }] }],
    });
    expect(await membership(t, projectId, alice.body.id)).toBe("viewer");
    const listed = await scim(
      "GET",
      `/Groups?filter=${encodeURIComponent('displayName eq "zelto:demo:viewer"')}`,
    );
    expect(listed.body.Resources[0].members).toEqual([
      expect.objectContaining({ value: alice.body.id }),
    ]);

    await scim("PATCH", `/Groups/${groupId}`, {
      schemas: [PATCH_OP],
      Operations: [{ op: "remove", path: `members[value eq "${alice.body.id}"]` }],
    });
    expect(await membership(t, projectId, alice.body.id)).toBeNull();

    // A group that isn't mapped grants nothing; deleting a mapped group removes what it granted.
    const other = await scim("POST", "/Groups", {
      displayName: "Engineering",
      members: [{ value: carol.userId }],
    });
    expect(other.status).toBe(201);
    expect(await membership(t, projectId, carol.userId)).toBe("editor");
    expect((await scim("DELETE", `/Groups/${groupId}`)).status).toBe(204);
    expect((await scim("GET", `/Groups/${groupId}`)).status).toBe(404);
    expect(await membership(t, projectId, carol.userId)).toBe("editor");
  });

  test("losing the group that granted a project ends the person's previews there", async () => {
    const { t, projectId, scim } = await setup();
    const alice = await scim("POST", "/Users", { userName: "alice@example.com" });
    const userId: string = alice.body.id;
    const group = await scim("POST", "/Groups", {
      displayName: "zelto:demo:editor",
      members: [{ value: userId }],
    });
    const linkOf = () =>
      t.run(async (ctx) => {
        const links = await ctx.db
          .query("apiTokens")
          .withIndex("by_created_by", (q) => q.eq("createdBy", userId))
          .collect();
        return links.map((link) => link.name);
      });
    await t.run(async (ctx) => {
      const environment = await ctx.db.query("environments").first();
      if (!environment) throw new Error("no environment");
      await ctx.db.insert("apiTokens", {
        projectId,
        environmentId: environment._id,
        name: "Shared link",
        prefix: "zlt_none",
        hash: "none",
        permissions: ["content:read"],
        stages: ["DRAFT"],
        createdBy: userId,
        kind: "previewLink",
      });
    });
    // Syncing the same access changes nothing.
    const change = (op: "add" | "remove") =>
      scim("PATCH", `/Groups/${group.body.id}`, {
        schemas: [PATCH_OP],
        Operations: [
          op === "add"
            ? { op, path: "members", value: [{ value: userId }] }
            : { op, path: `members[value eq "${userId}"]` },
        ],
      });
    await change("add");
    expect(await linkOf()).toEqual(["Shared link"]);
    await withJobs(t, () => change("remove"));
    expect(await membership(t, projectId, userId)).toBeNull();
    expect(await linkOf()).toEqual([]);
  });
});
