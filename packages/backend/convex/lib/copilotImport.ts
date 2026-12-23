import { describeOp, type SchemaSnapshot } from "@zelto/core";
import {
  inferSchemaFromJson,
  inferSchemaFromJsonLd,
  inspectHtml,
  mergeSchemas,
  type PageSummary,
} from "@zelto/importers";
import type { ModelMessage } from "ai";
import { type FetchedResponse, type Outbound, RemoteFetchError, safeFetch } from "./remoteFetch";

/**
 * What the Copilot's import tools work with: a URL's content, the export a person pasted, and a
 * proposal of the models either one maps to, as ops against the live schema.
 */

/** Pages and exports larger than this aren't read. */
const MAX_BYTES = 5 * 1024 * 1024;

/**
 * A URL's content as text, through the SSRF guard (lib/remoteFetch.ts): refuses what isn't
 * http(s), private addresses, and what's too large.
 */
export async function fetchText(
  ctx: Outbound,
  raw: string,
): Promise<{ contentType: string; text: string }> {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new Error("That isn't a full URL, like https://example.com/feed.json");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Only http and https URLs can be read");
  }
  let response: FetchedResponse;
  try {
    response = await safeFetch(
      ctx,
      url.toString(),
      { method: "GET", headers: { Accept: "application/json, text/html;q=0.9, */*;q=0.5" } },
      { timeoutMs: 20_000, maxBytes: MAX_BYTES },
    );
  } catch (error) {
    if (error instanceof RemoteFetchError && error.code === "REMOTE_TOO_LARGE") {
      throw new Error("The content is larger than 5 MB");
    }
    throw error;
  }
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`The server answered ${response.status}`);
  }
  return { contentType: (response.contentType ?? "").toLowerCase(), text: response.text };
}

/** A proposal: ops against the live schema, and the changes in words. */
export function proposal(live: SchemaSnapshot, incoming: SchemaSnapshot) {
  const { ops, desired, conflicts } = mergeSchemas(live, incoming);
  return { ops, changes: ops.map((op) => describeOp(op, live, desired)), conflicts };
}

/**
 * Infers models from what a URL serves: JSON as a sample of the content, an HTML page from its
 * structured data (JSON-LD). A page without any comes back described, for the Copilot to
 * propose models from.
 */
export async function inferFromUrl(
  ctx: Outbound,
  url: string,
  live: SchemaSnapshot,
  name?: string,
): Promise<
  | {
      kind: "json" | "structuredData";
      ops: unknown[];
      changes: string[];
      conflicts: string[];
      page?: PageSummary;
    }
  | { kind: "page"; page: PageSummary; note: string }
> {
  const { contentType, text } = await fetchText(ctx, url);
  const trimmed = text.trimStart();
  if (contentType.includes("json") || trimmed.startsWith("{") || trimmed.startsWith("[")) {
    let sample: unknown;
    try {
      sample = JSON.parse(text);
    } catch {
      throw new Error("The URL serves JSON that doesn't parse");
    }
    return { kind: "json", ...proposal(live, inferSchemaFromJson(sample, name).schema) };
  }
  const page = inspectHtml(text);
  if (page.jsonLd.length > 0) {
    try {
      return {
        kind: "structuredData",
        ...proposal(live, inferSchemaFromJsonLd(page.jsonLd).schema),
        page: { ...page, text: page.text.slice(0, 500) },
      };
    } catch {
      // Structured data without typed objects: describe the page instead.
    }
  }
  return {
    kind: "page",
    page,
    note: "The page has no structured data. Propose models from its headings and text.",
  };
}

/** The text of a message the person wrote; null for the model's messages and tool results. */
function userText(message: ModelMessage): string | null {
  if (message.role !== "user") return null;
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

/** The text of the last thing the person wrote, where a pasted export is. */
export function lastUserText(messages: readonly ModelMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    const text = message ? userText(message) : null;
    if (text !== null) return text;
  }
  return "";
}

/** The addresses written in `text`, each also without the punctuation that may follow it. */
function urlsIn(text: string): Set<string> {
  const urls = new Set<string>();
  for (const [match] of text.matchAll(/https?:\/\/[^\s<>"'`]+/gi)) {
    let candidate = match;
    for (;;) {
      if (URL.canParse(candidate)) urls.add(new URL(candidate).href);
      if (!/[.,;:!?)\]}*_]$/.test(candidate)) break;
      candidate = candidate.slice(0, -1);
    }
  }
  return urls;
}

/**
 * The URL a Copilot tool may read: one the person wrote themselves in this chat. An address the
 * model composed, or read in an entry, a page or a tool's result, is refused: a request carries
 * its address to whoever runs the server, so the person decides which are made.
 */
export function urlFromPerson(messages: readonly ModelMessage[], raw: string): string {
  const url = String(raw).trim();
  const href = URL.canParse(url) ? new URL(url).href : null;
  const given =
    href !== null &&
    messages.some((message) => {
      const text = userText(message);
      return text !== null && urlsIn(text).has(href);
    });
  if (!given) {
    throw new Error(
      "Only an address the person wrote in this chat can be read. Ask them to paste the full URL, starting with https://.",
    );
  }
  return href;
}

/**
 * The export in a message: from its first line that starts JSON or XML (a pasted export often
 * comes after a sentence about it), or the whole text.
 */
export function exportIn(text: string): string {
  const start = text.search(/^\s*(\{|\[|<\?xml|<rss)/m);
  return start >= 0 ? text.slice(start).trim() : text.trim();
}

/**
 * The sample in a message (AI-01 `inferSchemaFromSample`): JSON from its first line that starts
 * an object or array, else the longest run of lines that split into the same number (2+) of
 * comma, semicolon or tab separated cells, which is a pasted CSV table.
 */
export function sampleIn(text: string): string {
  const json = text.search(/^\s*(\{|\[)/m);
  if (json >= 0) return text.slice(json).trim();
  const lines = text.split(/\r?\n/);
  const cells = (line: string) =>
    Math.max(...[",", ";", "\t"].map((separator) => line.split(separator).length));
  let best: string[] = [];
  let run: string[] = [];
  for (const line of lines) {
    if (
      line.trim() &&
      cells(line) >= 2 &&
      (run.length === 0 || cells(line) === cells(run[0] ?? ""))
    ) {
      run.push(line);
    } else {
      run = line.trim() && cells(line) >= 2 ? [line] : [];
    }
    if (run.length > best.length) best = [...run];
  }
  return best.length >= 2 ? best.join("\n") : "";
}
