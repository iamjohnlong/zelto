import { type ModelDef, newId } from "@zelto/core";
import type { FunctionArgs } from "convex/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addMember,
  addRoleMember,
  type Backend,
  changeSchema,
  errorCode,
  field,
  newBackend,
  type SessionClient,
  setupProject,
} from "../test/setup";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const pageModel: ModelDef = {
  id: "mdl_page",
  apiId: "Page",
  pluralApiId: "Pages",
  displayName: "Page",
  kind: "model",
  titleFieldId: "fld_title",
  hierarchical: true,
  fields: [
    field({ id: "fld_title", apiId: "title", type: "string", required: true }),
    field({
      id: "fld_slug",
      apiId: "slug",
      type: "slug",
      unique: true,
      filterable: true,
      config: { slugSourceFieldId: "fld_title" },
    }),
  ],
};

/** Docs → Guides → Install, plus Blog at the top level, all published. */
async function setup(t: Backend) {
  const project = await setupProject(t);
  const { owner, environmentId } = project;
  await changeSchema(owner, environmentId, [{ op: "createModel", model: pageModel }]);
  const page = async (title: string, parentId: Id<"entries"> | null) => {
    const entryId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Page",
      data: { title },
    });
    if (parentId) await owner.mutation(api.hierarchy.move, { entryId, parentId, index: 0 });
    await owner.mutation(api.entries.publish, { entryId });
    return entryId;
  };
  const docs = await page("Docs", null);
  const guides = await page("Guides", docs);
  const install = await page("Install", guides);
  const blog = await page("Blog", null);
  const { token } = await owner.mutation(api.apiTokens.create, {
    environmentId,
    name: "Website",
    permissions: ["content:read"],
    stages: ["PUBLISHED"],
  });
  const request = async (query: string) => {
    const response = await t.fetch("/graphql", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query }),
    });
    return await response.json();
  };
  const slugs = async (where: string) =>
    (await request(`{ pages(where: ${where}, orderBy: createdAt_ASC) { slug } }`)).data.pages.map(
      (item: { slug: string }) => item.slug,
    );
  return { ...project, pages: { docs, guides, install, blog }, request, slugs };
}

