import { type SchemaSnapshot, schemaOpV } from "@zelto/core";
import { ConvexError, v } from "convex/values";
import { validate } from "convex-helpers/validators";
import {
  buildSchema,
  type DocumentNode,
  GraphQLError,
  type GraphQLSchema,
  graphql,
  Kind,
  type OperationDefinitionNode,
  printSchema,
  type SelectionSetNode,
} from "graphql";
import { internal } from "../_generated/api";
import type { ActionCtx } from "../_generated/server";
import { SETTINGS_SECTIONS, type SettingsChange, settingsChangeV } from "./configSettings";

/**
 * The GraphQL Management API (API-08, docs/MANAGEMENT-API.md) at `/management/graphql`. Every
 * field resolves through the same internal functions as the REST management API
 * (`/management/v1/*`), so both share one implementation, one permission check per call
 * (the token's permissions, under row-level security) and one error vocabulary: a refused call
 * is a GraphQL error whose `extensions.code` is the REST error's code. The schema is the same
 * for every project; its SDL is served at `/management/graphql/schema.graphql`.
 */

export const MANAGEMENT_SDL = /* GraphQL */ `
"""Any JSON value: schema ops, content rules, schema snapshots."""
scalar JSON

"""The Zelto Management API. Calls act as the API token, on its environment."""
type Query {
  """The calling token, its project and environment."""
  viewer: Viewer!
  """The environment's schema at its current version. Any valid token may read it."""
  schema: SchemaInfo!
  """The environment's latest 50 schema changesets, newest first. Needs schema:write or content:read."""
  changesets(status: ChangesetStatus): [Changeset!]!
  """Locales, stages, custom roles, webhooks, workflows and preview URLs, with a hash per section. Needs settings:read."""
  settings: Settings!
  """The environment's API tokens. Needs settings:read."""
  tokens: [ApiToken!]!
  """The project's environments. Needs content:read."""
  environments: [Environment!]!
  """The project's environment aliases. Needs content:read."""
  aliases: [Alias!]!
  """A clone's progress. Needs content:read."""
  environmentClone(id: ID!): EnvironmentClone!
  """What turns \`to\`'s schema into \`from\`'s. Needs content:read."""
  schemaDiff(from: String!, to: String!): SchemaDiff!
  """The environment's releases. Needs content:read."""
  releases: [Release!]!
  """Pending scheduled publishes and unpublishes. Needs content:read."""
  schedules: [ScheduledAction!]!
}

type Mutation {
  """
  Proposes ops as a changeset and applies it, while the schema is still at baseSchemaVersion;
  plans that delete or move content need confirmDestructive. Needs schema:write.
  """
  applySchema(
    baseSchemaVersion: Int!
    ops: [JSON!]!
    title: String = "Management API"
    confirmDestructive: Boolean = false
  ): SchemaApplied!
  """Stores ops as a draft changeset for review; nothing changes until it is applied. Needs schema:write."""
  proposeChangeset(ops: [JSON!]!, title: String = "Management API"): Changeset!
  """Applies a draft changeset. Needs schema:write."""
  applyChangeset(id: ID!, confirmDestructive: Boolean = false): ChangesetApplied!
  """Discards a draft changeset. Needs schema:write."""
  discardChangeset(id: ID!): Changeset!
  """
  Applies settings changes in order, all or nothing. \`base\` holds the section hashes the changes
  were made against (from \`settings\`); a section that changed since is refused with
  STALE_CHANGESET. Without \`base\`, the current hashes of the sections touched are used.
  Removing locales or stages in use needs confirm. Needs settings:write (roles: members:manage).
  """
  applySettings(
    changes: [SettingsChangeInput!]!
    base: SettingsHashesInput
    confirm: Boolean = false
  ): SettingsApplied!
  """
  Creates an API token on this environment and returns its secret, which is never shown again.
  Needs settings:write; the new token can't have a permission, stage or IP address the caller
  lacks, and expires no later than it.
  """
  createToken(input: CreateTokenInput!): CreatedToken!
  """Revokes a token of this environment that has no permission the caller lacks. Needs settings:write."""
  revokeToken(id: ID!): RevokedToken!
  """
  Replaces a token's IP allowlist: IPv4/IPv6 addresses and CIDR ranges; empty: usable from
  anywhere. A restricted caller can only set ranges within its own. Needs settings:write.
  """
  setTokenIpAllowlist(id: ID!, ipAllowlist: [String!]!): ApiToken!
  """Clones an environment (schema, and optionally content and versions) in the background. Needs settings:write."""
  cloneEnvironment(
    from: String!
    apiId: String!
    displayName: String
    includeContent: Boolean = false
    includeVersions: Boolean = false
  ): EnvironmentCloneStarted!
  """Points an alias at an environment. Needs settings:write."""
  promoteAlias(alias: String!, environment: String!): Alias!
  """Points an alias back at its previous environment. Needs settings:write."""
  rollbackAlias(alias: String!): Alias!
  """Proposes \`from\`'s schema to \`to\` as a draft changeset; null id when they match. Needs schema:write."""
  proposeSchemaDiff(from: String!, to: String!, title: String): SchemaDiffProposal!
  """Runs a release now. Needs content:publish."""
  runRelease(id: ID!): ReleaseRun!
}

type Viewer {
  project: String
  environment: String!
  schemaVersion: Int!
  token: ApiToken!
}

type ApiToken {
  id: ID!
  name: String!
  """The first characters of the secret, as the Studio shows them."""
  prefix: String!
  permissions: [String!]!
  stages: [String!]!
  """The stages it may publish to now; empty when it can't publish."""
  publishStages: [String!]!
  createdBy: TokenCreator!
  """The custom role whose content rules the token follows."""
  role: String
  """The environment alias the token follows."""
  alias: String
  """Addresses and CIDR ranges the token may be used from; empty: anywhere."""
  ipAllowlist: [String!]!
  createdAt: String!
  expiresAt: String
  lastUsedAt: String
}

type TokenCreator {
  """user (a member) or token (it was made with another token)."""
  kind: String!
  id: ID!
  """The username, or the token's name; null once they're gone."""
  name: String
}

input CreateTokenInput {
  name: String!
  permissions: [String!]!
  stages: [String!]!
  """ISO 8601; at most the caller's own expiry."""
  expiresAt: String
  """A custom role's key."""
  role: String
  """Defaults to the caller's own allowlist."""
  ipAllowlist: [String!]
}

type CreatedToken {
  """The secret: send it as \`Authorization: Bearer <token>\`. Shown only here."""
  token: String!
  apiToken: ApiToken!
}

type RevokedToken {
  id: ID!
  revoked: Boolean!
}

type SchemaInfo {
  project: String
  environment: String!
  schemaVersion: Int!
  """The whole schema as @zelto/core's SchemaSnapshot."""
  snapshot: JSON!
  models: [Model!]!
  enumerations: [Enumeration!]!
}

type Model {
  id: ID!
  apiId: String!
  pluralApiId: String!
  displayName: String!
  description: String
  """model, singleton or component."""
  kind: String!
  titleFieldId: String
  fields: [Field!]!
}

type Field {
  id: ID!
  apiId: String!
  displayName: String!
  description: String
  type: String!
  list: Boolean!
  required: Boolean!
  unique: Boolean!
  localized: Boolean!
  visibility: String!
  filterable: Boolean!
  searchable: Boolean!
  validations: JSON
  config: JSON
}

type Enumeration {
  id: ID!
  apiId: String!
  displayName: String!
  values: [EnumerationValue!]!
}

type EnumerationValue {
  id: ID!
  apiId: String!
  displayName: String!
}

type SchemaApplied {
  changesetId: ID!
  schemaVersion: Int!
}

enum ChangesetStatus {
  draft
  applied
  discarded
}

type Changeset {
  id: ID!
  title: String!
  source: String!
  status: ChangesetStatus!
  destructive: Boolean!
  baseSchemaVersion: Int!
  ops: [JSON!]!
  createdAt: String!
  appliedAt: String
}

type ChangesetApplied {
  changeset: Changeset!
  schemaVersion: Int!
}

type Settings {
  project: String
  environment: String!
  hashes: SettingsHashes!
  locales: LocaleSettings!
  stages: [Stage!]!
  """Custom roles; system roles can't change."""
  roles: [Role!]!
  webhooks: [Webhook!]!
  workflows: [Workflow!]!
  previewUrls: [PreviewUrl!]!
  validators: [Validator!]!
  systemRoles: [String!]!
}

type SettingsHashes {
  locales: String!
  stages: String!
  roles: String!
  webhooks: String!
  workflows: String!
  previewUrls: String!
  validators: String!
}

input SettingsHashesInput {
  locales: String
  stages: String
  roles: String
  webhooks: String
  workflows: String
  previewUrls: String
  validators: String
}

type LocaleSettings {
  defaultLocale: String!
  locales: [Locale!]!
}

type Locale {
  code: String!
  displayName: String!
  fallbacks: [String!]!
}

type Stage {
  apiId: String!
  displayName: String!
  color: String!
  system: Boolean!
}

type Role {
  key: String!
  name: String!
  permissions: [String!]!
  publishStages: [String!]
  contentRules: [JSON!]!
  fieldAccess: [FieldAccess!]!
}

type FieldAccess {
  modelId: String!
  fieldId: String!
  """hidden or readOnly."""
  access: String!
}

type Webhook {
  id: ID!
  name: String!
  url: String!
  enabled: Boolean!
  events: [String!]!
  modelIds: [String!]!
  stages: [String!]!
  includePayload: Boolean!
  """SHA-256 (hex) of the signing secret; only for tokens with settings:write."""
  secretSha256: String
}

type Workflow {
  id: ID!
  name: String!
  modelIds: [String!]!
  overrideRoleKeys: [String!]!
  steps: [WorkflowStep!]!
}

type WorkflowStep {
  id: ID!
  apiId: String!
  name: String!
  color: String!
  roleKeys: [String!]!
  tokenIds: [ID!]!
  editable: Boolean!
  returnToStepId: String
  publishStages: [String!]!
}

type PreviewUrl {
  id: ID!
  modelId: String!
  name: String!
  template: String!
}

"""A custom validator (docs/CUSTOM-VALIDATORS.md)."""
type Validator {
  id: ID!
  name: String!
  description: String
  source: String!
  runOn: ValidatorRunOn!
}

type ValidatorRunOn {
  draft: Boolean!
  publish: Boolean!
}

"""One settings change: exactly one field."""
input SettingsChangeInput @oneOf {
  setLocales: SetLocalesInput
  createStage: StageInput
  updateStage: StageInput
  reorderStages: ReorderStagesInput
  removeStage: RemoveStageInput
  createRole: RoleInput
  updateRole: RoleInput
  removeRole: RemoveRoleInput
  createWebhook: WebhookInput
  updateWebhook: WebhookUpdateInput
  removeWebhook: RemoveByIdInput
  createWorkflow: WorkflowInput
  updateWorkflow: WorkflowUpdateInput
  removeWorkflow: RemoveByIdInput
  createPreviewUrl: PreviewUrlInput
  updatePreviewUrl: PreviewUrlUpdateInput
  removePreviewUrl: RemoveByIdInput
  createValidator: ValidatorInput
  updateValidator: ValidatorInput
  removeValidator: RemoveByIdInput
}

input SetLocalesInput {
  defaultLocale: String!
  locales: [LocaleInput!]!
}

input LocaleInput {
  code: String!
  displayName: String!
  fallbacks: [String!]! = []
}

input StageInput {
  apiId: String!
  displayName: String!
  color: String!
}

input ReorderStagesInput {
  apiIds: [String!]!
}

input RemoveStageInput {
  apiId: String!
}

input RoleInput {
  key: String!
  name: String!
  permissions: [String!]!
  publishStages: [String!]
  contentRules: [JSON!]! = []
  fieldAccess: [FieldAccessInput!]! = []
}

input FieldAccessInput {
  modelId: String!
  fieldId: String!
  access: String!
}

input RemoveRoleInput {
  key: String!
}

input WebhookInput {
  name: String!
  url: String!
  enabled: Boolean! = true
  events: [String!]!
  modelIds: [String!]! = []
  stages: [String!]! = []
  includePayload: Boolean! = true
  """Sets the signing secret; absent: a new one on create, kept on update."""
  secret: String
}

input WebhookUpdateInput {
  id: ID!
  webhook: WebhookInput!
}

input WorkflowInput {
  name: String!
  modelIds: [String!]!
  overrideRoleKeys: [String!]! = []
  steps: [WorkflowStepInput!]!
}

input WorkflowStepInput {
  id: ID!
  apiId: String!
  name: String!
  color: String!
  roleKeys: [String!]! = []
  tokenIds: [ID!]! = []
  editable: Boolean! = true
  returnToStepId: String
  publishStages: [String!]! = []
}

input WorkflowUpdateInput {
  id: ID!
  workflow: WorkflowInput!
}

input PreviewUrlInput {
  modelId: String!
  name: String!
  template: String!
}

input PreviewUrlUpdateInput {
  id: ID!
  name: String!
  template: String!
}

"""A validator's id is cvl_ and 12 of a-z0-9; a create names the new one's."""
input ValidatorInput {
  id: ID!
  name: String!
  description: String
  source: String!
  runOn: ValidatorRunOnInput! = { draft: true, publish: true }
}

input ValidatorRunOnInput {
  draft: Boolean!
  publish: Boolean!
}

input RemoveByIdInput {
  id: ID!
}

type SettingsApplied {
  applied: Int!
  hashes: SettingsHashes!
}

type Environment {
  id: ID!
  apiId: String!
  displayName: String!
  isPrimary: Boolean!
  schemaVersion: Int!
  aliases: [String!]!
}

type Alias {
  name: String!
  environment: String!
  previousEnvironment: String
}

type EnvironmentClone {
  id: ID!
  status: String!
  phase: String
  copied: JSON
  error: String
}

type EnvironmentCloneStarted {
  environment: Environment!
  clone: EnvironmentClone!
}

type SchemaDiff {
  from: String!
  to: String!
  toSchemaVersion: Int!
  ops: [JSON!]!
  """One readable line per op."""
  changes: [String!]!
  destructive: Boolean!
}

type SchemaDiffProposal {
  changesetId: ID
  environment: String
  ops: Int
  destructive: Boolean
}

type Release {
  id: ID!
  name: String!
  status: String!
  runAt: String
  allowBatched: Boolean!
  error: String
  items: [ReleaseItem!]!
  "How many items are on entries the token's role can't read, and so aren't in items."
  hidden: Int!
}

type ReleaseItem {
  entryId: ID!
  action: String!
  stage: String!
  locales: [String!]
  status: String!
  error: String
}

type ScheduledAction {
  id: ID!
  entryId: ID!
  action: String!
  stage: String!
  locales: [String!]
  runAt: String!
  status: String!
}

type ReleaseRun {
  id: ID!
  status: String!
}
`;

