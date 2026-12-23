import { pickPath, type RemoteRequest, renderJsonTemplate, renderTemplate } from "@zelto/core";
import { type Infer, v } from "convex/values";
import { RemoteFetchError } from "./remoteFetch";
import type { RemoteSourceKind } from "./remoteSchema";

/**
 * One HTTP request to a remote source with its templates filled in (docs/REMOTE-CONTENT.md).
 * Queries render calls (they can read the entry), actions make them (they can fetch), so a call
 * is plain data: the Content API's query returns the calls it needs, its HTTP action fetches
 * them and runs the query again with the results.
 */
export const remoteCallV = v.object({
  /** The source's stable id (`rsc_…`). */
  sourceId: v.string(),
  method: v.union(v.literal("GET"), v.literal("POST")),
  /** Appended to the source's URL (REST); empty for GraphQL. */
  path: v.string(),
  /** JSON text of the body. */
  body: v.optional(v.string()),
  resultPath: v.optional(v.string()),
});
export type RemoteCall = Infer<typeof remoteCallV>;

/** What a Content API query reports about the remote data it still needs; null: none. */
export const remoteNeedsV = v.union(
  v.object({ environmentId: v.id("environments"), calls: v.array(remoteCallV) }),
  v.null(),
);
export type RemoteNeeds = NonNullable<Infer<typeof remoteNeedsV>>;

/** Arguments of a Content API query that the HTTP action reruns with remote results. */
export const remoteArgs = {
  /** JSON text of `{ [callKey]: RemoteOutcome }` from the earlier runs. */
  remoteResults: v.optional(v.string()),
};

/** What a call gave: the value at its result path, or why it failed. */
export type RemoteOutcome =
  | { ok: true; data: unknown; cache?: "hit" | "stale" }
  | { ok: false; code: string; message: string };

/** Identifies a call: same key, same request (results are shared and cached by it). */
export const callKey = (call: RemoteCall) =>
  JSON.stringify([call.sourceId, call.method, call.path, call.body ?? null, call.resultPath ?? ""]);

function renderJson(template: string, vars: Record<string, unknown>): unknown {
  try {
    return renderJsonTemplate(template, vars);
  } catch {
    throw new RemoteFetchError(
      "REMOTE_TEMPLATE_INVALID",
      "A JSON template isn't JSON once its placeholders are filled in",
    );
  }
}

/**
 * A REST path with its values URL-encoded. Encoding leaves `.` and `..` as they are, and URLs
 * resolve those segments, so a value could reach another path of the source: they're refused,
 * encoded or not (some servers decode a path before they resolve it).
 */
function renderPath(template: string, vars: Record<string, unknown>): string {
  const path = renderTemplate(template, vars, encodeURIComponent);
  const segments = path
    .replace(/[?#].*$/s, "")
    .replace(/%2e/gi, ".")
    .split(/[\\/]|%2f|%5c/i);
  if (segments.some((segment) => segment === "." || segment === "..")) {
    throw new RemoteFetchError(
      "REMOTE_URL_REFUSED",
      'Refused: the request\'s path would have a "." or ".." segment',
    );
  }
  return path;
}

/**
 * The call a request template makes for `vars`. GraphQL sources POST `{ query, variables }` to
 * their endpoint; REST sources send `method` to their URL plus the rendered path with the
 * rendered JSON body. Throws RemoteFetchError when a JSON template doesn't parse or a value
 * would change the path's structure.
 */
export function renderCall(
  source: { sourceId: string; kind: RemoteSourceKind },
  request: RemoteRequest,
  vars: Record<string, unknown>,
): RemoteCall {
  const resultPath = request.resultPath ? { resultPath: request.resultPath } : {};
  if (source.kind === "graphql") {
    const variables = request.variables ? renderJson(request.variables, vars) : undefined;
    return {
      sourceId: source.sourceId,
      method: "POST",
      path: "",
      body: JSON.stringify({ query: request.query ?? "", variables: variables ?? {} }),
      ...resultPath,
    };
  }
  const method = request.method ?? "GET";
  const body = method === "POST" && request.body ? renderJson(request.body, vars) : undefined;
  return {
    sourceId: source.sourceId,
    method,
    path: renderPath(request.path ?? "", vars),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...resultPath,
  };
}

/** The URL of a call: the source URL, then the path (joined by one `/` unless it's a query). */
export function callUrl(baseUrl: string, path: string): string {
  if (path === "") return baseUrl;
  if (path.startsWith("?")) return `${baseUrl}${path}`;
  return `${baseUrl.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

/**
 * The value a call's response holds: GraphQL answers are read from `data` and fail on `errors`
 * without data; then the result path picks the value.
 */
export function interpretResponse(
  kind: RemoteSourceKind,
  json: unknown,
  resultPath: string | undefined,
): RemoteOutcome {
  if (kind === "graphql") {
    const data =
      typeof json === "object" && json !== null && "data" in json ? json.data : undefined;
    const errors =
      typeof json === "object" && json !== null && "errors" in json && Array.isArray(json.errors)
        ? json.errors
        : [];
    if ((data === undefined || data === null) && errors.length > 0) {
      const first: unknown = errors[0];
      const message =
        typeof first === "object" && first !== null && "message" in first
          ? String(first.message)
          : "The source answered with errors";
      return { ok: false, code: "REMOTE_ERROR", message: `The source answered: ${message}` };
    }
    return { ok: true, data: pickPath(data, resultPath) };
  }
  return { ok: true, data: pickPath(json, resultPath) };
}
