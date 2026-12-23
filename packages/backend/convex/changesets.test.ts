import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addRoleMember,
  type Backend,
  changeSchema,
  errorCode,
  field,
  newBackend,
  postModel,
  setupProject,
} from "../test/setup";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

/** Writes one DRAFT entry of Post straight to the tables, as entries.create would. */
async function seedPostEntry(
  t: Backend,
  projectId: Id<"projects">,
  environmentId: Id<"environments">,
  data: Record<string, unknown>,
) {
  return await t.run(async (ctx) => {
    const entryId = await ctx.db.insert("entries", {
      projectId,
      environmentId,
      modelId: postModel.id,
      createdBy: "seed",
      updatedBy: "seed",
      updatedAt: 0,
      revision: 0,
    });
    await ctx.db.insert("entryDocuments", {
      projectId,
      environmentId,
      modelId: postModel.id,
      entryId,
      stage: "DRAFT",
      locale: "*",
      data,
      searchText: "",
      updatedAt: 0,
      updatedBy: "seed",
    });
    for (const [fieldId, value] of Object.entries(data)) {
      if (fieldId !== "fld_published") continue;
      await ctx.db.insert("fieldIndex", {
        environmentId,
        modelId: postModel.id,
        stage: "DRAFT",
        locale: "*",
        fieldId,
        value: value as string,
        entryId,
      });
    }
    return entryId;
  });
}

describe("changesets", () => {
  it("applies a proposed changeset and bumps the schema version", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setupProject(t);
    const result = await changeSchema(owner, environmentId, [
      { op: "createModel", model: postModel },
    ]);
    expect(result).toEqual({ schemaVersion: 1 });
    const { snapshot, schemaVersion } = await owner.query(api.models.getSnapshot, {
      environmentId,
    });
    expect(schemaVersion).toBe(1);
    expect(snapshot.models).toEqual([postModel]);
  });

  it("rejects an invalid changeset at propose time", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setupProject(t);
    const invalid = { ...postModel, apiId: "1post" };
    expect(
      await errorCode(
        owner.mutation(api.changesets.propose, {
          environmentId,
          title: "bad",
          source: "ui",
          ops: [{ op: "createModel", model: invalid }],
        }),
      ),
    ).toBe("INVALID_SCHEMA");
  });

  it("refuses a changeset proposed against an older schema version", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setupProject(t);
    const propose = (title: string) =>
      owner.mutation(api.changesets.propose, {
        environmentId,
        title,
        source: "ui",
        ops: [{ op: "createModel", model: postModel }],
      });
    const first = await propose("first");
    const second = await propose("second");
    await owner.mutation(api.changesets.apply, { changesetId: first, confirmDestructive: false });
    expect(
      await errorCode(
        owner.mutation(api.changesets.apply, { changesetId: second, confirmDestructive: false }),
      ),
    ).toBe("STALE_CHANGESET");
  });

  it("requires confirmation to delete a field, then purges its values and index rows", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
    await seedPostEntry(t, projectId, environmentId, {
      fld_published: "2026-01-01",
      fld_body: "x",
    });

    const deleteOp = [
      { op: "deleteField" as const, modelId: postModel.id, fieldId: "fld_published" },
    ];
    expect(await errorCode(changeSchema(owner, environmentId, deleteOp))).toBe(
      "CONFIRMATION_REQUIRED",
    );
    await changeSchema(owner, environmentId, deleteOp, true);
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const { docs, indexRows } = await t.run(async (ctx) => ({
      docs: await ctx.db.query("entryDocuments").collect(),
      indexRows: await ctx.db.query("fieldIndex").collect(),
    }));
    expect(docs.map((doc) => doc.data)).toEqual([{ fld_body: "x" }]);
    expect(indexRows.filter((row) => row.fieldId === "fld_published")).toEqual([]);
  });

  it("backfills fieldIndex rows when a field becomes filterable", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
    const entryId = await seedPostEntry(t, projectId, environmentId, { fld_rating: 4 });

    await changeSchema(owner, environmentId, [
      {
        op: "updateField",
        modelId: postModel.id,
        fieldId: "fld_rating",
        patch: { filterable: true },
      },
    ]);
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const rows = await t.run((ctx) => ctx.db.query("fieldIndex").collect());
    expect(rows.filter((row) => row.fieldId === "fld_rating")).toEqual([
      expect.objectContaining({ entryId, stage: "DRAFT", locale: "*", value: 4 }),
    ]);
  });

  it("rebuilds search text when a field's searchable flag changes", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
    // Seeded with an empty searchText, as if body had not been searchable when it was written.
    const entryId = await seedPostEntry(t, projectId, environmentId, {
      fld_body: "Quarterly report",
    });
    const searchTextOf = () =>
      t.run(async (ctx) => {
        const docs = await ctx.db.query("entryDocuments").collect();
        return docs.find((doc) => doc.entryId === entryId)?.searchText;
      });

    await changeSchema(owner, environmentId, [
      {
        op: "updateField",
        modelId: postModel.id,
        fieldId: "fld_body",
        patch: { searchable: false },
      },
    ]);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await searchTextOf()).toBe("");

    await changeSchema(owner, environmentId, [
      {
        op: "updateField",
        modelId: postModel.id,
        fieldId: "fld_body",
        patch: { searchable: true },
      },
    ]);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await searchTextOf()).toContain("Quarterly report");
  });

  it("are proposed, but not applied, by a role limited to some content", async () => {
    const t = newBackend();
    const { owner, projectId, environmentId } = await setupProject(t);
    await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
    const permissions = ["content:read", "schema:write"];
    const limited = await addRoleMember(t, owner, projectId, "limited", {
      permissions,
      fieldAccess: [{ modelId: postModel.id, fieldId: "fld_body", access: "hidden" }],
    });
    const architect = await addRoleMember(t, owner, projectId, "architect", { permissions });
    const changesetId = await limited.mutation(api.changesets.propose, {
      environmentId,
      title: "Add stars",
      source: "code",
      ops: [
        {
          op: "addField",
          modelId: postModel.id,
          field: field({ id: "fld_stars", apiId: "stars", type: "int" }),
        },
      ],
    });
    const apply = (client: typeof owner) =>
      client.mutation(api.changesets.apply, { changesetId, confirmDestructive: false });
    expect(await errorCode(apply(limited))).toBe("FORBIDDEN");
    expect(await apply(architect)).toEqual({ schemaVersion: 2 });
  });

  it("stores field groups and ungroups fields when a group is deleted, without confirmation", async () => {
    const t = newBackend();
    const { owner, environmentId } = await setupProject(t);
    await changeSchema(owner, environmentId, [{ op: "createModel", model: postModel }]);
    const seo = { id: "grp_seo", apiId: "seo", displayName: "SEO", kind: "tab" as const };
    await changeSchema(owner, environmentId, [
      { op: "createGroup", modelId: postModel.id, group: seo },
      { op: "updateField", modelId: postModel.id, fieldId: "fld_slug", patch: { groupId: seo.id } },
    ]);
    const grouped = await owner.query(api.models.getSnapshot, { environmentId });
    const post = grouped.snapshot.models[0];
    expect(post?.groups).toEqual([seo]);
    expect(post?.fields.find((field) => field.id === "fld_slug")?.groupId).toBe(seo.id);

    const result = await changeSchema(owner, environmentId, [
      { op: "deleteGroup", modelId: postModel.id, groupId: seo.id },
    ]);
    expect(result).toEqual({ schemaVersion: 3 });
    const { snapshot } = await owner.query(api.models.getSnapshot, { environmentId });
    expect(snapshot.models).toEqual([postModel]);
  });
});
