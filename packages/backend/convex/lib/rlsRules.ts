import type { GenericDocument } from "convex/server";
import type { GenericValidator } from "convex/values";
import type { Rules } from "convex-helpers/server/rowLevelSecurity";
import type { DataModel, Doc, TableNames } from "../_generated/dataModel";
import schema from "../schema";
import type { RowLevelSecurity } from "./rls";

/**
 * Row-level security rules (SEC-13, docs/SECURITY.md): which rows a wrapped public function
 * (lib/functions.ts) may read, insert and change. They are defense in depth under
 * `requirePermission`: correct code never trips them, and code that forgot a check can't reach
 * another project's rows. Unreadable rows are left out of reads; writing a row the rules don't
 * allow throws.
 *
 * Most tables need no entry here: their rule is derived from the columns that scope them (see
 * `scopeOf`). A table scoped any other way, or not at all, gets an explicit rule below;
 * rls.test.ts fails for a table that has neither.
 */

type Rule<D> = (rls: RowLevelSecurity, doc: D) => Promise<boolean>;
type TableRule<D> = { read: Rule<D>; insert: Rule<D>; modify: Rule<D> };

const allow = async () => true;
const deny = async () => false;
const instanceAdmin = (rls: RowLevelSecurity) => rls.isInstanceAdmin();
const authenticated = (rls: RowLevelSecurity) => rls.isAuthenticated();

/** The same rule for reading and writing; it may read only columns an inserted row has. */
const always = <D extends object>(rule: Rule<D>): TableRule<NoInfer<D>> => ({
  read: rule,
  insert: rule,
  modify: rule,
});

type TableDefinition = (typeof schema.tables)[TableNames];

/** The columns that tie a table's rows to a project, most direct first, with their rules. */
const SCOPES = [
  ["projectId", always<GenericDocument>((rls, doc) => rls.canAccessProject(doc.projectId))],
  [
    "environmentId",
    always<GenericDocument>((rls, doc) => rls.canAccessParent("environments", doc.environmentId)),
  ],
  ["entryId", always<GenericDocument>((rls, doc) => rls.canAccessParent("entries", doc.entryId))],
] as const;

/** The scope column of a table: its most direct required one, if it has one. */
export function scopeOf(table: TableDefinition): (typeof SCOPES)[number][0] | null {
  if (table.validator.kind !== "object") return null;
  const fields: Record<string, GenericValidator> = table.validator.fields;
  for (const [column] of SCOPES) {
    const field = fields[column];
    if (field?.kind === "id" && field.isOptional === "required") return column;
  }
  return null;
}

/**
 * Tables not (only) scoped by a column, each with why. Instance owners and admins administer
 * the install; "authenticated" means signed in or holding a verified API token.
 */