describe("hierarchical models", () => {
  it("filters by parent, subtree and path, and outputs the tree", async () => {
    const t = newBackend();
    const { pages, request, slugs } = await setup(t);
    expect(await slugs(`{ _descendants_of: "${pages.docs}" }`)).toEqual(["guides", "install"]);
    expect(await slugs(`{ _descendants_of: "${pages.guides}" }`)).toEqual(["install"]);
    expect(await slugs(`{ parent: "${pages.docs}" }`)).toEqual(["guides"]);
    expect(await slugs("{ parent: null }")).toEqual(["docs", "blog"]);

    const install = await request(
      `{ pages(where: { path: "/docs/guides/install" }) { slug path parent { slug } ancestors { slug } children { slug } } }`,
    );
    expect(install).toEqual({
      data: {
        pages: [
          {
            slug: "install",
            path: "/docs/guides/install",
            parent: { slug: "guides" },
            ancestors: [{ slug: "docs" }, { slug: "guides" }],
            children: [],
          },
        ],
      },
    });
    const docs = await request(`{ pages(where: { path: "/docs" }) { children { slug } } }`);
    expect(docs.data.pages).toEqual([{ children: [{ slug: "guides" }] }]);
  });

  it("updates the subtree's paths after a parent's slug changes", async () => {
    const t = newBackend();
    const { owner, pages, slugs } = await setup(t);
    await owner.mutation(api.entries.update, {
      entryId: pages.docs,
      locale: "en",
      data: { slug: "documentation" },
    });
    await owner.mutation(api.entries.publish, { entryId: pages.docs });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await slugs(`{ path: "/documentation/guides/install" }`)).toEqual(["install"]);
    expect(await slugs(`{ path: "/docs/guides/install" }`)).toEqual([]);
  });

  it("moves a subtree, refusing cycles", async () => {
    const t = newBackend();
    const { owner, pages, slugs } = await setup(t);
    const move = (entryId: Id<"entries">, parentId: Id<"entries"> | null) =>
      owner.mutation(api.hierarchy.move, { entryId, parentId, index: 0 });
    expect(await errorCode(move(pages.docs, pages.install))).toBe("VALIDATION_FAILED");
    expect(await errorCode(move(pages.docs, pages.docs))).toBe("VALIDATION_FAILED");

    await move(pages.guides, pages.blog);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await slugs(`{ path: "/blog/guides/install" }`)).toEqual(["install"]);
    expect(await slugs(`{ _descendants_of: "${pages.blog}" }`)).toEqual(["guides", "install"]);
    expect(await slugs(`{ _descendants_of: "${pages.docs}" }`)).toEqual([]);
  });

  it("keeps an entry with children until they move or go", async () => {
    const t = newBackend();
    const { owner, environmentId, pages } = await setup(t);
    expect(await errorCode(owner.mutation(api.entries.remove, { entryId: pages.guides }))).toBe(
      "CONFLICT",
    );
    await owner.mutation(api.entries.remove, { entryId: pages.install });
    await owner.mutation(api.entries.remove, { entryId: pages.guides });
    const roots = await owner.query(api.hierarchy.children, {
      environmentId,
      modelApiId: "Page",
      parentId: null,
      locale: "en",
    });
    expect(roots.map((node) => [node.title, node.hasChildren])).toEqual([
      ["Docs", false],
      ["Blog", false],
    ]);
  });

  it("moves entries only as the role's rules allow", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId, pages, slugs } = await setup(t);
    await owner.mutation(api.environments.updateLocales, {
      environmentId,
      defaultLocale: "en",
      locales: [
        { code: "en", displayName: "English", fallbacks: [] },
        { code: "de", displayName: "German", fallbacks: ["en"] },
      ],
    });
    const permissions = ["content:read", "content:update"];
    const slugIs = (value: string) => [{ fieldId: "fld_slug", op: "eq" as const, value }];
    const move = (client: SessionClient, entryId: Id<"entries">, parentId: Id<"entries"> | null) =>
      client.mutation(api.hierarchy.move, { entryId, parentId, index: 0 });

    const german = await addRoleMember(t, owner, projectId, "german", {
      permissions,
      contentRules: [{ actions: ["update"], locales: ["de"] }],
    });
    expect(await errorCode(move(german, pages.install, null))).toBe("FORBIDDEN");

    const blogger = await addRoleMember(t, owner, projectId, "blogger", {
      permissions,
      contentRules: [
        { actions: ["read", "update"], modelIds: ["mdl_page"], where: slugIs("blog") },
        { actions: ["read"], modelIds: ["mdl_page"], where: slugIs("docs") },
      ],
    });
    expect(await errorCode(move(blogger, pages.install, null))).toBe("FORBIDDEN");
    // A parent the role can't read is refused like one that doesn't exist.
    expect(await errorCode(move(blogger, pages.blog, pages.guides))).toBe("VALIDATION_FAILED");
    await move(blogger, pages.blog, pages.docs);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await slugs(`{ path: "/docs/blog" }`)).toEqual(["blog"]);

    const editor = await addMember(t, projectId, "editor", "editor");
    await move(editor, pages.guides, pages.blog);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await slugs(`{ path: "/docs/blog/guides/install" }`)).toEqual(["install"]);
  });

  it("keeps an entry in place while a workflow step locks it", async () => {
    const t = newBackend();
    const { owner, environmentId, pages } = await setup(t);
    const step = {
      color: "#64748b",
      roleKeys: [],
      tokenIds: [],
      publishStages: [],
    };
    const locked = newId("wfs");
    await owner.mutation(api.workflows.create, {
      environmentId,
      name: "Editorial",
      modelIds: [pageModel.id],
      overrideRoleKeys: ["owner"],
      steps: [
        { ...step, id: newId("wfs"), apiId: "DRAFT", name: "Draft", editable: true },
        { ...step, id: locked, apiId: "REVIEW", name: "Review", editable: false },
      ],
    });
    const move = () =>
      owner.mutation(api.hierarchy.move, { entryId: pages.install, parentId: null, index: 0 });
    await t.run((ctx) => ctx.db.patch(pages.install, { workflowStepId: locked }));
    expect(await errorCode(move())).toBe("WORKFLOW_LOCKED");
    await t.run((ctx) => ctx.db.patch(pages.install, { workflowStepId: undefined }));
    await move();
  });

  it("shows a role with conditional rules a big tree within a query's limits", async () => {
    const t = newBackend({ limits: true });
    const project = await setup(t);
    const { owner, projectId, environmentId, pages } = project;
    // 500 published pages under Docs → Guides, written as `move` and `publish` leave them.
    await t.run(async (ctx) => {
      const base = { projectId, environmentId, modelId: pageModel.id };
      const by = { updatedAt: 1, updatedBy: owner.userId };
      for (let index = 0; index < 500; index++) {
        const slug = `page-${index}`;
        const entryId = await ctx.db.insert("entries", {
          ...base,
          ...by,
          createdBy: owner.userId,
          revision: 1,
          parentId: pages.guides,
          position: index + 10,
        });
        for (const stage of ["DRAFT", "PUBLISHED"]) {
          const doc = { ...base, ...by, entryId, stage, searchText: "" };
          const data = { fld_title: slug, fld_slug: slug };
          await ctx.db.insert("entryDocuments", { ...doc, locale: "*", data });
          await ctx.db.insert("entryDocuments", { ...doc, locale: "en", data: {} });
          await ctx.db.insert("fieldIndex", {
            environmentId,
            modelId: pageModel.id,
            stage,
            locale: "*",
            entryId,
            fieldId: "sys:path",
            value: `/docs/guides/${slug}`,
          });
        }
      }
    });
    const readsAllBut = (slug: string) => ({
      permissions: ["content:read"],
      contentRules: [
        {
          actions: ["read" as const],
          modelIds: [pageModel.id],
          where: [{ fieldId: "fld_slug", op: "not" as const, value: slug }],
        },
      ],
    });
    const children = (client: SessionClient) =>
      client.query(api.hierarchy.children, {
        environmentId,
        modelApiId: "Page",
        parentId: pages.guides,
        locale: "en",
      });
    const member = await addRoleMember(t, owner, projectId, "member", readsAllBut("page-7"));
    expect(await children(owner)).toHaveLength(501);
    const seen = await children(member);
    expect(seen).toHaveLength(500);
    expect(seen.map((node) => node.path)).toContain("/docs/guides/page-8");
    expect(seen.map((node) => node.path)).not.toContain("/docs/guides/page-7");
    // Someone who can't read an ancestor sees its pages without their paths.
    const noDocs = await addRoleMember(t, owner, projectId, "no-docs", readsAllBut("docs"));
    expect(new Set((await children(noDocs)).map((node) => node.path))).toEqual(new Set([null]));

    const roles = await owner.query(api.roles.list, { projectId });
    const roleId = roles.find((role) => role.name === "member")?._id;
    if (!roleId) throw new Error("no role");
    const { token } = await owner.mutation(api.apiTokens.create, {
      environmentId,
      name: "Limited",
      permissions: ["content:read"],
      stages: ["PUBLISHED"],
      roleId,
    });
    const response = await t.fetch("/graphql", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        query: `{ pagesConnection(where: { title_contains: "page" }) { aggregate { count } } }`,
      }),
    });
    expect(await response.json()).toEqual({
      data: { pagesConnection: { aggregate: { count: 499 } } },
    });
  });

  it("names and counts only entries the role can read", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId, pages } = await setup(t);
    const without = async (name: string, slug: string) =>
      await addRoleMember(t, owner, projectId, name, {
        permissions: ["content:read"],
        contentRules: [
          {
            actions: ["read"],
            modelIds: [pageModel.id],
            where: [{ fieldId: "fld_slug", op: "not", value: slug }],
          },
        ],
      });
    const noGuides = await without("no-guides", "guides");
    const noDocs = await without("no-docs", "docs");
    const crumbs = (client: SessionClient, entryId: Id<"entries">) =>
      client.query(api.hierarchy.breadcrumbs, { entryId, locale: "en" });
    const below = (client: SessionClient, entryId: Id<"entries">) =>
      client.query(api.hierarchy.descendants, { entryId });

    expect(await crumbs(owner, pages.guides)).toMatchObject({
      parentId: pages.docs,
      ancestors: [{ id: pages.docs }],
    });
    expect(await crumbs(noGuides, pages.guides)).toBeNull();
    const install = await crumbs(noGuides, pages.install);
    expect(install?.parentId).toBeNull();
    expect(install?.ancestors.map((node) => node.id)).toEqual([pages.docs]);

    expect(await below(owner, pages.docs)).toEqual([pages.guides, pages.install]);
    expect(await below(noGuides, pages.docs)).toEqual([pages.install]);
    expect(await below(noDocs, pages.docs)).toEqual([]);

    const roots = async (client: SessionClient) =>
      (
        await client.query(api.hierarchy.children, {
          environmentId,
          modelApiId: "Page",
          parentId: null,
          locale: "en",
        })
      ).map((node) => [node.title, node.hasChildren, node.childCount]);
    expect(await roots(owner)).toEqual([
      ["Docs", true, 1],
      ["Blog", false, 0],
    ]);
    expect(await roots(noGuides)).toEqual([
      ["Docs", false, 0],
      ["Blog", false, 0],
    ]);
  });

  it("places imported entries only as the role's rules and freezes allow", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setup(t);
    await owner.mutation(api.environments.updateLocales, {
      environmentId,
      defaultLocale: "en",
      locales: [
        { code: "en", displayName: "English", fallbacks: [] },
        { code: "de", displayName: "German", fallbacks: ["en"] },
      ],
    });
    const permissions = ["content:read", "content:create", "content:update"];
    const importer = async (
      name: string,
      contentRules?: FunctionArgs<typeof api.roles.create>["contentRules"],
    ) => {
      const roleId = await owner.mutation(api.roles.create, {
        projectId,
        name,
        permissions,
        ...(contentRules ? { contentRules } : {}),
      });
      const { token } = await owner.mutation(api.apiTokens.create, {
        environmentId,
        name,
        permissions,
        stages: ["DRAFT"],
        roleId,
      });
      return async (pass: string) => {
        const page = (id: string, extra: Record<string, unknown> = {}) => ({
          id,
          model: "Page",
          documents: { DRAFT: { "*": { title: id, slug: id }, en: {} } },
          ...extra,
        });
        const response = await t.fetch("/management/v1/import/entries", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            source: "x",
            pass,
            entries: [page("handbook"), page("intro", { parent: "handbook", position: 0 })],
          }),
        });
        const [, intro] = await response.json();
        const entryId: Id<"entries"> = intro.entryId ?? introId;
        const entry = await t.run((ctx) => ctx.db.get(entryId));
        return { status: intro.status, error: intro.error, entryId, parentId: entry?.parentId };
      };
    };
    let introId = "" as Id<"entries">;
    const all = await importer("Everything");
    introId = (await all("create")).entryId;

    const german = await importer("German", [{ actions: ["update"], locales: ["de"] }]);
    const refused = await german("link");
    expect(refused).toMatchObject({ status: "failed", parentId: undefined });
    expect(refused.error).toContain("FORBIDDEN");

    const noHandbook = await importer("No handbook", [
      {
        actions: ["read"],
        modelIds: [pageModel.id],
        where: [{ fieldId: "fld_slug", op: "not", value: "handbook" }],
      },
    ]);
    expect(await noHandbook("link")).toMatchObject({ status: "failed", parentId: undefined });

    const freezeId = await owner.mutation(api.freezes.create, {
      environmentId,
      name: "Launch",
      actions: ["edit"],
      modelIds: [],
      stages: [],
      exemptRoleKeys: [],
    });
    const frozen = await all("link");
    expect(frozen).toMatchObject({ status: "failed", parentId: undefined });
    expect(frozen.error).toContain("CONTENT_FROZEN");
    await owner.mutation(api.freezes.remove, { freezeId });

    const linked = await all("link");
    expect(linked.status).toBe("linked");
    expect(linked.parentId).toBeDefined();
  });
});
