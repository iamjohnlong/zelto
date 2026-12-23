import node from "@astrojs/node";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, envField } from "astro/config";

export default defineConfig({
  // Every page is rendered on demand: publishing shows on the next request, and previews
  // read drafts. Add `export const prerender = true` to a page to build it once instead.
  output: "server",
  adapter: node({ mode: "standalone" }),
  server: { port: 3006 },
  env: {
    schema: {
      ZELTO_URL: envField.string({ context: "server", access: "secret" }),
      ZELTO_TOKEN: envField.string({ context: "server", access: "secret" }),
      PUBLIC_ZELTO_LIVE_URL: envField.string({
        context: "client",
        access: "public",
        optional: true,
      }),
      PUBLIC_ZELTO_TOKEN: envField.string({
        context: "client",
        access: "public",
        optional: true,
      }),
      PUBLIC_ZELTO_STUDIO_URL: envField.string({
        context: "client",
        access: "public",
        optional: true,
      }),
    },
  },
  vite: { plugins: [tailwindcss()] },
});