const EXPLICIT: Rules<RowLevelSecurity, DataModel> = {
  // A project is its own scope; only instance owners and admins create projects.
  projects: {
    read: (rls, doc) => rls.canAccessProject(doc._id),
    insert: instanceAdmin,
    modify: (rls, doc) => rls.canAccessProject(doc._id),
  },
  // Rows that other rows hang off are remembered as read, so their children's checks are free.
  environments: {
    read: async (rls, doc) => {
      rls.remember(doc._id, doc.projectId);
      return await rls.canAccessProject(doc.projectId);
    },
    insert: (rls, doc) => rls.canAccessProject(doc.projectId),
    modify: (rls, doc) => rls.canAccessProject(doc.projectId),
  },
  entries: {
    read: async (rls, doc) => {
      rls.remember(doc._id, doc.projectId);
      return await rls.canAccessProject(doc.projectId);
    },
    insert: (rls, doc) => rls.canAccessProject(doc.projectId),
    modify: (rls, doc) => rls.canAccessProject(doc.projectId),
  },
  // People see their own memberships (the project list) as well as their projects' members.
  // Joining or promoting someone may widen what the rest of the call reaches.
  projectMembers: {
    read: async (rls, doc) =>
      (await rls.isCaller(doc.userId)) || (await rls.canAccessProject(doc.projectId)),
    insert: async (rls, doc) => {
      const allowed = await rls.canAccessProject(doc.projectId);
      rls.recheckDenied();
      return allowed;
    },
    modify: async (rls, doc) =>
      (await rls.isCaller(doc.userId)) || (await rls.canAccessProject(doc.projectId)),
  },
  // Notifications are their recipient's, even after leaving the project; members create them.
  notifications: {
    read: async (rls, doc) =>
      (await rls.isCaller(doc.userId)) || (await rls.canAccessProject(doc.projectId)),
    insert: (rls, doc) => rls.canAccessProject(doc.projectId),
    modify: async (rls, doc) =>
      (await rls.isCaller(doc.userId)) || (await rls.canAccessProject(doc.projectId)),
  },
  // The install's theme (no project) is public: the sign-in page shows it.
  branding: {
    read: async (rls, doc) =>
      doc.projectId === undefined || (await rls.canAccessProject(doc.projectId)),
    insert: async (rls, doc) =>
      doc.projectId === undefined
        ? await rls.isInstanceAdmin()
        : await rls.canAccessProject(doc.projectId),
    modify: async (rls, doc) =>
      doc.projectId === undefined
        ? await rls.isInstanceAdmin()
        : await rls.canAccessProject(doc.projectId),
  },
  // The instance's people: everyone authenticated sees who is who (names, mentions, the first
  // member check). Joining inserts your own row: as a member, or as the owner of an empty install.
  instanceMembers: {
    read: authenticated,
    insert: async (rls, doc) => {
      const allowed =
        (await rls.isInstanceAdmin()) ||
        ((await rls.isCaller(doc.userId)) &&
          (doc.role === "member" || (await rls.isInstanceEmpty())));
      rls.recheckDenied();
      return allowed;
    },
    modify: async (rls) => {
      const allowed = await rls.isInstanceAdmin();
      rls.recheckDenied();
      return allowed;
    },
  },
  users: {
    read: authenticated,
    insert: instanceAdmin,
    modify: async (rls, doc) => (await rls.isCaller(doc._id)) || (await rls.isInstanceAdmin()),
  },
  authIdentities: {
    read: authenticated,
    insert: async (rls, doc) => (await rls.isCaller(doc.userId)) || (await rls.isInstanceAdmin()),
    modify: async (rls, doc) => (await rls.isCaller(doc.userId)) || (await rls.isInstanceAdmin()),
  },
  // SSO and SCIM are instance administration. Sign-in itself runs in the exempt `sso.lookup` and
  // `sso.start` (lib/functions.ts) and in internal functions.
  ssoConnections: always(instanceAdmin),
  ssoAccounts: {
    read: async (rls, doc) => (await rls.isCaller(doc.userId)) || (await rls.isInstanceAdmin()),
    insert: instanceAdmin,
    modify: instanceAdmin,
  },
  ssoAuthRequests: always(deny),
  scimTokens: always(instanceAdmin),
  scimUsers: always(instanceAdmin),
  scimGroups: always(instanceAdmin),
  scimGroupMembers: always(instanceAdmin),
  // Instance audit: written by whoever acts, read by instance owners and admins, never changed.
  instanceAuditLog: {
    read: instanceAdmin,
    insert: async (rls, doc) => (await rls.isCaller(doc.actorId)) || (await rls.isInstanceAdmin()),
    modify: deny,
  },
  // Saved project templates belong to the install; only instance owners and admins use them.
  savedTemplates: always(instanceAdmin),
  // The sign-up policy (lib/signups.ts): anyone signed in may read it, owners and admins set it.
  instanceSettings: { read: authenticated, insert: instanceAdmin, modify: instanceAdmin },
  // The providers' model lists (convex/aiModels.ts): the install's, for every project's pickers;
  // only the internal fetch writes them.
  aiModelCatalog: { read: authenticated, insert: deny, modify: deny },
  // Sign-ups in progress: written and deleted inside the exempt sign-up wrappers (convex/auth.ts).
  signupGrants: always(deny),
  // Password reset links: an instance owner issues them; opening one runs unguarded, with the
  // link's secret (auth.resetPassword).
  passwordResets: always(instanceAdmin),
  // A clone is visible from either side.
  projectClones: always(
    async (rls, doc: Pick<Doc<"projectClones">, "sourceProjectId" | "targetProjectId">) =>
      (await rls.canAccessProject(doc.sourceProjectId)) ||
      (await rls.canAccessProject(doc.targetProjectId)),
  ),
  // Rows of a project-scoped parent.
  remoteCache: always((rls, doc: Pick<Doc<"remoteCache">, "sourceRowId">) =>
    rls.canAccessParent("remoteSources", doc.sourceRowId),
  ),
  remoteDebugLogs: always((rls, doc: Pick<Doc<"remoteDebugLogs">, "sourceRowId">) =>
    rls.canAccessParent("remoteSources", doc.sourceRowId),
  ),
  freezeOverrides: always((rls, doc: Pick<Doc<"freezeOverrides">, "freezeId">) =>
    rls.canAccessParent("contentFreezes", doc.freezeId),
  ),
  // Rich text co-editing cursors: the document id starts with its environment's id
  // (lib/coEditing.ts).
  coEditCursors: always((rls, doc: Pick<Doc<"coEditCursors">, "docId">) =>
    rls.canAccessParent("environments", doc.docId.split("/")[0]),
  ),
  // Activity dedupe keys (lib/activity.ts): opaque source ids like `audit:<id>`, recorded by the
  // write that caused the activity; no content, and only internal jobs remove them.
  activitySources: { read: allow, insert: allow, modify: deny },
  // The install's asset URL signing secret: any query that returns an asset URL signs it (and
  // creates the key on first use). It never leaves the server.
  assetUrlKeys: { read: allow, insert: allow, modify: instanceAdmin },
  // Moves of asset files between storages (convex/assetMigration.ts): deployment-wide, shown to
  // instance owners and admins; started and advanced by internal functions.
  assetMigrations: { read: instanceAdmin, insert: instanceAdmin, modify: instanceAdmin },
  // MCP OAuth clients (lib/oauth.ts): who asked for access, shown on the consent screen to anyone
  // signed in; registered and refreshed by internal functions only.
  oauthClients: { read: authenticated, insert: deny, modify: deny },
  // Background job health, shown on every project's health page; written by internal jobs only.
  cronHeartbeats: { read: authenticated, insert: deny, modify: deny },
  telemetryExporter: { read: authenticated, insert: deny, modify: deny },
  telemetrySpans: always(deny),
  // Which one-time upgrade jobs have run (convex/maintenance.ts): internal jobs only.
  upgradeJobs: always(deny),
  // Notification channels: anyone's mutation that notifies someone reads the recipient's
  // (lib/notify.ts); only the person themselves changes them.
  notificationPreferences: {
    read: authenticated,
    insert: (rls, doc) => rls.isCaller(doc.userId),
    modify: (rls, doc) => rls.isCaller(doc.userId),
  },
  // A person's notification address is theirs alone; emails are sent by internal jobs.
  notificationEmails: always((rls, doc: Pick<Doc<"notificationEmails">, "userId">) =>
    rls.isCaller(doc.userId),
  ),
  // The email queue, batching windows and link-signing secret: internal jobs only.
  emailQueue: always(deny),
  emailThrottles: always(deny),
  emailSigningKeys: always(deny),
  // The API playground (convex/savedQueries.ts, convex/playground.ts): shared saved queries
  // are the project's, personal ones their owner's alone; a temporary token's record is its
  // creator's.
  savedQueries: always(
    async (rls, doc: Pick<Doc<"savedQueries">, "projectId" | "ownerId" | "shared">) =>
      (await rls.canAccessProject(doc.projectId)) &&
      (doc.shared || (await rls.isCaller(doc.ownerId))),
  ),
  savedQueryVersions: always(
    async (rls, doc: Pick<Doc<"savedQueryVersions">, "projectId" | "ownerId" | "shared">) =>
      (await rls.canAccessProject(doc.projectId)) &&
      (doc.shared || (await rls.isCaller(doc.ownerId))),
  ),
  playgroundTokens: always(
    async (rls, doc: Pick<Doc<"playgroundTokens">, "projectId" | "userId">) =>
      (await rls.canAccessProject(doc.projectId)) && (await rls.isCaller(doc.userId)),
  ),
};

/** Every table's rule: the explicit one, else the one its scope column gives. */
export const RLS_RULES: Rules<RowLevelSecurity, DataModel> = {
  // The derived rules hold for any document of the table: the scope rules read only their
  // column, which `scopeOf` checked the table has.
  ...(Object.fromEntries(
    Object.entries(schema.tables).flatMap(([table, definition]) => {
      const column = scopeOf(definition);
      const rule = SCOPES.find(([scope]) => scope === column)?.[1];
      return rule ? [[table, rule]] : [];
    }),
  ) as Rules<RowLevelSecurity, DataModel>),
  ...EXPLICIT,
};
