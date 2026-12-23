import tailwindcss from "@tailwindcss/vite";

export default defineNuxtConfig({
  compatibilityDate: "2026-12-01",
  devServer: { port: 3008 },
  css: ["~/assets/app.css"],
  vite: { plugins: [tailwindcss()] },
  // The workspace packages ship TypeScript source.
  build: { transpile: ["@zelto/client", "@zelto/core", "@zelto/visual-editing"] },
  // `/` is the default locale's home. Nitro's default target (es2019) predates the BigInt
  // literals in @zelto/core.
  routeRules: { "/": { redirect: { to: "/en", statusCode: 307 } } },
  nitro: { esbuild: { options: { target: "es2022" } } },
  runtimeConfig: {
    // Server only; NUXT_ZELTO_URL and NUXT_ZELTO_TOKEN set them, else ZELTO_URL and
    // ZELTO_TOKEN are read when the server runs (server/utils/zelto.ts).
    zeltoUrl: "",
    zeltoToken: "",
    public: {
      // NUXT_PUBLIC_ZELTO_LIVE_URL and NUXT_PUBLIC_ZELTO_TOKEN: live updates in the browser.
      zeltoLiveUrl: "",
      zeltoToken: "",
      // NUXT_PUBLIC_ZELTO_STUDIO_URL: the Studio that edit links in preview mode open.
      zeltoStudioUrl: "",
    },
  },
});
