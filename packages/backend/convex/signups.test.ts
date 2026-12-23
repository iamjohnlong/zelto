import { sessionIdentity } from "@convex-dev/auth/test";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  addMember,
  type Backend,
  errorCode,
  newBackend,
  setSignupPolicy,
  setupProject,
  signUp,
  TEST_PASSWORD,
} from "../test/setup";
import { api, internal } from "./_generated/api";

const githubProfile = {
  id: "2002",
  login: "newcomer",
  email: "new@example.com",
  emailVerified: true,
};

/** An owner with project "demo", an invitation link to it, and sign-ups left invite-only. */
async function invited(t: Backend) {
  const { owner, projectId } = await setupProject(t);
  await setSignupPolicy(t, "invite");
  const [viewer] = (await owner.query(api.roles.list, { projectId })).filter(
    (role) => role.key === "viewer",
  );
  if (!viewer) throw new Error("no viewer role");
  const { invitationId, secret } = await owner.mutation(api.invitations.create, {
    projectId,
    roleId: viewer._id,
  });
  return { owner, projectId, invitationId, secret };
}

afterEach(() => {
  vi.unstubAllEnvs();
});

const signUpWith = (t: Backend, username: string, invite?: string) =>
  t.mutation(api.auth.signUpWithUsernamePassword, {
    username,
    password: TEST_PASSWORD,
    ...(invite ? { invite } : {}),
  });

