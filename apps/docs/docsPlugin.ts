/**
 * Turns the repository's Markdown (README.md, CONTRIBUTING.md, docs/**\/*.md) into the docs site's
 * content at build time: rendered HTML per page, a search index, `llms.txt` / `llms-full.txt`, raw
 * `.md` copies, and one prerendered `index.html` per page so every URL works on any static host,
 * even without JS.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, posix, relative } from "node:path";
import { Marked, type Tokens } from "marked";
import type { Plugin, ViteDevServer } from "vite";
import { createRenderer } from "./render.ts";

const VIRTUAL_ID = "virtual:zelto-docs";
const RESOLVED_ID = `\0${VIRTUAL_ID}`;

/** The entities marked's text renderer emits, decoded for headings shown as plain text. */
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" };

/** Sidebar groups in order; a doc not listed here lands in "More" (keep that group empty). */
const GROUPS: { name: string; docs: string[] }[] = [
  {
    name: "Start",
    docs: [
      "README.md",
      "docs/INSTALLING.md",
      "docs/FEATURES.md",
      "docs/ROADMAP.md",
      "CONTRIBUTING.md",
    ],
  },
  {
    name: "Hosting & operations",
    docs: [
      "docs/SELF-HOSTING.md",
      "docs/DEPLOY.md",
      "docs/BACKUPS.md",
      "docs/OBSERVABILITY.md",
      "docs/USAGE.md",
      "docs/DATA-EXPORT.md",
    ],
  },
  {
    name: "Projects & access",
    docs: [
      "docs/PROJECTS.md",
      "docs/ENVIRONMENTS.md",
      "docs/AUTH.md",
      "docs/SSO.md",
      "docs/PERMISSIONS.md",
      "docs/SECURITY.md",
    ],
  },
  {
    name: "Content modeling",
    docs: [
      "docs/SCHEMA.md",
      "docs/SCHEMA-AS-CODE.md",
      "docs/MIGRATIONS.md",
      "docs/CUSTOM-VALIDATORS.md",
      "docs/RICH-TEXT.md",
      "docs/ASSETS.md",
      "docs/TAXONOMIES.md",
      "docs/GEO.md",
      "docs/REMOTE-CONTENT.md",
    ],
  },
  {
    name: "Editing & publishing",
    docs: [
      "docs/CONTENT-LIFECYCLE.md",
      "docs/PUBLISHING.md",
      "docs/WORKFLOWS.md",
      "docs/COLLABORATION.md",
      "docs/NOTIFICATIONS.md",
      "docs/DASHBOARD.md",
      "docs/VISUAL-EDITING.md",
      "docs/VARIANTS.md",
    ],
  },
  {
    name: "Localization",
    docs: ["docs/LOCALIZATION.md", "docs/TRANSLATION-FILES.md", "docs/STUDIO-I18N.md"],
  },
  {
    name: "APIs & integration",
    docs: [
      "docs/CONTENT-API.md",
      "docs/MANAGEMENT-API.md",
      "docs/SEARCH.md",
      "docs/SEMANTIC-SEARCH.md",
      "docs/CACHING.md",
      "docs/WEBHOOKS.md",
      "docs/TYPEGEN.md",
      "docs/STARTERS.md",
      "docs/STRIPE-CHECKOUT.md",
      "docs/IMPORT-EXPORT.md",
    ],
  },
  { name: "AI", docs: ["docs/AI.md", "docs/AGENTS.md", "docs/BRAND-KIT.md", "docs/MCP.md"] },
  { name: "Extending", docs: ["docs/APPS.md", "docs/THEMING.md"] },
  { name: "Background", docs: ["docs/ARCHITECTURE.md", "docs/COMPETITIVE-RESEARCH.md"] },
];

export interface DocHeading {
  depth: number;
  id: string;
  text: string;
}

/** A page's metadata; its HTML loads on demand (`loadPage`). */
export interface DocPage {
  /** URL path below the site base, without slashes: "" for the home page, "features", "research/x". */
  slug: string;
  title: string;
  group: string;
  description: string;
  headings: DocHeading[];
}

export interface DocSection {
  slug: string;
  id: string;
  heading: string;
  text: string;
}

/** A ```mermaid block, drawn before the parse (render.ts). */
type DiagramToken = Tokens.Code & { diagram?: string };

interface Source {
  file: string;
  markdown: string;
  html: string;
  page: DocPage;
  sections: DocSection[];
}

