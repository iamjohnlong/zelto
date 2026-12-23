import {
  type ApiData,
  type ExternalReferenceValue,
  type FieldDef,
  isExternalReferenceValue,
  type SchemaSnapshot,
} from "@zelto/core";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import type { QueryScope } from "./contentQuery";
import { fail } from "./errors";
import {
  callKey,
  type RemoteCall,
  type RemoteNeeds,
  type RemoteOutcome,
  renderCall,
} from "./remoteCalls";
import { RemoteFetchError } from "./remoteFetch";
import { objectTypeNames, parseSdl } from "./remoteSdl";

/**
 * Remote data inside a Content API query (docs/REMOTE-CONTENT.md, "How remote fields resolve").
 * Queries can't fetch, so a remote field renders the call it needs and asks the request's
 * RemoteContext for it: with the call's result (from an earlier run) the field gets the data;
 * without one the call is recorded as pending and the field is null for now. The HTTP action
 * then makes the pending calls and runs the query again with the results.
 */

/** A source as queries see it: its schema and requests, never its secrets. */
export type RemoteSourceInfo = Pick<
  Doc<"remoteSources">,
  | "_id"
  | "sourceId"
  | "name"
  | "kind"
  | "typePrefix"
  | "sdl"
  | "rootFields"
  | "externalTypes"
  | "updatedAt"
>;

/** Why remote data is missing; GraphQL reports it at the field's path, REST in `remoteErrors`. */
export class RemoteDataError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export async function loadRemoteSources(
  ctx: QueryCtx,
  environmentId: Id<"environments">,
): Promise<RemoteSourceInfo[]> {
  const rows = await ctx.db
    .query("remoteSources")
    .withIndex("by_env", (q) => q.eq("environmentId", environmentId))
    .collect();
  return rows.map((row) => ({
    _id: row._id,
    sourceId: row.sourceId,
    name: row.name,
    kind: row.kind,
    typePrefix: row.typePrefix,
    sdl: row.sdl,
    rootFields: row.rootFields,
    externalTypes: row.externalTypes,
    updatedAt: row.updatedAt,
  }));
}

/** Where remote data stands for one request. */
export class RemoteContext {
  readonly sources: Map<string, RemoteSourceInfo>;
  readonly pending = new Map<string, RemoteCall>();
  /** Failures, for REST's `remoteErrors` (GraphQL reports them in `errors`). */
  readonly errors: { path: string; code: string; message: string }[] = [];

  constructor(
    readonly environmentId: Id<"environments">,
    sources: readonly RemoteSourceInfo[],
    /** Results of earlier calls by `callKey`; absent on a request's first run. */
    private readonly results: Record<string, RemoteOutcome> | undefined,
    /** Set where remote data can't be fetched (live queries, mutations): the reason. */
    private readonly unavailable?: string,
  ) {
    this.sources = new Map(sources.map((source) => [source.sourceId, source]));
  }

  /** The source a field or reference names; throws when it's gone. */
  source(sourceId: string | undefined): RemoteSourceInfo {
    const source = sourceId ? this.sources.get(sourceId) : undefined;
    if (!source) {
      throw new RemoteDataError(
        "REMOTE_SOURCE_MISSING",
        `Remote source ${sourceId ?? "(none)"} doesn't exist in this environment`,
      );
    }
    return source;
  }

  /**
   * The data a call returns; null while it's pending. Throws RemoteDataError when the call
   * failed, or can't be made in this request.
   */
  get(call: RemoteCall): unknown {
    if (this.unavailable) throw new RemoteDataError("REMOTE_UNAVAILABLE", this.unavailable);
    const key = callKey(call);
    const outcome = this.results?.[key];
    if (outcome) {
      if (outcome.ok) return outcome.data;
      throw new RemoteDataError(outcome.code, outcome.message);
    }
    this.pending.set(key, call);
    if (this.results) {
      throw new RemoteDataError(
        "REMOTE_NOT_LOADED",
        "The remote data wasn't loaded (the content changed while it was fetched); try again",
      );
    }
    return null;
  }

  /** The calls still to make, for the HTTP action (lib/remoteResolve.ts `withRemoteData`). */
  needs(): RemoteNeeds | null {
    return this.pending.size > 0
      ? { environmentId: this.environmentId, calls: [...this.pending.values()] }
      : null;
  }
}

/** A request's RemoteContext, from the results text its HTTP action passed in. */
export async function remoteContextFor(
  ctx: QueryCtx,
  environmentId: Id<"environments">,
  remoteResults: string | undefined,
  unavailable?: string,
): Promise<RemoteContext> {
  let results: Record<string, RemoteOutcome> | undefined;
  if (remoteResults) {
    const parsed: unknown = JSON.parse(remoteResults);
    if (typeof parsed === "object" && parsed !== null) {
      results = parsed as Record<string, RemoteOutcome>;
    }
  }
  return new RemoteContext(
    environmentId,
    await loadRemoteSources(ctx, environmentId),
    results,
    unavailable,
  );
}

