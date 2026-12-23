import { afterEach, describe, expect, it, vi } from "vitest";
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
import { MAX_LIVE_TOKENS } from "./playground";

/** The API playground's temporary tokens and context (convex/playground.ts, DX-03). */

const START = Date.UTC(2026, 11, 10, 9);

/** A project with a Post model: one published post and one draft. */
async function setup(t: Backend) {
  vi.useFakeTimers();
  vi.setSystemTime(START);
  const { owner, projectId, environmentId } = await setupProject(t);
  await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
  const published = await owner.mutation(api.entries.create, {
    environmentId,
    modelApiId: "Post",
    data: { title: "Live", slug: "live" },
  });
  await owner.mutation(api.entries.publish, { entryId: published });
  await owner.mutation(api.entries.create, {
    environmentId,
    modelApiId: "Post",
    data: { title: "Draft", slug: "draft" },
  });
  const graphql = async (secret: string, query: string) => {
    const response = await t.fetch("/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ query }),
    });
    return { status: response.status, body: await response.json() };
  };
  return { owner, projectId, environmentId, graphql };
}

afterEach(() => vi.useRealTimers());

describe("playground tokens", () => {
  it("creates a token of the chosen scope that works at once", async () => {
    const t = newBackend();
    const { owner, environmentId, graphql } = await setup(t);
    const readOnly = await owner.mutation(api.playground.createToken, {
      environmentId,
      scope: "published",
      expiresInMinutes: 15,
    });
    expect(readOnly).toMatchObject({
      name: "Playground (read published)",
      scope: "published",
      permissions: ["content:read"],
      stages: ["PUBLISHED"],
      environment: "main",
    });
    // convex-test's clock moves a little with each write.
    expect(readOnly.expiresAt - START - 15 * 60_000).toBeLessThan(1000);
    expect(readOnly.token).toMatch(/^zlt_/);
    expect((await graphql(readOnly.token, "{ posts { slug } }")).body.data.posts).toEqual([
      { slug: "live" },
    ]);
    const drafts = await graphql(readOnly.token, "{ posts(stage: DRAFT) { slug } }");
    expect(drafts.body.errors[0].extensions.code).toBe("FORBIDDEN");
    const write = await graphql(
      readOnly.token,
      'mutation { createPost(data: { title: "No", slug: "no" }) { id } }',
    );
    expect(write.body.errors[0].extensions.code).toBe("FORBIDDEN");

    const preview = await owner.mutation(api.playground.createToken, {
      environmentId,
      scope: "preview",
      expiresInMinutes: 60,
    });
    expect(preview.permissions).toEqual(["content:read"]);
    expect(preview.stages).toEqual(["DRAFT", "PUBLISHED"]);
    const all = await graphql(preview.token, "{ posts(stage: DRAFT) { slug } }");
    expect(all.body.data.posts.map((post: { slug: string }) => post.slug).sort()).toEqual([
      "draft",
      "live",
    ]);

    // The secret is stored hashed, like every API token's.
    await t.run(async (ctx) => {
      const stored = JSON.stringify([
        await ctx.db.query("apiTokens").collect(),
        await ctx.db.query("playgroundTokens").collect(),
      ]);
      expect(stored).not.toContain(readOnly.token);
      expect(stored).not.toContain(preview.token);
    });
  });

  it("gives the wider scopes no more than their creator holds", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setup(t);
    const full = await owner.mutation(api.playground.createToken, {
      environmentId,
      scope: "manage",
      expiresInMinutes: 30,
    });
    expect(full.permissions).toEqual(
      expect.arrayContaining([
        "content:publish",
        "schema:write",
        "settings:write",
        "members:manage",
      ]),
    );
    expect(full.permissions).not.toContain("project:admin");

    // A developer has no members:manage, so their widest token has none either.
    const developer = await addMember(t, projectId, "dev", "developer");
    const limited = await developer.mutation(api.playground.createToken, {
      environmentId,
      scope: "manage",
      expiresInMinutes: 30,
    });
    expect(limited.permissions).toContain("schema:write");
    expect(limited.permissions).not.toContain("members:manage");
    const write = await developer.mutation(api.playground.createToken, {
      environmentId,
      scope: "write",
      expiresInMinutes: 30,
    });
    expect(write.permissions.sort()).toEqual([
      "content:create",
      "content:delete",
      "content:publish",
      "content:read",
      "content:update",
    ]);

    // Creating tokens takes settings:write, here as everywhere.
    for (const role of ["editor", "viewer"]) {
      const member = await addMember(t, projectId, role, role);
      expect(
        await errorCode(
          member.mutation(api.playground.createToken, {
            environmentId,
            scope: "published",
            expiresInMinutes: 15,
          }),
        ),
      ).toBe("FORBIDDEN");
      const context = await member.query(api.playground.context, { environmentId });
      expect(context).toMatchObject({ canCreateTokens: false, canShare: false, tokens: [] });
    }
  });

  it("expires within a day, and stops working then", async () => {
    const t = newBackend();
    const { owner, environmentId, graphql } = await setup(t);
    for (const expiresInMinutes of [0, 4, 1.5, 24 * 60 + 1, 60 * 24 * 365]) {
      expect(
        await errorCode(
          owner.mutation(api.playground.createToken, {
            environmentId,
            scope: "published",
            expiresInMinutes,
          }),
        ),
      ).toBe("VALIDATION_FAILED");
    }
    const day = await owner.mutation(api.playground.createToken, {
      environmentId,
      scope: "published",
      expiresInMinutes: 24 * 60,
    });
    expect(day.expiresAt - START - 24 * 3_600_000).toBeLessThan(1000);
    const short = await owner.mutation(api.playground.createToken, {
      environmentId,
      scope: "published",
      expiresInMinutes: 5,
    });
    expect((await graphql(short.token, "{ posts { slug } }")).status).toBe(200);

    vi.setSystemTime(START + 5 * 60_000 + 1000);
    expect((await graphql(short.token, "{ posts { slug } }")).status).toBe(401);
    expect((await graphql(day.token, "{ posts { slug } }")).status).toBe(200);
    // Expired tokens leave the creator's list at once, and the tables with the next purge.
    const { tokens } = await owner.query(api.playground.context, { environmentId });
    expect(tokens.map((token) => token.tokenId)).toEqual([day.tokenId]);
    await t.mutation(internal.playground.purgeExpired, {});
    await t.run(async (ctx) => {
      expect(await ctx.db.get(short.tokenId)).toBeNull();
      expect(await ctx.db.get(day.tokenId)).not.toBeNull();
      expect(await ctx.db.query("playgroundTokens").collect()).toHaveLength(1);
    });
  });

  it("lists a member's own tokens without secrets, and lets them revoke only theirs", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId, graphql } = await setup(t);
    const developer = await addMember(t, projectId, "dev", "developer");
    const mine = await owner.mutation(api.playground.createToken, {
      environmentId,
      scope: "preview",
      expiresInMinutes: 60,
    });
    const theirs = await developer.mutation(api.playground.createToken, {
      environmentId,
      scope: "published",
      expiresInMinutes: 60,
    });
    const context = await owner.query(api.playground.context, { environmentId });
    expect(context.tokens).toEqual([
      {
        tokenId: mine.tokenId,
        name: "Playground (read all stages)",
        scope: "preview",
        permissions: ["content:read"],
        stages: ["DRAFT", "PUBLISHED"],
        environment: "main",
        expiresAt: mine.expiresAt,
      },
    ]);
    expect(JSON.stringify(context)).not.toContain(mine.token);
    // They are ordinary tokens: listed, and revocable, under Settings → API tokens too.
    const listed = await owner.query(api.apiTokens.list, { projectId });
    expect(listed.map((token) => token._id).sort()).toEqual([mine.tokenId, theirs.tokenId].sort());

    expect(
      await errorCode(developer.mutation(api.playground.revokeToken, { tokenId: mine.tokenId })),
    ).toBe("NOT_FOUND");
    await owner.mutation(api.playground.revokeToken, { tokenId: mine.tokenId });
    expect((await graphql(mine.token, "{ posts { slug } }")).status).toBe(401);
    expect((await graphql(theirs.token, "{ posts { slug } }")).status).toBe(200);
    expect((await owner.query(api.playground.context, { environmentId })).tokens).toEqual([]);
    const audited = await t.run(async (ctx) =>
      (await ctx.db.query("auditLog").collect())
        .filter((row) => row.targetId === mine.tokenId)
        .map((row) => row.action),
    );
    expect(audited).toEqual(["token.create", "token.revoke"]);

    // Revoked from the settings instead, it just leaves the list.
    await owner.mutation(api.apiTokens.revoke, { tokenId: theirs.tokenId });
    expect((await developer.query(api.playground.context, { environmentId })).tokens).toEqual([]);
  });

  it(`ends a member's oldest token past ${MAX_LIVE_TOKENS} live ones per project`, async () => {
    const t = newBackend();
    const { owner, environmentId } = await setup(t);
    const create = () =>
      owner.mutation(api.playground.createToken, {
        environmentId,
        scope: "published",
        expiresInMinutes: 10,
      });
    const made = [];
    for (let index = 0; index < MAX_LIVE_TOKENS; index++) made.push((await create()).tokenId);
    const live = async () =>
      (await owner.query(api.playground.context, { environmentId })).tokens.map((it) => it.tokenId);
    expect(await live()).toEqual(made);
    made.push((await create()).tokenId);
    expect(await live()).toEqual(made.slice(1));
  });

  it("follows an alias only when it points at the environment", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setup(t);
    expect(
      await errorCode(
        owner.mutation(api.playground.createToken, {
          environmentId,
          alias: "production",
          scope: "published",
          expiresInMinutes: 10,
        }),
      ),
    ).toBe("NOT_FOUND");
    await owner.mutation(api.environments.promote, { environmentId, name: "production" });
    const token = await owner.mutation(api.playground.createToken, {
      environmentId,
      alias: "production",
      scope: "published",
      expiresInMinutes: 10,
    });
    expect(token.environment).toBe("production");
    const context = await owner.query(api.playground.context, { environmentId });
    expect(context.aliases).toMatchObject([{ name: "production", environment: "main" }]);
    expect(context.tokens[0]?.environment).toBe("production");
  });
});

