import {
  type EngineConnection,
  engineRequest,
  hitOf,
  numberAt,
  type SearchEngine,
  SearchEngineError,
  type SearchQuery,
} from "./types";

/**
 * Algolia (https://www.algolia.com/doc/rest-api/search/): writes go to `<app>.algolia.net` in
 * batches of up to 1,000 operations, searches to `<app>-dsn.algolia.net`. A URL override sends
 * both to one host (a proxy, or a mock in tests).
 */

const BATCH = 1000;

const quote = (value: string) => `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** Attributes filtered on but never counted as facets. */
const FILTER_ONLY: Record<string, true> = { entryId: true, stage: true, locale: true };

/** An Algolia `filters` expression for exact-value filters. */
export function algoliaFilter(filters: SearchQuery["filters"]): string | undefined {
  const parts = Object.entries(filters).map(([attribute, value]) => {
    const values = Array.isArray(value) ? value : [value];
    const alternatives = values.map((item) => `${attribute}:${quote(item)}`);
    return alternatives.length > 1 ? `(${alternatives.join(" OR ")})` : (alternatives[0] ?? "");
  });
  return parts.length > 0 ? parts.join(" AND ") : undefined;
}

/** The address an application's writes go to. */
export const algoliaUrl = (appId: string) => `https://${appId.toLowerCase()}.algolia.net`;

export function algolia(connection: EngineConnection): SearchEngine {
  const appId = connection.appId;
  if (!appId) throw new SearchEngineError("Algolia needs an application id");
  const override = connection.url?.replace(/\/+$/, "");
  const writeHost = override ?? algoliaUrl(appId);
  const readHost = override ?? `https://${appId.toLowerCase()}-dsn.algolia.net`;
  const headers = {
    "X-Algolia-Application-Id": appId,
    "X-Algolia-API-Key": connection.apiKey,
    "Content-Type": "application/json",
  };
  const call = (host: string, method: string, path: string, body?: unknown, accept?: number[]) =>
    engineRequest(
      connection.outbound,
      `${host}${path}`,
      { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
      accept,
    );

  return {
    index(name) {
      const path = `/1/indexes/${encodeURIComponent(name)}`;
      const batch = async (requests: { action: string; body: Record<string, unknown> }[]) => {
        for (let start = 0; start < requests.length; start += BATCH) {
          await call(writeHost, "POST", `${path}/batch`, {
            requests: requests.slice(start, start + BATCH),
          });
        }
      };
      return {
        async configure(settings) {
          await call(writeHost, "PUT", `${path}/settings`, {
            searchableAttributes: settings.searchable,
            attributesForFaceting: settings.facets.map((attribute) =>
              FILTER_ONLY[attribute] ? `filterOnly(${attribute})` : attribute,
            ),
            ...(settings.language
              ? { indexLanguages: [settings.language], queryLanguages: [settings.language] }
              : {}),
          });
        },
        async upsert(documents) {
          await batch(
            documents.map((document) => ({
              action: "updateObject",
              body: { ...document, objectID: document.id },
            })),
          );
        },
        async delete(ids) {
          await batch(ids.map((id) => ({ action: "deleteObject", body: { objectID: id } })));
        },
        async clear() {
          await call(writeHost, "POST", `${path}/clear`, undefined, [404]);
        },
        async search(query) {
          const filters = algoliaFilter(query.filters);
          const response = await call(readHost, "POST", `${path}/query`, {
            query: query.q,
            offset: query.offset,
            length: query.limit,
            ...(filters ? { filters } : {}),
            ...(query.facets.length > 0 ? { facets: query.facets } : {}),
          });
          const body = Object(response.body);
          const hits: unknown = Reflect.get(body, "hits");
          const facets: unknown = Reflect.get(body, "facets");
          return {
            hits: Array.isArray(hits) ? hits.map((hit) => hitOf(Object(hit))) : [],
            total: numberAt(body, "nbHits") ?? 0,
            facets: typeof facets === "object" && facets !== null ? Object(facets) : {},
          };
        },
      };
    },
  };
}
