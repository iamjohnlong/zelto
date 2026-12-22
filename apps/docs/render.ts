/**
 * Build-time rendering of the docs' code blocks: example code highlighted by Shiki in both color
 * themes, and ```mermaid blocks drawn to SVG by Mermaid (which needs no browser). The page gets
 * finished HTML; the browser only adds the copy buttons, diagram focus and the zoom view
 * (src/enhance.ts). Colors are CSS variables, so the theme switch needs no re-render.
 */
import { readFileSync } from "node:fs";
import mermaid from "mermaid";
import { createHighlighter, type Highlighter } from "shiki";

/** Shiki's light and dark themes; styles.css picks one by `data-theme`. */
const CODE_THEMES = { light: "catppuccin-latte", dark: "catppuccin-mocha" } as const;

/** Fence language → Shiki grammar. Anything else is shown as plain text. */
const GRAMMARS: Record<string, string> = {
  sh: "shellscript",
  bash: "shellscript",
  shell: "shellscript",
  ts: "typescript",
  typescript: "typescript",
  tsx: "tsx",
  js: "javascript",
  javascript: "javascript",
  jsx: "jsx",
  json: "json",
  jsonc: "jsonc",
  graphql: "graphql",
  yaml: "yaml",
  yml: "yaml",
  html: "html",
  css: "css",
  vue: "vue",
  svelte: "svelte",
  astro: "astro",
  markdown: "markdown",
  md: "markdown",
  http: "http",
  diff: "diff",
  sql: "sql",
  toml: "toml",
  dockerfile: "docker",
};

/** The label in a code block's header. */
const LANGUAGE_NAMES: Record<string, string> = {
  sh: "Shell",
  bash: "Shell",
  shell: "Shell",
  ts: "TypeScript",
  typescript: "TypeScript",
  tsx: "TSX",
  js: "JavaScript",
  javascript: "JavaScript",
  jsx: "JSX",
  json: "JSON",
  jsonc: "JSON",
  graphql: "GraphQL",
  yaml: "YAML",
  yml: "YAML",
  html: "HTML",
  css: "CSS",
  vue: "Vue",
  svelte: "Svelte",
  astro: "Astro",
  markdown: "Markdown",
  md: "Markdown",
  http: "HTTP",
  diff: "Diff",
  sql: "SQL",
  toml: "TOML",
  dockerfile: "Dockerfile",
  cron: "Cron",
  caddyfile: "Caddyfile",
  text: "Text",
};

const DIAGRAM_NAMES: Record<string, string> = {
  flowchart: "Flowchart",
  graph: "Flowchart",
  sequenceDiagram: "Sequence",
  stateDiagram: "State machine",
  "stateDiagram-v2": "State machine",
  classDiagram: "Class diagram",
  erDiagram: "Entity relationships",
  gantt: "Timeline",
  journey: "Journey",
  mindmap: "Mind map",
  pie: "Chart",
  gitGraph: "Git graph",
};

const COPY_ICON =
  '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2.5"/><path d="M5 15H4.5A1.5 1.5 0 0 1 3 13.5v-9A1.5 1.5 0 0 1 4.5 3h9A1.5 1.5 0 0 1 15 4.5V5"/></svg>';
const EXPAND_ICON =
  '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7"/></svg>';
const SOURCE_ICON =
  '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="m8 17-5-5 5-5M16 7l5 5-5 5"/></svg>';

const escapeHtml = (text: string) =>
  text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export interface Renderer {
  code(text: string, lang: string | undefined): string;
  diagram(source: string, id: string): Promise<string>;
}

let renderer: Promise<Renderer> | undefined;

/** One highlighter and one Mermaid setup per build. */
export function createRenderer(): Promise<Renderer> {
  renderer ??= setup();
  return renderer;
}