/** GitHub's heading anchors, so `FILE.md#some-heading` links keep working. */
function anchor(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

/** Markdown inline syntax → plain text, for search and descriptions. */
function plain(markdown: string): string {
  return markdown
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[`*#>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function loadSources(
  root: string,
  base: string,
  repoUrl: string | undefined,
): Promise<Source[]> {
  const render = await createRenderer();
  const files = [
    "README.md",
    "CONTRIBUTING.md",
    ...readdirSync(join(root, "docs"), { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".md"))
      .map((file) => posix.join("docs", file.split("\\").join("/"))),
  ];
  // Repository path → page slug: docs/FEATURES.md → "features", CONTRIBUTING.md → "contributing",
  // README.md → "" (the home page).
  const known: Record<string, string> = {};
  for (const file of files) {
    known[file] =
      file === "README.md"
        ? ""
        : file
            .replace(/^docs\//, "")
            .replace(/\.md$/, "")
            .toLowerCase();
  }
  // Listed docs in GROUPS order, then "More", then "Research"; alphabetical within the last two.
  const listed = GROUPS.flatMap((group) => group.docs);
  const rank = (file: string) => {
    const index = listed.indexOf(file);
    if (index !== -1) return index;
    return file.startsWith("docs/research/") ? listed.length + 1 : listed.length;
  };

  const sources = await Promise.all(
    files.map(async (file): Promise<Source> => {
      const markdown = readFileSync(join(root, file), "utf8");
      const headings: DocHeading[] = [];
      const sections: DocSection[] = [];
      const seen: Record<string, number> = {};
      const slug = known[file] ?? "";

      const marked = new Marked({
        gfm: true,
        renderer: {
          heading({ tokens, depth }) {
            const text = this.parser
              .parseInline(tokens, this.parser.textRenderer)
              .replace(/&(amp|lt|gt|quot|#39);/g, (_, name: string) => ENTITIES[name] ?? "");
            let id = anchor(text);
            const count = seen[id] ?? 0;
            seen[id] = count + 1;
            if (count > 0) id = `${id}-${count}`;
            headings.push({ depth, id, text });
            const inner = this.parser.parseInline(tokens);
            return `<h${depth} id="${id}">${inner}<a class="anchor" href="#${id}" aria-label="Link to this section">#</a></h${depth}>\n`;
          },
          code(token) {
            return (token as DiagramToken).diagram ?? render.code(token.text, token.lang);
          },
          link({ href, tokens }) {
            const inner = this.parser.parseInline(tokens);
            if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("#")) {
              const external = /^https?:/i.test(href);
              return `<a href="${href}"${external ? ' rel="noopener" target="_blank"' : ""}>${inner}</a>`;
            }
            // A repository-relative link: another doc becomes its page, anything else its source.
            const [path = "", hash] = href.split("#");
            const target = posix
              .normalize(posix.join(posix.dirname(file), path))
              .replace(/\/$/, "");
            const page = known[target];
            if (page !== undefined) {
              return `<a href="${base}${page ? `${page}/` : ""}${hash ? `#${hash}` : ""}">${inner}</a>`;
            }
            return repoUrl
              ? `<a href="${repoUrl}/${target}" rel="noopener" target="_blank">${inner}</a>`
              : `<span class="repo-path" title="${target}">${inner}</span>`;
          },
        },
      });

      const tokens = marked.lexer(markdown);
      // Diagrams render asynchronously, so they're drawn before the synchronous parse.
      const diagrams: DiagramToken[] = [];
      marked.walkTokens(tokens, (token) => {
        if (token.type === "code" && token.lang === "mermaid") diagrams.push(token as DiagramToken);
      });
      await Promise.all(
        diagrams.map(async (token, i) => {
          token.diagram = await render.diagram(token.text, `${slug || "index"}-diagram-${i}`);
        }),
      );
      const html = marked
        .parser(tokens)
        .replace(/<table>/g, '<div class="table-wrap"><table>')
        .replace(/<\/table>/g, "</table></div>");

      // Search sections follow the rendered headings, so their ids match the page's anchors.
      let section: DocSection = { slug, id: "", heading: "", text: "" };
      let headingIndex = 0;
      let description = "";
      for (const token of tokens) {
        const heading = token.type === "heading" ? headings[headingIndex++] : undefined;
        if (heading) {
          sections.push(section);
          section = { slug, id: heading.id, heading: heading.text, text: "" };
        } else {
          if (!description && token.type === "paragraph") description = plain(token.raw);
          section.text += ` ${plain(token.raw)}`;
        }
      }
      sections.push(section);
      const title = headings.find((heading) => heading.depth === 1)?.text;

      return {
        file,
        markdown,
        html,
        sections: sections
          .filter((s) => s.heading || s.text.trim())
          .map((s) => ({ ...s, text: s.text.trim() })),
        page: {
          slug,
          title: title || file,
          group: file.startsWith("docs/research/")
            ? "Research"
            : (GROUPS.find((group) => group.docs.includes(file))?.name ?? "More"),
          description: description.length > 200 ? `${description.slice(0, 197)}…` : description,
          headings,
        },
      };
    }),
  );

  return sources.sort(
    (a, b) => rank(a.file) - rank(b.file) || a.page.title.localeCompare(b.page.title, "en"),
  );
}

/** llms.txt (https://llmstxt.org): an index of the docs, linking to their Markdown. */
function llmsTxt(sources: Source[], siteUrl: string): string {
  const lines = [
    "# Zelto",
    "",
    "> Zelto is an open-source (MIT) headless CMS on Convex: GraphQL-first, real-time and self-hostable, with every feature free.",
    "",
  ];
  let group = "";
  for (const { page } of sources) {
    if (page.group !== group) {
      if (group) lines.push("");
      group = page.group;
      lines.push(`## ${group === "Research" ? "Optional" : group}`, "");
    }
    const url = `${siteUrl}${page.slug || "index"}.md`;
    lines.push(`- [${page.title}](${url})${page.description ? `: ${page.description}` : ""}`);
  }
  return `${lines.join("\n")}\n`;
}

