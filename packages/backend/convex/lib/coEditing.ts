import { ProsemirrorSync } from "@convex-dev/prosemirror-sync";
import { type FieldDef, type ModelDef, type SchemaSnapshot, toApi } from "@zelto/core";
import { components } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { requirePermission } from "./access";
import { actorGuard, allowedLocales, canReadEntry } from "./contentRules";
import { getDocument, NEUTRAL_LOCALE } from "./entryStore";
import { describeContent, localeChain } from "./entryView";
import { assertLocale, DRAFT, modelById, updateDraft } from "./entryWrites";
import { fail } from "./errors";
import { assertWritable } from "./freezes";
import { loadSnapshot } from "./snapshot";
import { assertNotTrashed } from "./trash";
import { assertEditable } from "./workflows";

/**
 * Rich text co-editing (docs/COLLABORATION.md). A draft's rich text field is edited in a
 * ProseMirror Sync document (the component merges everyone's steps by OT); its snapshots are
 * written back into the draft through `updateDraft`, so validation, audit, webhooks, the change
 * feed, publishing and versions see them like any edit. One document per entry, locale ("*"
 * for a field that isn't localized) and top-level field; a draft changed outside the editor
 * replaces the document with a new generation.
 */

export const prosemirrorSync = new ProsemirrorSync(components.prosemirrorSync);

/** What an empty editor holds. */
const EMPTY_DOC = { type: "doc", content: [{ type: "paragraph" }] };

/** How long a caret stays shown without its session reporting in. */
export const CURSOR_GONE_MS = 30_000;

/** A field of an entry in one scope, and who is acting on it. */
export interface FieldTarget {
  entry: Doc<"entries">;
  environment: Doc<"environments">;
  snapshot: SchemaSnapshot;
  model: ModelDef;
  field: FieldDef;
  /** The draft document holding the field: a locale code, or "*" when it isn't localized. */
  scope: string;
  userId: string;
}

/** JSON with object keys sorted, so equal values serialize alike whatever their key order. */
function canonical(value: unknown): string {
  return JSON.stringify(value ?? null, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item,
  );
}

/** A 53-bit hash (cyrb53) of a value's canonical JSON, with its length. */
export function hashValue(value: unknown): string {
  const text = canonical(value);
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${text.length.toString(36)}:${(h2 >>> 0).toString(16)}${(h1 >>> 0).toString(16)}`;
}

const isDoc = (value: unknown): value is { type: "doc" } =>
  typeof value === "object" && value !== null && "type" in value && value.type === "doc";

/** A document's JSON as the field's value: null when it's empty, as the editor saves it. */
export function docValue(content: string): unknown {
  const doc: { content?: { type?: string; content?: unknown[] }[] } = JSON.parse(content);
  const blocks = doc.content ?? [];
  const only = blocks[0];
  const empty =
    blocks.length === 0 ||
    (blocks.length === 1 && only?.type === "paragraph" && !only.content?.length);
  return empty ? null : doc;
}

/** The field's own value in the draft document of `scope`; null when it has none. */
export async function ownDraftValue(
  ctx: QueryCtx | MutationCtx,
  row: { entryId: Id<"entries">; scope: string; fieldId: string },
): Promise<unknown> {
  const doc = await getDocument(ctx, row.entryId, DRAFT, row.scope);
  return doc?.data[row.fieldId] ?? null;
}

/**
 * Loads the entry and field, and checks `content:read` (and `content:update` to edit) plus the
 * content rules: field access, and the rules for the scope's locale (any locale for "*").
 * Editing takes reading too: an editor gets the text as everyone has it.
 */
export async function loadTarget(
  ctx: QueryCtx | MutationCtx,
  args: {
    entryId: Id<"entries">;
    field: (model: ModelDef) => FieldDef | undefined;
    scope: (field: FieldDef) => string;
    mode: "read" | "edit";
  },
): Promise<FieldTarget> {
  const entry = await ctx.db.get(args.entryId);
  if (!entry) fail("NOT_FOUND", "Entry not found");
  const environment = await ctx.db.get(entry.environmentId);
  if (!environment) fail("NOT_FOUND", "Environment not found");
  const { userId } = await requirePermission(ctx, entry.projectId, "content:read");
  if (args.mode === "edit") await requirePermission(ctx, entry.projectId, "content:update");
  const snapshot = await loadSnapshot(ctx, environment._id);
  const model = modelById(snapshot, entry.modelId);
  const field = args.field(model);
  if (field?.type !== "richText" || field.list) {
    fail("NOT_FOUND", "No rich text field to co-edit");
  }
  const scope = args.scope(field);
  if (scope !== NEUTRAL_LOCALE) assertLocale(environment, scope);

  // Content permissions (lib/contentRules.ts): field access, then the rules for the locale.
  const guard = await actorGuard(ctx, environment, userId, snapshot);
  const level = guard.fields(model.id)[field.apiId];
  if (level === "hidden") fail("NOT_FOUND", `No field "${field.apiId}"`);
  if (args.mode === "edit" && level === "readOnly") {
    fail("FORBIDDEN", `${field.displayName} is read-only for your role`);
  }
  if (guard.limitsRead) {
    const chain = localeChain(environment, scope);
    const readable =
      scope === NEUTRAL_LOCALE
        ? await canReadEntry(ctx, guard, { entry })
        : (await describeContent(ctx, { entry, snapshot, stage: DRAFT, chain, guard })) !== null;
    if (!readable) fail("NOT_FOUND", "Entry not found");
  }
  if (args.mode === "edit") {
    const allowed = await allowedLocales(ctx, guard, { entry, action: "update", stage: DRAFT });
    const ok =
      !allowed ||
      (scope === NEUTRAL_LOCALE
        ? allowed.length > 0
        : allowed.includes(scope) ||
          guard.allows("update", { modelId: model.id, locale: scope, stage: DRAFT }));
    if (!ok) fail("FORBIDDEN", `Your role can't edit this ${model.displayName} entry`);
  }
  return { entry, environment, snapshot, model, field, scope, userId };
}

