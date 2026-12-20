import { isSafeLinkHref, type RichTextNode } from "@zelto/core";
import { marked } from "marked";
import { arrayOf, isRecord, stringOf } from "./guards";
import { type MarkupNode, parseMarkup, textOf } from "./markup";
import type { Warnings } from "./values";

/**
 * Converters from other CMSs' rich text (HTML, Portable Text, Contentful rich text, Slate,
 * Strapi blocks, Lexical) to Zelto's ProseMirror documents. Converters map node for node and
 * leave structure to `toDocument`, which makes any mix of blocks and inline nodes a valid
 * document: stray text goes into paragraphs, list items into lists, cells get a paragraph.
 * Entry embeds keep the source's entry id; importing remaps it. Images have no place in rich text
 * and are dropped with a warning.
 */

type Mark = NonNullable<RichTextNode["marks"]>[number];

const INLINE: Record<string, true> = { text: true, hardBreak: true };

/** Text nodes for `text` with `marks`; line breaks become hard breaks. */
export function textNodes(text: string, marks: readonly Mark[] = []): RichTextNode[] {
  const nodes: RichTextNode[] = [];
  text.split("\n").forEach((line, index) => {
    if (index > 0) nodes.push({ type: "hardBreak" });
    if (line)
      nodes.push({ type: "text", text: line, ...(marks.length ? { marks: [...marks] } : {}) });
  });
  return nodes;
}

/** A link mark for `href`, when it's a link rich text may hold (http(s), mailto, paths). */
export function linkMark(href: unknown): Mark | undefined {
  return typeof href === "string" && isSafeLinkHref(href.trim())
    ? { type: "link", attrs: { href: href.trim() } }
    : undefined;
}

const embed = (entryId: string): RichTextNode => ({ type: "embed", attrs: { entryId } });

/**
 * Inline content with adjacent same-mark texts merged, and without leading or trailing
 * whitespace and breaks.
 */
function trimInline(nodes: readonly RichTextNode[]): RichTextNode[] {
  const result: RichTextNode[] = [];
  for (const node of nodes) {
    if (node.type === "text" && !node.text) continue;
    if (node.type === "hardBreak" && result.length === 0) continue;
    const previous = result.at(-1);
    if (
      node.type === "text" &&
      previous?.type === "text" &&
      JSON.stringify(previous.marks ?? []) === JSON.stringify(node.marks ?? [])
    ) {
      result[result.length - 1] = { ...previous, text: `${previous.text}${node.text}` };
    } else result.push({ ...node });
  }
  while (result.at(-1)?.type === "hardBreak") result.pop();
  const first = result[0];
  if (first?.type === "text") {
    first.text = first.text?.trimStart();
    if (!first.text) return trimInline(result.slice(1));
  }
  const last = result.at(-1);
  if (last?.type === "text") {
    last.text = last.text?.trimEnd();
    if (!last.text) return trimInline(result.slice(0, -1));
  }
  return result;
}

/** The inline content of nodes, with blocks flattened and separated by hard breaks. */
function inlineOf(nodes: readonly RichTextNode[]): RichTextNode[] {
  const result: RichTextNode[] = [];
  for (const node of nodes) {
    if (INLINE[node.type]) result.push(node);
    else if (node.type !== "embed") {
      if (result.length > 0) result.push({ type: "hardBreak" });
      result.push(...inlineOf(node.content ?? []));
    }
  }
  return result;
}

const hasBlocks = (nodes: readonly RichTextNode[] | undefined) =>
  (nodes ?? []).some((node) => !INLINE[node.type]);

/** Nodes as blocks: runs of inline nodes become paragraphs. */
function blocks(nodes: readonly RichTextNode[]): RichTextNode[] {
  const result: RichTextNode[] = [];
  let inline: RichTextNode[] = [];
  const flush = () => {
    const content = trimInline(inline);
    inline = [];
    if (content.length > 0) result.push({ type: "paragraph", content });
  };
  for (const node of nodes) {
    if (INLINE[node.type]) {
      inline.push(node);
      continue;
    }
    flush();
    result.push(...block(node));
  }
  flush();
  return result;
}

