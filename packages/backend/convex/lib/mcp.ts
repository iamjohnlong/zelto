import type { ModelDef, SchemaOp, SchemaSnapshot } from "@zelto/core";
import { ASSET_KINDS, pairsOfOwner, schemaOpV } from "@zelto/core";
import { ConvexError, v } from "convex/values";
import { validate } from "convex-helpers/validators";
import { internal } from "../_generated/api";
import type { ActionCtx } from "../_generated/server";
import { scopeFor } from "./oauth";
import { collectionOf } from "./restApi";

/**
 * The MCP server (`POST /mcp`, Streamable HTTP without streaming): JSON-RPC 2.0 messages from an
 * AI client, authenticated with an API token. Tools read and write content through the REST
 * API's functions, so they get the same permissions, validation, audit log and webhooks as any
 * other client; schema changes are only proposed, as draft changesets for a person to apply.
 */

const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
/** Messages in one JSON-RPC batch, which only 2025-03-26 of these versions defines. */
export const MAX_BATCH_MESSAGES = 20;
const SERVER_INFO = { name: "zelto", version: "0.1.0" };

interface Message {
  jsonrpc?: unknown;
  id?: string | number | null;
  method?: unknown;
  params?: unknown;
}

interface Session {
  ctx: ActionCtx;
  token: string;
  permissions: readonly string[];
  environment: string;
  /** The stages the token may read. */
  stages: readonly string[];
  /** The stages it may publish to and unpublish from. */
  publishStages: readonly string[];
  snapshot: SchemaSnapshot;
  /** Each taxonomy's first terms (`list_terms` has them all); see management.context. */
  taxonomies: readonly {
    apiId: string;
    terms: { id: string; apiId: string; name: string; parentId: string | null }[];
    truncated: boolean;
  }[];
}

type Json = Record<string, unknown>;

interface Tool {
  name: string;
  description: string;
  /** The permission a token needs for the tool to be listed and to run. */
  permission: string;
  inputSchema: { type: "object"; properties: Record<string, Json>; required?: string[] };
  run: (session: Session, args: Json) => Promise<{ status: number; body: string }>;
}

const modelArg = {
  type: "string",
  description: "The model's apiId, as get_schema lists it (e.g. Post).",
};
const idArg = { type: "string", description: "The entry id; leave out for a singleton." };
const localeArg = { type: "string", description: "A locale code; the default locale if left out." };

function modelOf(session: Session, args: Json): ModelDef {
  const model = session.snapshot.models.find(
    (candidate) => candidate.apiId === args.model && candidate.kind !== "component",
  );
  if (!model) {
    throw new ToolError(`No model "${String(args.model)}"; get_schema lists the models.`);
  }
  return model;
}

class ToolError extends Error {}

const text = (value: unknown) => (typeof value === "string" ? value : undefined);

/** A tool's successful result, as JSON. */
const ok = (value: unknown) => ({ status: 200, body: JSON.stringify(value) });

/** The `locale` a write is made in, as a query parameter. */
function localeParams(args: Json): Record<string, string> {
  const locale = text(args.locale);
  return locale ? { locale } : {};
}

/** Query parameters for the REST read functions, from tool arguments. */
function readParams(args: Json): Record<string, string> {
  const params: Record<string, string> = {};
  for (const key of ["stage", "locale", "orderBy"] as const) {
    const value = text(args[key]);
    if (value) params[key] = value;
  }
  for (const key of ["first", "skip", "populate"] as const) {
    if (typeof args[key] === "number") params[key] = String(args[key]);
  }
  if (args.where !== undefined) params.where = JSON.stringify(args.where);
  if (Array.isArray(args.select)) params.select = args.select.join(",");
  return params;
}

const entryPath = (session: Session, args: Json, action?: string) => {
  const model = modelOf(session, args);
  const id = text(args.id);
  if (model.kind !== "singleton" && !id) throw new ToolError(`Give the ${model.apiId} entry's id.`);
  return {
    collection: collectionOf(model),
    ...(model.kind === "singleton" || !id ? {} : { id }),
    ...(action ? { action } : {}),
  };
};

