import type { ModelDef } from "@zelto/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addMember,
  addRoleMember,
  changeSchema,
  errorCode,
  field,
  newBackend,
  type SessionClient,
  setupProject,
  signUp,
} from "../test/setup";
import { api } from "./_generated/api";
import type { Id } from "./_generated/dataModel";

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

const articleModel: ModelDef = {
  id: "mdl_article",
  apiId: "Article",
  pluralApiId: "Articles",
  displayName: "Article",
  kind: "model",
  fields: [
    field({ id: "fld_title", apiId: "title", type: "string" }),
    field({ id: "fld_story", apiId: "story", type: "richText" }),
    field({ id: "fld_summary", apiId: "summary", type: "richText", localized: true }),
  ],
};

const paragraph = (text: string) => ({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
});

/** A step inserting `text` at the start of the first paragraph, as ProseMirror serializes it. */
const insertStep = (text: string) =>
  JSON.stringify({
    stepType: "replace",
    from: 1,
    to: 1,
    slice: { content: [{ type: "text", text }] },
  });

async function setup() {
  const t = newBackend();
  const project = await setupProject(t);
  const { owner, projectId, environmentId } = project;
  await changeSchema(owner, environmentId, [{ op: "createModel", model: articleModel }]);
  const editor = await addMember(t, projectId, "editor", "editor");
  const viewer = await addMember(t, projectId, "viewer", "viewer");
  const stranger = await signUp(t, "stranger");
  await stranger.mutation(api.instance.ensureMember, {});
  const entryId = await owner.mutation(api.entries.create, {
    environmentId,
    modelApiId: "Article",
    data: { title: "Hello", story: paragraph("Once") },
  });
  const story = { entryId, locale: "en", fieldApiId: "story" };
  return { t, ...project, editor, viewer, stranger, entryId, story };
}

const draftOf = async (client: SessionClient, entryId: Id<"entries">) =>
  (await client.query(api.entries.get, { entryId, stage: "DRAFT", locale: "en" }))?.data;