describe("sign-up policy", () => {
  test("the install's first account is always allowed and becomes the owner", async () => {
    const t = newBackend();
    expect(await t.query(api.instance.signupPolicy, {})).toEqual({
      signups: "invite",
      firstAccount: true,
      setupCode: false,
    });
    const result = await signUpWith(t, "first");
    expect(result.status).toBe("complete");
    expect(await t.query(api.instance.signupPolicy, {})).toEqual({
      signups: "invite",
      firstAccount: false,
      setupCode: false,
    });
  });

  test("invite-only refuses a password sign-up, whether or not the username exists", async () => {
    const t = newBackend();
    await invited(t);
    expect(await errorCode(signUpWith(t, "stranger"))).toBe("SIGNUPS_CLOSED");
    // A taken username gets the same refusal, not USERNAME_TAKEN.
    expect(await errorCode(signUpWith(t, "owner"))).toBe("SIGNUPS_CLOSED");
  });

  test("invite-only refuses a new OAuth account, and still links known ones", async () => {
    const t = newBackend();
    const { owner } = await invited(t);
    expect(
      await errorCode(
        t.mutation(internal.users.createUser, {
          method: { name: "github", profile: githubProfile },
        }),
      ),
    ).toBe("SIGNUPS_CLOSED");
    // Connecting a provider while signed in is no sign-up.
    const linked = await owner.mutation(internal.users.createUser, {
      method: { name: "github", profile: githubProfile },
    });
    expect(linked).toBe(owner.userId);
  });

  test("an invitation lets one account be created, which then accepts it", async () => {
    const t = newBackend();
    const { projectId, invitationId, secret } = await invited(t);
    const result = await signUpWith(t, "invitee", secret);
    if (result.status !== "complete") throw new Error("sign-up failed");
    const invitation = await t.run((ctx) => ctx.db.get(invitationId));
    expect(invitation?.signupUserId).toBe(result.tokens.userId);
    expect(await t.run((ctx) => ctx.db.query("signupGrants").collect())).toEqual([]);
    // The link creates one account only.
    expect(await errorCode(signUpWith(t, "second", secret))).toBe("SIGNUPS_CLOSED");

    const session = t.withIdentity(sessionIdentity(result.tokens));
    expect(await session.mutation(api.instance.ensureMember, {})).toBe("member");
    expect(await session.mutation(api.invitations.accept, { secret })).toBe("demo");
    const member = await t.run((ctx) =>
      ctx.db
        .query("projectMembers")
        .withIndex("by_project_user", (q) =>
          q.eq("projectId", projectId).eq("userId", result.tokens.userId),
        )
        .unique(),
    );
    expect(member).not.toBeNull();
  });

  test("an expired or revoked invitation is refused", async () => {
    const t = newBackend();
    const { owner, invitationId, secret } = await invited(t);
    await t.run((ctx) => ctx.db.patch(invitationId, { expiresAt: Date.now() - 1 }));
    expect(await errorCode(signUpWith(t, "late", secret))).toBe("SIGNUPS_CLOSED");
    await owner.mutation(api.invitations.revoke, { invitationId });
    expect(await errorCode(signUpWith(t, "revoked", secret))).toBe("SIGNUPS_CLOSED");
  });

  test("an invitation creates an account only while its sender may still give its role", async () => {
    const t = newBackend();
    const { owner, projectId } = await setupProject(t);
    const senders = {
      stays: await addMember(t, projectId, "stays", "admin"),
      demoted: await addMember(t, projectId, "demoted", "admin"),
      removed: await addMember(t, projectId, "removed", "admin"),
      deactivated: await addMember(t, projectId, "deactivated", "admin"),
    };
    await setSignupPolicy(t, "invite");
    const roles = await owner.query(api.roles.list, { projectId });
    const roleOf = (key: string) => {
      const role = roles.find((candidate) => candidate.key === key);
      if (!role) throw new Error(`no ${key} role`);
      return role._id;
    };
    const links: Record<string, string> = {};
    for (const [name, sender] of Object.entries(senders)) {
      const { secret } = await sender.mutation(api.invitations.create, {
        projectId,
        roleId: roleOf("admin"),
      });
      links[name] = secret;
    }
    await owner.mutation(api.members.changeRole, {
      projectId,
      userId: senders.demoted.userId,
      roleId: roleOf("editor"),
    });
    await owner.mutation(api.members.remove, { projectId, userId: senders.removed.userId });
    await owner.mutation(api.organization.deactivate, { userId: senders.deactivated.userId });

    for (const name of ["demoted", "removed", "deactivated"]) {
      expect(await errorCode(signUpWith(t, `from-${name}`, links[name]))).toBe("SIGNUPS_CLOSED");
    }
    const result = await signUpWith(t, "from-stays", links.stays);
    if (result.status !== "complete") throw new Error("sign-up failed");
    const joined = t.withIdentity(sessionIdentity(result.tokens));
    await joined.mutation(api.instance.ensureMember, {});
    expect(await joined.mutation(api.invitations.accept, { secret: links.stays ?? "" })).toBe(
      "demo",
    );
  });

  test("open sign-ups allow anyone", async () => {
    const t = newBackend();
    const { owner } = await invited(t);
    await owner.mutation(api.instance.setSignupPolicy, { signups: "open" });
    expect((await signUpWith(t, "walk-in")).status).toBe("complete");
    const userId = await t.mutation(internal.users.createUser, {
      method: { name: "github", profile: githubProfile },
    });
    expect(userId).toBeTruthy();
  });

  test("SSO-provisioned users are allowed while invite-only", async () => {
    const t = newBackend();
    await invited(t);
    const userId = await t.mutation(internal.users.createUser, {
      method: {
        name: "sso",
        profile: {
          id: "https://idp.example#sub-1",
          issuer: "https://idp.example",
          email: "sso@example.com",
          emailVerified: true,
        },
      },
    });
    expect(userId).toBeTruthy();
  });

  test("only instance owners and admins change the policy, and it is audited", async () => {
    const t = newBackend();
    const { owner } = await setupProject(t);
    const member = await signUp(t, "member");
    await member.mutation(api.instance.ensureMember, {});
    expect(
      await errorCode(member.mutation(api.instance.setSignupPolicy, { signups: "open" })),
    ).toBe("FORBIDDEN");
    // The test helper opened sign-ups; close them, as an owner.
    await owner.mutation(api.instance.setSignupPolicy, { signups: "invite" });
    expect((await t.query(api.instance.signupPolicy, {})).signups).toBe("invite");
    const log = await owner.query(api.instanceAudit.list, {
      paginationOpts: { numItems: 10, cursor: null },
    });
    expect(log.page[0]).toMatchObject({
      action: "signups.update",
      details: { signups: "invite", previous: "open" },
    });
  });
});

