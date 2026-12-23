import { sessionIdentity } from "@convex-dev/auth/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addMember,
  type Backend,
  changeSchema,
  errorCode,
  newBackend,
  postModel,
  type SessionClient,
  setupProject,
  signUp,
  TEST_PASSWORD,
} from "../test/setup";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { authenticateToken } from "./lib/apiTokens";
import { createApiToken, MAX_SESSION_TOKENS } from "./lib/tokenAdmin";
import type { RoleInput } from "./roles";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

/** Runs the jobs a change left behind. */
const settle = (t: Backend) => t.finishAllScheduledFunctions(vi.runAllTimers);

/** Whether an API request with this token would be let in now. */
const works = (t: Backend, token: string) =>
  t.run(async (ctx) => (await authenticateToken(ctx, token)) !== null);

async function roleId(t: Backend, projectId: Id<"projects">, key: string) {
  return await t.run(async (ctx) => {
    const role = await ctx.db
      .query("roles")
      .withIndex("by_project_key", (q) => q.eq("projectId", projectId).eq("key", key))
      .unique();
    if (!role) throw new Error(`no ${key} role`);
    return role._id;
  });
}

/** Signs `username` up and joins the install, without any project membership. */
async function newcomer(t: Backend, username: string) {
  const client = await signUp(t, username);
  await client.mutation(api.instance.ensureMember, {});
  return client;
}

describe("invitations", () => {
  it("make whoever accepts the link a member with its role, once", async () => {
    const t = newBackend();
    const { owner, projectId } = await setupProject(t);
    const { secret } = await owner.mutation(api.invitations.create, {
      projectId,
      roleId: await roleId(t, projectId, "editor"),
      email: "bob@example.com",
    });
    expect(await owner.query(api.invitations.list, { projectId })).toMatchObject([
      { email: "bob@example.com", roleName: "Editor", invitedBy: "owner" },
    ]);

    const bob = await newcomer(t, "bob");
    expect(await errorCode(bob.query(api.projects.getBySlug, { slug: "demo" }))).toBe("NOT_FOUND");
    expect(await bob.query(api.invitations.preview, { secret })).toEqual({
      projectName: "Demo",
      projectSlug: "demo",
      roleName: "Editor",
      invitedBy: "owner",
      expired: false,
      alreadyMember: false,
    });
    expect(await bob.mutation(api.invitations.accept, { secret })).toBe("demo");
    expect((await bob.query(api.projects.getBySlug, { slug: "demo" })).permissions).toContain(
      "content:publish",
    );
    expect(await owner.query(api.members.list, { projectId })).toMatchObject([
      { username: "bob", roleName: "Editor" },
      { username: "owner", roleName: "Owner" },
    ]);

    // Used up.
    expect(await owner.query(api.invitations.list, { projectId })).toEqual([]);
    const carol = await newcomer(t, "carol");
    expect(await carol.query(api.invitations.preview, { secret })).toBeNull();
    expect(await errorCode(carol.mutation(api.invitations.accept, { secret }))).toBe("NOT_FOUND");
  });

  it("can't be accepted once expired, and reject a bad email", async () => {
    const t = newBackend();
    const { owner, projectId } = await setupProject(t);
    const viewer = await roleId(t, projectId, "viewer");
    expect(
      await errorCode(
        owner.mutation(api.invitations.create, { projectId, roleId: viewer, email: "nope" }),
      ),
    ).toBe("VALIDATION_FAILED");
    const { secret, invitationId } = await owner.mutation(api.invitations.create, {
      projectId,
      roleId: viewer,
    });
    await t.run((ctx) => ctx.db.patch(invitationId, { expiresAt: Date.now() - 1 }));
    const bob = await newcomer(t, "bob");
    expect(await bob.query(api.invitations.preview, { secret })).toMatchObject({ expired: true });
    expect(await errorCode(bob.mutation(api.invitations.accept, { secret }))).toBe("CONFLICT");
  });
});