/** At least one block: an empty paragraph when there's nothing. */
const someBlocks = (nodes: readonly RichTextNode[]) => {
  const result = blocks(nodes);
  return result.length > 0 ? result : [{ type: "paragraph" }];
};

const positiveInt = (value: unknown) =>
  Number.isInteger(Number(value)) && Number(value) >= 1 ? Number(value) : undefined;

function listItems(children: readonly RichTextNode[]): RichTextNode[] {
  const items: RichTextNode[] = [];
  for (const child of children) {
    // Whitespace between items, like the line breaks between HTML's <li> tags, is no item.
    if (child.type === "text" && !child.text?.trim()) continue;
    if (child.type === "bulletList" || child.type === "orderedList") {
      // A list straight inside a list belongs to the item before it.
      const previous = items.at(-1);
      if (previous) previous.content = [...(previous.content ?? []), ...block(child)];
      else items.push({ type: "listItem", content: [{ type: "paragraph" }, ...block(child)] });
      continue;
    }
    const content = blocks(child.type === "listItem" ? (child.content ?? []) : [child]);
    if (content[0]?.type !== "paragraph") content.unshift({ type: "paragraph" });
    items.push({ type: "listItem", content });
  }
  return items;
}

function block(node: RichTextNode): RichTextNode[] {
  const children = node.content ?? [];
  switch (node.type) {
    case "paragraph": {
      if (hasBlocks(children)) return blocks(children);
      const content = trimInline(children);
      return content.length > 0 ? [{ type: "paragraph", content }] : [];
    }
    case "heading": {
      const content = trimInline(inlineOf(children));
      const level = Math.min(6, Math.max(1, Math.round(Number(node.attrs?.level) || 1)));
      return content.length > 0 ? [{ type: "heading", attrs: { level }, content }] : [];
    }
    case "codeBlock": {
      const text = plainText(children);
      if (!text) return [];
      const language = node.attrs?.language;
      return [
        {
          type: "codeBlock",
          ...(typeof language === "string" && language ? { attrs: { language } } : {}),
          content: [{ type: "text", text }],
        },
      ];
    }
    case "blockquote": {
      const content = blocks(children);
      return content.length > 0 ? [{ type: "blockquote", content }] : [];
    }
    case "bulletList":
    case "orderedList": {
      const content = listItems(children);
      if (content.length === 0) return [];
      const start = Number(node.attrs?.start);
      return [
        {
          type: node.type,
          ...(node.type === "orderedList" && Number.isInteger(start) && start >= 0 && start !== 1
            ? { attrs: { start } }
            : {}),
          content,
        },
      ];
    }
    case "listItem":
      return block({ type: "bulletList", content: [node] });
    case "horizontalRule":
      return [{ type: "horizontalRule" }];
    case "embed":
      return typeof node.attrs?.entryId === "string" && node.attrs.entryId
        ? [embed(node.attrs.entryId)]
        : [];
    case "table": {
      const rows = children.flatMap((row): RichTextNode[] => {
        if (row.type !== "tableRow") return [];
        const cells = (row.content ?? [])
          .filter((cell) => cell.type === "tableCell" || cell.type === "tableHeader")
          .map((cell): RichTextNode => {
            const colspan = positiveInt(cell.attrs?.colspan);
            const rowspan = positiveInt(cell.attrs?.rowspan);
            const attrs = {
              ...(colspan && colspan > 1 ? { colspan } : {}),
              ...(rowspan && rowspan > 1 ? { rowspan } : {}),
            };
            return {
              type: cell.type,
              ...(Object.keys(attrs).length > 0 ? { attrs } : {}),
              content: someBlocks(cell.content ?? []),
            };
          });
        return cells.length > 0 ? [{ type: "tableRow", content: cells }] : [];
      });
      return rows.length > 0 ? [{ type: "table", content: rows }] : [];
    }
    default:
      return blocks(children);
  }
}

function plainText(nodes: readonly RichTextNode[]): string {
  return nodes
    .map((node) =>
      node.type === "text"
        ? (node.text ?? "")
        : node.type === "hardBreak"
          ? "\n"
          : plainText(node.content ?? []),
    )
    .join("");
}

/** A valid document of the converted nodes, or undefined when nothing is left. */
export function toDocument(nodes: readonly RichTextNode[]): RichTextNode | undefined {
  const content = blocks(nodes);
  return content.length > 0 ? { type: "doc", content } : undefined;
}