const write = (
  session: Session,
  method: string,
  path: { collection: string; id?: string; action?: string },
  params: Record<string, string>,
  body?: unknown,
) =>
  session.ctx.runMutation(internal.rest.write, {
    token: session.token,
    audience: "mcp",
    method,
    path,
    params,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

/** A compact schema for a model to read: what it can query and write. */
function describeSchema(snapshot: SchemaSnapshot) {
  const name = (id: string) => snapshot.models.find((model) => model.id === id)?.apiId ?? id;
  return {
    models: snapshot.models.map((model) => ({
      apiId: model.apiId,
      kind: model.kind,
      // Hierarchies (docs/TAXONOMIES.md): entries have a parent; move them in the Studio.
      ...(model.hierarchical ? { hierarchical: true } : {}),
      // Variants (docs/VARIANTS.md): `variant` fields differ per segment; read with `segments`.
      ...(model.variants ? { variants: true } : {}),
      ...(model.description ? { description: model.description } : {}),
      titleField: model.fields.find((field) => field.id === model.titleFieldId)?.apiId,
      // Editor layout only: groups don't change what the content APIs read or write.
      ...(model.groups
        ? {
            editorGroups: model.groups.map(({ apiId, displayName, kind }) => ({
              apiId,
              displayName,
              kind,
            })),
          }
        : {}),
      fields: model.fields.map((field) => ({
        apiId: field.apiId,
        type: field.type,
        ...(field.groupId
          ? { group: model.groups?.find((group) => group.id === field.groupId)?.apiId }
          : {}),
        ...(field.description ? { description: field.description } : {}),
        // FS-06/FS-08: what agents should know about the field, and whether to stop using it.
        ...(field.aiInstructions ? { aiInstructions: field.aiInstructions } : {}),
        ...(field.deprecated
          ? { deprecated: field.deprecationReason ?? "No longer supported." }
          : {}),
        ...(field.list ? { list: true } : {}),
        ...(field.required ? { required: true } : {}),
        ...(field.unique ? { unique: true } : {}),
        ...(field.localized ? { localized: true } : {}),
        ...(field.filterable ? { filterable: true } : {}),
        ...(field.variant ? { variant: true } : {}),
        ...(field.config?.enumerationId
          ? {
              values: snapshot.enumerations
                .find((enumeration) => enumeration.id === field.config?.enumerationId)
                ?.values.map((value) => value.apiId),
            }
          : {}),
        ...(field.config?.allowedModelIds
          ? { models: field.config.allowedModelIds.map(name) }
          : {}),
        ...(field.config?.allowedComponentIds
          ? { components: field.config.allowedComponentIds.map(name) }
          : {}),
        // Two-way references (docs/SCHEMA.md): an inverse field names the field that stores the
        // links; a field with inverse fields lists them. Writing an inverse field saves the
        // entries of the owning model.
        ...(field.config?.inverseOf
          ? {
              inverseOf: `${name(field.config.inverseOf.modelId)}.${
                snapshot.models
                  .find((other) => other.id === field.config?.inverseOf?.modelId)
                  ?.fields.find((other) => other.id === field.config?.inverseOf?.fieldId)?.apiId
              }`,
            }
          : {}),
        ...(pairsOfOwner(snapshot, model.id, field.id).length > 0
          ? {
              inverses: pairsOfOwner(snapshot, model.id, field.id).map(
                (pair) => `${pair.inverseModel.apiId}.${pair.inverse.apiId}`,
              ),
            }
          : {}),
        // Remote content (docs/REMOTE-CONTENT.md): what the field reads; remote fields are
        // read-only, external references take {source, type, id, label?}.
        ...(field.config?.remoteType
          ? { remoteSource: field.config.remoteSourceId, remoteType: field.config.remoteType }
          : {}),
        // Taxonomy fields take term apiIds (or ids) of their taxonomy; get_schema lists terms.
        ...(field.type === "taxonomy"
          ? {
              taxonomy: snapshot.taxonomies?.find(
                (taxonomy) => taxonomy.id === field.config?.taxonomyId,
              )?.apiId,
              ...(field.config?.leafOnly ? { leafOnly: true } : {}),
              ...(field.config?.rootTermId ? { rootTermId: field.config.rootTermId } : {}),
            }
          : {}),
      })),
    })),
  };
}

const TOOLS: Tool[] = [
  {
    name: "get_schema",
    description:
      "The environment's models and their fields: types, flags, enumeration values, what references point to and which taxonomy a taxonomy field takes terms of. `taxonomies` lists each taxonomy's terms (the first 100; list_terms has all); a taxonomy field is written as term apiIds, and a `leafOnly` field takes only terms without children, a field with `rootTermId` only that term and the ones below it. Terms are edited by people in the Studio, not by agents. `hierarchical` models have parent entries (filters `parent`, `_descendants_of`, `path`). `editorGroups` are Studio tabs/sections (layout only). Model, field and group ids are in `ids` and taxonomy ids in `taxonomyIds`, for propose_schema_change.",
    permission: "content:read",
    inputSchema: { type: "object", properties: {} },
    run: async (session) => ({
      status: 200,
      body: JSON.stringify({
        environment: session.environment,
        stages: session.stages,
        ...describeSchema(session.snapshot),
        taxonomies: session.taxonomies,
        ids: session.snapshot.models.map((model) => ({
          model: model.apiId,
          id: model.id,
          fields: Object.fromEntries(model.fields.map((field) => [field.apiId, field.id])),
          ...(model.groups
            ? { groups: Object.fromEntries(model.groups.map((group) => [group.apiId, group.id])) }
            : {}),
        })),
        ...(session.snapshot.taxonomies
          ? {
              taxonomyIds: Object.fromEntries(
                session.snapshot.taxonomies.map((taxonomy) => [taxonomy.apiId, taxonomy.id]),
              ),
            }
          : {}),
      }),
    }),
  },
  {
    name: "list_terms",
    description:
      "Every term of a taxonomy, flat: id, apiId, name, translated names, parentId and position among its siblings. Use it when get_schema's `taxonomies` says `truncated`.",
    permission: "content:read",
    inputSchema: {
      type: "object",
      properties: {
        taxonomy: { type: "string", description: "The taxonomy's apiId, as get_schema lists it." },
      },
      required: ["taxonomy"],
    },
    run: async (session, args) =>
      session.ctx.runQuery(internal.management.taxonomyTerms, {
        token: session.token,
        taxonomy: text(args.taxonomy) ?? "",
      }),
  },
  {
    name: "find_entries",
    description:
      'Lists entries of a model. `where` takes the GraphQL API\'s filter keys, e.g. {"title_contains_i": "launch"}, {"rating_gte": 4} or {"_search": "launch party"}; equality, range filters and orderBy need filterable fields.',
    permission: "content:read",
    inputSchema: {
      type: "object",
      properties: {
        model: modelArg,
        where: { type: "object", description: "Filter, with keys like field_contains." },
        orderBy: { type: "string", description: "<field>_ASC or <field>_DESC." },
        first: { type: "number", description: "Page size, at most 100." },
        skip: { type: "number" },
        stage: {
          type: "string",
          description: "DRAFT, PUBLISHED or a custom stage; the token's default otherwise.",
        },
        locale: localeArg,
        select: { type: "array", items: { type: "string" }, description: "Fields to return." },
        populate: { type: "number", description: "Expand references and assets 0–2 levels." },
      },
      required: ["model"],
    },
    run: async (session, args) =>
      session.ctx.runQuery(internal.rest.read, {
        token: session.token,
        audience: "mcp",
        path: { collection: collectionOf(modelOf(session, args)) },
        params: readParams(args),
      }),
  },
  {
    name: "get_entry",
    description: "Reads one entry, or a singleton's entry.",
    permission: "content:read",
    inputSchema: {
      type: "object",
      properties: {
        model: modelArg,
        id: idArg,
        stage: { type: "string" },
        locale: localeArg,
        populate: { type: "number" },
      },
      required: ["model"],
    },
    run: async (session, args) => {
      const model = modelOf(session, args);
      const id = text(args.id);
      return session.ctx.runQuery(internal.rest.read, {
        token: session.token,
        audience: "mcp",
        path: { collection: collectionOf(model), ...(id ? { id } : {}) },
        params: readParams(args),
      });
    },
  },
  {
    name: "create_entry",
    description:
      "Creates a draft entry from field values by apiId. References and assets take ids; rich text takes ProseMirror JSON; components take {id?, component, data}. A singleton's entry is created or changed.",
    permission: "content:create",
    inputSchema: {
      type: "object",
      properties: { model: modelArg, data: { type: "object" }, locale: localeArg },
      required: ["model", "data"],
    },
    run: async (session, args) => {
      const model = modelOf(session, args);
      const method = model.kind === "singleton" ? "PUT" : "POST";
      return write(
        session,
        method,
        { collection: collectionOf(model) },
        localeParams(args),
        args.data,
      );
    },
  },
  {
    name: "update_entry",
    description:
      "Changes an entry's draft: fields left out keep their value, null clears one. Send component items with the id get_entry returned, so their values in other locales stay attached.",
    permission: "content:update",
    inputSchema: {
      type: "object",
      properties: { model: modelArg, id: idArg, data: { type: "object" }, locale: localeArg },
      required: ["model", "data"],
    },
    run: async (session, args) => {
      const path = entryPath(session, args);
      return write(session, path.id ? "PATCH" : "PUT", path, localeParams(args), args.data);
    },
  },
  {
    name: "publish_entry",
    description:
      "Publishes an entry's draft to PUBLISHED, or the stage `to` names, in every locale or the ones given.",
    permission: "content:publish",
    inputSchema: {
      type: "object",
      properties: {
        model: modelArg,
        id: idArg,
        locales: { type: "array", items: { type: "string" } },
        to: { type: "string", description: "The stage to publish to; PUBLISHED by default." },
      },
      required: ["model"],
    },
    run: async (session, args) =>
      write(
        session,
        "POST",
        entryPath(session, args, "publish"),
        {},
        {
          ...(Array.isArray(args.locales) ? { locales: args.locales } : {}),
          ...(text(args.to) ? { to: args.to } : {}),
        },
      ),
  },
  {
    name: "unpublish_entry",
    description:
      "Takes an entry out of PUBLISHED, or the stage `from` names, in every locale or the ones given.",
    permission: "content:publish",
    inputSchema: {
      type: "object",
      properties: {
        model: modelArg,
        id: idArg,
        locales: { type: "array", items: { type: "string" } },
        from: { type: "string", description: "The stage to take it out of; PUBLISHED by default." },
      },
      required: ["model"],
    },
    run: async (session, args) =>
      write(
        session,
        "POST",
        entryPath(session, args, "unpublish"),
        {},
        {
          ...(Array.isArray(args.locales) ? { locales: args.locales } : {}),
          ...(text(args.from) ? { from: args.from } : {}),
        },
      ),
  },
  {
    name: "move_entry_step",
    description:
      "Moves an entry to a step of its model's review workflow (by the step's API ID, e.g. IN_REVIEW), with an optional comment. Steps that publish publish the draft in the same move; it fails if the move isn't allowed or the draft can't be published. Workflows that move each locale on its own need `locales` (the locale codes to move; each is published alone when its step publishes); other workflows refuse it.",
    permission: "content:update",
    inputSchema: {
      type: "object",
      properties: {
        model: modelArg,
        id: idArg,
        step: { type: "string", description: "The target step's API ID." },
        comment: { type: "string", description: "Why, shown in the entry's workflow history." },
        locales: {
          type: "array",
          items: { type: "string" },
          description:
            'Per-locale workflows: the locales to move (e.g. ["de"]). Required there, refused by other workflows.',
        },
      },
      required: ["model", "step"],
    },
    run: async (session, args) =>
      write(
        session,
        "POST",
        entryPath(session, args, "transition"),
        {},
        {
          step: text(args.step) ?? "",
          ...(text(args.comment) ? { comment: args.comment } : {}),
          ...(Array.isArray(args.locales) ? { locales: args.locales } : {}),
        },
      ),
  },
  {
    name: "delete_entry",
    description: "Deletes an entry with its drafts, published versions and every locale.",
    permission: "content:delete",
    inputSchema: {
      type: "object",
      properties: { model: modelArg, id: idArg },
      required: ["model"],
    },
    run: async (session, args) => write(session, "DELETE", entryPath(session, args), {}),
  },
  {
    name: "propose_schema_change",
    description:
      "Proposes schema ops (createModel, addField, updateField, createTaxonomy, …, as Zelto's changeset ops, using ids from get_schema and new ids like fld_xxxxxxxxxxxx or tax_xxxxxxxxxxxx) as a draft changeset. A taxonomy field needs `config.taxonomyId` and `filterable: true`; a model's `hierarchical: true` gives its entries parents. A person reviews and applies it in the Studio; nothing changes until then.",
    permission: "schema:write",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "What the change is for." },
        ops: { type: "array", items: { type: "object" } },
      },
      required: ["title", "ops"],
    },
    run: async (session, args) => {
      if (!validate(v.array(schemaOpV), args.ops)) {
        throw new ToolError("`ops` must be Zelto schema ops; get_schema shows the ids to use.");
      }
      const ops: SchemaOp[] = args.ops;
      return session.ctx.runMutation(internal.management.proposeSchema, {
        token: session.token,
        title: text(args.title) ?? "Proposed by an agent",
        ops,
      });
    },
  },
  {
    name: "list_releases",
    description:
      "The environment's releases (groups of publishes and unpublishes that run together, now or at a set time), newest first, with their items (at most 500 each), status and errors. `hidden` counts items you can't read; `truncated` means a release has more items than were looked at: pass `status` to list fewer releases.",
    permission: "content:read",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["open", "scheduled", "running", "done", "failed", "partial"],
        },
      },
    },
    run: async (session, args) =>
      ok(
        await session.ctx.runQuery(internal.mcpTools.listReleases, {
          token: session.token,
          ...(text(args.status) ? { status: text(args.status) } : {}),
        }),
      ),
  },
  {
    name: "create_release",
    description: "Creates an open release to collect entries in; add them with add_to_release.",
    permission: "content:publish",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        description: { type: "string" },
        allowBatched: {
          type: "boolean",
          description:
            "Let a release too large for one transaction (about 500 entries) run in batches, without atomicity.",
        },
      },
      required: ["name"],
    },
    run: async (session, args) =>
      ok(
        await session.ctx.runMutation(internal.mcpTools.createReleaseAs, {
          token: session.token,
          name: text(args.name) ?? "",
          ...(text(args.description) ? { description: text(args.description) } : {}),
          ...(typeof args.allowBatched === "boolean" ? { allowBatched: args.allowBatched } : {}),
        }),
      ),
  },
  {
    name: "add_to_release",
    description:
      "Adds entries (by id, up to 100) to a release with one action: publish them to a stage, or unpublish them from it (PUBLISHED by default), in every locale or the ones given. An entry already in the release has its action replaced. You must be allowed to do that action yourself. Adding to a release someone else scheduled takes it off the schedule (`unscheduled: true`) and tells them.",
    permission: "content:publish",
    inputSchema: {
      type: "object",
      properties: {
        release: { type: "string", description: "The release's id." },
        entries: { type: "array", items: { type: "string" }, description: "Entry ids." },
        action: { type: "string", enum: ["publish", "unpublish"] },
        stage: { type: "string", description: "PUBLISHED by default; never DRAFT." },
        locales: { type: "array", items: { type: "string" } },
      },
      required: ["release", "entries", "action"],
    },
    run: async (session, args) => {
      const entries = Array.isArray(args.entries)
        ? args.entries.filter((id): id is string => typeof id === "string")
        : [];
      if (args.action !== "publish" && args.action !== "unpublish") {
        throw new ToolError('`action` is "publish" or "unpublish".');
      }
      return ok(
        await session.ctx.runMutation(internal.mcpTools.addToRelease, {
          token: session.token,
          releaseId: text(args.release) ?? "",
          entryIds: entries,
          action: args.action,
          ...(text(args.stage) ? { stage: text(args.stage) } : {}),
          ...(Array.isArray(args.locales)
            ? { locales: args.locales.filter((code): code is string => typeof code === "string") }
            : {}),
        }),
      );
    },
  },
  {
    name: "schedule_release",
    description:
      "Schedules a release to run at a time (ISO 8601, e.g. 2027-01-15T09:00:00Z); scheduling again moves it. It runs with this connection's permissions.",
    permission: "content:publish",
    inputSchema: {
      type: "object",
      properties: {
        release: { type: "string" },
        runAt: { type: "string", description: "ISO 8601 date and time, in the future." },
        timezone: {
          type: "string",
          description: "IANA time zone to show it in, e.g. Europe/Berlin.",
        },
      },
      required: ["release", "runAt"],
    },
    run: async (session, args) =>
      ok(
        await session.ctx.runMutation(internal.mcpTools.scheduleReleaseAs, {
          token: session.token,
          releaseId: text(args.release) ?? "",
          runAt: text(args.runAt) ?? "",
          ...(text(args.timezone) ? { timezone: text(args.timezone) } : {}),
        }),
      ),
  },
  {
    name: "run_release",
    description:
      "Runs a release now. It runs in the background: list_releases shows when it's done and any item that failed.",
    permission: "content:publish",
    inputSchema: {
      type: "object",
      properties: { release: { type: "string" } },
      required: ["release"],
    },
    run: async (session, args) =>
      ok(
        await session.ctx.runMutation(internal.mcpTools.runReleaseAs, {
          token: session.token,
          releaseId: text(args.release) ?? "",
        }),
      ),
  },
  {
    name: "list_assets",
    description:
      "Lists or searches the asset library, newest first: `search` matches file names, titles, alt texts and tags. Each asset has its id (for asset fields), URL, size, dimensions, alt texts and titles by locale, folder and tags.",
    permission: "content:read",
    inputSchema: {
      type: "object",
      properties: {
        search: { type: "string" },
        kind: { type: "string", enum: [...ASSET_KINDS] },
        folder: {
          type: "string",
          description: 'A folder path like "Marketing/Banners"; "" for the root.',
        },
        tags: { type: "array", items: { type: "string" }, description: "Any of these tags." },
        first: { type: "number", description: "How many, at most 100 (25 by default)." },
      },
    },
    run: async (session, args) => {
      const kind = ASSET_KINDS.find((candidate) => candidate === args.kind);
      return ok(
        await session.ctx.runQuery(internal.mcpTools.listAssets, {
          token: session.token,
          ...(text(args.search) ? { search: text(args.search) } : {}),
          ...(kind ? { kind } : {}),
          ...(typeof args.folder === "string" ? { folder: args.folder } : {}),
          ...(Array.isArray(args.tags)
            ? { tags: args.tags.filter((tag): tag is string => typeof tag === "string") }
            : {}),
          ...(typeof args.first === "number" ? { first: args.first } : {}),
        }),
      );
    },
  },
  {
    name: "get_asset",
    description: "Reads one asset by id.",
    permission: "content:read",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    run: async (session, args) =>
      ok(
        await session.ctx.runQuery(internal.mcpTools.getAsset, {
          token: session.token,
          id: text(args.id) ?? "",
        }),
      ),
  },
  {
    name: "upload_asset_from_url",
    description:
      "Downloads a file from a public http(s) URL into the asset library (up to 100 MB) and returns the asset; a file that's already there returns the existing asset with duplicate: true.",
    permission: "content:create",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string" },
        folder: { type: "string", description: "An existing folder path to put it in." },
      },
      required: ["url"],
    },
    run: async (session, args) =>
      ok(
        await session.ctx.runAction(internal.mcpTools.uploadFromUrl, {
          token: session.token,
          url: text(args.url) ?? "",
          ...(text(args.folder) ? { folder: text(args.folder) } : {}),
        }),
      ),
  },
  {
    name: "update_asset",
    description:
      'Changes an asset\'s metadata: file name, alt text and title (in `locale`, the default locale if left out), tags (replacing them) or folder (a path; "" for the root). An empty alt or title removes it.',
    permission: "content:update",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        fileName: { type: "string" },
        locale: localeArg,
        alt: { type: "string" },
        title: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        folder: { type: "string" },
      },
      required: ["id"],
    },
    run: async (session, args) =>
      ok(
        await session.ctx.runMutation(internal.mcpTools.updateAssetAs, {
          token: session.token,
          id: text(args.id) ?? "",
          ...Object.fromEntries(
            (["fileName", "locale", "alt", "title", "folder"] as const).flatMap((key) =>
              typeof args[key] === "string" ? [[key, args[key]]] : [],
            ),
          ),
          ...(Array.isArray(args.tags)
            ? { tags: args.tags.filter((tag): tag is string => typeof tag === "string") }
            : {}),
        }),
      ),
  },
];