/** Edits also need a live entry, no content freeze and no workflow lock. */
export async function assertCanCoEdit(ctx: MutationCtx, target: FieldTarget): Promise<void> {
  const { entry, environment, userId } = target;
  assertNotTrashed(entry); // Trash (lib/trash.ts)
  await assertWritable(ctx, {
    environment,
    modelId: entry.modelId,
    action: "edit",
    userId,
    entryId: entry._id,
  });
  await assertEditable(ctx, { entry, environment, locale: target.scope });
}

/** The co-editing document of a sync document id, or NOT_FOUND (an old generation, say). */
export async function rowOfDoc(ctx: QueryCtx | MutationCtx, docId: string) {
  const row = await ctx.db
    .query("coEditDocs")
    .withIndex("by_doc", (q) => q.eq("docId", docId))
    .unique();
  if (!row) fail("NOT_FOUND", "This text was reloaded; open the latest version");
  return row;
}

/** The field's co-editing document by sync document id, checked for `mode`. */
export async function loadDocTarget(
  ctx: QueryCtx | MutationCtx,
  docId: string,
  mode: "read" | "edit",
): Promise<FieldTarget & { row: Doc<"coEditDocs"> }> {
  const row = await rowOfDoc(ctx, docId);
  const target = await loadTarget(ctx, {
    entryId: row.entryId,
    field: (model) => model.fields.find((field) => field.id === row.fieldId),
    scope: () => row.scope,
    mode,
  });
  return { ...target, row };
}

export const rowOfField = (ctx: QueryCtx | MutationCtx, target: FieldTarget) =>
  ctx.db
    .query("coEditDocs")
    .withIndex("by_field", (q) =>
      q.eq("entryId", target.entry._id).eq("scope", target.scope).eq("fieldId", target.field.id),
    )
    .unique();

/**
 * The field's co-editing document, created from the draft when there's none, and replaced by a
 * new generation when the draft no longer holds what the document last matched (an API write,
 * a restored version, an approved suggestion). Returns its sync document id.
 */
