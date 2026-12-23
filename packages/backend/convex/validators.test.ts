import type { ModelDef } from "@zelto/core";
import { ConvexError } from "convex/values";
import { describe, expect, it } from "vitest";
import {
  addMember,
  addRoleMember,
  type Backend,
  changeSchema,
  errorCode,
  field,
  newBackend,
  setupProject,
} from "../test/setup";
import { api } from "./_generated/api";

/** The `data` of the ConvexError `promise` fails with. */
async function errorData(promise: Promise<unknown>): Promise<Record<string, unknown>> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ConvexError) return error.data as Record<string, unknown>;
    throw error;
  }
  throw new Error("expected the call to fail");
}

const NO_SHOUTING = `
  export default function validate(value: string): true | string {
    return value === value.toUpperCase() ? "Don't shout" : true;
  }`;

const ISBN = `
  // ISBN-13 check digit.
  export function validate(value: string) {
    const digits = value.replace(/-/g, "");
    if (!/^\\d{13}$/.test(digits)) return "An ISBN has 13 digits";
    const sum = [...digits].reduce((total, d, i) => total + Number(d) * (i % 2 ? 3 : 1), 0);
    return sum % 10 === 0 || "The check digit is wrong";
  }`;

const TAGS = `
  export function validate(tags: string[], { entry }: { entry: { title?: string } }) {
    return tags.flatMap((tag, index) =>
      tag === entry.title ? [{ path: \`[\${index}]\`, message: "A tag can't repeat the title" }] : [],
    );
  }`;

async function setupValidators(t: Backend) {
  const project = await setupProject(t);
  const { owner, environmentId } = project;
  const save = (name: string, source: string, runOn = { draft: true, publish: true }) =>
    owner.mutation(api.validators.save, { environmentId, name, source, runOn });
  return { ...project, save };
}

function bookModel(validators: { title?: string[]; isbn?: string[]; tags?: string[] }): ModelDef {
  return {
    id: "mdl_book",
    apiId: "Book",
    pluralApiId: "Books",
    displayName: "Book",
    kind: "model",
    fields: [
      field({
        id: "fld_title",
        apiId: "title",
        type: "string",
        required: true,
        ...(validators.title ? { validations: { custom: validators.title } } : {}),
      }),
      field({
        id: "fld_isbn",
        apiId: "isbn",
        type: "string",
        ...(validators.isbn ? { validations: { custom: validators.isbn } } : {}),
      }),
      field({
        id: "fld_tags",
        apiId: "tags",
        type: "string",
        list: true,
        ...(validators.tags ? { validations: { custom: validators.tags } } : {}),
      }),
      field({
        id: "fld_cover",
        apiId: "cover",
        type: "component",
        config: { allowedComponentIds: ["mdl_cover"] },
      }),
    ],
  };
}

function coverModel(captionValidators: string[]): ModelDef {
  return {
    id: "mdl_cover",
    apiId: "Cover",
    pluralApiId: "Covers",
    displayName: "Cover",
    kind: "component",
    fields: [
      field({
        id: "fld_caption",
        apiId: "caption",
        type: "string",
        validations: { custom: captionValidators },
      }),
    ],
  };
}