// --- HTML (WordPress) ---------------------------------------------------------------------

const HTML_MARKS: Record<string, Mark> = {
  strong: { type: "bold" },
  b: { type: "bold" },
  em: { type: "italic" },
  i: { type: "italic" },
  u: { type: "underline" },
  s: { type: "strike" },
  del: { type: "strike" },
  strike: { type: "strike" },
  code: { type: "code" },
};
const HTML_SKIP: Record<string, true> = {
  script: true,
  style: true,
  iframe: true,
  object: true,
  noscript: true,
  template: true,
  head: true,
};

function fromHtml(node: MarkupNode, marks: readonly Mark[], warnings?: Warnings): RichTextNode[] {
  if (typeof node === "string") return textNodes(node.replace(/\s+/g, " "), marks);
  const children = (nextMarks: readonly Mark[] = marks) =>
    node.children.flatMap((child) => fromHtml(child, nextMarks, warnings));
  const name = node.name;
  const heading = /^h([1-6])$/.exec(name);
  if (heading)
    return [{ type: "heading", attrs: { level: Number(heading[1]) }, content: children() }];
  if (HTML_SKIP[name]) return [];
  const mark = HTML_MARKS[name];
  if (mark) return children([...marks, mark]);
  switch (name) {
    case "p":
    case "figcaption":
      return [{ type: "paragraph", content: children() }];
    case "br":
      return [{ type: "hardBreak" }];
    case "hr":
      return [{ type: "horizontalRule" }];
    case "a": {
      const link = linkMark(node.attrs.href);
      return children(link ? [...marks, link] : marks);
    }
    case "ul":
      return [{ type: "bulletList", content: children() }];
    case "ol":
      return [
        {
          type: "orderedList",
          ...(node.attrs.start ? { attrs: { start: Number(node.attrs.start) } } : {}),
          content: children(),
        },
      ];
    case "li":
      return [{ type: "listItem", content: children() }];
    case "blockquote":
      return [{ type: "blockquote", content: children() }];
    case "pre": {
      const code = node.children.find(
        (child): child is Exclude<MarkupNode, string> =>
          typeof child !== "string" && child.name === "code",
      );
      const language = /language-([\w-]+)/.exec(code?.attrs.class ?? node.attrs.class ?? "")?.[1];
      const text = textOf(node).replace(/\n$/, "");
      return text
        ? [
            {
              type: "codeBlock",
              ...(language ? { attrs: { language } } : {}),
              content: [{ type: "text", text }],
            },
          ]
        : [];
    }
    case "table":
      return [{ type: "table", content: children() }];
    case "thead":
    case "tbody":
    case "tfoot":
      return children();
    case "tr":
      return [{ type: "tableRow", content: children() }];
    case "td":
    case "th":
      return [
        {
          type: name === "th" ? "tableHeader" : "tableCell",
          attrs: { colspan: node.attrs.colspan, rowspan: node.attrs.rowspan },
          content: children(),
        },
      ];
    case "img":
    case "video":
    case "audio":
    case "picture":
      warnings?.add(
        `Dropped ${name === "img" || name === "picture" ? "an image" : `a ${name}`} in rich text`,
      );
      return [];
    case "div":
    case "section":
    case "article":
    case "figure":
    case "header":
    case "footer":
    case "main":
    case "aside":
    case "nav":
      // Each container's text is its own paragraph.
      return blocks(children());
    default:
      return children();
  }
}

/** HTML to a document; undefined when it holds no content. */
export function htmlToRichText(html: string, warnings?: Warnings): RichTextNode | undefined {
  return toDocument(
    parseMarkup(html, { xml: false }).children.flatMap((node) => fromHtml(node, [], warnings)),
  );
}

/**
 * Markdown (CommonMark and GitHub's tables, strikethrough and task lists) to a document, through
 * HTML; undefined when it holds no content. What rich text can't hold is dropped with a warning,
 * like images.
 */
export function markdownToRichText(
  markdown: string,
  warnings?: Warnings,
): RichTextNode | undefined {
  return htmlToRichText(marked.parse(markdown, { async: false, gfm: true }), warnings);
}

