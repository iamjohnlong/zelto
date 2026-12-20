import tailwindcss from "@tailwindcss/vite";
import { defineConfig, type Plugin } from "vite";

/**
 * Where the page links to. Set these when building for real; the defaults are placeholders, and
 * in dev the docs link points at the local docs site.
 *   SITE_URL       public origin of this site (canonical URL, social image)
 *   SITE_REPO_URL  the GitHub repository
 *   SITE_DOCS_URL  the docs site
 */
function links(command: "build" | "serve"): Record<string, string> {
  const env = process.env;
  return {
    SITE_URL: (env.SITE_URL ?? "https://zelto.dev").replace(/\/$/, ""),
    REPO_URL: (env.SITE_REPO_URL ?? "https://github.com/iamjohnlong/zelto").replace(/\/$/, ""),
    DOCS_URL: (
      env.SITE_DOCS_URL ??
      (command === "serve" ? "http://localhost:3002" : "https://docs.zelto.dev")
    ).replace(/\/$/, ""),
  };
}

/** Replaces `{{NAME}}` in index.html with the links above. */
function siteLinks(command: "build" | "serve"): Plugin {
  const values = links(command);
  return {
    name: "zelto-site-links",
    transformIndexHtml: (html) =>
      html.replace(/\{\{(\w+)\}\}/g, (match, name: string) => values[name] ?? match),
  };
}

export default defineConfig(({ command }) => ({
  server: { port: 3003 },
  preview: { port: 3003 },
  plugins: [tailwindcss(), siteLinks(command)],
}));
