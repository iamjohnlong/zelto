import {
  assetExifV,
  assetKindV,
  brandKitV,
  contentRuleV,
  enumerationValueV,
  fieldAccessV,
  fieldDefV,
  fieldGroupDefV,
  focalPointV,
  modelKindV,
  schemaOpV,
  viewConfigV,
} from "@zelto/core";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import { agentTables } from "./lib/agentsSchema";
import { aiModelTables } from "./lib/aiModelsSchema";
import { apiExtrasTables } from "./lib/apiExtrasSchema";
import { appTables } from "./lib/appsSchema";
import { assetStorageTables } from "./lib/assetStorageSchema";
import { assetTables, assetVisibilityV, previousFileV, retiringFilesV } from "./lib/assetsSchema";
import { brandingTables } from "./lib/brandingSchema";
import { collaborationTables } from "./lib/collaborationSchema";
import { customValidatorTables } from "./lib/customValidatorsSchema";
import { deliveryTables } from "./lib/deliverySchema";
import { emailTables } from "./lib/emailSchema";
import { searchTables } from "./lib/externalSearchSchema";
import { glossaryTermV } from "./lib/glossary";
import { migrationTables } from "./lib/migrationsSchema";
import { oauthGrantV, oauthTables } from "./lib/oauthSchema";
import { opsTables } from "./lib/opsSchema";
import { playgroundTables } from "./lib/playgroundSchema";
import { copilotLayoutValidator } from "./lib/preferencesSchema";
import { projectCopyTables } from "./lib/projectCopiesSchema";
import {
  entryActionV,
  releaseItemStatusV,
  releaseStatusV,
  runErrorV,
  scheduleStatusV,
} from "./lib/publishingSchema";
import { remoteTables } from "./lib/remoteSchema";
import { semanticTables } from "./lib/semanticSchema";
import { signupTables } from "./lib/signupsSchema";
import { ssoTables } from "./lib/ssoSchema";
import { taxonomyTables } from "./lib/taxonomiesSchema";
import { translationTables } from "./lib/translationSchema";
import { usageTables } from "./lib/usageSchema";
import { variantTables } from "./lib/variantsSchema";
import { workflowStepV } from "./lib/workflowsSchema";

/**
 * One fixed schema for every project. User-defined models are data (`models`), and content
 * lives in `entryDocuments`, keyed by stable field ids. Indexes can only change with a deploy,
 * so `fieldIndex` gives filtering and sorting on any filterable field.
 */