function llmsFullTxt(sources: Source[]): string {
  return sources.map((source) => `<!-- ${source.file} -->\n${source.markdown.trim()}\n`).join("\n");
}

export function zeltoDocs(options: { root: string; repoUrl?: string; siteUrl?: string }): Plugin {
  let base = "/";
  let sources: Promise<Source[]> | undefined;
  const load = () => {
    sources ??= loadSources(options.root, base, options.repoUrl?.replace(/\/$/, ""));
    return sources;
  };
  const siteUrl = () => `${options.siteUrl?.replace(/\/$/, "") ?? ""}${base}`;

  /** Serves llms.txt, llms-full.txt and the raw Markdown in dev, like the build emits them. */
  function serveText(server: ViteDevServer) {
    server.middlewares.use(async (req, res, next) => {
      const path = (req.url ?? "").split("?")[0]?.slice(base.length) ?? "";
      if (!/\.(md|txt)$/.test(path)) return next();
      const all = await load();
      const md = all.find((s) => `${s.page.slug || "index"}.md` === path);
      const body =
        path === "llms.txt"
          ? llmsTxt(all, siteUrl())
          : path === "llms-full.txt"
            ? llmsFullTxt(all)
            : md?.markdown;
      if (body === undefined) return next();
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end(body);
    });
  }

  return {
    name: "zelto-docs",
    configResolved(config) {
      base = config.base;
    },
    resolveId(id) {
      return id.startsWith(VIRTUAL_ID) ? `\0${id}` : undefined;
    },
    async load(id) {
      if (!id.startsWith(RESOLVED_ID)) return;
      const all = await load();
      if (id === `${RESOLVED_ID}/sections`) {
        return `export default ${JSON.stringify(all.flatMap((s) => s.sections))};`;
      }
      if (id.startsWith(`${RESOLVED_ID}/page/`)) {
        const slug = id.slice(`${RESOLVED_ID}/page/`.length);
        return `export default ${JSON.stringify(all.find((s) => s.page.slug === slug)?.html ?? "")};`;
      }
      // Each page's HTML and the search index are separate chunks, loaded when first needed.
      const loaders = all.map(
        (s) => `${JSON.stringify(s.page.slug)}: () => import("${VIRTUAL_ID}/page/${s.page.slug}")`,
      );
      return [
        `export const pages = ${JSON.stringify(all.map((s) => s.page))};`,
        `const loaders = {${loaders.join(",")}};`,
        "export const loadPage = (slug) => loaders[slug]?.().then((m) => m.default);",
        `export const loadSections = () => import("${VIRTUAL_ID}/sections").then((m) => m.default);`,
      ].join("\n");
    },
    configureServer(server) {
      const docsDir = join(options.root, "docs");
      server.watcher.add([
        docsDir,
        join(options.root, "README.md"),
        join(options.root, "CONTRIBUTING.md"),
      ]);
      server.watcher.on("all", (_event, file) => {
        if (!file.endsWith(".md") || relative(options.root, file).startsWith("..")) return;
        sources = undefined;
        for (const [id, module] of server.moduleGraph.idToModuleMap) {
          if (id.startsWith(RESOLVED_ID)) server.moduleGraph.invalidateModule(module);
        }
        server.ws.send({ type: "full-reload" });
      });
      serveText(server);
    },
    // After Vite has written index.html, so it can be copied per page.
    enforce: "post",
    async generateBundle(_options, bundle) {
      const all = await load();
      for (const source of all) {
        this.emitFile({
          type: "asset",
          fileName: `${source.page.slug || "index"}.md`,
          source: source.markdown,
        });
      }
      this.emitFile({ type: "asset", fileName: "llms.txt", source: llmsTxt(all, siteUrl()) });
      this.emitFile({ type: "asset", fileName: "llms-full.txt", source: llmsFullTxt(all) });

      // One prerendered HTML file per page; the app takes over on load.
      const shell = bundle["index.html"];
      if (shell?.type !== "asset") return;
      const template = String(shell.source);
      const render = (source: Source | undefined) =>
        template
          .replace(
            "<title>Zelto Docs</title>",
            `<title>${(source?.page.slug ? `${source.page.title} · Zelto Docs` : "Zelto Docs").replace(/&/g, "&amp;").replace(/</g, "&lt;")}</title>`,
          )
          .replace(
            "<!--prerender-->",
            source ? `<article class="doc">${source.html}</article>` : "",
          );
      for (const source of all) {
        if (source.page.slug) {
          this.emitFile({
            type: "asset",
            fileName: `${source.page.slug}/index.html`,
            source: render(source),
          });
        }
      }
      shell.source = render(all.find((s) => s.page.slug === ""));
      this.emitFile({ type: "asset", fileName: "404.html", source: render(undefined) });
    },
  };
}