let built: GraphQLSchema | undefined;
/** The schema, built once per module instance. */
export function managementSchema(): GraphQLSchema {
  built ??= buildSchema(MANAGEMENT_SDL);
  return built;
}

/** The SDL as `/management/graphql/schema.graphql` serves it. */
export const managementSdl = () => printSchema(managementSchema());

interface Context {
  ctx: ActionCtx;
  token: string;
}

const apiError = (code: string, message: string, details?: unknown) =>
  new GraphQLError(message, {
    extensions: { code, ...(details === undefined ? {} : { details }) },
  });

/** Runs an internal function; a ConvexError becomes a GraphQL error with the same code. */
async function run<T>(call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (error instanceof ConvexError && typeof error.data === "object" && error.data !== null) {
      const data: Record<string, unknown> = error.data;
      throw apiError(String(data.code), String(data.message), data.details);
    }
    throw error;
  }
}

/**
 * A `{ status, body }` answer of the management functions in convex/management.ts, as `T`: the
 * JSON their REST routes send (written by the function itself, so it isn't re-validated).
 */
async function answer<T>(call: () => Promise<{ status: number; body: string }>): Promise<T> {
  const { status, body } = await call();
  const parsed: unknown = JSON.parse(body);
  if (status >= 400) {
    const error =
      typeof parsed === "object" && parsed !== null && "error" in parsed ? parsed.error : null;
    const fields: Record<string, unknown> =
      typeof error === "object" && error !== null ? { ...error } : {};
    throw apiError(String(fields.code ?? "ERROR"), String(fields.message ?? body), fields.details);
  }
  const value = parsed as T;
  return value;
}

