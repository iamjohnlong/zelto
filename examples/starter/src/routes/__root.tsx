/// <reference types="vite/client" />
import {
  createRootRoute,
  HeadContent,
  Link,
  Outlet,
  retainSearchParams,
  Scripts,
} from "@tanstack/solid-router";
import { enableVisualEditing } from "@zelto/visual-editing";
import { clean } from "@zelto/visual-editing/stega";
import { createEffect, For, Show } from "solid-js";
import { z } from "zod";
import { CtaLink } from "~/components/Blocks";
import { LAYOUT } from "~/lib/queries";
import { createLive, LOCALES, localeChain, zeltoFor } from "~/lib/zelto";
import appCss from "~/styles/app.css?url";

export const Route = createRootRoute({
  validateSearch: z.object({
    locale: z.enum(LOCALES).default("en"),
    /** A preview token from the Studio: the site then shows drafts. */
    preview: z.string().optional(),
  }),
  // Links keep the language and preview mode without each one passing them on.
  search: { middlewares: [retainSearchParams(["locale", "preview"])] },
  loaderDeps: ({ search }) => ({ locale: search.locale, preview: search.preview }),
  loader: ({ deps }) =>
    zeltoFor(deps.preview).request(LAYOUT, { locales: localeChain(deps.locale) }),
  head: ({ loaderData }) => ({
    meta: [
      { charset: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      // Preview reads carry stega; the document title gets the plain text.
      { title: clean(loaderData?.siteSettings?.siteName) ?? "Zelto starter" },
    ],
    links: [{ rel: "stylesheet", href: appCss }],
  }),
  component: RootComponent,
});

const studio = import.meta.env.VITE_ZELTO_STUDIO_URL as string | undefined;
const NAV_CLASS = "text-sm text-slate-600 hover:text-slate-900";

function RootComponent() {
  const search = Route.useSearch();
  const loaderData = Route.useLoaderData();
  const layout = createLive(
    LAYOUT,
    () => ({ locales: localeChain(search().locale) }),
    loaderData,
    () => search().preview,
  );
  const settings = () => layout().siteSettings;
  // Visual editing (docs/VISUAL-EDITING.md): in preview mode the overlay outlines content on
  // hover and links it to the Studio; inside the Studio's preview, a click focuses the field.
  // Only the Studio at `VITE_ZELTO_STUDIO_URL` is linked to.
  createEffect(
    () => Boolean(search().preview),
    (preview) => {
      if (!preview) return;
      const overlay = enableVisualEditing(studio ? { studioOrigins: [studio] } : {});
      return () => overlay.disable();
    },
  );

  return (
    <html lang={search().locale}>
      <head>
        <HeadContent />
      </head>
      <body class="min-h-screen bg-white font-sans text-slate-900 antialiased">
        <Show when={search().preview}>
          <div
            role="status"
            class="flex items-center justify-center gap-3 bg-amber-100 px-4 py-2 text-sm text-amber-900"
          >
            <span>Preview: showing drafts, updated as they're saved. Hover text to edit it.</span>
            <Link
              to="."
              search={(prev) => ({ ...prev, preview: undefined })}
              class="font-medium underline"
            >
              Exit preview
            </Link>
          </div>
        </Show>
        <header class="border-b border-slate-200">
          <div class="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-4 px-6 py-4">
            <Link to="/" search={(prev) => ({ locale: prev.locale })} class="flex flex-col">
              <span
                class="text-lg font-bold"
                style={{ color: settings()?.primaryColor?.css ?? undefined }}
              >
                {settings()?.siteName ?? "Zelto"}
              </span>
              <Show when={settings()?.tagline}>
                <span class="text-xs text-slate-500">{settings()?.tagline}</span>
              </Show>
            </Link>
            <nav class="flex items-center gap-5" aria-label="Main">
              <Link to="/blog" search={(prev) => ({ locale: prev.locale })} class={NAV_CLASS}>
                Blog
              </Link>
              <Link to="/events" search={(prev) => ({ locale: prev.locale })} class={NAV_CLASS}>
                Events
              </Link>
              <Link to="/sweep" search={(prev) => ({ locale: prev.locale })} class={NAV_CLASS}>
                Showcase
              </Link>
              <For
                each={layout().pages.flatMap(({ title, slug }) =>
                  slug && slug !== "home" ? [{ title, slug }] : [],
                )}
              >
                {(page) => (
                  <Link
                    to="/$slug"
                    params={{ slug: page.slug }}
                    search={(prev) => ({ locale: prev.locale })}
                    class={NAV_CLASS}
                  >
                    {page.title}
                  </Link>
                )}
              </For>
              <fieldset class="m-0 flex gap-1 border-0 p-0 text-xs">
                <legend class="sr-only">Language</legend>
                <For each={LOCALES}>
                  {(locale) => (
                    <Link
                      to="."
                      search={(prev) => ({ ...prev, locale })}
                      aria-current={search().locale === locale ? "true" : undefined}
                      class={`rounded px-2 py-1 uppercase ${
                        search().locale === locale
                          ? "bg-slate-900 text-white"
                          : "text-slate-600 hover:bg-slate-100"
                      }`}
                    >
                      {locale}
                    </Link>
                  )}
                </For>
              </fieldset>
            </nav>
          </div>
        </header>
        <main>
          <Outlet />
        </main>
        <footer class="mt-24 border-t border-slate-200">
          <div class="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-4 px-6 py-8 text-sm text-slate-500">
            <span>
              Content from Zelto, live: publish in the Studio and this page updates by itself.
            </span>
            <div class="flex items-center gap-4">
              <For each={settings()?.socialLinks ?? []}>
                {(href) => (
                  <a href={href} class="hover:text-slate-900">
                    {new URL(href).hostname}
                  </a>
                )}
              </For>
              <Show when={settings()?.footerCta}>{(cta) => <CtaLink cta={cta()} />}</Show>
            </div>
          </div>
        </footer>
        <Scripts />
      </body>
    </html>
  );
}