// --- Portable Text (Sanity) ---------------------------------------------------------------

const PORTABLE_MARKS: Record<string, Mark> = {
  strong: { type: "bold" },
  em: { type: "italic" },
  underline: { type: "underline" },
  "strike-through": { type: "strike" },
  code: { type: "code" },
};

/** Portable Text blocks to a document. Objects with a `_ref` become embeds. */
export function portableTextToRichText(
  value: unknown,
  warnings?: Warnings,
): RichTextNode | undefined {
  const output: RichTextNode[] = [];
  let lists: { level: number; node: RichTextNode }[] = [];
  for (const item of arrayOf(value)) {
    if (!isRecord(item)) continue;
    if (item._type !== "block") {
      lists = [];
      const ref = isRecord(item.reference) ? item.reference._ref : item._ref;
      if (typeof ref === "string") output.push(embed(ref));
      else warnings?.add(`Dropped a "${String(item._type)}" object in rich text`);
      continue;
    }
    const markDefs = new Map(
      arrayOf(item.markDefs).flatMap((def) =>
        isRecord(def) && typeof def._key === "string" ? [[def._key, def] as const] : [],
      ),
    );
    const inline = arrayOf(item.children).flatMap((span) => {
      if (!isRecord(span) || typeof span.text !== "string") return [];
      const marks = arrayOf(span.marks).flatMap((name) => {
        if (typeof name !== "string") return [];
        const known = PORTABLE_MARKS[name];
        if (known) return [known];
        const def = markDefs.get(name);
        const link = def?._type === "link" ? linkMark(def.href) : undefined;
        return link ? [link] : [];
      });
      return textNodes(span.text, marks);
    });
    const style = stringOf(item.style) ?? "normal";
    const heading = /^h([1-6])$/.exec(style);
    const node: RichTextNode = heading
      ? { type: "heading", attrs: { level: Number(heading[1]) }, content: inline }
      : style === "blockquote"
        ? { type: "blockquote", content: [{ type: "paragraph", content: inline }] }
        : { type: "paragraph", content: inline };
    const listItem = stringOf(item.listItem);
    if (!listItem) {
      lists = [];
      output.push(node);
      continue;
    }
    const level = typeof item.level === "number" ? item.level : 1;
    const type = listItem === "number" ? "orderedList" : "bulletList";
    while (lists.length > 0 && (lists.at(-1)?.level ?? 0) > level) lists.pop();
    const top = lists.at(-1);
    if (top && top.level === level && top.node.type !== type) lists.pop();
    let list = lists.at(-1);
    if (!list || list.level < level) {
      const created = { level, node: { type, content: [] as RichTextNode[] } };
      const parentItem = list?.node.content?.at(-1);
      if (parentItem) parentItem.content = [...(parentItem.content ?? []), created.node];
      else output.push(created.node);
      lists.push(created);
      list = created;
    }
    list.node.content?.push({ type: "listItem", content: [node] });
  }
  return toDocument(output);
}

// --- Contentful rich text -----------------------------------------------------------------

const CONTENTFUL_MARKS: Record<string, Mark> = {
  bold: { type: "bold" },
  italic: { type: "italic" },
  underline: { type: "underline" },
  code: { type: "code" },
  strikethrough: { type: "strike" },
};
const CONTENTFUL_BLOCKS: Record<string, string> = {
  paragraph: "paragraph",
  "unordered-list": "bulletList",
  "ordered-list": "orderedList",
  "list-item": "listItem",
  blockquote: "blockquote",
  table: "table",
  "table-row": "tableRow",
  "table-cell": "tableCell",
  "table-header-cell": "tableHeader",
};