describe("setup code", () => {
  const signUpFirst = (t: Backend, setupCode?: string) =>
    t.mutation(api.auth.signUpWithUsernamePassword, {
      username: "first",
      password: TEST_PASSWORD,
      ...(setupCode === undefined ? {} : { setupCode }),
    });

  test("the first account needs it when the deployment sets one", async () => {
    const t = newBackend();
    vi.stubEnv("ZELTO_SETUP_TOKEN", "a-long-setup-code");
    expect(await t.query(api.instance.signupPolicy, {})).toMatchObject({
      firstAccount: true,
      setupCode: true,
    });
    expect(await errorCode(signUpFirst(t))).toBe("SETUP_CODE_REQUIRED");
    for (const wrong of ["a-long-setup-cod3", ""]) {
      expect(await errorCode(signUpFirst(t, wrong))).toBe("SETUP_CODE_REQUIRED");
    }
    // Open sign-ups don't change that.
    await setSignupPolicy(t, "open");
    expect(await errorCode(signUpFirst(t))).toBe("SETUP_CODE_REQUIRED");

    const result = await signUpFirst(t, " a-long-setup-code ");
    if (result.status !== "complete") throw new Error("sign-up failed");
    const first = t.withIdentity(sessionIdentity(result.tokens));
    expect(await first.mutation(api.instance.ensureMember, {})).toBe("owner");
    expect(await t.run((ctx) => ctx.db.query("signupGrants").collect())).toEqual([]);
  });

  test("wrong codes never keep the right one out", async () => {
    const t = newBackend();
    vi.stubEnv("ZELTO_SETUP_TOKEN", "a-long-setup-code");
    for (let i = 0; i < 30; i++) {
      expect(await errorCode(signUpFirst(t, `guess-${i}`))).toBe("SETUP_CODE_REQUIRED");
    }
    expect((await signUpFirst(t, "a-long-setup-code")).status).toBe("complete");
  });

  test("one shorter than 16 characters creates nothing, and the error names the variable", async () => {
    const t = newBackend();
    vi.stubEnv("ZELTO_SETUP_TOKEN", "fifteen-letters");
    for (const code of [undefined, "fifteen-letters"]) {
      expect(await errorCode(signUpFirst(t, code))).toBe("SETUP_CODE_TOO_SHORT");
    }
    await expect(signUpFirst(t)).rejects.toThrow(/ZELTO_SETUP_TOKEN/);
    vi.stubEnv("ZELTO_SETUP_TOKEN", "sixteen-letters!");
    expect((await signUpFirst(t, "sixteen-letters!")).status).toBe("complete");
  });

  test("other sign-in methods can't create the first account then", async () => {
    const t = newBackend();
    vi.stubEnv("ZELTO_SETUP_TOKEN", "a-long-setup-code");
    const create = (method: "github" | "sso") =>
      t.mutation(internal.users.createUser, {
        method:
          method === "github"
            ? { name: "github", profile: githubProfile }
            : {
                name: "sso",
                profile: {
                  id: "https://idp.example#sub-1",
                  issuer: "https://idp.example",
                  email: "sso@example.com",
                  emailVerified: true,
                },
              },
      });
    expect(await errorCode(create("github"))).toBe("SETUP_CODE_REQUIRED");
    expect(await errorCode(create("sso"))).toBe("SETUP_CODE_REQUIRED");
  });

  test("it has no effect once an account exists", async () => {
    const t = newBackend();
    const { secret } = await invited(t);
    vi.stubEnv("ZELTO_SETUP_TOKEN", "a-long-setup-code");
    expect(await t.query(api.instance.signupPolicy, {})).toEqual({
      signups: "invite",
      firstAccount: false,
      setupCode: false,
    });
    expect(await errorCode(signUpFirst(t, "a-long-setup-code"))).toBe("SIGNUPS_CLOSED");
    expect((await signUpWith(t, "invitee", secret)).status).toBe("complete");
  });
});