describe("an invitation whose sender lost access", () => {
  it("can't be opened or accepted, unless they may still give its role", async () => {
    const t = newBackend();
    const { owner, projectId } = await setupProject(t);
    const admin = await roleId(t, projectId, "admin");
    const manager = await owner.mutation(api.roles.create, {
      projectId,
      name: "People manager",
      permissions: ["content:read", "members:manage"],
    });
    const stays = await addMember(t, projectId, "stays", "admin");
    const demoted = await addMember(t, projectId, "demoted", "admin");
    const narrowed = await addMember(t, projectId, "narrowed", "admin");
    const removed = await addMember(t, projectId, "removed", "admin");
    const deactivated = await addMember(t, projectId, "deactivated", "admin");
    const invite = async (sender: typeof stays) =>
      (await sender.mutation(api.invitations.create, { projectId, roleId: admin })).secret;
    const good = await invite(stays);
    const dead = await Promise.all([demoted, narrowed, removed, deactivated].map(invite));

    const change = (userId: string, to: Id<"roles">) =>
      owner.mutation(api.members.changeRole, { projectId, userId, roleId: to });
    await change(demoted.userId, await roleId(t, projectId, "viewer"));
    // Still manages members, but can't give the admin role any more.
    await change(narrowed.userId, manager);
    await owner.mutation(api.members.remove, { projectId, userId: removed.userId });
    await owner.mutation(api.organization.deactivate, { userId: deactivated.userId });

    const bob = await newcomer(t, "bob");
    for (const secret of dead) {
      expect(await bob.query(api.invitations.preview, { secret })).toBeNull();
      expect(await errorCode(bob.mutation(api.invitations.accept, { secret }))).toBe("NOT_FOUND");
    }
    expect(await bob.query(api.invitations.preview, { secret: good })).toMatchObject({
      roleName: "Admin",
    });
    expect(await bob.mutation(api.invitations.accept, { secret: good })).toBe("demo");
  });

  it("is deleted when they leave that project, or everywhere when they're deactivated", async () => {
    const t = newBackend();
    const { owner, projectId } = await setupProject(t);
    const other = await owner.mutation(api.projects.create, { name: "Other", slug: "other" });
    const sender = await addMember(t, projectId, "sender", "admin");
    const otherAdmin = await roleId(t, other, "admin");
    await t.run((ctx) =>
      ctx.db.insert("projectMembers", {
        projectId: other,
        userId: sender.userId,
        roleId: otherAdmin,
      }),
    );
    for (const project of [projectId, other]) {
      const viewer = await roleId(t, project, "viewer");
      await sender.mutation(api.invitations.create, { projectId: project, roleId: viewer });
      await owner.mutation(api.invitations.create, { projectId: project, roleId: viewer });
    }
    const senders = async (project: Id<"projects">) =>
      (await owner.query(api.invitations.list, { projectId: project })).map((row) => row.invitedBy);
    vi.advanceTimersByTime(10_000);
    await owner.mutation(api.members.remove, { projectId, userId: sender.userId });
    await settle(t);
    expect(await senders(projectId)).toEqual(["owner"]);
    expect((await senders(other)).sort()).toEqual(["owner", "sender"]);
    vi.advanceTimersByTime(10_000);
    await owner.mutation(api.organization.deactivate, { userId: sender.userId });
    await settle(t);
    expect(await senders(other)).toEqual(["owner"]);
  });
});