export default defineSchema({
  /** Translation memory and connectors, per-locale workflow states (lib/translationSchema.ts). */
  ...translationTables,
  /** Custom validators and the geo index's points (lib/customValidatorsSchema.ts). */
  ...customValidatorTables,
  /** Enterprise SSO and SCIM (lib/ssoSchema.ts). */
  ...ssoTables,
  /** The sign-up policy and sign-ups in progress (lib/signupsSchema.ts, docs/AUTH.md). */
  ...signupTables,
  /** MCP OAuth clients and authorization codes (lib/oauthSchema.ts, docs/MCP.md). */
  ...oauthTables,
  /** The change feed and persisted queries (lib/apiExtrasSchema.ts). */
  ...apiExtrasTables,
  /** The API playground's saved queries and temporary tokens (lib/playgroundSchema.ts). */
  ...playgroundTables,
  /** Content migrations run by `zelto migrate` (lib/migrationsSchema.ts). */
  ...migrationTables,
  /** Taxonomy definitions and their terms (lib/taxonomiesSchema.ts, docs/TAXONOMIES.md). */
  ...taxonomyTables,
  /** AI budgets, AI and API usage metering (lib/usageSchema.ts, docs/USAGE.md). */
  ...usageTables,
  /** Remote sources, their response cache and debug log (lib/remoteSchema.ts). */
  ...remoteTables,
  /** Asset folders, tags, saved searches, usage and URL signing (lib/assetsSchema.ts). */
  ...assetTables,
  /** CDN delivery settings and the purge log (lib/deliverySchema.ts, docs/CACHING.md). */
  ...deliveryTables,
  /** Content agents, their runs and suggestions (lib/agentsSchema.ts, docs/AGENTS.md). */
  ...agentTables,
  /** Semantic search: settings and what's indexed (lib/semanticSchema.ts, docs/SEMANTIC-SEARCH.md). */
  ...semanticTables,
  /** External search engine sync (lib/externalSearchSchema.ts, docs/SEARCH.md). */
  ...searchTables,
  /** Health heartbeats, the OpenTelemetry buffer and warehouse exports (lib/opsSchema.ts). */
  ...opsTables,
  /** Project clones and saved project templates (lib/projectCopiesSchema.ts, docs/PROJECTS.md). */
  ...projectCopyTables,
  /** Studio theming: product name, logo, accent per install and project (lib/brandingSchema.ts). */
  ...brandingTables,
  /** Installed apps and the fields they edit (lib/appsSchema.ts, docs/APPS.md). */
  ...appTables,
  /** Segments and entry variants (lib/variantsSchema.ts, docs/VARIANTS.md). */
  ...variantTables,
  /** Tasks, the activity feed and dashboard preferences (lib/collaborationSchema.ts). */
  ...collaborationTables,
  /** Notification and invitation emails (lib/emailSchema.ts, docs/NOTIFICATIONS.md). */
  ...emailTables,
  /** Direct uploads, storage migrations and photo privacy (lib/assetStorageSchema.ts, AST-01/02). */
  ...assetStorageTables,
  /** The language models people pick from, and each project's choices (convex/aiModels.ts). */
  ...aiModelTables,

  /** Convex Auth stores credentials in its components; this row is the app's user. */
  users: defineTable({
    /** The Studio interface language the user chose (convex/preferences.ts); unset = the browser's. */
    language: v.optional(v.string()),
    /** Where the Studio shows the Copilot (convex/preferences.ts); unset = the docked sidebar. */
    copilotLayout: v.optional(copilotLayoutValidator),
  }),

  /**
   * The sign-in methods a user has used (one row per method and provider account), written on
   * every sign-in. Backs the Account page and email-based account linking (docs/AUTH.md).
   * `email` is set only when the provider attested it as verified, lowercased.
   */
  authIdentities: defineTable({
    userId: v.string(),
    method: v.string(),
    accountId: v.optional(v.string()),
    email: v.optional(v.string()),
    label: v.optional(v.string()),
    lastSignInAt: v.number(),
  })
    .index("by_user_method", ["userId", "method"])
    .index("by_email", ["email"]),

  instanceMembers: defineTable({
    userId: v.string(),
    role: v.union(v.literal("owner"), v.literal("admin"), v.literal("member")),
    /** Deactivated (SCIM or the Organization page): can't sign in, holds no project roles. */
    deactivatedAt: v.optional(v.number()),
  }).index("by_user", ["userId"]),

  projects: defineTable({
    slug: v.string(),
    name: v.string(),
    description: v.optional(v.string()),
    createdBy: v.string(),
  }).index("by_slug", ["slug"]),

  roles: defineTable({
    projectId: v.id("projects"),
    /** Counts the edits that limit the role's holders, like `projectMembers.roleRevision`. */
    revision: v.optional(v.number()),
    key: v.string(),
    name: v.string(),
    system: v.boolean(),
    permissions: v.array(v.string()),
    /**
     * Custom roles only: the stages (by apiId) the role may publish into and unpublish from.
     * Absent means every stage. System roles always publish everywhere.
     */
    publishStages: v.optional(v.array(v.string())),
    /** Custom roles only: content rules narrowing `content:*` (SEC-03; lib/contentRules.ts). */
    contentRules: v.optional(v.array(contentRuleV)),
    /** Custom roles only: hidden and read-only fields (SEC-04; lib/contentRules.ts). */
    fieldAccess: v.optional(v.array(fieldAccessV)),
  }).index("by_project_key", ["projectId", "key"]),

  projectMembers: defineTable({
    projectId: v.id("projects"),
    userId: v.string(),
    roleId: v.id("roles"),
    /**
     * Counts the member's role changes, so tokens made before one can be told apart
     * (`membershipKey` in lib/access.ts); absent: none.
     */
    roleRevision: v.optional(v.number()),
  })
    .index("by_project_user", ["projectId", "userId"])
    .index("by_user", ["userId"]),

  /** Single-use links that make whoever opens them, signed in, a member with `roleId`. */
  invitations: defineTable({
    projectId: v.id("projects"),
    roleId: v.id("roles"),
    /** Who the link is for, as the inviter wrote it; nothing checks it on acceptance. */
    email: v.optional(v.string()),
    /** When the invitation was emailed to `email` (lib/email.ts); absent when it wasn't. */
    emailedAt: v.optional(v.number()),
    /** SHA-256 of the link's secret; the secret itself is shown once. */
    hash: v.string(),
    invitedBy: v.string(),
    expiresAt: v.number(),
    /** The account created from this link (lib/signups.ts): a link creates at most one. */
    signupUserId: v.optional(v.string()),
  })
    .index("by_project", ["projectId"])
    .index("by_hash", ["hash"])
    .index("by_expiresAt", ["expiresAt"])
    // Open invitations go with their sender's access (lib/directory.ts).
    .index("by_invitedBy", ["invitedBy", "projectId"]),

  environments: defineTable({
    projectId: v.id("projects"),
    apiId: v.string(),
    displayName: v.string(),
    isPrimary: v.boolean(),
    schemaVersion: v.number(),
    defaultLocale: v.string(),
    locales: v.array(
      v.object({ code: v.string(), displayName: v.string(), fallbacks: v.array(v.string()) }),
    ),
    stages: v.array(
      v.object({
        apiId: v.string(),
        displayName: v.string(),
        color: v.string(),
        system: v.boolean(),
      }),
    ),
    /** Versions older than this many days are deleted (convex/versionRetention.ts); absent: kept. */
    versionRetentionDays: v.optional(v.number()),
  }).index("by_project_apiId", ["projectId", "apiId"]),

  /**
   * Environment aliases (ENV-02): a name API clients address (e.g. `production`) that points at
   * one environment. Promote re-points it; `previousEnvironmentId` is what Roll back returns to.
   * Names never collide with an environment apiId of the project (lib/environments.ts).
   */
  environmentAliases: defineTable({
    projectId: v.id("projects"),
    name: v.string(),
    environmentId: v.id("environments"),
    previousEnvironmentId: v.optional(v.id("environments")),
    updatedBy: v.string(),
    updatedAt: v.number(),
  })
    .index("by_project_name", ["projectId", "name"])
    .index("by_environment", ["environmentId"])
    .index("by_previous", ["previousEnvironmentId"]),

  /** Every time an alias was created or re-pointed, newest last; environment apiIds as they were. */
  environmentAliasEvents: defineTable({
    projectId: v.id("projects"),
    alias: v.string(),
    action: v.union(v.literal("create"), v.literal("promote"), v.literal("rollback")),
    from: v.optional(v.object({ environmentId: v.id("environments"), apiId: v.string() })),
    to: v.object({ environmentId: v.id("environments"), apiId: v.string() }),
    actorId: v.string(),
  }).index("by_project_alias", ["projectId", "alias"]),

  /**
   * A clone of an environment (ENV-01) into a new one, run in batches by convex/environmentClones.ts:
   * the schema and settings at once, then (with content) assets, entries, then their documents.
   * `cursor` is where the current phase stopped, so a failed clone resumes there.
   */
  environmentClones: defineTable({
    projectId: v.id("projects"),
    sourceEnvironmentId: v.id("environments"),
    targetEnvironmentId: v.id("environments"),
    includeContent: v.boolean(),
    includeVersions: v.boolean(),
    status: v.union(v.literal("running"), v.literal("done"), v.literal("failed")),
    phase: v.union(
      v.literal("assets"),
      v.literal("entries"),
      v.literal("documents"),
      v.literal("done"),
    ),
    cursor: v.union(v.string(), v.null()),
    copied: v.object({
      assets: v.number(),
      entries: v.number(),
      documents: v.number(),
      versions: v.number(),
    }),
    error: v.optional(v.string()),
    createdBy: v.string(),
    updatedAt: v.number(),
    finishedAt: v.optional(v.number()),
  })
    .index("by_project", ["projectId"])
    .index("by_target", ["targetEnvironmentId"])
    .index("by_source", ["sourceEnvironmentId"]),

  models: defineTable({
    projectId: v.id("projects"),
    environmentId: v.id("environments"),
    /** Stable model id (`mdl_…`), the `id` of the core ModelDef. */
    modelId: v.string(),
    apiId: v.string(),
    pluralApiId: v.string(),
    displayName: v.string(),
    description: v.optional(v.string()),
    kind: modelKindV,
    fields: v.array(fieldDefV),
    titleFieldId: v.optional(v.string()),
    groups: v.optional(v.array(fieldGroupDefV)),
    /** Hierarchies (MOD-16): entries have a parent entry and a position (docs/TAXONOMIES.md). */
    hierarchical: v.optional(v.boolean()),
    /** Variants (PERS-01): entries can have variants for segments (docs/VARIANTS.md). */
    variants: v.optional(v.boolean()),
  })
    .index("by_env_modelId", ["environmentId", "modelId"])
    .index("by_env_apiId", ["environmentId", "apiId"]),

  enumerations: defineTable({
    projectId: v.id("projects"),
    environmentId: v.id("environments"),
    /** Stable enumeration id (`enm_…`). */
    enumId: v.string(),
    apiId: v.string(),
    displayName: v.string(),
    values: v.array(enumerationValueV),
  })
    .index("by_env_enumId", ["environmentId", "enumId"])
    .index("by_env_apiId", ["environmentId", "apiId"]),

  schemaChangesets: defineTable({
    projectId: v.id("projects"),
    environmentId: v.id("environments"),
    title: v.string(),
    source: v.union(
      v.literal("ui"),
      v.literal("code"),
      v.literal("agent"),
      /** Proposed from another environment's schema (ENV-03, convex/environments.ts). */
      v.literal("environment"),
    ),
    status: v.union(v.literal("draft"), v.literal("applied"), v.literal("discarded")),
    ops: v.array(schemaOpV),
    baseSchemaVersion: v.number(),
    destructive: v.boolean(),
    createdBy: v.string(),
    appliedBy: v.optional(v.string()),
    appliedAt: v.optional(v.number()),
  }).index("by_env_status", ["environmentId", "status"]),

  entries: defineTable({
    projectId: v.id("projects"),
    environmentId: v.id("environments"),
    modelId: v.string(),
    createdBy: v.string(),
    updatedBy: v.string(),
    updatedAt: v.number(),
    revision: v.number(),
    firstPublishedAt: v.optional(v.number()),
    /** Set while the entry is in the trash (its documents are in `trashedDocuments`). */
    deletedAt: v.optional(v.number()),
    deletedBy: v.optional(v.string()),
    /** Review workflows: the entry's current step (lib/workflows.ts); absent: the first step. */
    workflowStepId: v.optional(v.string()),
    /**
     * Hierarchical models (lib/hierarchy.ts): the parent entry (same model), absent for a root,
     * and the order among siblings. Structure isn't staged: a move shows in every stage.
     */
    parentId: v.optional(v.id("entries")),
    position: v.optional(v.number()),
  })
    .index("by_env_model", ["environmentId", "modelId"])
    .index("by_env_workflowStep", ["environmentId", "workflowStepId"])
    .index("by_env_parent", ["environmentId", "modelId", "parentId", "position"]),

  /**
   * One document per (entry, stage, locale). Locale `"*"` holds the non-localized fields; an
   * entry exists in a stage exactly when its `"*"` document exists there.
   */
  entryDocuments: defineTable({
    projectId: v.id("projects"),
    environmentId: v.id("environments"),
    modelId: v.string(),
    entryId: v.id("entries"),
    stage: v.string(),
    locale: v.string(),
    data: v.record(v.string(), v.any()),
    searchText: v.string(),
    updatedAt: v.number(),
    updatedBy: v.string(),
    publishedAt: v.optional(v.number()),
    /** DRAFT only: field id → the slug its template last made (lib/slugTemplates.ts). */
    slugOutputs: v.optional(v.record(v.string(), v.string())),
  })
    .index("by_entry_stage_locale", ["entryId", "stage", "locale"])
    .index("by_list", ["environmentId", "modelId", "stage", "locale", "updatedAt"])
    .index("by_env_locale", ["environmentId", "locale"])
    .searchIndex("search_text", {
      searchField: "searchText",
      filterFields: ["environmentId", "modelId", "stage", "locale"],
    }),

  /** One immutable row per published document per revision. */
  entryVersions: defineTable({
    projectId: v.id("projects"),
    environmentId: v.id("environments"),
    entryId: v.id("entries"),
    revision: v.number(),
    stage: v.string(),
    locale: v.string(),
    data: v.record(v.string(), v.any()),
    createdBy: v.string(),
  })
    .index("by_entry_revision", ["entryId", "revision"])
    // Version retention (convex/versionRetention.ts): an environment's versions, oldest first.
    .index("by_environment", ["environmentId"]),

  /**
   * Draft history: what an author's draft held, one row per author per 5 minutes of editing
   * (later saves in the window update the row). `data` is stored data, by field id.
   */
  draftHistory: defineTable({
    entryId: v.id("entries"),
    locale: v.string(),
    data: v.record(v.string(), v.any()),
    createdBy: v.string(),
    updatedAt: v.number(),
    /**
     * AI-10: `agent` when an agent made these saves (the Studio's page agent, WebMCP or MCP).
     * Agent saves get rows of their own, so each can be undone (convex/agentChanges.ts).
     */
    source: v.optional(v.literal("agent")),
    /** An agent row's fields as they were before its first save, by field id (null: empty). */
    previous: v.optional(v.record(v.string(), v.any())),
    /** When and by whom an agent row was undone. */
    undoneAt: v.optional(v.number()),
    undoneBy: v.optional(v.string()),
  })
    .index("by_entry", ["entryId"])
    .index("by_entry_author", ["entryId", "createdBy"]),

  /**
   * Trash: one row per deleted entry, until it's restored or purged. Its documents are moved to
   * `trashedDocuments`, so no read (lists, APIs, search, references) sees the entry meanwhile.
   */
  trash: defineTable({
    projectId: v.id("projects"),
    environmentId: v.id("environments"),
    entryId: v.id("entries"),
    modelId: v.string(),
    /** The title when deleted, for the trash list. */
    title: v.union(v.string(), v.null()),
    /** Stages the entry was in besides DRAFT, e.g. PUBLISHED. */
    stages: v.array(v.string()),
    deletedAt: v.number(),
    deletedBy: v.string(),
  })
    .index("by_env_deletedAt", ["environmentId", "deletedAt"])
    .index("by_deletedAt", ["deletedAt"])
    .index("by_entry", ["entryId"]),

  /** The documents of a trashed entry, as they were, to put back on restore. */
  trashedDocuments: defineTable({
    entryId: v.id("entries"),
    stage: v.string(),
    locale: v.string(),
    data: v.record(v.string(), v.any()),
    updatedAt: v.number(),
    updatedBy: v.string(),
    publishedAt: v.optional(v.number()),
    slugOutputs: v.optional(v.record(v.string(), v.string())),
  }).index("by_entry", ["entryId"]),

  /** Entry templates: saved values (API data, by apiId) to start new entries of a model from. */
  entryTemplates: defineTable({
    projectId: v.id("projects"),
    modelApiId: v.string(),
    name: v.string(),
    description: v.optional(v.string()),
    /** The locale the values were saved in. */
    locale: v.string(),
    data: v.record(v.string(), v.any()),
    createdBy: v.string(),
  }).index("by_project_model", ["projectId", "modelApiId"]),

  /**
   * Who has an entry open: one row per editor session, refreshed while it stays open, with the
   * field it has focus in. Rows older than a few heartbeats count as gone.
   */
  presence: defineTable({
    entryId: v.id("entries"),
    userId: v.string(),
    session: v.string(),
    field: v.optional(v.string()),
    lastSeen: v.number(),
  })
    .index("by_entry", ["entryId", "lastSeen"])
    .index("by_session", ["session", "userId"])
    .index("by_lastSeen", ["lastSeen"]),

  /**
   * Rich text co-editing (convex/coEditing.ts, docs/COLLABORATION.md): the ProseMirror Sync
   * document a draft's rich text field is edited in, by entry, locale ("*" for a field that
   * isn't localized) and field id. `draftHash` is the draft value the document last matched;
   * when the draft holds something else (an API write, a restore), the document is replaced by a
   * new `generation`. `writtenVersion` is the document version last written into the draft.
   */
  coEditDocs: defineTable({
    projectId: v.id("projects"),
    environmentId: v.id("environments"),
    entryId: v.id("entries"),
    scope: v.string(),
    fieldId: v.string(),
    docId: v.string(),
    generation: v.number(),
    draftHash: v.string(),
    writtenVersion: v.number(),
    resetAt: v.optional(v.number()),
  })
    .index("by_field", ["entryId", "scope", "fieldId"])
    .index("by_doc", ["docId"]),

  /** Where each co-editing session's caret and selection are in a rich text document. */
  coEditCursors: defineTable({
    docId: v.string(),
    session: v.string(),
    userId: v.string(),
    from: v.number(),
    to: v.number(),
    lastSeen: v.number(),
  })
    .index("by_doc", ["docId", "lastSeen"])
    .index("by_session", ["session", "userId"])
    .index("by_lastSeen", ["lastSeen"]),

  /** Comments on an entry or one of its fields (by apiId); replies point at their thread. */
  comments: defineTable({
    projectId: v.id("projects"),
    entryId: v.id("entries"),
    field: v.optional(v.string()),
    parentId: v.optional(v.id("comments")),
    body: v.string(),
    authorId: v.string(),
    mentions: v.array(v.string()),
    resolvedAt: v.optional(v.number()),
    resolvedBy: v.optional(v.string()),
  })
    .index("by_entry", ["entryId"])
    .index("by_parent", ["parentId"]),

  /**
   * In-app notifications: someone mentioned you, or replied in a thread you're in, or moved an
   * entry into a workflow step you act on (`workflow`, with `message` instead of a comment).
   * `aiBudget` warns project owners that AI usage passed 80% of the monthly budget; it has a
   * `message` and no entry (lib/aiBudgets.ts). Task kinds (`taskAssigned`, `taskDue`,
   * `taskOverdue`, `taskCompleted`; convex/tasks.ts) carry the task and its title as `message`.
   */
  notifications: defineTable({
    userId: v.string(),
    projectId: v.id("projects"),
    kind: v.union(
      v.literal("mention"),
      v.literal("reply"),
      v.literal("workflow"),
      v.literal("aiBudget"),
      v.literal("taskAssigned"),
      v.literal("taskDue"),
      v.literal("taskOverdue"),
      v.literal("taskCompleted"),
      // A scheduled publish or unpublish failed (convex/scheduling.ts), for whoever scheduled it.
      v.literal("publishFailed"),
      // Someone else changed a scheduled action or release (lib/publishing.ts), for its scheduler.
      v.literal("scheduleChanged"),
    ),
    entryId: v.optional(v.id("entries")),
    commentId: v.optional(v.id("comments")),
    message: v.optional(v.string()),
    actorId: v.string(),
    taskId: v.optional(v.id("tasks")),
    readAt: v.optional(v.number()),
  })
    .index("by_user", ["userId"])
    .index("by_user_unread", ["userId", "readAt"])
    .index("by_comment", ["commentId"])
    .index("by_entry", ["entryId"])
    .index("by_task", ["taskId"]),

  /**
   * A member's Copilot conversation in an environment: its Agent thread, the turn being answered
   * (the prompt message), and the page tools the Studio offers it.
   */
  copilotThreads: defineTable({
    userId: v.string(),
    environmentId: v.id("environments"),
    threadId: v.string(),
    status: v.union(v.literal("idle"), v.literal("thinking"), v.literal("waitingForPage")),
    promptMessageId: v.optional(v.string()),
    error: v.optional(v.string()),
    pageTools: v.array(
      v.object({ name: v.string(), description: v.string(), inputSchema: v.any() }),
    ),
    /**
     * The conversation's model ref (lib/aiProviders.ts), chosen when it starts; later only
     * another model of the same provider. Absent on conversations from before models were picked.
     */
    model: v.optional(v.string()),
    /** The page the member had open when they last sent a message (convex/copilot.ts). */
    page: v.optional(
      v.object({
        path: v.string(),
        entryId: v.optional(v.string()),
        model: v.optional(v.string()),
      }),
    ),
  }).index("by_user_environment", ["userId", "environmentId"]),

  /** Entries a member starred, for the command menu. */
  favorites: defineTable({
    userId: v.string(),
    environmentId: v.id("environments"),
    entryId: v.id("entries"),
  })
    .index("by_user_environment", ["userId", "environmentId"])
    .index("by_user_entry", ["userId", "entryId"])
    .index("by_entry", ["entryId"]),

  /** One row per (document, filterable field, value); list fields give one row per element. */
  fieldIndex: defineTable({
    environmentId: v.id("environments"),
    modelId: v.string(),
    stage: v.string(),
    locale: v.string(),
    fieldId: v.string(),
    value: v.union(v.string(), v.number(), v.boolean(), v.null()),
    entryId: v.id("entries"),
  })
    .index("by_value", ["environmentId", "modelId", "stage", "locale", "fieldId", "value"])
    .index("by_entry", ["entryId", "stage", "locale"]),

  entryReferences: defineTable({
    environmentId: v.id("environments"),
    stage: v.string(),
    locale: v.string(),
    fromEntryId: v.id("entries"),
    fromModelId: v.string(),
    fieldId: v.string(),
    toEntryId: v.id("entries"),
    position: v.number(),
  })
    .index("by_from", ["fromEntryId", "stage", "locale"])
    .index("by_to", ["toEntryId", "stage"])
    // Two-way references (lib/inverseRefs.ts): an inverse field reads its owning field's rows.
    .index("by_to_field", ["toEntryId", "stage", "fieldId"]),

  auditLog: defineTable({
    projectId: v.id("projects"),
    environmentId: v.optional(v.id("environments")),
    actorId: v.string(),
    action: v.string(),
    targetType: v.string(),
    targetId: v.string(),
    details: v.optional(v.any()),
  })
    .index("by_project", ["projectId"])
    .index("by_project_action", ["projectId", "action"])
    .index("by_project_actor", ["projectId", "actorId"])
    .index("by_project_target", ["projectId", "targetType"]),

  /**
   * Public (tokenless) Content API access of an environment: the models anyone may read, and in
   * which stages. One row per environment; no row means nothing is public.
   */
  publicAccess: defineTable({
    projectId: v.id("projects"),
    environmentId: v.id("environments"),
    /** By stable model id. */
    models: v.array(v.object({ modelId: v.string(), stages: v.array(v.string()) })),
    updatedBy: v.string(),
  }).index("by_env", ["environmentId"]),

  /**
   * Content API tokens. Only a SHA-256 hash of the secret is stored; `prefix` (shown in the
   * Studio) finds the row. A token reads one environment, in the stages it lists.
   */
  apiTokens: defineTable({
    projectId: v.id("projects"),
    environmentId: v.id("environments"),
    name: v.string(),
    prefix: v.string(),
    hash: v.string(),
    permissions: v.array(v.string()),
    stages: v.array(v.string()),
    /**
     * The stages the token may publish to, when whoever made it could publish to only some; it
     * narrows `stages`, which is also what the token reads (lib/stages.ts). Absent: no extra limit.
     */
    publishStages: v.optional(v.array(v.string())),
    expiresAt: v.optional(v.number()),
    lastUsedAt: v.optional(v.number()),
    createdBy: v.string(),
    /**
     * Preview tokens read drafts for a frontend's preview mode: `studioPreview` tokens back the
     * Studio's side-by-side preview, `previewLink` tokens are shared links. `appSession` tokens
     * are an app's short-lived API access while someone uses it (convex/apps.ts). All expire.
     * Absent on API tokens.
     */
    kind: v.optional(
      v.union(v.literal("studioPreview"), v.literal("previewLink"), v.literal("appSession")),
    ),
    /** The stage GraphQL reads when a query doesn't pass `stage`; PUBLISHED when absent. */
    defaultStage: v.optional(v.string()),
    /**
     * A custom role whose content rules and field access the token follows (lib/contentRules.ts);
     * absent: none. Its `permissions` stay the token's own.
     */
    roleId: v.optional(v.id("roles")),
    /**
     * Alias-scoped tokens (ENV-02) follow an environment alias: they read whatever environment
     * it points to. `environmentId` mirrors the alias's target, re-pointed in the same mutation.
     */
    alias: v.optional(v.string()),
    /**
     * The app installation the token belongs to (docs/APPS.md): its own token, listed as
     * "App: <name>", or (kind `appSession`) a session of someone using the app.
     */
    appInstallationId: v.optional(v.id("appInstallations")),
    /**
     * SEC-05: the addresses and CIDR ranges (IPv4 and IPv6, normalized by `@zelto/core`
     * ipAllowlist) the token may be used from; absent or empty: anywhere. Checked by every HTTP
     * entry point that takes a token (lib/tokenIp.ts).
     */
    ipAllowlist: v.optional(v.array(v.string())),
    /**
     * The person a session-type token acts for (previews, preview links, app sessions, playground
     * tokens and the tokens those make) and the membership it was made under (`membershipKey` in
     * lib/access.ts). It works only while that is still their membership.
     */
    actsFor: v.optional(v.object({ userId: v.string(), membership: v.string() })),
    /** AI-04: a token an MCP client got through OAuth (lib/oauth.ts); it works at /mcp only. */
    oauth: v.optional(oauthGrantV),
  })
    .index("by_prefix", ["prefix"])
    .index("by_project", ["projectId"])
    .index("by_kind_expiry", ["kind", "expiresAt"])
    .index("by_project_alias", ["projectId", "alias"])
    .index("by_app_installation", ["appInstallationId", "kind"])
    // The API tokens that follow a role (kind absent), without the previews that do.
    .index("by_role", ["roleId", "kind"])
    // Someone's session-type tokens in a project, oldest first.
    .index("by_project_creator", ["projectId", "createdBy", "kind"])
    .index("by_oauth_refresh", ["oauth.refreshPrefix"])
    // Deactivating a user (lib/directory.ts) revokes the tokens they made and their OAuth grants.
    .index("by_created_by", ["createdBy"])
    .index("by_oauth_user", ["oauth.userId"]),

  /** Where a frontend shows a model's entries; see `@zelto/core` previewUrl. */
  previewUrls: defineTable({
    projectId: v.id("projects"),
    environmentId: v.id("environments"),
    modelId: v.string(),
    name: v.string(),
    template: v.string(),
  }).index("by_env_model", ["environmentId", "modelId"]),

  /**
   * Uploaded files of an environment, kept in Convex file storage. Assets aren't staged: an
   * asset is readable as soon as it's uploaded. `alt` and `title` are per locale code.
   */
  assets: defineTable({
    projectId: v.id("projects"),
    environmentId: v.id("environments"),
    /** The file in Convex file storage; absent when it's in R2 (lib/assetStorage.ts). */
    storageId: v.optional(v.id("_storage")),
    /** The file's object key in the R2/S3 bucket, when it's stored there (AST-01). */
    objectKey: v.optional(v.string()),
    /** Photo metadata read from the file (AST-02, core `readExif`). */
    exif: v.optional(assetExifV),
    /**
     * The server's location check of an image (AST-02): `pending` until it has run, `failed` when
     * the location couldn't be removed. Either way the file isn't served. Absent: checked.
     */
    locationCheck: v.optional(v.union(v.literal("pending"), v.literal("failed"))),
    /** Why the location check failed. */
    locationCheckError: v.optional(v.string()),
    fileName: v.string(),
    mimeType: v.string(),
    kind: assetKindV,
    size: v.number(),
    /** Base64 SHA-256 of the file, from storage; finds duplicate uploads. */
    sha256: v.string(),
    width: v.optional(v.number()),
    height: v.optional(v.number()),
    /** A tiny blurred preview as a data URL, shown while the image loads. */
    lqip: v.optional(v.string()),
    dominantColor: v.optional(v.string()),
    focalPoint: v.optional(focalPointV),
    alt: v.record(v.string(), v.string()),
    title: v.record(v.string(), v.string()),
    /** File name, titles and alt texts, for the library's search. */
    searchText: v.string(),
    createdBy: v.string(),
    updatedAt: v.number(),
    /** The library folder it's in (lib/assetsSchema.ts); absent: the root. */
    folderId: v.optional(v.id("assetFolders")),
    /** Free-form tags, also kept as `assetTagLinks` rows for filtering. */
    tags: v.optional(v.array(v.string())),
    /** Absent: public. Private assets are only served through expiring signed URLs. */
    visibility: v.optional(assetVisibilityV),
    /** True while the focal point is a computed suggestion rather than someone's choice. */
    focalPointAuto: v.optional(v.boolean()),
    /** Files this asset held before being replaced, newest first. */
    previousFiles: v.optional(v.array(previousFileV)),
    /**
     * Files whose address was public and still answers, from when the asset stopped being public
     * until they have moved to a new one (convex/assetMigration.ts `relocate`).
     */
    retiring: v.optional(retiringFilesV),
    /**
     * Set on an asset that isn't public once its files have, or are getting (`retiring`), an
     * address that was never public. Absent on others: `assetMigration.retirePrivate` moves them.
     */
    ownAddress: v.optional(v.literal(true)),
  })
    .index("by_env", ["environmentId"])
    /** The newest write of an environment's assets; makes library searches re-run (lib/assetLibrary.ts). */
    .index("by_env_updated", ["environmentId", "updatedAt"])
    .index("by_env_kind", ["environmentId", "kind"])
    .index("by_env_sha", ["environmentId", "sha256"])
    .index("by_env_folder", ["environmentId", "folderId"])
    /** Cloned environments share files; a file is deleted with the last asset using it. */
    .index("by_storage", ["storageId"])
    /** The same for files in R2: an object is deleted with the last asset using it. */
    .index("by_object", ["objectKey"])
    /** Files kept in the wrong bucket or at an old address, for the health page. */
    .index("by_env_visibility_object", ["environmentId", "visibility", "objectKey"])
    .index("by_env_retiring", ["environmentId", "retiring.since"])
    .index("by_env_visibility_address", ["environmentId", "visibility", "ownAddress"])
    /** Files that aren't public and may have an old address (convex/assetMigration.ts). */
    .index("by_visibility_address", ["visibility", "ownAddress"])
    .searchIndex("search_text", {
      searchField: "searchText",
      filterFields: ["environmentId", "kind"],
    }),

  /** Where to send events of an environment, and which. Empty filters match everything. */
  webhooks: defineTable({
    projectId: v.id("projects"),
    environmentId: v.id("environments"),
    name: v.string(),
    url: v.string(),
    /** Signs requests; shown to admins so receivers can verify them. */
    secret: v.string(),
    enabled: v.boolean(),
    events: v.array(v.string()),
    /** Entry events only fire for these models (by stable id); empty: every model. */
    modelIds: v.array(v.string()),
    /** Entry events only fire for these stages; empty: every stage. */
    stages: v.array(v.string()),
    /** Whether entry events carry the entry's data. */
    includePayload: v.boolean(),
    /** Events only fire when caused by these sources (lib/webhooks.ts); absent/empty: every one. */
    sources: v.optional(v.array(v.string())),
    /** A payload template (core webhookTemplates.ts), JSON text; absent: the standard event. */
    template: v.optional(v.string()),
    /** The preset the webhook was made from (core WEBHOOK_PRESETS), for the Studio. */
    preset: v.optional(v.string()),
    /** Extra request headers; values are sealed (lib/secrets.ts). */
    headers: v.optional(v.array(v.object({ name: v.string(), value: v.string() }))),
    /** A `zelto listen` session: the CLI forwards deliveries instead (webhookListeners.ts). */
    listener: v.optional(v.object({ tokenId: v.id("apiTokens"), expiresAt: v.number() })),
    createdBy: v.string(),
  }).index("by_env", ["environmentId"]),

  /** One event sent to one webhook, with its attempts so far. */
  webhookDeliveries: defineTable({
    projectId: v.id("projects"),
    environmentId: v.id("environments"),
    webhookId: v.id("webhooks"),
    event: v.string(),
    /** The request body, JSON text, sent unchanged on every attempt and redelivery. */
    body: v.string(),
    /** Whether the body was made with entry data; absent (unknown) counts as yes. */
    entryData: v.optional(v.boolean()),
    status: v.union(
      v.literal("pending"),
      v.literal("retrying"),
      v.literal("succeeded"),
      v.literal("failed"),
    ),
    attempts: v.number(),
    nextAttemptAt: v.optional(v.number()),
    lastAttemptAt: v.optional(v.number()),
    responseStatus: v.optional(v.number()),
    /** The first part of the response body, or why the request failed. */
    responseText: v.optional(v.string()),
    durationMs: v.optional(v.number()),
  })
    .index("by_webhook", ["webhookId"])
    .index("by_webhook_status", ["webhookId", "status"])
    .index("by_webhook_entryData", ["webhookId", "entryData"]),

  /** Ready-made blocks: a component's data saved under a name, offered when adding blocks. */
  componentPresets: defineTable({
    projectId: v.id("projects"),
    environmentId: v.id("environments"),
    /** The component model's stable id. */
    componentId: v.string(),
    name: v.string(),
    description: v.optional(v.string()),
    /** An image asset showing what the block looks like. */
    imageAssetId: v.optional(v.id("assets")),
    /** The block's data, keyed by field id like stored entries. */
    data: v.record(v.string(), v.any()),
    createdBy: v.string(),
  }).index("by_env_component", ["environmentId", "componentId"]),

  /** An environment's translation glossary, used by AI translation. */
  glossaries: defineTable({
    projectId: v.id("projects"),
    environmentId: v.id("environments"),
    terms: v.array(glossaryTermV),
    doNotTranslate: v.array(v.string()),
    updatedBy: v.string(),
  }).index("by_environment", ["environmentId"]),

  /** An environment's brand kit (WF-06): voice, terms and style checks (lib/brandKit.ts). */
  brandKits: defineTable({
    projectId: v.id("projects"),
    environmentId: v.id("environments"),
    ...brandKitV.fields,
    updatedBy: v.string(),
  }).index("by_environment", ["environmentId"]),

  /** Saved entry table views of a model: columns, filters and sort, personal or shared. */
  contentViews: defineTable({
    projectId: v.id("projects"),
    environmentId: v.id("environments"),
    /** The model's stable id. */
    modelId: v.string(),
    name: v.string(),
    /** Views with the same group are listed together under its name. */
    group: v.optional(v.string()),
    /** Shared views are listed for everyone; personal ones only for their owner. */
    shared: v.boolean(),
    ownerId: v.string(),
    config: viewConfigV,
  }).index("by_env_model", ["environmentId", "modelId"]),

  /**
   * What imports made of a bundle's entries and assets: the source's id (within the bundle's
   * `source`) and the row it became here, so importing the same bundle again resumes.
   */
  importMappings: defineTable({
    environmentId: v.id("environments"),
    source: v.string(),
    /** `term`: taxonomy terms of a bundle (lib/transfer.ts `importTerms`). */
    kind: v.union(v.literal("entry"), v.literal("asset"), v.literal("term")),
    sourceId: v.string(),
    targetId: v.string(),
    /** Entries: whether the second pass (links, publishing) is done. */
    linked: v.optional(v.boolean()),
  }).index("by_source", ["environmentId", "source", "kind", "sourceId"]),

  /**
   * Content freezes (ED-11): a window in which editing drafts, publishing or unpublishing is
   * blocked for some models. Enforced in lib/entryWrites.ts through lib/freezes.ts.
   */
  contentFreezes: defineTable({
    projectId: v.id("projects"),
    environmentId: v.id("environments"),
    name: v.string(),
    startsAt: v.number(),
    /** Absent: until someone ends it. */
    endsAt: v.optional(v.number()),
    /** What's blocked: `FREEZE_ACTIONS` from `@zelto/core`. */
    actions: v.array(v.string()),
    /** Stable model ids; empty: every model. */
    modelIds: v.array(v.string()),
    /** Stages publishing and unpublishing are blocked for; empty: every stage. */
    stages: v.array(v.string()),
    /** Role keys that may override it, each time with a note that's audited. */
    exemptRoleKeys: v.array(v.string()),
    createdBy: v.string(),
    updatedBy: v.string(),
  }).index("by_env", ["environmentId"]),

  /** An exempt member's override of a freeze, with their reason; it lapses at `expiresAt`. */
  freezeOverrides: defineTable({
    freezeId: v.id("contentFreezes"),
    userId: v.string(),
    note: v.string(),
    expiresAt: v.number(),
  }).index("by_freeze_user", ["freezeId", "userId"]),

  /**
   * A publish or unpublish of one entry at a set time (PUB-04), run by a scheduled function as
   * `createdBy`; see convex/scheduling.ts.
   */
  scheduledActions: defineTable({
    projectId: v.id("projects"),
    environmentId: v.id("environments"),
    entryId: v.id("entries"),
    action: entryActionV,
    /** The stage published to, or unpublished from. */
    stage: v.string(),
    /** Only these locales; every locale when absent. */
    locales: v.optional(v.array(v.string())),
    runAt: v.number(),
    /** The IANA time zone the time was entered in, to show it back the same way. */
    timezone: v.optional(v.string()),
    status: scheduleStatusV,
    error: v.optional(runErrorV),
    createdBy: v.string(),
    jobId: v.optional(v.id("_scheduled_functions")),
    finishedAt: v.optional(v.number()),
  })
    .index("by_env_status_runAt", ["environmentId", "status", "runAt"])
    .index("by_env_runAt", ["environmentId", "runAt"])
    .index("by_entry_status", ["entryId", "status"]),

  /**
   * A named group of publishes and unpublishes that run together (PUB-05): in one transaction
   * when they fit, else in batches when `allowBatched`. See convex/releases.ts.
   */
  releases: defineTable({
    projectId: v.id("projects"),
    environmentId: v.id("environments"),
    name: v.string(),
    description: v.optional(v.string()),
    status: releaseStatusV,
    /** When it's scheduled to run, or when it ran; absent while it's open. */
    runAt: v.optional(v.number()),
    timezone: v.optional(v.string()),
    /** May run in several transactions (not atomically) when it's too big for one. */
    allowBatched: v.boolean(),
    createdBy: v.string(),
    updatedAt: v.number(),
    /** Who scheduled or started the run: the items run as them. */
    runBy: v.optional(v.string()),
    jobId: v.optional(v.id("_scheduled_functions")),
    /** How the last run went: atomically or in batches. */
    mode: v.optional(v.union(v.literal("atomic"), v.literal("batched"))),
    startedAt: v.optional(v.number()),
    finishedAt: v.optional(v.number()),
    /** Why an atomic run applied nothing, or why a run couldn't start. */
    error: v.optional(runErrorV),
    /** When the items were last checked (each item's `problem` is from then). */
    checkedAt: v.optional(v.number()),
    /** The last check's estimate of the run's size: whether it fits one transaction. */
    estimate: v.optional(v.object({ writes: v.number(), atomic: v.boolean() })),
    /** What changed the release on its own, e.g. an entry deleted for good leaving it. */
    notes: v.optional(v.array(v.object({ at: v.number(), message: v.string() }))),
  })
    .index("by_env_status_runAt", ["environmentId", "status", "runAt"])
    .index("by_env_runAt", ["environmentId", "runAt"]),

  /** One action of a release; an entry appears at most once per release. */
  releaseItems: defineTable({
    releaseId: v.id("releases"),
    environmentId: v.id("environments"),
    entryId: v.id("entries"),
    /** The entry's model, so the release perspective can list a model's items. */
    modelId: v.string(),
    action: entryActionV,
    stage: v.string(),
    locales: v.optional(v.array(v.string())),
    status: releaseItemStatusV,
    /** Why it failed in the last run. */
    error: v.optional(runErrorV),
    /** What the last check found wrong; absent when it passed or wasn't checked. */
    problem: v.optional(runErrorV),
  })
    .index("by_release", ["releaseId"])
    .index("by_release_status", ["releaseId", "status"])
    .index("by_entry", ["entryId"]),

  /**
   * Review workflows (WF-01): ordered steps that entries of some models move through, each
   * saying who may move entries into it, whether they're editable there, and which stages
   * moving in publishes to. One workflow per model. Enforced in lib/workflows.ts.
   */
  workflows: defineTable({
    projectId: v.id("projects"),
    environmentId: v.id("environments"),
    name: v.string(),
    /** Stable model ids; a model is in at most one workflow. */
    modelIds: v.array(v.string()),
    steps: v.array(workflowStepV),
    /** Role keys that may move entries to any step, and publish outside the workflow. */
    overrideRoleKeys: v.array(v.string()),
    /** The locales the workflow governs (L10N-07); absent: every locale. */
    locales: v.optional(v.array(v.string())),
    /** Whether each locale of an entry moves through the steps on its own (`entryLocaleSteps`). */
    perLocale: v.optional(v.boolean()),
    createdBy: v.string(),
    updatedBy: v.string(),
  }).index("by_env", ["environmentId"]),

  /** Every move of an entry between workflow steps: who, from, to, when and why. */
  entryTransitions: defineTable({
    projectId: v.id("projects"),
    environmentId: v.id("environments"),
    entryId: v.id("entries"),
    workflowId: v.id("workflows"),
    fromStepId: v.string(),
    fromName: v.string(),
    toStepId: v.string(),
    toName: v.string(),
    actorId: v.string(),
    comment: v.optional(v.string()),
    /** Per-locale workflows: the locale that moved. */
    locale: v.optional(v.string()),
    /** The stages moving in published to. */
    publishedTo: v.array(v.string()),
  }).index("by_entry", ["entryId"]),
});