/** GraphQL input objects as plain JSON (they're created without a prototype). */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value));

const opsOf = (ops: unknown) => {
  const value = plain(ops);
  if (!validate(v.array(schemaOpV), value)) {
    throw apiError("BAD_REQUEST", "ops must be schema ops (see @zelto/core SchemaOp)");
  }
  return value;
};

/** `SettingsChangeInput`'s field → the settings change's section and action. */
const SETTINGS_CHANGE: Record<string, [string, string]> = {
  setLocales: ["locales", "set"],
  createStage: ["stages", "create"],
  updateStage: ["stages", "update"],
  reorderStages: ["stages", "reorder"],
  removeStage: ["stages", "remove"],
  createRole: ["roles", "create"],
  updateRole: ["roles", "update"],
  removeRole: ["roles", "remove"],
  createWebhook: ["webhooks", "create"],
  updateWebhook: ["webhooks", "update"],
  removeWebhook: ["webhooks", "remove"],
  createWorkflow: ["workflows", "create"],
  updateWorkflow: ["workflows", "update"],
  removeWorkflow: ["workflows", "remove"],
  createPreviewUrl: ["previewUrls", "create"],
  updatePreviewUrl: ["previewUrls", "update"],
  removePreviewUrl: ["previewUrls", "remove"],
  createValidator: ["validators", "create"],
  updateValidator: ["validators", "update"],
  removeValidator: ["validators", "remove"],
};