describe("custom validators", () => {
  it("saves versions, restores them, and won't save code that doesn't load", async () => {
    const t = newBackend();
    const { owner, environmentId, save } = await setupValidators(t);
    const id = await save("No shouting", NO_SHOUTING);
    expect(id).toMatch(/^cvl_[a-z0-9]{12}$/);
    await owner.mutation(api.validators.save, {
      environmentId,
      validatorId: id,
      name: "No shouting",
      source: "export const validate = () => true",
      runOn: { draft: false, publish: true },
    });
    const versions = await owner.query(api.validators.versions, { environmentId, validatorId: id });
    expect(versions.map((version) => version.revision)).toEqual([2, 1]);
    await owner.mutation(api.validators.restore, { environmentId, validatorId: id, revision: 1 });
    const [restored] = await owner.query(api.validators.list, { environmentId });
    expect(restored).toMatchObject({ revision: 3, source: NO_SHOUTING, usedBy: [] });

    const syntax = await errorData(save("Broken", "export function validate( {"));
    expect(syntax).toMatchObject({ code: "VALIDATION_FAILED" });
    const noValidate = await errorData(save("Nameless", "export const check = () => true"));
    expect(noValidate.message).toContain("must export a function named validate");
    // No modules in the sandbox: an import fails at load.
    const imports = await errorData(
      save("Imports", "import fs from 'node:fs'; export const validate = () => fs.existsSync('/')"),
    );
    expect(imports.message).toContain("require");
    expect(await errorCode(save("no shouting", NO_SHOUTING))).toBe("CONFLICT");
  });

  it("checks references from fields, and keeps validators that are in use", async () => {
    const t = newBackend();
    const { owner, environmentId, save } = await setupValidators(t);
    const unknown = await errorData(
      changeSchema(owner, environmentId, [
        { op: "createModel", model: coverModel([]) },
        { op: "createModel", model: bookModel({ title: ["cvl_aaaaaaaaaaaa"] }) },
      ]),
    );
    expect(unknown).toMatchObject({ code: "INVALID_SCHEMA" });
    const id = await save("No shouting", NO_SHOUTING);
    await changeSchema(owner, environmentId, [
      { op: "createModel", model: coverModel([]) },
      { op: "createModel", model: bookModel({ title: [id] }) },
    ]);
    const [listed] = await owner.query(api.validators.list, { environmentId });
    expect(listed?.usedBy).toEqual(["Book.title"]);
    expect(
      await errorCode(owner.mutation(api.validators.remove, { environmentId, validatorId: id })),
    ).toBe("CONFLICT");
  });

  it("blocks saving a draft, with the path of the problem, inside components and lists", async () => {
    const t = newBackend();
    const { owner, environmentId, save } = await setupValidators(t);
    const shout = await save("No shouting", NO_SHOUTING);
    const tags = await save("Tags", TAGS);
    await changeSchema(owner, environmentId, [
      { op: "createModel", model: coverModel([shout]) },
      { op: "createModel", model: bookModel({ title: [shout], tags: [tags] }) },
    ]);
    const create = (data: Record<string, unknown>) =>
      owner.mutation(api.entries.create, { environmentId, modelApiId: "Book", data });

    const shouted = await errorData(create({ title: "HELLO" }));
    expect(shouted).toMatchObject({
      code: "VALIDATION_FAILED",
      details: { errors: [{ path: "title", code: "custom", message: "Don't shout" }] },
    });
    const nested = await errorData(
      create({
        title: "Fine",
        tags: ["a", "Fine"],
        cover: { component: "Cover", data: { caption: "LOUD" } },
      }),
    );
    expect(nested).toMatchObject({
      details: {
        errors: [
          { path: "tags[1]", code: "custom", message: "A tag can't repeat the title" },
          { path: "cover.caption", code: "custom", message: "Don't shout" },
        ],
      },
    });
    // Empty values are left to `required`.
    const entryId = await create({ title: "Quiet", tags: [] });
    expect(entryId).toBeTruthy();
  });

  it("runs publish validators on publish, with every other problem", async () => {
    const t = newBackend();
    const { owner, environmentId, save } = await setupValidators(t);
    const isbn = await save("ISBN", ISBN, { draft: false, publish: true });
    const slow = await save("Slow", "export function validate() { for (;;) {} }", {
      draft: false,
      publish: true,
    });
    await changeSchema(owner, environmentId, [
      { op: "createModel", model: coverModel([]) },
      { op: "createModel", model: bookModel({ isbn: [isbn], tags: [slow] }) },
    ]);
    // Drafts save: these validators run on publish only.
    const entryId = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Book",
      data: { isbn: "978-3-16-148410-1", tags: ["x"] },
    });
    const failed = await errorData(owner.mutation(api.entries.publish, { entryId }));
    expect(failed).toMatchObject({
      code: "VALIDATION_FAILED",
      details: {
        errors: expect.arrayContaining([
          expect.objectContaining({ path: "title", code: "required" }),
          expect.objectContaining({
            path: "isbn",
            code: "custom",
            message: "The check digit is wrong",
          }),
          expect.objectContaining({
            path: "tags",
            code: "custom",
            message: "“Slow” couldn't check this: it took too long",
          }),
        ]),
      },
    });

    await owner.mutation(api.entries.update, {
      entryId,
      locale: "en",
      data: { title: "Dune", isbn: "978-3-16-148410-0", tags: [] },
    });
    await owner.mutation(api.entries.publish, { entryId });
    const published = await owner.query(api.entries.get, {
      entryId,
      stage: "PUBLISHED",
      locale: "en",
    });
    expect(published?.data.isbn).toBe("978-3-16-148410-0");
  });

  it("test-runs a source on a sample value, sandboxed", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setupValidators(t);
    const run = (source: string, value: unknown, context?: { entry?: unknown }) =>
      owner.mutation(api.validators.test, {
        environmentId,
        source,
        name: "Sample",
        value,
        ...(context ? { context } : {}),
      });
    expect(await run(ISBN, "978-3-16-148410-0")).toMatchObject({ passed: true, issues: [] });
    expect(await run(ISBN, "123")).toMatchObject({
      passed: false,
      issues: [{ path: "value", message: "An ISBN has 13 digits" }],
    });
    expect(
      await run("export function validate() { const a = []; for (;;) a.push(new Array(1e5)) }", 1),
    ).toMatchObject({
      passed: false,
      issues: [{ message: "“Sample” couldn't check this: it used too much memory" }],
    });
    expect(
      await run(
        "export const validate = () => [typeof fetch, typeof process, typeof Convex, typeof require].join()",
        1,
      ),
    ).toMatchObject({ issues: [{ message: "undefined,undefined,undefined,undefined" }] });
    expect(await run("export const validate = () => 42", 1)).toMatchObject({
      passed: false,
      issues: [{ message: expect.stringContaining("validate must return true") }],
    });
    const timed = await run("export const validate = () => true", 1);
    expect(timed.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("is configuration as code: read with the settings, created with the plan's own id", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setupValidators(t);
    const { token } = await owner.mutation(api.apiTokens.create, {
      environmentId,
      name: "CI",
      permissions: ["content:read", "settings:write", "schema:write"],
      stages: ["DRAFT"],
    });
    const call = async (method: string, path: string, body?: unknown) => {
      const response = await t.fetch(`/management/v1/${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json() };
    };
    const read = await call("GET", "settings");
    expect(read.body.settings.validators).toEqual([]);
    const id = "cvl_isbn00000001";
    const created = await call("POST", "settings/apply", {
      base: { validators: read.body.hashes.validators },
      changes: [
        {
          section: "validators",
          action: "create",
          id,
          name: "ISBN",
          source: ISBN,
          runOn: { draft: false, publish: true },
        },
      ],
    });
    expect(created.status).toBe(200);
    // The schema can name it now.
    await changeSchema(owner, environmentId, [
      { op: "createModel", model: coverModel([]) },
      { op: "createModel", model: bookModel({ isbn: [id] }) },
    ]);
    const again = await call("GET", "settings");
    expect(again.body.settings.validators).toEqual([
      { id, name: "ISBN", source: ISBN, runOn: { draft: false, publish: true } },
    ]);
    const stale = await call("POST", "settings/apply", {
      base: { validators: read.body.hashes.validators },
      changes: [{ section: "validators", action: "remove", id }],
    });
    expect(stale.body.error.code).toBe("STALE_CHANGESET");
    const inUse = await call("POST", "settings/apply", {
      base: { validators: again.body.hashes.validators },
      changes: [{ section: "validators", action: "remove", id }],
    });
    expect(inUse.body.error.code).toBe("CONFLICT");
  });

  it("isn't changed by a role limited to some content, which can still try sources out", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId, save } = await setupValidators(t);
    await changeSchema(owner, environmentId, [{ op: "createModel", model: coverModel([]) }]);
    const validatorId = await save("Quiet", NO_SHOUTING);
    const permissions = ["content:read", "schema:write"];
    const limited = await addRoleMember(t, owner, projectId, "limited", {
      permissions,
      contentRules: [{ actions: ["read"], stages: ["PUBLISHED"] }],
    });
    const architect = await addRoleMember(t, owner, projectId, "architect", { permissions });
    const input = {
      environmentId,
      name: "Mine",
      source: "export const validate = () => true",
      runOn: { draft: true, publish: true },
    };
    const target = { environmentId, validatorId };
    const refused = [
      () => limited.mutation(api.validators.save, input),
      () => limited.mutation(api.validators.restore, { ...target, revision: 1 }),
      () => limited.mutation(api.validators.remove, target),
    ];
    for (const attempt of refused) expect(await errorCode(attempt())).toBe("FORBIDDEN");
    expect(
      await limited.mutation(api.validators.test, {
        environmentId,
        source: input.source,
        value: "x",
      }),
    ).toMatchObject({ passed: true });
    await architect.mutation(api.validators.save, input);
    await architect.mutation(api.validators.restore, { ...target, revision: 1 });
    await architect.mutation(api.validators.remove, target);
  });

  it("needs schema:write to change validators", async () => {
    const t = newBackend();
    const { projectId, environmentId } = await setupValidators(t);
    const editor = await addMember(t, projectId, "editor", "editor");
    expect(
      await errorCode(
        editor.mutation(api.validators.save, {
          environmentId,
          name: "Mine",
          source: "export const validate = () => true",
          runOn: { draft: true, publish: true },
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(await editor.query(api.validators.list, { environmentId })).toEqual([]);
  });
});
