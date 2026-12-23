// Sidebar location: words, characters and reading time of the entry being edited, and how a
// search result for it could look. Live as the entry changes.
import type { JsonObject } from "@zelto/app-sdk";
import { el, mount, start, textOf, words } from "./common";

const sdk = await start();
const entry = sdk?.entry;
if (sdk && entry) {
  const perMinute =
    typeof sdk.config.wordsPerMinute === "number" && sdk.config.wordsPerMinute > 0
      ? sdk.config.wordsPerMinute
      : 220;
  const render = (data: JsonObject) => {
    const texts = Object.values(data).flatMap(textOf);
    const all = texts.join(" ");
    const count = words(all);
    const title = typeof data.title === "string" && data.title ? data.title : (texts[0] ?? "");
    const rest = texts
      .filter((text) => text !== title)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    const description = rest.length > 155 ? `${rest.slice(0, 152)}…` : rest;
    const slug = typeof data.slug === "string" ? data.slug : "";
    mount(
      el(
        "dl",
        { class: "stats" },
        el("div", {}, el("dt", {}, "Words"), el("dd", {}, String(count))),
        el("div", {}, el("dt", {}, "Characters"), el("dd", {}, String(all.length))),
        el(
          "div",
          {},
          el("dt", {}, "Reading"),
          el("dd", {}, `${Math.max(1, Math.ceil(count / perMinute))} min`),
        ),
      ),
      el(
        "div",
        { class: "serp", "aria-label": "Search result preview" },
        el("div", { class: "url" }, `example.com › ${slug || "…"}`),
        el("div", { class: "title" }, title || "Untitled"),
        el("div", { class: "muted" }, description || "No text yet."),
      ),
    );
  };
  render(entry.data() ?? {});
  sdk.on("entry.data", ({ data }) => render(data));
}