describe("playground context", () => {
  it("tells what the environment makes public and what the caller may do", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setup(t);
    const viewer = await addMember(t, projectId, "viewer", "viewer");
    const before = await viewer.query(api.playground.context, { environmentId });
    expect(before).toMatchObject({
      canCreateTokens: false,
      canShare: false,
      canPersist: false,
      lockdown: false,
      publicModels: [],
      environments: [{ apiId: "main", isPrimary: true }],
    });
    await owner.mutation(api.publicAccess.update, {
      environmentId,
      models: [{ modelId: postModel.id, stages: ["PUBLISHED"] }],
    });
    await owner.mutation(api.persistedQueries.setLockdown, { environmentId, enabled: true });
    const after = await owner.query(api.playground.context, { environmentId });
    expect(after).toMatchObject({
      canCreateTokens: true,
      canShare: true,
      canPersist: true,
      lockdown: true,
      publicModels: [{ apiId: "Post", stages: ["PUBLISHED"] }],
    });
  });
});

describe("playground reads as a member", () => {
  it("follows the locale chain and stega controls", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setup(t);
    const run = async (args: { locales?: string; stega?: boolean }) =>
      JSON.parse(
        await owner.query(api.graphql.studio, {
          environmentId,
          query: "{ posts(stage: DRAFT, orderBy: slug_ASC) { title } }",
          ...args,
        }),
      );
    expect((await run({})).data.posts).toEqual([{ title: "Draft" }, { title: "Live" }]);
    expect((await run({ locales: "xx" })).errors[0].extensions.code).toBe("BAD_REQUEST");
    const encoded = await run({ stega: true });
    expect(encoded.data.posts[0].title).not.toBe("Draft");
    expect(encoded.data.posts[0].title.startsWith("Draft")).toBe(true);
  });
});
