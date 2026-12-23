import { vercelStegaCombine, vercelStegaDecode } from "@vercel/stega";
import { describe, expect, it } from "vitest";
import {
  clean,
  decodeSources,
  encodeSource,
  hasStega,
  isStegaField,
  parseSourceHref,
  type SourceRef,
  STEGA_ORIGIN,
  sourceHref,
  split,
} from "./stega";

const ref: SourceRef = {
  studio: "https://studio.example.com",
  project: "demo",
  environment: "main",
  model: "Page",
  entry: "k17abc123",
  path: "blocks[2].heading",
  locale: "de-AT",
};

describe("stega", () => {
  it("round-trips a source through text, leaving the visible text alone", () => {
    const encoded = encodeSource("Hallo Welt", ref);
    expect(encoded).not.toBe("Hallo Welt");
    expect(encoded.startsWith("Hallo Welt")).toBe(true);
    expect(split(encoded).cleaned).toBe("Hallo Welt");
    expect(clean(encoded)).toBe("Hallo Welt");
    expect(decodeSources(encoded)).toEqual([ref]);
  });

  it("writes Vercel Content Link's payload: an origin and the Studio URL of the field", () => {
    const payload = vercelStegaDecode(encodeSource("Title", ref));
    expect(payload).toEqual({
      origin: STEGA_ORIGIN,
      href: "https://studio.example.com/projects/demo/content/Page/k17abc123?env=main&locale=de-AT&focus=blocks%5B2%5D.heading",
    });
  });

  it("keeps a Studio under a sub-path", () => {
    const nested = { ...ref, studio: "https://example.com/cms" };
    expect(parseSourceHref(sourceHref(nested))).toEqual(nested);
  });

  it("decodes every source in a text that joins several values", () => {
    const other = { ...ref, path: "blocks[2].subheading" };
    const text = `${encodeSource("One", ref)} and ${encodeSource("two", other)}`;
    expect(decodeSources(text)).toEqual([ref, other]);
    expect(clean(text)).toBe("One and two");
  });

  it("leaves empty strings, URLs and ISO dates unencoded", () => {
    expect(encodeSource("", ref)).toBe("");
    expect(encodeSource("https://example.com/a", ref)).toBe("https://example.com/a");
    expect(encodeSource("2026-12-08", ref)).toBe("2026-12-08");
  });

  it("replaces stega the text already carries with its own", () => {
    const other = { ...ref, studio: "https://other.example" };
    const typed = `${encodeSource("One", other)} two${encodeSource(" three", other)}`;
    const encoded = encodeSource(typed, ref);
    expect(decodeSources(encoded)).toEqual([ref]);
    expect(clean(encoded)).toBe("One two three");
    // Also where no source is added.
    const { encoded: marker } = split(typed);
    expect(encodeSource(marker, ref)).toBe("");
    expect(encodeSource(`https://example.com/a${marker}`, ref)).toBe("https://example.com/a");
    // Emoji joined by a zero-width character stay whole.
    expect(clean(encodeSource("👩‍👩‍👧 family", ref))).toBe("👩‍👩‍👧 family");
  });

  it("skips invisible characters that aren't stega", () => {
    const stray = "a\u200b\u200b\u200b\u200b\u200bb";
    expect(decodeSources(stray)).toEqual([]);
    expect(decodeSources(`${stray} ${encodeSource("Title", ref)}`)).toEqual([ref]);
  });

  it("reads only web addresses as Studio URLs", () => {
    const { href } = new URL(sourceHref(ref));
    expect(parseSourceHref(href)).toEqual(ref);
    expect(parseSourceHref(href.replace("https:", "app:"))).toBeNull();
    expect(parseSourceHref(href.replace("/demo/", "/%zz/"))).toBeNull();
  });

  it("ignores other tools' payloads and text without stega", () => {
    expect(hasStega("plain")).toBe(false);
    const foreign = vercelStegaCombine("y", { origin: "sanity.io", href: sourceHref(ref) });
    expect(hasStega(foreign)).toBe(true);
    expect(decodeSources(foreign)).toEqual([]);
    expect(parseSourceHref("https://example.com/not/a/studio/url")).toBeNull();
  });

  it("cleans nested values", () => {
    const value = { a: [encodeSource("x", ref)], b: { c: encodeSource("y", ref) }, n: 3 };
    expect(clean(value)).toEqual({ a: ["x"], b: { c: "y" }, n: 3 });
  });

  it("encodes plain text types only, and honours the field opt-out", () => {
    for (const type of ["string", "text", "markdown"]) expect(isStegaField({ type })).toBe(true);
    for (const type of [
      "slug",
      "url",
      "email",
      "color",
      "json",
      "enum",
      "int",
      "date",
      "richText",
    ]) {
      expect(isStegaField({ type })).toBe(false);
    }
    expect(isStegaField({ type: "string", config: { stega: false } })).toBe(false);
    expect(isStegaField({ type: "string", config: { stega: true } })).toBe(true);
  });
});