function settingsChange(input: Record<string, unknown>, index: number): SettingsChange {
  const [key, value] = Object.entries(plain(input))[0] ?? [];
  const target = key ? SETTINGS_CHANGE[key] : undefined;
  if (!target || typeof value !== "object" || value === null) {
    throw apiError("BAD_REQUEST", `changes[${index}] must set exactly one field`);
  }
  // Updates nest the record under its section (`webhook`, `workflow`) next to its id.
  const nested = "webhook" in value ? value.webhook : "workflow" in value ? value.workflow : null;
  const fields =
    typeof nested === "object" && nested !== null && "id" in value
      ? { id: value.id, ...nested }
      : value;
  const change = { section: target[0], action: target[1], ...fields };
  if (!validate(settingsChangeV, change)) {
    throw apiError("BAD_REQUEST", `changes[${index}] (${key}) isn't a valid settings change`);
  }
  return change;
}

type Args = Record<string, unknown>;
const str = (value: unknown) => String(value);

/** Root resolvers: each field calls the internal function its REST route calls. */
const root = {
  viewer: (_: Args, { ctx, token }: Context) =>
    run(() => ctx.runQuery(internal.managementApi.viewer, { token })),
  schema: async (_: Args, { ctx, token }: Context) => {
    const result = await answer<{ snapshot: SchemaSnapshot }>(() =>
      ctx.runQuery(internal.management.schema, { token }),
    );
    return {
      ...result,
      models: result.snapshot.models,
      enumerations: result.snapshot.enumerations,
    };
  },
  changesets: async ({ status }: Args, { ctx, token }: Context) =>
    (
      await run(() =>
        ctx.runQuery(internal.managementApi.changesets, {
          token,
          ...(status === "draft" || status === "applied" || status === "discarded"
            ? { status }
            : {}),
        }),
      )
    ).changesets,
  settings: async (_: Args, { ctx, token }: Context) => {
    const result = await run(() => ctx.runQuery(internal.configAsCode.settings, { token }));
    return {
      project: result.project,
      environment: result.environment,
      hashes: result.hashes,
      ...result.settings,
      roles: result.settings.roles.map((role) => ({
        contentRules: [],
        fieldAccess: [],
        ...role,
      })),
      systemRoles: result.systemRoles,
    };
  },
  tokens: async (_: Args, { ctx, token }: Context) =>
    (await run(() => ctx.runQuery(internal.managementApi.tokens, { token }))).tokens,
  environments: async (_: Args, { ctx, token }: Context) =>
    (await run(() => ctx.runQuery(internal.environmentsManagement.list, { token }))).environments,
  aliases: async (_: Args, { ctx, token }: Context) =>
    (await run(() => ctx.runQuery(internal.environmentsManagement.list, { token }))).aliases,
  environmentClone: async ({ id }: Args, { ctx, token }: Context) =>
    (
      await run(() =>
        ctx.runQuery(internal.environmentsManagement.cloneStatus, { token, id: str(id) }),
      )
    ).clone,
  schemaDiff: ({ from, to }: Args, { ctx, token }: Context) =>
    run(() =>
      ctx.runQuery(internal.environmentsManagement.diff, { token, from: str(from), to: str(to) }),
    ),
  releases: async (_: Args, { ctx, token }: Context) =>
    (
      await answer<{ releases: unknown[] }>(() =>
        ctx.runQuery(internal.management.releases, { token }),
      )
    ).releases,
  schedules: async (_: Args, { ctx, token }: Context) =>
    (
      await answer<{ schedules: unknown[] }>(() =>
        ctx.runQuery(internal.management.schedules, { token }),
      )
    ).schedules,

  applySchema: (args: Args, { ctx, token }: Context) =>
    answer(() =>
      ctx.runMutation(internal.management.applySchema, {
        token,
        baseSchemaVersion: Number(args.baseSchemaVersion),
        ops: opsOf(args.ops),
        title: str(args.title),
        confirmDestructive: args.confirmDestructive === true,
      }),
    ),
  proposeChangeset: (args: Args, { ctx, token }: Context) =>
    run(() =>
      ctx.runMutation(internal.managementApi.propose, {
        token,
        title: str(args.title),
        ops: opsOf(args.ops),
      }),
    ),
  applyChangeset: (args: Args, { ctx, token }: Context) =>
    run(() =>
      ctx.runMutation(internal.managementApi.apply, {
        token,
        id: str(args.id),
        confirmDestructive: args.confirmDestructive === true,
      }),
    ),
  discardChangeset: (args: Args, { ctx, token }: Context) =>
    run(() => ctx.runMutation(internal.managementApi.discard, { token, id: str(args.id) })),
  applySettings: async (args: Args, { ctx, token }: Context) => {
    const inputs = Array.isArray(args.changes) ? args.changes : [];
    const changes = inputs.map((input, index) => settingsChange(input, index));
    let base: Record<string, string> = Object.fromEntries(
      Object.entries(plain(args.base ?? {})).filter(
        (entry): entry is [string, string] => typeof entry[1] === "string",
      ),
    );
    if (args.base == null) {
      // No base: the sections' current hashes (the apply still refuses a race in between).
      const touched = new Set(changes.map((change) => change.section));
      const { hashes } = await run(() => ctx.runQuery(internal.configAsCode.settings, { token }));
      base = Object.fromEntries(
        SETTINGS_SECTIONS.filter((section) => touched.has(section)).map((section) => [
          section,
          hashes[section],
        ]),
      );
    }
    return await run(() =>
      ctx.runMutation(internal.configAsCode.apply, {
        token,
        base,
        changes,
        confirm: args.confirm === true,
      }),
    );
  },
  createToken: ({ input }: Args, { ctx, token }: Context) => {
    // GraphQL already coerced `input` to CreateTokenInput (non-null name, permissions, stages).
    const fields = plain(input) as {
      name: string;
      permissions: string[];
      stages: string[];
      expiresAt?: string | null;
      role?: string | null;
      ipAllowlist?: string[] | null;
    };
    return run(() =>
      ctx.runMutation(internal.managementApi.createToken, {
        token,
        name: fields.name,
        permissions: fields.permissions,
        stages: fields.stages,
        ...(fields.expiresAt ? { expiresAt: fields.expiresAt } : {}),
        ...(fields.role ? { role: fields.role } : {}),
        ...(fields.ipAllowlist ? { ipAllowlist: fields.ipAllowlist } : {}),
      }),
    );
  },
  revokeToken: ({ id }: Args, { ctx, token }: Context) =>
    run(() => ctx.runMutation(internal.managementApi.revokeToken, { token, id: str(id) })),
  setTokenIpAllowlist: ({ id, ipAllowlist }: Args, { ctx, token }: Context) =>
    run(() =>
      ctx.runMutation(internal.managementApi.restrictToken, {
        token,
        id: str(id),
        ipAllowlist: Array.isArray(ipAllowlist) ? ipAllowlist.map(str) : [],
      }),
    ),
  cloneEnvironment: (args: Args, { ctx, token }: Context) =>
    run(async () => {
      const result = await ctx.runMutation(internal.environmentsManagement.clone, {
        token,
        from: str(args.from),
        apiId: str(args.apiId),
        ...(args.displayName != null ? { displayName: str(args.displayName) } : {}),
        includeContent: args.includeContent === true,
        includeVersions: args.includeVersions === true,
      });
      // The new environment as `environments` lists it: empty, at version 0 until applied.
      return {
        clone: result.clone,
        environment: {
          ...result.environment,
          displayName: args.displayName ?? args.apiId,
          isPrimary: false,
          schemaVersion: 0,
          aliases: [],
        },
      };
    }),
  promoteAlias: (args: Args, { ctx, token }: Context) =>
    run(async () =>
      aliasOf(
        await ctx.runMutation(internal.environmentsManagement.promote, {
          token,
          alias: str(args.alias),
          environment: str(args.environment),
        }),
      ),
    ),
  rollbackAlias: (args: Args, { ctx, token }: Context) =>
    run(async () =>
      aliasOf(
        await ctx.runMutation(internal.environmentsManagement.rollback, {
          token,
          alias: str(args.alias),
        }),
      ),
    ),
  proposeSchemaDiff: (args: Args, { ctx, token }: Context) =>
    run(() =>
      ctx.runMutation(internal.environmentsManagement.proposeDiff, {
        token,
        from: str(args.from),
        to: str(args.to),
        ...(args.title != null ? { title: str(args.title) } : {}),
      }),
    ),
  runRelease: (args: Args, { ctx, token }: Context) =>
    answer(() =>
      ctx.runMutation(internal.management.runRelease, { token, releaseId: str(args.id) }),
    ),
};