describe("rich text co-editing", () => {
  it("starts the document from the draft, shared by every locale for a shared field", async () => {
    const { editor, story } = await setup();
    expect(await editor.query(api.coEditing.session, story)).toBeNull();
    const docId = await editor.mutation(api.coEditing.open, story);
    expect(docId).toContain("/*/fld_story/1");
    // Opening again (in any locale: the field isn't localized) gives the same document.
    expect(await editor.mutation(api.coEditing.open, { ...story, locale: "en" })).toBe(docId);
    const snapshot = await editor.query(api.richTextSync.getSnapshot, { id: docId });
    expect(snapshot.content && JSON.parse(snapshot.content)).toEqual(paragraph("Once"));
    expect(await editor.query(api.coEditing.session, story)).toMatchObject({
      docId,
      inSync: true,
      writtenVersion: 1,
    });
    // A localized field gets a document per locale.
    const summary = await editor.mutation(api.coEditing.open, { ...story, fieldApiId: "summary" });
    expect(summary).toContain("/en/fld_summary/1");
  });

  it("checks content:read to read and content:update plus field access to edit", async () => {
    const { t, projectId, owner, viewer, stranger, story } = await setup();
    const docId = await owner.mutation(api.coEditing.open, story);
    // Viewers read the document and see the session, but can't open, send steps or snapshots.
    await viewer.query(api.richTextSync.getSnapshot, { id: docId });
    expect(await viewer.query(api.richTextSync.latestVersion, { id: docId })).toBe(1);
    expect(await errorCode(viewer.mutation(api.coEditing.open, story))).toBe("FORBIDDEN");
    expect(
      await errorCode(
        viewer.mutation(api.richTextSync.submitSteps, {
          id: docId,
          version: 1,
          clientId: "viewer",
          steps: [insertStep("x")],
        }),
      ),
    ).toBe("FORBIDDEN");
    expect(
      await errorCode(
        viewer.mutation(api.richTextSync.submitSnapshot, {
          id: docId,
          version: 2,
          content: JSON.stringify(paragraph("xOnce")),
        }),
      ),
    ).toBe("FORBIDDEN");
    // Outsiders don't learn the document exists.
    expect(await errorCode(stranger.query(api.richTextSync.getSnapshot, { id: docId }))).toBe(
      "NOT_FOUND",
    );
    // A role that can update content, but has the field read-only, can't edit it.
    const limited = await signUp(t, "limited");
    await limited.mutation(api.instance.ensureMember, {});
    await t.run(async (ctx) => {
      const roleId = await ctx.db.insert("roles", {
        projectId,
        key: "storyReader",
        name: "Story reader",
        system: false,
        permissions: ["content:read", "content:update"],
        fieldAccess: [{ modelId: "mdl_article", fieldId: "fld_story", access: "readOnly" }],
      });
      await ctx.db.insert("projectMembers", { projectId, userId: limited.userId, roleId });
    });
    await limited.query(api.richTextSync.getSteps, { id: docId, version: 1 });
    expect(await errorCode(limited.mutation(api.coEditing.open, story))).toBe("FORBIDDEN");
    expect(
      await errorCode(
        limited.mutation(api.richTextSync.submitSteps, {
          id: docId,
          version: 1,
          clientId: "limited",
          steps: [insertStep("x")],
        }),
      ),
    ).toBe("FORBIDDEN");
  });

  it("takes reading the entry to edit its text", async () => {
    const { owner, projectId, environmentId, t, entryId, story } = await setup();
    const docId = await owner.mutation(api.coEditing.open, story);
    const other = await owner.mutation(api.entries.create, {
      environmentId,
      modelApiId: "Article",
      data: { title: "Public", story: paragraph("Open") },
    });
    // Updates every article, reads only the one called Public.
    const editor = await addRoleMember(t, owner, projectId, "partial", {
      permissions: ["content:read", "content:update"],
      contentRules: [
        {
          actions: ["read"],
          modelIds: [articleModel.id],
          where: [{ fieldId: "fld_title", op: "eq", value: "Public" }],
        },
      ],
    });
    const content = JSON.stringify(paragraph("Mine"));
    const steps = { version: 1, clientId: "partial", steps: [insertStep("x")] };
    const refused = [
      editor.mutation(api.coEditing.open, story),
      editor.query(api.coEditing.session, story),
      editor.mutation(api.coEditing.save, { docId, version: 1, content }),
      editor.mutation(api.coEditing.cursor, { docId, session: "s", from: 1, to: 1 }),
      editor.query(api.coEditing.cursors, { docId }),
      editor.query(api.richTextSync.getSnapshot, { id: docId }),
      editor.query(api.richTextSync.getSteps, { id: docId, version: 1 }),
      editor.query(api.richTextSync.latestVersion, { id: docId }),
      editor.mutation(api.richTextSync.submitSteps, { id: docId, ...steps }),
      editor.mutation(api.richTextSync.submitSnapshot, { id: docId, version: 1, content }),
    ];
    for (const call of refused) expect(await errorCode(call)).toBe("NOT_FOUND");
    expect(await editor.query(api.coEditing.lastEdit, { entryId })).toBeNull();

    // What they can read, they edit, a locale without text of its own included.
    const mine = await editor.mutation(api.coEditing.open, { ...story, entryId: other });
    expect(await editor.mutation(api.richTextSync.submitSteps, { id: mine, ...steps })).toEqual({
      status: "synced",
    });
    await owner.mutation(api.environments.updateLocales, {
      environmentId,
      defaultLocale: "en",
      locales: [
        { code: "en", displayName: "English", fallbacks: [] },
        { code: "de", displayName: "German", fallbacks: ["en"] },
      ],
    });
    const summary = { entryId: other, locale: "de", fieldApiId: "summary" };
    expect(await editor.mutation(api.coEditing.open, summary)).toContain("/de/fld_summary/1");
  });

  it("writes snapshots into the draft through validation", async () => {
    const { owner, editor, entryId, story } = await setup();
    const docId = await editor.mutation(api.coEditing.open, story);
    expect(
      await editor.mutation(api.richTextSync.submitSteps, {
        id: docId,
        version: 1,
        clientId: "editor",
        steps: [insertStep("Twice ")],
      }),
    ).toEqual({ status: "synced" });
    await editor.mutation(api.richTextSync.submitSnapshot, {
      id: docId,
      version: 2,
      content: JSON.stringify(paragraph("Twice Once")),
    });
    expect((await draftOf(owner, entryId))?.story).toEqual(paragraph("Twice Once"));
    expect(await owner.query(api.coEditing.lastEdit, { entryId })).toMatchObject({
      username: "editor",
    });
    // An older version never overwrites a newer one.
    await editor.mutation(api.coEditing.save, {
      docId,
      version: 2,
      content: JSON.stringify(paragraph("stale")),
    });
    expect((await draftOf(owner, entryId))?.story).toEqual(paragraph("Twice Once"));

    const typed = async (version: number, text: string) =>
      await editor.mutation(api.richTextSync.submitSteps, {
        id: docId,
        version,
        clientId: "editor",
        steps: [insertStep(text)],
      });
    await typed(2, "a");
    // Embeds aren't allowed in this field: validation rejects the snapshot, the draft keeps
    // what it had.
    const embedded = {
      type: "doc",
      content: [{ type: "embed", attrs: { entryId } }],
    };
    expect(
      await errorCode(
        editor.mutation(api.richTextSync.submitSnapshot, {
          id: docId,
          version: 3,
          content: JSON.stringify(embedded),
        }),
      ),
    ).toBe("VALIDATION_FAILED");
    expect((await draftOf(owner, entryId))?.story).toEqual(paragraph("Twice Once"));

    // An empty document clears the field, as the editor does.
    await typed(3, "b");
    await editor.mutation(api.coEditing.save, {
      docId,
      version: 4,
      content: JSON.stringify({ type: "doc", content: [{ type: "paragraph" }] }),
    });
    expect((await draftOf(owner, entryId))?.story).toBeNull();
    expect(await editor.query(api.coEditing.session, story)).toMatchObject({
      inSync: true,
      writtenVersion: 4,
    });
  });

  it("replaces the document when the draft is changed outside the editor", async () => {
    const { owner, editor, entryId, story } = await setup();
    const docId = await editor.mutation(api.coEditing.open, story);
    // An API write (or a restore, or an approved suggestion) changes the draft.
    await owner.mutation(api.entries.update, {
      entryId,
      locale: "en",
      data: { story: paragraph("Rewritten") },
    });
    expect(await editor.query(api.coEditing.session, story)).toMatchObject({
      docId,
      inSync: false,
    });
    await editor.mutation(api.richTextSync.submitSteps, {
      id: docId,
      version: 1,
      clientId: "editor",
      steps: [insertStep("Typed ")],
    });
    // A snapshot of the old document can't overwrite that change.
    expect(
      await errorCode(
        editor.mutation(api.richTextSync.submitSnapshot, {
          id: docId,
          version: 2,
          content: JSON.stringify(paragraph("Typed before the change")),
        }),
      ),
    ).toBe("CONFLICT");
    expect((await draftOf(owner, entryId))?.story).toEqual(paragraph("Rewritten"));

    // Opening it replaces the document with one from the draft.
    const reset = await editor.mutation(api.coEditing.open, story);
    expect(reset).not.toBe(docId);
    expect(reset).toContain("/fld_story/2");
    const session = await editor.query(api.coEditing.session, story);
    expect(session).toMatchObject({ docId: reset, inSync: true, writtenVersion: 1 });
    expect(session?.resetAt).toEqual(expect.any(Number));
    const snapshot = await editor.query(api.richTextSync.getSnapshot, { id: reset });
    expect(snapshot.content && JSON.parse(snapshot.content)).toEqual(paragraph("Rewritten"));
    // The old document is gone: clients still on it are told to reload.
    expect(await errorCode(editor.query(api.richTextSync.getSnapshot, { id: docId }))).toBe(
      "NOT_FOUND",
    );
  });

  it("takes only versions the shared document has reached", async () => {
    const { owner, editor, entryId, story } = await setup();
    const docId = await editor.mutation(api.coEditing.open, story);
    const content = JSON.stringify(paragraph("Ahead"));
    const steps = (version: number, text: string) =>
      editor.mutation(api.richTextSync.submitSteps, {
        id: docId,
        version,
        clientId: "editor",
        steps: [insertStep(text)],
      });
    for (const version of [2, 9_999, 1.5]) {
      expect(
        await errorCode(editor.mutation(api.coEditing.save, { docId, version, content })),
      ).toBe("VALIDATION_FAILED");
      expect(
        await errorCode(
          editor.mutation(api.richTextSync.submitSnapshot, { id: docId, version, content }),
        ),
      ).toBe("VALIDATION_FAILED");
      expect(await errorCode(steps(version, "x"))).toBe("VALIDATION_FAILED");
    }
    expect(await editor.query(api.richTextSync.latestVersion, { id: docId })).toBe(1);

    // Everyone's edits after that are saved as usual.
    expect(await steps(1, "Not ")).toEqual({ status: "synced" });
    await editor.mutation(api.coEditing.save, {
      docId,
      version: 2,
      content: JSON.stringify(paragraph("Not Once")),
    });
    expect((await draftOf(owner, entryId))?.story).toEqual(paragraph("Not Once"));
    // Steps from an earlier version are handed what to rebase on.
    expect(await steps(1, "y")).toMatchObject({ status: "needs-rebase" });
  });

  it("shares carets with names, without the caller's own", async () => {
    const { owner, editor, story } = await setup();
    const docId = await editor.mutation(api.coEditing.open, story);
    await editor.mutation(api.coEditing.cursor, { docId, session: "s1", from: 2, to: 4 });
    expect(await owner.query(api.coEditing.cursors, { docId })).toMatchObject([
      { username: "editor", from: 2, to: 4 },
    ]);
    expect(await editor.query(api.coEditing.cursors, { docId })).toEqual([]);
    // Only the session's own person ends it.
    await owner.mutation(api.coEditing.leave, { session: "s1" });
    expect(await owner.query(api.coEditing.cursors, { docId })).toHaveLength(1);
    // The same id from someone else is a caret of their own.
    await owner.mutation(api.coEditing.cursor, { docId, session: "s1", from: 9, to: 9 });
    expect(await owner.query(api.coEditing.cursors, { docId })).toMatchObject([
      { username: "editor", from: 2, to: 4 },
    ]);
    await editor.mutation(api.coEditing.leave, { session: "s1" });
    expect(await owner.query(api.coEditing.cursors, { docId })).toEqual([]);
  });
});