describe("what acts for a member", () => {
  /** Gives `client` one of each kind of token in the environment; returns the row names. */
  async function tokensFor(
    t: Backend,
    client: Awaited<ReturnType<typeof newcomer>>,
    projectId: Id<"projects">,
    environmentId: Id<"environments">,
  ) {
    await client.mutation(api.previews.startSession, { environmentId });
    await client.mutation(api.previews.shareLink, {
      environmentId,
      name: "Shared link",
      expiresInHours: 1,
    });
    await client.mutation(api.playground.createToken, {
      environmentId,
      scope: "published",
      expiresInMinutes: 60,
    });
    await client.mutation(api.apiTokens.create, {
      environmentId,
      name: "Website",
      permissions: ["content:read"],
      stages: ["PUBLISHED"],
    });
    await t.run(async (ctx) => {
      const token = {
        projectId,
        environmentId,
        prefix: "zlt_none",
        hash: "none",
        permissions: ["content:read"],
        stages: ["PUBLISHED"],
        createdBy: client.userId,
      };
      await ctx.db.insert("apiTokens", { ...token, name: "App session", kind: "appSession" });
      await ctx.db.insert("apiTokens", {
        ...token,
        name: "MCP: Agent",
        oauth: {
          clientId: "mcp_agent",
          clientName: "Agent",
          userId: client.userId,
          scope: "content:read",
          resource: "https://example.com/mcp",
          refreshPrefix: "none",
          refreshHash: "none",
          refreshExpiresAt: Date.now() + 60_000,
        },
      });
    });
  }

  const namesOf = (t: Backend, projectId: Id<"projects">) =>
    t.run(async (ctx) =>
      (
        await ctx.db
          .query("apiTokens")
          .withIndex("by_project", (q) => q.eq("projectId", projectId))
          .collect()
      )
        .map((token) => token.name)
        .sort(),
    );

  it("ends when they're removed; the project's own API tokens stay", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    const admin = await addMember(t, projectId, "admin", "admin");
    await tokensFor(t, admin, projectId, environmentId);
    await owner.mutation(api.previews.startSession, { environmentId });
    expect(await namesOf(t, projectId)).toHaveLength(7);

    vi.advanceTimersByTime(10_000);
    await owner.mutation(api.members.remove, { projectId, userId: admin.userId });
    await settle(t);
    // The website's token, and the owner's own preview.
    expect(await namesOf(t, projectId)).toEqual(["Studio preview", "Website"]);
    expect(await t.run((ctx) => ctx.db.query("playgroundTokens").collect())).toEqual([]);
    const revoked = await t.run(async (ctx) =>
      (await ctx.db.query("auditLog").collect()).filter((row) => row.action === "token.revoke"),
    );
    expect(revoked).toHaveLength(5);
    expect(revoked[0]).toMatchObject({
      actorId: owner.userId,
      details: { reason: "member.remove" },
    });
  });

  it("ends when they leave by themselves", async () => {
    const t = newBackend();
    const { projectId, environmentId } = await setupProject(t);
    const admin = await addMember(t, projectId, "admin", "admin");
    await tokensFor(t, admin, projectId, environmentId);
    vi.advanceTimersByTime(10_000);
    await admin.mutation(api.members.remove, { projectId, userId: admin.userId });
    await settle(t);
    expect(await namesOf(t, projectId)).toEqual(["Website"]);
  });

  it("ends its short-lived tokens on a role change; API tokens and MCP grants stay", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    const admin = await addMember(t, projectId, "admin", "admin");
    await tokensFor(t, admin, projectId, environmentId);
    const change = async (key: string) =>
      owner.mutation(api.members.changeRole, {
        projectId,
        userId: admin.userId,
        roleId: await roleId(t, projectId, key),
      });
    // The same role again changes nothing.
    await change("admin");
    expect(await namesOf(t, projectId)).toHaveLength(6);
    await change("developer");
    await settle(t);
    expect(await namesOf(t, projectId)).toEqual(["MCP: Agent", "Website"]);
    expect(await t.run((ctx) => ctx.db.query("playgroundTokens").collect())).toEqual([]);
  });
});

describe("tokens that follow a role", () => {
  it("lose the permissions the role loses, and go when none is left", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    const following = await owner.mutation(api.roles.create, {
      projectId,
      name: "Writer",
      permissions: ["content:read", "content:create", "content:update"],
    });
    const token = async (name: string, permissions: string[], role?: Id<"roles">) =>
      (
        await owner.mutation(api.apiTokens.create, {
          environmentId,
          name,
          permissions,
          stages: ["DRAFT"],
          ...(role ? { roleId: role } : {}),
        })
      ).tokenId;
    const both = await token("Both", ["content:read", "content:create"], following);
    const only = await token("Only creates", ["content:create"], following);
    const free = await token("Follows no role", ["content:create"]);
    const update = async (permissions: string[]) => {
      await owner.mutation(api.roles.update, { roleId: following, name: "Writer", permissions });
      await settle(t);
    };
    const permissionsOf = (id: Id<"apiTokens">) =>
      t.run(async (ctx) => (await ctx.db.get(id))?.permissions ?? null);

    // Dropping a permission no token has leaves them alone.
    await update(["content:read", "content:create"]);
    expect(await permissionsOf(both)).toEqual(["content:read", "content:create"]);
    await update(["content:read"]);
    expect(await permissionsOf(both)).toEqual(["content:read"]);
    expect(await permissionsOf(only)).toBeNull();
    expect(await permissionsOf(free)).toEqual(["content:create"]);
    const log = await t.run(async (ctx) =>
      (await ctx.db.query("auditLog").collect()).filter((row) =>
        ["token.update", "token.revoke"].includes(row.action),
      ),
    );
    expect(log.map(({ action, targetId }) => [action, targetId]).sort()).toEqual([
      ["token.revoke", only],
      ["token.update", both],
    ]);
    // Giving the permission back to the role doesn't give it back to the token.
    await update(["content:read", "content:create"]);
    expect(await permissionsOf(both)).toEqual(["content:read"]);
  });
});