export async function openDoc(ctx: MutationCtx, target: FieldTarget): Promise<string> {
  const { entry, environment, field, scope } = target;
  const existing = await rowOfField(ctx, target);
  const own = await ownDraftValue(ctx, { entryId: entry._id, scope, fieldId: field.id });
  const draftHash = hashValue(own);
  if (existing && existing.draftHash === draftHash) return existing.docId;

  // A locale without a value of its own starts from the one its fallbacks show, as the form does.
  let shown = own;
  if (shown === null && scope !== NEUTRAL_LOCALE) {
    for (const locale of localeChain(environment, scope).slice(1)) {
      shown = await ownDraftValue(ctx, { entryId: entry._id, scope: locale, fieldId: field.id });
      if (shown !== null) break;
    }
  }
  const generation = (existing?.generation ?? 0) + 1;
  const docId = `${environment._id}/${entry._id}/${scope}/${field.id}/${generation}`;
  // The editor works on API data: embedded components by apiId (docs/RICH-TEXT.md); the draft
  // hashes stay on stored data, which `updateDraft` writes back.
  const content = toApi({ ...target.model, fields: [field] }, target.snapshot, {
    [field.id]: shown,
  })[field.apiId];
  await prosemirrorSync.create(ctx, docId, isDoc(content) ? content : EMPTY_DOC);
  if (!existing) {
    await ctx.db.insert("coEditDocs", {
      projectId: entry.projectId,
      environmentId: environment._id,
      entryId: entry._id,
      scope,
      fieldId: field.id,
      docId,
      generation,
      draftHash,
      writtenVersion: 1,
    });
    return docId;
  }
  await ctx.db.patch(existing._id, {
    docId,
    generation,
    draftHash,
    writtenVersion: 1,
    resetAt: Date.now(),
  });
  await removeDoc(ctx, existing.docId);
  return docId;
}

/** Deletes a sync document with its steps, snapshots and carets. */
export async function removeDoc(ctx: MutationCtx, docId: string): Promise<void> {
  await ctx.runMutation(components.prosemirrorSync.lib.deleteDocument, { id: docId });
  const cursors = await ctx.db
    .query("coEditCursors")
    .withIndex("by_doc", (q) => q.eq("docId", docId))
    .take(100);
  for (const cursor of cursors) await ctx.db.delete(cursor._id);
}

/** Fails for a version the sync document hasn't reached: versions come from its steps alone. */
export async function assertReachedVersion(
  ctx: MutationCtx,
  docId: string,
  version: number,
): Promise<void> {
  const latest = await ctx.runQuery(components.prosemirrorSync.lib.latestVersion, { id: docId });
  if (!Number.isInteger(version) || version < 1 || version > (latest ?? 0)) {
    fail("VALIDATION_FAILED", `The text has no version ${version}`);
  }
}

/**
 * Writes the document as of `version` (`content`, its JSON) into the draft, unless a newer
 * version was written already. Fails for a version the document hasn't reached, and CONFLICT
 * when the draft was changed outside the editor since: that change wins, and the document is
 * replaced on the next open.
 */
export async function writeBack(
  ctx: MutationCtx,
  target: FieldTarget & { row: Doc<"coEditDocs"> },
  content: string,
  version: number,
): Promise<void> {
  const { row, entry, environment, field, scope } = target;
  await assertReachedVersion(ctx, row.docId, version);
  if (version <= row.writtenVersion) return;
  if (hashValue(await ownDraftValue(ctx, row)) !== row.draftHash) {
    fail("CONFLICT", `${field.displayName} was changed outside the editor`, { diverged: true });
  }
  const value = docValue(content);
  let draftHash = row.draftHash;
  if (hashValue(value) !== row.draftHash) {
    // A field that isn't localized is saved through a locale the entry has a draft in.
    let locale = scope;
    if (scope === NEUTRAL_LOCALE) {
      locale = environment.defaultLocale;
      if (!(await getDocument(ctx, entry._id, DRAFT, locale))) {
        const docs = await ctx.db
          .query("entryDocuments")
          .withIndex("by_entry_stage_locale", (q) => q.eq("entryId", entry._id).eq("stage", DRAFT))
          .take(50);
        locale = docs.find((doc) => doc.locale !== NEUTRAL_LOCALE)?.locale ?? locale;
      }
    }
    await updateDraft(ctx, {
      entry,
      environment,
      userId: target.userId,
      locale,
      data: { [field.apiId]: value },
    });
    draftHash = hashValue(await ownDraftValue(ctx, row));
  }
  await ctx.db.patch(row._id, { draftHash, writtenVersion: version });
}
