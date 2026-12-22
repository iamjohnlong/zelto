import { loadPage, loadSections, pages } from "virtual:zelto-docs";
import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js";
import type { DocSection } from "../docsPlugin";
import { installEnhancements, revealDiagrams } from "./enhance";

const BASE = import.meta.env.BASE_URL;

/** Sidebar groups in the order the build sorted the pages. */
const groups: { name: string; pages: typeof pages }[] = [];
for (const page of pages) {
  const last = groups.at(-1);
  if (last?.name === page.group) last.pages.push(page);
  else groups.push({ name: page.group, pages: [page] });
}

const titles: Record<string, string> = {};
for (const page of pages) titles[page.slug] = page.title;

interface IndexEntry {
  section: DocSection;
  heading: string;
  text: string;
}

const hrefOf = (slug: string, id = "") => `${BASE}${slug ? `${slug}/` : ""}${id ? `#${id}` : ""}`;

function currentSlug(): string {
  return decodeURIComponent(location.pathname.slice(BASE.length))
    .replace(/(^|\/)index\.html$/, "")
    .replace(/\/+$/, "");
}

export function App(props: { initialHtml: string }) {
  const [slug, setSlug] = createSignal(currentSlug());
  // The article on screen and the page it belongs to; it changes once the next page has loaded.
  const [content, setContent] = createSignal({ slug: slug(), html: props.initialHtml });
  const [query, setQuery] = createSignal("");
  const [index, setIndex] = createSignal<IndexEntry[]>([]);
  const [menuOpen, setMenuOpen] = createSignal(false);
  const [dark, setDark] = createSignal(document.documentElement.dataset.theme === "dark");
  const known = createMemo(() => pages.some((candidate) => candidate.slug === slug()));
  const page = createMemo(() => pages.find((candidate) => candidate.slug === content().slug));
  let searchInput: HTMLInputElement | undefined;
  let article: HTMLElement | undefined;
  let indexRequested = false;
  let stopRevealing = () => {};

  const results = createMemo(() => {
    const terms = query().toLowerCase().split(/\s+/).filter(Boolean);
    if (terms.join("").length < 2) return [];
    const hits: { section: DocSection; score: number; snippet: string }[] = [];
    for (const entry of index()) {
      let score = 0;
      for (const term of terms) {
        if (entry.heading.includes(term)) score += 3;
        else if (entry.text.includes(term)) score += 1;
        else {
          score = 0;
          break;
        }
      }
      if (score === 0) continue;
      const at = Math.max(0, entry.text.indexOf(terms[0] ?? "") - 40);
      const snippet = entry.section.text.slice(at, at + 140);
      hits.push({
        section: entry.section,
        score,
        snippet: `${at > 0 ? "…" : ""}${snippet}${at + 140 < entry.text.length ? "…" : ""}`,
      });
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, 12);
  });

  // The search index is its own chunk: fetch it the first time someone types.
  createEffect(query, (value) => {
    if (!value || indexRequested) return;
    indexRequested = true;
    void loadSections().then((sections) =>
      setIndex(
        sections.map((section) => ({
          section,
          heading: section.heading.toLowerCase(),
          text: section.text.toLowerCase(),
        })),
      ),
    );
  });

  createEffect(slug, (next) => {
    let current = true;
    if (content().slug === next && content().html) return;
    void loadPage(next)?.then((html) => {
      if (current) setContent({ slug: next, html });
    });
    return () => {
      current = false;
    };
  });

  /** Client-side navigation to a URL inside the site. */
  const go = (url: URL) => {
    history.pushState(null, "", url.href);
    setSlug(currentSlug());
    setQuery("");
    setMenuOpen(false);
    if (url.hash) document.getElementById(decodeURIComponent(url.hash.slice(1)))?.scrollIntoView();
  };

  onSettled(() => {
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest("a") : null;
      if (!link || link.target || link.origin !== location.origin) return;
      // Raw Markdown and llms.txt are files, not pages.
      if (!link.pathname.startsWith(BASE) || /\.(md|txt)$/.test(link.pathname)) return;
      event.preventDefault();
      go(new URL(link.href));
    };
    const onPop = () => setSlug(currentSlug());
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "/" && !(event.target instanceof HTMLInputElement)) {
        event.preventDefault();
        searchInput?.focus();
      }
    };
    document.addEventListener("click", onClick);
    document.addEventListener("keydown", onKey);
    window.addEventListener("popstate", onPop);
    const removeEnhancements = installEnhancements();
    return () => {
      removeEnhancements();
      stopRevealing();
      document.removeEventListener("click", onClick);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("popstate", onPop);
    };
  });

  createEffect(content, (shown) => {
    const current = pages.find((candidate) => candidate.slug === shown.slug);
    document.title = current?.slug ? `${current.title} · Zelto Docs` : "Zelto Docs";
    // After the new article is in the DOM: jump to the URL's heading, or to the top.
    requestAnimationFrame(() => {
      const target =
        location.hash && document.getElementById(decodeURIComponent(location.hash.slice(1)));
      if (target) target.scrollIntoView();
      else window.scrollTo(0, 0);
      stopRevealing();
      if (article) stopRevealing = revealDiagrams(article);
    });
  });

  createEffect(dark, (isDark) => {
    document.documentElement.dataset.theme = isDark ? "dark" : "light";
  });

  return (
    <div class="min-h-screen">
      <header class="sticky top-0 z-30 border-b border-line bg-surface/90 backdrop-blur">
        <div class="mx-auto flex h-14 max-w-7xl items-center gap-3 px-4">
          <button
            type="button"
            class="rounded-md p-2 text-muted hover:bg-canvas hover:text-ink md:hidden"
            aria-label="Toggle navigation"
            aria-expanded={menuOpen() ? "true" : "false"}
            onClick={() => setMenuOpen(!menuOpen())}
          >
            <svg viewBox="0 0 20 20" class="size-5" fill="currentColor" aria-hidden="true">
              <path d="M3 5h14v1.5H3zm0 4.25h14v1.5H3zm0 4.25h14V15H3z" />
            </svg>
          </button>
          <a href={BASE} class="flex items-center gap-2 font-semibold tracking-tight">
            <svg viewBox="0 0 247 247" class="size-7 shrink-0" aria-hidden="true">
              <path class="fill-[#0f172a] dark:fill-[#f8fafc]" d="M58 0H226L0 226V145L87 58H0Z" />
              <path fill="#14b8a6" d="M189 247H21L247 21V102L160 189H247Z" />
            </svg>
            Zelto <span class="font-normal text-muted">Docs</span>
          </a>

          <div class="relative ml-auto w-full max-w-sm">
            <input
              ref={(element) => {
                searchInput = element;
              }}
              type="search"
              value={query()}
              onInput={(event) => setQuery(event.currentTarget.value)}
              onKeyDown={(event) => {
                const first = results()[0];
                if (event.key === "Enter" && first) {
                  go(new URL(hrefOf(first.section.slug, first.section.id), location.href));
                  event.currentTarget.blur();
                }
                if (event.key === "Escape") setQuery("");
              }}
              placeholder="Search the docs   /"
              aria-label="Search the docs"
              class="h-9 w-full rounded-md border border-line bg-canvas px-3 text-sm outline-none placeholder:text-muted focus:border-brand focus:ring-2 focus:ring-brand/20"
            />
            <Show when={query().trim().length >= 2}>
              <div class="absolute top-11 right-0 left-0 max-h-[70vh] overflow-y-auto rounded-lg border border-line bg-surface p-1 shadow-xl sm:-left-24">
                <For
                  each={results()}
                  fallback={<p class="px-3 py-4 text-sm text-muted">No matches for “{query()}”</p>}
                >
                  {(hit) => (
                    <a
                      href={hrefOf(hit.section.slug, hit.section.id)}
                      class="block rounded-md px-3 py-2 hover:bg-canvas"
                    >
                      <span class="block text-sm font-medium">
                        {titles[hit.section.slug]}
                        <Show
                          when={
                            hit.section.heading && hit.section.heading !== titles[hit.section.slug]
                          }
                        >
                          <span class="text-muted"> › {hit.section.heading}</span>
                        </Show>
                      </span>
                      <span class="line-clamp-2 block text-xs text-muted">{hit.snippet}</span>
                    </a>
                  )}
                </For>
              </div>
            </Show>
          </div>

          <a href={`${BASE}llms.txt`} class="hidden text-sm text-muted hover:text-ink sm:block">
            llms.txt
          </a>
          <button
            type="button"
            class="rounded-md p-2 text-muted hover:bg-canvas hover:text-ink"
            aria-label={dark() ? "Use light theme" : "Use dark theme"}
            onClick={() => {
              const next = !dark();
              setDark(next);
              localStorage.setItem("zelto:theme", next ? "dark" : "light");
            }}
          >
            <svg viewBox="0 0 20 20" class="size-5" fill="currentColor" aria-hidden="true">
              <Show
                when={dark()}
                fallback={<path d="M15.5 12.6A6.5 6.5 0 0 1 7.4 4.5a6.5 6.5 0 1 0 8.1 8.1Z" />}
              >
                <path d="M10 6a4 4 0 1 0 0 8 4 4 0 0 0 0-8Zm0-4 .9 2.2h-1.8L10 2Zm0 16-.9-2.2h1.8L10 18Zm8-8-2.2.9V9.1L18 10ZM2 10l2.2-.9v1.8L2 10Zm13.7-5.7-.9 2.2-1.3-1.3 2.2-.9ZM4.3 15.7l.9-2.2 1.3 1.3-2.2.9Zm11.4 0-2.2-.9 1.3-1.3.9 2.2ZM4.3 4.3l2.2.9-1.3 1.3-.9-2.2Z" />
              </Show>
            </svg>
          </button>
        </div>
      </header>

      <div class="mx-auto flex max-w-7xl">
        <nav
          aria-label="Documentation"
          class={`${menuOpen() ? "block" : "hidden"} fixed inset-x-0 top-14 bottom-0 z-20 overflow-y-auto bg-surface px-4 py-6 md:sticky md:block md:h-[calc(100vh-3.5rem)] md:w-64 md:shrink-0 md:border-r md:border-line`}
        >
          <For each={groups}>
            {(group) => (
              <div class="mb-6">
                <p class="mb-2 px-2 text-xs font-semibold tracking-wide text-muted uppercase">
                  {group.name}
                </p>
                <ul class="space-y-0.5">
                  <For each={group.pages}>
                    {(item) => (
                      <li>
                        <a
                          href={hrefOf(item.slug)}
                          aria-current={item.slug === slug() ? "page" : undefined}
                          class={`block rounded-md px-2 py-1.5 text-sm ${
                            item.slug === slug()
                              ? "bg-brand-soft font-medium text-brand"
                              : "text-ink/80 hover:bg-canvas hover:text-ink"
                          }`}
                        >
                          {item.title}
                        </a>
                      </li>
                    )}
                  </For>
                </ul>
              </div>
            )}
          </For>
        </nav>

        <main class="min-w-0 flex-1 px-5 py-10 md:px-8 xl:px-12">
          <Show
            when={known()}
            fallback={
              <div class="doc max-w-3xl">
                <h1>Page not found</h1>
                <p>
                  There is no page at <code>{location.pathname}</code>.{" "}
                  <a href={BASE}>Go to the start</a>.
                </p>
              </div>
            }
          >
            <article
              ref={(element) => {
                article = element;
              }}
              class="doc max-w-3xl"
              innerHTML={content().html}
            />
          </Show>
        </main>

        <aside class="sticky top-14 hidden h-[calc(100vh-3.5rem)] w-56 shrink-0 overflow-y-auto py-10 pr-4 xl:block">
          <Show when={(page()?.headings.filter((h) => h.depth === 2).length ?? 0) > 1}>
            <p class="mb-2 text-xs font-semibold tracking-wide text-muted uppercase">
              On this page
            </p>
            <ul class="space-y-1 border-l border-line text-sm">
              <For each={page()?.headings.filter((h) => h.depth === 2 || h.depth === 3)}>
                {(heading) => (
                  <li>
                    <a
                      href={`#${heading.id}`}
                      class={`-ml-px block border-l border-transparent py-0.5 text-muted hover:border-ink/40 hover:text-ink ${
                        heading.depth === 3 ? "pl-6" : "pl-3"
                      }`}
                    >
                      {heading.text}
                    </a>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </aside>
      </div>
    </div>
  );
}