const result = (id: Message["id"], value: unknown) => ({ jsonrpc: "2.0", id, result: value });
const failure = (id: Message["id"], code: number, message: string) => ({
  jsonrpc: "2.0",
  id,
  error: { code, message },
});

interface Reply {
  jsonrpc: string;
  id: Message["id"];
  result?: unknown;
  error?: { code: number; message: string };
  /** Not sent: the OAuth access level a tool call lacked (see `handleMcp`). */
  insufficientScope?: string;
}

async function handle(
  open: () => Promise<Session | { status: number; body: string }>,
  message: Message,
): Promise<Reply> {
  const { id, method } = message;
  const params: Json =
    typeof message.params === "object" && message.params !== null
      ? Object.fromEntries(Object.entries(message.params))
      : {};
  if (message.jsonrpc !== "2.0" || typeof method !== "string") {
    return failure(id ?? null, -32600, "Invalid request");
  }
  switch (method) {
    case "initialize": {
      const asked = text(params.protocolVersion);
      return result(id, {
        protocolVersion:
          asked && SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          "Zelto CMS content for one environment. Call get_schema first; entries are named by model apiId. Writes go to drafts; publishing and schema changes follow the token's permissions, and schema changes are proposals a person applies.",
      });
    }
    case "ping":
      return result(id, {});
    case "tools/list": {
      const session = await open();
      if ("status" in session) return failure(id, -32001, JSON.parse(session.body).error.message);
      // A token that can't publish to any stage has no use for the tools that publish.
      const usable = TOOLS.filter(
        ({ permission }) =>
          session.permissions.includes(permission) &&
          (permission !== "content:publish" || session.publishStages.length > 0),
      );
      return result(id, {
        tools: usable.map(({ name, description, permission, inputSchema }) => {
          const { properties } = inputSchema;
          // Stage arguments list the stages this token may use, custom ones included.
          const stageChoices: Record<string, readonly string[]> = {
            stage: permission === "content:publish" ? session.publishStages : session.stages,
            to: session.publishStages,
            from: session.publishStages,
          };
          return {
            name,
            description,
            inputSchema: {
              ...inputSchema,
              properties: Object.fromEntries(
                Object.entries(properties).map(([key, schema]) => {
                  const choices = stageChoices[key];
                  return [key, choices ? { ...schema, enum: choices } : schema];
                }),
              ),
            },
          };
        }),
      });
    }
    case "tools/call": {
      const session = await open();
      if ("status" in session) return failure(id, -32001, JSON.parse(session.body).error.message);
      const tool = TOOLS.find((candidate) => candidate.name === params.name);
      if (!tool) return failure(id, -32602, `Unknown tool "${String(params.name)}"`);
      if (!session.permissions.includes(tool.permission)) {
        // OAuth clients step up their access level on this (lib/oauth.ts, handleMcp's caller).
        const scope = scopeFor(tool.permission);
        return {
          ...failure(id, -32003, `${tool.name} needs ${tool.permission}, which this token lacks`),
          insufficientScope: scope,
        };
      }
      const args: Json =
        typeof params.arguments === "object" && params.arguments !== null
          ? Object.fromEntries(Object.entries(params.arguments))
          : {};
      try {
        const response = await tool.run(session, args);
        return result(id, {
          content: [{ type: "text", text: response.body || "Done." }],
          isError: response.status >= 400,
        });
      } catch (cause) {
        // Checks the tools' functions make (fail(): FORBIDDEN, VALIDATION_FAILED, …) go back to
        // the agent like the REST API's errors, so it can correct itself.
        const message =
          cause instanceof ToolError
            ? cause.message
            : cause instanceof ConvexError
              ? JSON.stringify({ error: cause.data })
              : null;
        if (message === null) throw cause;
        return result(id, { content: [{ type: "text", text: message }], isError: true });
      }
    }
    default:
      return failure(id, -32601, `Method not found: ${method}`);
  }
}

