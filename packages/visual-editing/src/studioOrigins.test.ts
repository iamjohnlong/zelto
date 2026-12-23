import { describe, expect, it } from "vitest";
import { encodeSource, type SourceRef } from "./stega";
import { sourceIn, studioOriginSet } from "./studioOrigins";

const ref: SourceRef = {
  studio: "https://studio.example.com",
  project: "demo",
  environment: "main",
  model: "Page",
  entry: "k17abc123",
  path: "title",
  locale: "en",
};

describe("studio origins", () => {
  const allowed = studioOriginSet(["https://studio.example.com/"]);

  it("takes sources of the page's own Studio, also under a path", () => {
    expect(sourceIn(encodeSource("Title", ref), allowed)).toEqual(ref);
    const nested = { ...ref, studio: "https://studio.example.com/cms" };
    expect(sourceIn(encodeSource("Title", nested), allowed)).toEqual(nested);
  });

  it("skips sources of any other origin, wherever they stand in the text", () => {
    for (const studio of [
      "https://other.example",
      "http://studio.example.com",
      "https://studio.example.com:8443",
      "https://studio.example.com.other.example",
    ]) {
      const other = encodeSource("One", { ...ref, studio });
      expect(sourceIn(other, allowed), studio).toBeNull();
      expect(sourceIn(`${other} ${encodeSource("two", ref)}`, allowed), studio).toEqual(ref);
    }
  });

  it("takes the first source when the page doesn't say which Studio is its own", () => {
    expect(sourceIn(encodeSource("Title", ref), null)).toEqual(ref);
    expect(sourceIn("Title", null)).toBeNull();
  });

  it("refuses a Studio address that isn't a URL", () => {
    expect(() => studioOriginSet(["studio.example.com"])).toThrow();
  });
});