/** Why live queries (Convex subscriptions) don't fetch remote data. */
export const LIVE_UNAVAILABLE =
  "Remote data isn't fetched in live queries or mutations: query the HTTP endpoint (/graphql or /rest/v1) for it";

/** Renders a call of `source`; what's wrong with its request is an error of that field. */
export const renderOrFail = (source: RemoteSourceInfo, render: () => RemoteCall) => {
  try {
    return render();
  } catch (error) {
    if (error instanceof RemoteFetchError) {
      throw new RemoteDataError(error.code, `${source.name}: ${error.message}`);
    }
    throw error;
  }
};

/** The call a remote field makes for an entry (or component) and locale. */
export function remoteFieldCall(
  remote: RemoteContext,
  field: FieldDef,
  data: ApiData,
  entryId: string | undefined,
  locale: string,
): RemoteCall {
  const source = remote.source(field.config?.remoteSourceId);
  const request = field.config?.remoteRequest;
  if (!request) throw new RemoteDataError("REMOTE_TEMPLATE_INVALID", "The field has no request");
  const doc = entryId === undefined ? data : { ...data, id: entryId };
  return renderOrFail(source, () => renderCall(source, request, { doc, locale }));
}

/** The call that reads one external record by id (its type's lookup request). */
export function lookupCall(
  remote: RemoteContext,
  reference: ExternalReferenceValue,
  locale: string,
): RemoteCall {
  const source = remote.source(reference.source);
  const externalType = source.externalTypes.find((type) => type.type === reference.type);
  if (!externalType) {
    throw new RemoteDataError(
      "REMOTE_TYPE_MISSING",
      `${source.name} has no lookup for ${reference.type} records`,
    );
  }
  return renderOrFail(source, () =>
    renderCall(source, externalType.lookup, { id: reference.id, locale }),
  );
}

/**
 * A remote or external reference field in a REST read (lib/restApi.ts): a remote field's data;
 * an external reference's stored value, with `record` fetched by id when `populate` is 1 or
 * more. Failures give null and a line in the response's `remoteErrors`.
 */
export function remoteJson(
  scope: QueryScope,
  field: FieldDef,
  data: ApiData,
  depth: number,
  entryId: string | undefined,
): unknown {
  const remote = scope.remote;
  const locale = scope.chain[0] ?? scope.environment.defaultLocale;
  const attempt = (resolve: () => unknown) => {
    try {
      return resolve();
    } catch (error) {
      if (!(error instanceof RemoteDataError)) throw error;
      remote?.errors.push({
        path: entryId ? `${entryId}.${field.apiId}` : field.apiId,
        code: error.code,
        message: error.message,
      });
      return null;
    }
  };
  if (field.type === "externalReference") {
    const value = data[field.apiId] ?? null;
    if (depth <= 0 || !remote) return value;
    const withRecord = (item: unknown) =>
      isExternalReferenceValue(item)
        ? { ...item, record: attempt(() => remote.get(lookupCall(remote, item, locale))) }
        : item;
    return field.list && Array.isArray(value) ? value.map(withRecord) : withRecord(value);
  }
  if (!remote) return null;
  return attempt(() => remote.get(remoteFieldCall(remote, field, data, entryId, locale)));
}

/**
 * Fails INVALID_SCHEMA when a remote or external reference field names a source this
 * environment doesn't have, a type its SDL doesn't declare, or (external references) a type the
 * source can't search and look up. Run when a changeset is proposed.
 */
export async function assertRemoteFields(
  ctx: QueryCtx,
  environmentId: Id<"environments">,
  snapshot: SchemaSnapshot,
): Promise<void> {
  const fields = snapshot.models.flatMap((model) =>
    model.fields
      .filter((field) => field.type === "remote" || field.type === "externalReference")
      .map((field) => ({ model, field })),
  );
  if (fields.length === 0) return;
  const sources = new Map(
    (await loadRemoteSources(ctx, environmentId)).map((source) => [source.sourceId, source]),
  );
  const issues: { opIndex: number; path: string; message: string }[] = [];
  for (const { model, field } of fields) {
    const path = `models.${model.apiId}.fields.${field.apiId}`;
    const { remoteSourceId, remoteType } = field.config ?? {};
    const source = remoteSourceId ? sources.get(remoteSourceId) : undefined;
    if (!source) {
      issues.push({ opIndex: -1, path, message: `Remote source ${remoteSourceId} doesn't exist` });
      continue;
    }
    const parsed = parseSdl(source.sdl);
    const types = "types" in parsed ? objectTypeNames(parsed.types) : [];
    if (!remoteType || !types.includes(remoteType)) {
      issues.push({ opIndex: -1, path, message: `${source.name} has no type "${remoteType}"` });
    } else if (
      field.type === "externalReference" &&
      !source.externalTypes.some((external) => external.type === remoteType)
    ) {
      issues.push({
        opIndex: -1,
        path,
        message: `${source.name} can't search ${remoteType} records: add it under the source's external types`,
      });
    }
  }
  if (issues.length > 0) fail("INVALID_SCHEMA", "The schema change is invalid", issues);
}