/**
 * Answers one HTTP request to `/mcp`: a message or a batch, given a valid token. `insufficientScope`
 * is the access level a single tool call lacked, for the HTTP layer's 403 challenge.
 */
export async function handleMcp(
  ctx: ActionCtx,
  token: string,
  body: unknown,
): Promise<{ reply: unknown; insufficientScope?: string }> {
  let session: Promise<Session | { status: number; body: string }> | undefined;
  // The token and schema load once per request, and only when a message needs them.
  const open = () => {
    session ??= ctx
      .runQuery(internal.management.context, { token })
      .then((context) => ("status" in context ? context : { ctx, token, ...context }));
    return session;
  };
  const messages: unknown[] = Array.isArray(body) ? body : [body];
  const replies = [];
  for (const raw of messages) {
    if (typeof raw !== "object" || raw === null) {
      replies.push(failure(null, -32600, "Invalid request"));
      continue;
    }
    const message: Message = raw;
    // Notifications (no id) get no reply.
    const { insufficientScope, ...reply } = await handle(open, message);
    if (message.id !== undefined) replies.push(reply);
    if (insufficientScope && !Array.isArray(body)) return { reply, insufficientScope };
  }
  if (replies.length === 0) return { reply: null };
  return { reply: Array.isArray(body) ? replies : replies[0] };
}