async function setup(): Promise<Renderer> {
  const highlighter: Highlighter = await createHighlighter({
    themes: Object.values(CODE_THEMES),
    langs: [...new Set(Object.values(GRAMMARS))],
  });
  // Labels are measured with Inter's own advances (inter-font-table.json, made by
  // `mermaid font-table` from @fontsource-variable/inter), the font the site draws them in.
  const interTable = JSON.parse(
    readFileSync(new URL("./inter-font-table.json", import.meta.url), "utf8"),
  );
  mermaid.initialize({
    theme: "base",
    fontFamily: '"Inter Variable", Inter, ui-sans-serif, system-ui, sans-serif',
    fontTables: [interTable],
    deterministic: true,
    output: { dataAst: true },
    themeVariables: { fontSize: "14px", useGradient: true, radius: 10 },
    flowchart: { curve: "basis", nodeSpacing: 44, rankSpacing: 56, padding: 14 },
    state: { curve: "basis" },
  });

  return {
    code(text, lang) {
      const key = (lang ?? "").toLowerCase();
      const grammar = GRAMMARS[key];
      const html = highlighter.codeToHtml(text.replace(/\n$/, ""), {
        lang: grammar ?? "text",
        themes: CODE_THEMES,
        defaultColor: false,
      });
      const name = LANGUAGE_NAMES[key];
      const copy = `<button type="button" class="code-copy" aria-label="Copy code">${COPY_ICON}<span>Copy</span></button>`;
      const head = name
        ? `<div class="code-head"><span class="code-lang">${escapeHtml(name)}</span>${copy}</div>`
        : copy;
      return `<div class="code-block${name ? "" : " is-bare"}" data-lang="${escapeHtml(key || "text")}">${head}${html}</div>\n`;
    },

    async diagram(source, id) {
      const kind = source.trim().split(/\s/, 1)[0] ?? "";
      const { svg } = await mermaid.render(id, source);
      const name = DIAGRAM_NAMES[kind] ?? "Diagram";
      return [
        `<figure class="diagram" data-kind="${escapeHtml(kind)}">`,
        '<div class="diagram-head">',
        `<span class="diagram-kind"><span class="diagram-dot"></span>${escapeHtml(name)}</span>`,
        '<span class="diagram-actions">',
        `<button type="button" class="diagram-source-toggle" aria-pressed="false" aria-label="Show the source">${SOURCE_ICON}<span>Source</span></button>`,
        `<button type="button" class="diagram-copy" aria-label="Copy the source">${COPY_ICON}<span>Copy</span></button>`,
        `<button type="button" class="diagram-expand" aria-label="Open full screen">${EXPAND_ICON}<span>Expand</span></button>`,
        "</span></div>",
        `<div class="diagram-canvas">${animate(svg, kind)}</div>`,
        `<pre class="diagram-source" hidden><code>${escapeHtml(source.replace(/\n$/, ""))}</code></pre>`,
        "</figure>\n",
      ].join("");
    },
  };
}

/**
 * Adds what the motion in styles.css needs: a "flow" copy of every edge or message for the light
 * that travels along it, and an index on each shape for the staggered entrance. A sequence
 * diagram plays its messages in order, so its keyframes depend on how many there are and are
 * written into the SVG.
 */
function animate(svg: string, kind: string): string {
  let edge = 0;
  let node = 0;
  let participant = 0;
  let out = svg
    // Flowchart and state edges: the first path of each edge group is the line itself.
    .replace(
      /(<g class="(?:edge|transition)\b[^"]*"[^>]*>)<path d="([^"]+)"([^>]*)\/>/g,
      (_, group: string, d: string, rest: string) =>
        `${group}<path d="${d}"${rest}/><path class="flow" d="${d}" pathLength="100" style="--i:${edge++}"/>`,
    )
    // Sequence messages.
    .replace(
      /<line class="(messageLine[01])"([^>]*)\/>/g,
      (_, line: string, rest: string) =>
        `<line class="${line}"${rest}/><line class="flow"${rest.replace(/ stroke-dasharray="[^"]*"/, "")} pathLength="100" style="--i:${edge++}"/>`,
    )
    .replace(/<g class="(node|participant|cluster)\b/g, (match, type: string) => {
      // Participants take turns through the six hues in styles.css.
      const hue = type === "participant" ? ` data-hue="${participant++ % 6}"` : "";
      return `<g style="--i:${node++}"${hue} ${match.slice(3)}`;
    });
  const id = /<svg[^>]* id="([^"]+)"/.exec(out)?.[1];
  if (kind === "sequenceDiagram" && id && edge > 0) {
    // Each message gets an equal slot of one loop, and its light crosses within that slot
    // (the dash offsets match `.flow` in styles.css: from just before the start to past the end).
    const end = (100 / edge) * 0.85;
    const css = `#${id}{--steps:${edge}}@keyframes ${id}-play{0%{stroke-dashoffset:12;opacity:1}${end.toFixed(3)}%{stroke-dashoffset:-100;opacity:1}${(end + 0.01).toFixed(3)}%,100%{stroke-dashoffset:-100;opacity:0}}#${id}.is-revealed .flow{animation-name:${id}-play}`;
    out = out.replace(/(<svg[^>]*>)/, `$1<style>${css}</style>`);
  }
  return out;
}