function fromContentful(
  node: unknown,
  marks: readonly Mark[],
  warnings?: Warnings,
): RichTextNode[] {
  if (!isRecord(node)) return [];
  const type = stringOf(node.nodeType) ?? "";
  const children = (nextMarks: readonly Mark[] = marks) =>
    arrayOf(node.content).flatMap((child) => fromContentful(child, nextMarks, warnings));
  if (type === "text") {
    const own = arrayOf(node.marks).flatMap((mark) => {
      const known = isRecord(mark) ? CONTENTFUL_MARKS[String(mark.type)] : undefined;
      return known ? [known] : [];
    });
    return textNodes(stringOf(node.value) ?? "", [...marks, ...own]);
  }
  const heading = /^heading-([1-6])$/.exec(type);
  if (heading)
    return [{ type: "heading", attrs: { level: Number(heading[1]) }, content: children() }];
  const mapped = CONTENTFUL_BLOCKS[type];
  if (mapped) return [{ type: mapped, content: children() }];
  const data = isRecord(node.data) ? node.data : {};
  const target = isRecord(data.target) && isRecord(data.target.sys) ? data.target.sys : {};
  switch (type) {
    case "document":
      return children();
    case "hr":
      return [{ type: "horizontalRule" }];
    case "hyperlink": {
      const link = linkMark(data.uri);
      return children(link ? [...marks, link] : marks);
    }
    case "embedded-entry-block":
      return typeof target.id === "string" ? [embed(target.id)] : [];
    case "embedded-asset-block":
      warnings?.add("Dropped an embedded asset in rich text");
      return [];
    case "embedded-entry-inline":
      warnings?.add("Dropped an inline entry in rich text");
      return [];
    default:
      // entry-hyperlink, asset-hyperlink and unknown nodes keep their text.
      return children();
  }
}

/** A Contentful rich text document to a document. */
export function contentfulToRichText(
  value: unknown,
  warnings?: Warnings,
): RichTextNode | undefined {
  return toDocument(fromContentful(value, [], warnings));
}

// --- Slate (Hygraph) ----------------------------------------------------------------------

const SLATE_BLOCKS: Record<string, string> = {
  paragraph: "paragraph",
  "block-quote": "blockquote",
  "bulleted-list": "bulletList",
  "numbered-list": "orderedList",
  "list-item": "listItem",
  "list-item-child": "paragraph",
  "code-block": "codeBlock",
  table: "table",
  table_head: "table",
  table_body: "table",
  table_row: "tableRow",
  table_header_cell: "tableHeader",
  table_cell: "tableCell",
};
const SLATE_HEADINGS: Record<string, number> = {
  "heading-one": 1,
  "heading-two": 2,
  "heading-three": 3,
  "heading-four": 4,
  "heading-five": 5,
  "heading-six": 6,
};
const LEAF_MARKS: [string, Mark][] = [
  ["bold", { type: "bold" }],
  ["italic", { type: "italic" }],
  ["underline", { type: "underline" }],
  ["strikethrough", { type: "strike" }],
  ["code", { type: "code" }],
];

function fromSlate(node: unknown, marks: readonly Mark[], warnings?: Warnings): RichTextNode[] {
  if (!isRecord(node)) return [];
  if (typeof node.text === "string") {
    const own = LEAF_MARKS.filter(([key]) => node[key] === true).map(([, mark]) => mark);
    return textNodes(node.text, [...marks, ...own]);
  }
  const type = stringOf(node.type) ?? "";
  const children = (nextMarks: readonly Mark[] = marks) =>
    arrayOf(node.children).flatMap((child) => fromSlate(child, nextMarks, warnings));
  const level = SLATE_HEADINGS[type];
  if (level) return [{ type: "heading", attrs: { level }, content: children() }];
  if (type === "table_head" || type === "table_body") return children();
  const mapped = SLATE_BLOCKS[type];
  if (mapped) return [{ type: mapped, content: children() }];
  switch (type) {
    case "link": {
      const link = linkMark(node.href);
      return children(link ? [...marks, link] : marks);
    }
    case "embed":
      return typeof node.nodeId === "string" && node.nodeType !== "Asset"
        ? [embed(node.nodeId)]
        : [];
    case "image":
    case "video":
    case "iframe":
      warnings?.add(`Dropped ${type === "image" ? "an image" : `a ${type}`} in rich text`);
      return [];
    default:
      return children();
  }
}

/** Hygraph's rich text AST (`raw`, Slate) to a document. */
export function slateToRichText(value: unknown, warnings?: Warnings): RichTextNode | undefined {
  const root = isRecord(value) ? value.children : value;
  return toDocument(arrayOf(root).flatMap((node) => fromSlate(node, [], warnings)));
}

// --- Strapi blocks ------------------------------------------------------------------------