/** The REST answer of promote/rollback (`alias`) as the `Alias` type (`name`). */
const aliasOf = (result: { alias: string; environment: string; previousEnvironment: unknown }) => ({
  name: result.alias,
  environment: result.environment,
  previousEnvironment: result.previousEnvironment,
});

export interface ManagementRequest {
  query: string;
  variables?: Record<string, unknown> | undefined;
  operationName?: string | undefined;
}

/** Root fields one request may run: each is a call of its own. */
export const MAX_ROOT_FIELDS = 20;

/** The root fields `operation` runs, by response name: a field asked for twice runs once. */
export function rootFieldCount(document: DocumentNode, operation: OperationDefinitionNode): number {
  const fragments = new Map(
    document.definitions.flatMap((definition) =>
      definition.kind === Kind.FRAGMENT_DEFINITION
        ? [[definition.name.value, definition] as const]
        : [],
    ),
  );
  const names = new Set<string>();
  const seen = new Set<string>();
  const collect = (selectionSet: SelectionSetNode | undefined) => {
    for (const selection of selectionSet?.selections ?? []) {
      if (selection.kind === Kind.FIELD) {
        names.add(selection.alias?.value ?? selection.name.value);
      } else if (selection.kind === Kind.INLINE_FRAGMENT) {
        collect(selection.selectionSet);
      } else if (!seen.has(selection.name.value)) {
        seen.add(selection.name.value);
        collect(fragments.get(selection.name.value)?.selectionSet);
      }
    }
  };
  collect(operation.selectionSet);
  return names.size;
}

/** Executes one request as the token; mutations run in order, each its own transaction. */
export async function executeManagement(ctx: ActionCtx, token: string, request: ManagementRequest) {
  return await graphql({
    schema: managementSchema(),
    source: request.query,
    rootValue: root,
    contextValue: { ctx, token } satisfies Context,
    variableValues: request.variables,
    operationName: request.operationName,
  });
}