describe("members and roles", () => {
  it("never let anyone grant, change or remove more than they hold", async () => {
    const t = newBackend();
    const { owner, projectId } = await setupProject(t);
    const leadRole = await owner.mutation(api.roles.create, {
      projectId,
      name: "Team lead",
      permissions: [
        "members:manage",
        "settings:read",
        "content:read",
        "content:create",
        "content:update",
        "content:delete",
        "content:publish",
      ],
    });
    const lead = await newcomer(t, "lead");
    const { secret } = await owner.mutation(api.invitations.create, {
      projectId,
      roleId: leadRole,
    });
    await lead.mutation(api.invitations.accept, { secret });

    const developer = await roleId(t, projectId, "developer");
    const editor = await roleId(t, projectId, "editor");
    expect(
      await errorCode(lead.mutation(api.invitations.create, { projectId, roleId: developer })),
    ).toBe("FORBIDDEN");
    await lead.mutation(api.invitations.create, { projectId, roleId: editor });

    const dev = await addMember(t, projectId, "dev", "developer");
    expect(
      await errorCode(
        lead.mutation(api.members.changeRole, { projectId, userId: dev.userId, roleId: editor }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await errorCode(lead.mutation(api.members.remove, { projectId, userId: dev.userId })),
    ).toBe("FORBIDDEN");
    expect(
      await errorCode(
        lead.mutation(api.roles.create, {
          projectId,
          name: "Schema people",
          permissions: ["content:read", "schema:write"],
        }),
      ),
    ).toBe("FORBIDDEN");

    // Without members:manage, a member may only leave.
    const viewer = await addMember(t, projectId, "viewer", "viewer");
    expect(
      await errorCode(viewer.mutation(api.members.remove, { projectId, userId: dev.userId })),
    ).toBe("FORBIDDEN");
    await viewer.mutation(api.members.remove, { projectId, userId: viewer.userId });
    expect(await errorCode(viewer.query(api.projects.getBySlug, { slug: "demo" }))).toBe(
      "NOT_FOUND",
    );
  });

  it("apply a custom role's permissions to its members as they change", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
    const create = (name: string, permissions: string[]) =>
      owner.mutation(api.roles.create, { projectId, name, permissions });
    expect(await errorCode(create("Reader-less", ["content:update"]))).toBe("VALIDATION_FAILED");
    expect(await errorCode(create("editor", ["content:read"]))).toBe("CONFLICT");
    const translator = await create("Translator", ["content:read", "content:update"]);

    const tina = await newcomer(t, "tina");
    const { secret } = await owner.mutation(api.invitations.create, {
      projectId,
      roleId: translator,
    });
    await tina.mutation(api.invitations.accept, { secret });
    const newPost = () =>
      tina.mutation(api.entries.create, {
        environmentId,
        modelApiId: "Post",
        data: { title: "x" },
      });
    expect(await errorCode(newPost())).toBe("FORBIDDEN");

    await owner.mutation(api.roles.update, {
      roleId: translator,
      name: "Translator",
      permissions: ["content:read", "content:update", "content:create"],
    });
    await newPost();

    expect(
      await errorCode(
        owner.mutation(api.roles.update, {
          roleId: await roleId(t, projectId, "viewer"),
          name: "Viewer",
          permissions: ["content:read", "content:create"],
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(await errorCode(owner.mutation(api.roles.remove, { roleId: translator }))).toBe(
      "CONFLICT",
    );
    await owner.mutation(api.members.changeRole, {
      projectId,
      userId: tina.userId,
      roleId: await roleId(t, projectId, "viewer"),
    });
    await owner.mutation(api.roles.remove, { roleId: translator });
    expect((await owner.query(api.roles.list, { projectId })).map((role) => role.name)).toEqual([
      "Owner",
      "Admin",
      "Developer",
      "Editor",
      "Contributor",
      "Viewer",
    ]);
  });

  it("keep at least one owner", async () => {
    const t = newBackend();
    const { owner, projectId } = await setupProject(t);
    const ownerRole = await roleId(t, projectId, "owner");
    const editor = await roleId(t, projectId, "editor");
    const demote = () =>
      owner.mutation(api.members.changeRole, { projectId, userId: owner.userId, roleId: editor });
    expect(await errorCode(demote())).toBe("CONFLICT");
    expect(
      await errorCode(owner.mutation(api.members.remove, { projectId, userId: owner.userId })),
    ).toBe("CONFLICT");

    const second = await addMember(t, projectId, "second", "admin");
    await owner.mutation(api.members.changeRole, {
      projectId,
      userId: second.userId,
      roleId: ownerRole,
    });
    await demote();
    expect(await owner.query(api.members.list, { projectId })).toMatchObject([
      { username: "owner", roleName: "Editor" },
      { username: "second", roleName: "Owner" },
    ]);
  });
});

describe("the Studio's workspace", () => {
  it("tells one membership from the next: after a role change, there and back, and a rejoin", async () => {
    const t = newBackend();
    const { owner, projectId } = await setupProject(t);
    const editor = await addMember(t, projectId, "editor", "editor");
    const seen = async () =>
      (await editor.query(api.projects.workspace, { slug: "demo", environmentApiId: "main" }))
        .membership;
    const change = async (key: string) =>
      owner.mutation(api.members.changeRole, {
        projectId,
        userId: editor.userId,
        roleId: await roleId(t, projectId, key),
      });
    const values = [await seen()];
    await change("editor");
    expect(await seen()).toBe(values[0]);
    for (const key of ["viewer", "editor"]) {
      await change(key);
      values.push(await seen());
    }
    await owner.mutation(api.members.remove, { projectId, userId: editor.userId });
    const { secret } = await owner.mutation(api.invitations.create, {
      projectId,
      roleId: await roleId(t, projectId, "editor"),
    });
    await editor.mutation(api.invitations.accept, { secret });
    values.push(await seen());
    expect(new Set(values).size).toBe(4);
  });
});

describe("editing a role", () => {
  const writer = {
    name: "Writer",
    permissions: ["content:read", "content:update", "content:publish"],
  };
  const hiddenBody = { modelId: postModel.id, fieldId: "fld_body", access: "hidden" as const };

  /** Holders on more than one page, first and last with a preview; runs `edit` on their role. */
  async function edited(edit: Partial<RoleInput>) {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
    const role = await owner.mutation(api.roles.create, { projectId, ...writer });
    const other = await addMember(t, projectId, "other", "editor");
    await other.mutation(api.previews.startSession, { environmentId });
    await t.run(async (ctx) => {
      for (let i = 100; i < 400; i++) {
        await ctx.db.insert("projectMembers", { projectId, userId: `u${i}`, roleId: role });
      }
      for (const createdBy of ["u100", "u399"]) {
        const token = {
          projectId,
          environmentId,
          prefix: "zlt_none",
          hash: "none",
          permissions: ["content:read"],
          stages: ["DRAFT"],
          createdBy,
        };
        await ctx.db.insert("apiTokens", { ...token, name: "Preview", kind: "studioPreview" });
        await ctx.db.insert("apiTokens", { ...token, name: "Website" });
      }
    });
    await owner.mutation(api.roles.update, { roleId: role, ...writer, ...edit });
    await settle(t);
    return await t.run(async (ctx) => {
      const tokens = await ctx.db.query("apiTokens").collect();
      return {
        previews: tokens.filter((row) => row.kind && row.createdBy !== other.userId).length,
        kept: tokens.filter((row) => !row.kind).length,
        others: tokens.filter((row) => row.createdBy === other.userId).length,
        revised: (await ctx.db.get(role))?.revision ?? 0,
      };
    });
  }

  it.each([
    ["takes a permission away", { permissions: ["content:read", "content:publish"] }],
    ["limits the publish stages", { publishStages: ["QA"] }],
    ["adds a content rule", { contentRules: [{ actions: ["read" as const], stages: ["DRAFT"] }] }],
    ["limits a field", { fieldAccess: [hiddenBody] }],
  ])("ends its members' short-lived tokens when it %s", async (_what, edit) => {
    expect(await edited(edit)).toEqual({ previews: 0, kept: 2, others: 1, revised: 1 });
  });

  it.each([
    ["renames the role", { name: "Author" }],
    ["adds a permission", { permissions: [...writer.permissions, "content:create"] }],
  ])("ends nothing when it only %s", async (_what, edit) => {
    expect(await edited(edit)).toEqual({ previews: 2, kept: 2, others: 1, revised: 0 });
  });
});

describe("someone with thousands of tokens", () => {
  /** A project held to Convex's transaction limits, with a member who has `count` previews. */
  async function hoarder(count: number, extra: { roleId?: Id<"roles"> } = {}) {
    const t = newBackend({ limits: true });
    const { owner, projectId, environmentId } = await setupProject(t);
    const viewer = await addMember(t, projectId, "viewer", "viewer");
    const { token } = await viewer.mutation(api.previews.startSession, { environmentId });
    for (let made = 0; made < count; made += 1000) {
      await t.run(async (ctx) => {
        for (let i = 0; i < Math.min(1000, count - made); i++) {
          await ctx.db.insert("apiTokens", {
            projectId,
            environmentId,
            name: "Studio preview",
            prefix: "zlt_none",
            hash: "none",
            permissions: ["content:read"],
            stages: ["DRAFT"],
            createdBy: viewer.userId,
            kind: "studioPreview",
            ...extra,
          });
        }
      });
    }
    const left = () =>
      t.run(async (ctx) =>
        (
          await ctx.db
            .query("apiTokens")
            .withIndex("by_created_by", (q) => q.eq("createdBy", viewer.userId))
            .collect()
        ).map((row) => row.name),
      );
    return { t, owner, viewer, projectId, environmentId, token, left };
  }

  it("can be removed; none of them works from then on, and jobs delete them", async () => {
    const { t, owner, viewer, projectId, token, left } = await hoarder(2100);
    expect(await works(t, token)).toBe(true);
    vi.advanceTimersByTime(10_000);
    await owner.mutation(api.members.remove, { projectId, userId: viewer.userId });
    expect(await works(t, token)).toBe(false);
    expect(await left()).toHaveLength(2101);
    await settle(t);
    expect(await left()).toEqual([]);
  });

  it("can get another role, and starts over with tokens of the new one", async () => {
    const { t, owner, viewer, projectId, environmentId, token, left } = await hoarder(2100);
    await owner.mutation(api.members.changeRole, {
      projectId,
      userId: viewer.userId,
      roleId: await roleId(t, projectId, "contributor"),
    });
    expect(await works(t, token)).toBe(false);
    const fresh = await viewer.mutation(api.previews.startSession, { environmentId });
    await settle(t);
    expect(await left()).toEqual(["Studio preview"]);
    vi.setSystemTime(fresh.expiresAt - 60_000);
    expect(await works(t, fresh.token)).toBe(true);
  });

  it("can be deactivated: every token of theirs stops, and one made after reactivating stays", async () => {
    const { t, owner, viewer, projectId, environmentId, token, left } = await hoarder(2100);
    const admin = await roleId(t, projectId, "admin");
    const website = async (name: string, client: SessionClient = viewer) =>
      (
        await client.mutation(api.apiTokens.create, {
          environmentId,
          name,
          permissions: ["content:read"],
          stages: ["PUBLISHED"],
        })
      ).token;
    const join = () =>
      t.run((ctx) =>
        ctx.db.insert("projectMembers", { projectId, userId: viewer.userId, roleId: admin }),
      );
    await owner.mutation(api.members.changeRole, {
      projectId,
      userId: viewer.userId,
      roleId: admin,
    });
    const before = await website("Before");
    vi.advanceTimersByTime(10_000);
    await owner.mutation(api.organization.deactivate, { userId: viewer.userId });
    expect(await works(t, token)).toBe(false);
    expect(await works(t, before)).toBe(false);
    vi.advanceTimersByTime(10_000);
    await owner.mutation(api.organization.reactivate, { userId: viewer.userId });
    await join();
    const session = await t.mutation(api.auth.signInWithUsernamePassword, {
      username: "viewer",
      password: TEST_PASSWORD,
    });
    if (session.status !== "complete") throw new Error("sign-in failed");
    const back = t.withIdentity(sessionIdentity(session.tokens));
    const after = await website("After", Object.assign(back, { userId: viewer.userId }));
    await settle(t);
    expect(await left()).toEqual(["After"]);
    expect(await works(t, after)).toBe(true);
  });

  it("doesn't keep their role from being edited, nor the edit from reaching others", async () => {
    const t = newBackend({ limits: true });
    const { owner, projectId, environmentId } = await setupProject(t);
    const role = await owner.mutation(api.roles.create, {
      projectId,
      name: "Writer",
      permissions: ["content:read", "content:update"],
    });
    const tokens = [];
    for (const name of ["ann", "ben"]) {
      const person = await newcomer(t, name);
      await t.run((ctx) =>
        ctx.db.insert("projectMembers", { projectId, userId: person.userId, roleId: role }),
      );
      const { token } = await person.mutation(api.previews.startSession, { environmentId });
      tokens.push(token);
      if (name === "ben") continue;
      for (let batch = 0; batch < 5; batch++) {
        await t.run(async (ctx) => {
          for (let i = 0; i < 850; i++) {
            await ctx.db.insert("apiTokens", {
              projectId,
              environmentId,
              name: "Studio preview",
              prefix: "zlt_none",
              hash: "none",
              permissions: ["content:read"],
              stages: ["DRAFT"],
              createdBy: person.userId,
              kind: "studioPreview",
              roleId: role,
            });
          }
        });
      }
    }
    expect(await Promise.all(tokens.map((token) => works(t, token)))).toEqual([true, true]);
    await owner.mutation(api.roles.update, {
      roleId: role,
      name: "Writer",
      permissions: ["content:read"],
    });
    expect(await Promise.all(tokens.map((token) => works(t, token)))).toEqual([false, false]);
    await settle(t);
    expect(await t.run((ctx) => ctx.db.query("apiTokens").collect())).toEqual([]);
  }, 60_000);

  it("leaves a large SCIM group free to be deleted, with the access it granted", async () => {
    const t = newBackend({ limits: true });
    const { owner, projectId } = await setupProject(t);
    const { token } = await owner.mutation(api.scim.createToken, { name: "IdP" });
    const editor = await roleId(t, projectId, "editor");
    const groupId = await t.run((ctx) =>
      ctx.db.insert("scimGroups", { displayName: "zelto:demo:editor", updatedAt: 0 }),
    );
    for (let batch = 0; batch < 3; batch++) {
      await t.run(async (ctx) => {
        for (let i = 0; i < 250; i++) {
          const userId = `person-${batch}-${i}`;
          await ctx.db.insert("instanceMembers", { userId, role: "member" });
          await ctx.db.insert("projectMembers", { projectId, userId, roleId: editor });
          await ctx.db.insert("scimMemberships", { projectId, userId });
          await ctx.db.insert("scimGroupMembers", { groupId, userId });
        }
      });
    }
    const response = await t.fetch(`/scim/v2/Groups/${groupId}`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(response.status).toBe(204);
    await settle(t);
    const members = await t.run((ctx) => ctx.db.query("projectMembers").collect());
    expect(members.map((member) => member.userId)).toEqual([owner.userId]);
  }, 60_000);
});

describe("session tokens", () => {
  it(`keep a person's newest ${MAX_SESSION_TOKENS} of a kind; a link that ends is audited`, async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    const editor = await addMember(t, projectId, "editor", "editor");
    const others = await owner.mutation(api.previews.startSession, { environmentId });
    const preview = () => editor.mutation(api.previews.startSession, { environmentId });
    const share = (name: string) =>
      editor.mutation(api.previews.shareLink, { environmentId, name, expiresInHours: 1 });
    const link = await share("First link");
    const first = await preview();
    const second = await preview();
    for (let i = 2; i < MAX_SESSION_TOKENS; i++) await preview();
    expect(await works(t, first.token)).toBe(true);
    await preview();
    expect(await works(t, first.token)).toBe(false);
    expect(await works(t, second.token)).toBe(true);
    // Another kind, and other people's, don't count.
    expect(await works(t, link.token)).toBe(true);
    expect(await works(t, others.token)).toBe(true);

    for (let i = 1; i <= MAX_SESSION_TOKENS; i++) await share(`Link ${i}`);
    expect(await works(t, link.token)).toBe(false);
    const revoked = await t.run(async (ctx) =>
      (await ctx.db.query("auditLog").collect()).filter((row) => row.action === "token.revoke"),
    );
    expect(revoked).toMatchObject([{ details: { name: "First link", reason: "limit" } }]);
  });

  it("pass their person on to the tokens they make", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    const admin = await addMember(t, projectId, "admin", "admin");
    const temporary = await admin.mutation(api.playground.createToken, {
      environmentId,
      scope: "manage",
      expiresInMinutes: 60,
    });
    const child = await t.run(async (ctx) => {
      const [token, environment] = await Promise.all([
        ctx.db.get(temporary.tokenId),
        ctx.db.get(environmentId),
      ]);
      if (!token || !environment) throw new Error("no token");
      const input = { name: "Child", permissions: ["content:read"], stages: ["PUBLISHED"] };
      return await createApiToken(ctx, { kind: "token", token }, environment, null, input);
    });
    expect(await works(t, child.token)).toBe(true);
    await owner.mutation(api.members.changeRole, {
      projectId,
      userId: admin.userId,
      roleId: await roleId(t, projectId, "viewer"),
    });
    expect(await works(t, temporary.token)).toBe(false);
    expect(await works(t, child.token)).toBe(false);
  });

  it("shared before memberships were recorded work until their person's access changes", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    const editor = await addMember(t, projectId, "editor", "editor");
    const link = await editor.mutation(api.previews.shareLink, {
      environmentId,
      name: "Link",
      expiresInHours: 1,
    });
    await t.run((ctx) => ctx.db.patch(link.tokenId, { actsFor: undefined }));
    expect(await works(t, link.token)).toBe(true);
    await owner.mutation(api.members.changeRole, {
      projectId,
      userId: editor.userId,
      roleId: await roleId(t, projectId, "viewer"),
    });
    expect(await works(t, link.token)).toBe(false);
  });
});

describe("a token with permissions its role doesn't have", () => {
  it("can't use them, and the upgrade job takes them away", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    const role = await owner.mutation(api.roles.create, {
      projectId,
      name: "Reader",
      permissions: ["content:read"],
    });
    const create = (name: string, follows: boolean) =>
      owner.mutation(api.apiTokens.create, {
        environmentId,
        name,
        permissions: ["content:read"],
        stages: ["DRAFT"],
        ...(follows ? { roleId: role } : {}),
      });
    const wide = await create("Wide", true);
    const gone = await create("Gone", true);
    const free = await create("Free", false);
    const both = ["content:read", "content:create"];
    await t.run(async (ctx) => {
      await ctx.db.patch(wide.tokenId, { permissions: both });
      await ctx.db.patch(gone.tokenId, { permissions: ["content:create"] });
      await ctx.db.patch(free.tokenId, { permissions: both });
    });
    const usable = (token: string) =>
      t.run(async (ctx) => (await authenticateToken(ctx, token))?.permissions ?? null);
    expect(await usable(wide.token)).toEqual(["content:read"]);
    expect(await usable(gone.token)).toBeNull();
    expect(await usable(free.token)).toEqual(both);
    for (let run = 0; run < 2; run++) {
      await t.mutation(internal.roles.trimFollowingTokens, {});
      await settle(t);
    }
    const stored = await t.run(async (ctx) =>
      (await ctx.db.query("apiTokens").collect()).map((row) => [row.name, row.permissions]),
    );
    expect(stored).toEqual([
      ["Wide", ["content:read"]],
      ["Free", both],
    ]);
  });
});