function fromStrapi(node: unknown, marks: readonly Mark[], warnings?: Warnings): RichTextNode[] {
  if (!isRecord(node)) return [];
  const children = (nextMarks: readonly Mark[] = marks) =>
    arrayOf(node.children).flatMap((child) => fromStrapi(child, nextMarks, warnings));
  switch (node.type) {
    case "text": {
      const own = LEAF_MARKS.filter(([key]) => node[key] === true).map(([, mark]) => mark);
      return textNodes(stringOf(node.text) ?? "", [...marks, ...own]);
    }
    case "link": {
      const link = linkMark(node.url);
      return children(link ? [...marks, link] : marks);
    }
    case "paragraph":
      return [{ type: "paragraph", content: children() }];
    case "heading":
      return [{ type: "heading", attrs: { level: node.level }, content: children() }];
    case "quote":
      return [{ type: "blockquote", content: children() }];
    case "code":
      return [{ type: "codeBlock", content: children() }];
    case "list":
      return [
        { type: node.format === "ordered" ? "orderedList" : "bulletList", content: children() },
      ];
    case "list-item":
      return [{ type: "listItem", content: children() }];
    case "image":
      warnings?.add("Dropped an image in rich text");
      return [];
    default:
      return children();
  }
}

/** Strapi's blocks editor content to a document. */
export function strapiBlocksToRichText(
  value: unknown,
  warnings?: Warnings,
): RichTextNode | undefined {
  return toDocument(arrayOf(value).flatMap((node) => fromStrapi(node, [], warnings)));
}

// --- Lexical (Payload) --------------------------------------------------------------------

/** Lexical's text format bits. */
const LEXICAL_FORMATS: [number, Mark][] = [
  [1, { type: "bold" }],
  [2, { type: "italic" }],
  [4, { type: "strike" }],
  [8, { type: "underline" }],
  [16, { type: "code" }],
];

function fromLexical(node: unknown, marks: readonly Mark[], warnings?: Warnings): RichTextNode[] {
  if (!isRecord(node)) return [];
  const children = (nextMarks: readonly Mark[] = marks) =>
    arrayOf(node.children).flatMap((child) => fromLexical(child, nextMarks, warnings));
  switch (node.type) {
    case "text": {
      const format = typeof node.format === "number" ? node.format : 0;
      const own = LEXICAL_FORMATS.filter(([bit]) => (format & bit) !== 0).map(([, mark]) => mark);
      return textNodes(stringOf(node.text) ?? "", [...marks, ...own]);
    }
    case "linebreak":
      return [{ type: "hardBreak" }];
    case "link":
    case "autolink": {
      const fields = isRecord(node.fields) ? node.fields : {};
      const link = linkMark(fields.url ?? node.url);
      return children(link ? [...marks, link] : marks);
    }
    case "paragraph":
      return [{ type: "paragraph", content: children() }];
    case "heading":
      return [
        {
          type: "heading",
          attrs: { level: Number(String(node.tag).slice(1)) },
          content: children(),
        },
      ];
    case "quote":
      return [{ type: "blockquote", content: children() }];
    case "code":
      return [{ type: "codeBlock", content: children() }];
    case "list":
      return [
        { type: node.listType === "number" ? "orderedList" : "bulletList", content: children() },
      ];
    case "listitem":
      return [{ type: "listItem", content: children() }];
    case "horizontalrule":
      return [{ type: "horizontalRule" }];
    case "relationship": {
      // Payload ids are unique per collection, so entries are `<collection>:<id>`.
      const value = node.value;
      const id = isRecord(value) ? value.id : value;
      return typeof id === "string" || typeof id === "number"
        ? [embed(`${String(node.relationTo)}:${id}`)]
        : [];
    }
    case "upload":
      warnings?.add("Dropped an upload in rich text");
      return [];
    case "block":
    case "inlineBlock":
      warnings?.add("Dropped a block in rich text");
      return [];
    default:
      return children();
  }
}

/** Payload's Lexical rich text (`{ root }`) to a document. */
export function lexicalToRichText(value: unknown, warnings?: Warnings): RichTextNode | undefined {
  const root = isRecord(value) && isRecord(value.root) ? value.root : value;
  return toDocument(fromLexical(root, [], warnings));
}
