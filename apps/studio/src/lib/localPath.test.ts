import { describe, expect, it } from "vitest";
import { localPath } from "./localPath";

describe("localPath", () => {
  it("keeps paths inside the Studio", () => {
    for (const path of ["/", "/projects", "/invite/inv_a-b_c", "/projects/demo?env=main#top"]) {
      expect(localPath(path)).toBe(path);
    }
  });

  it("refuses what a browser reads as another site, or as no path", () => {
    for (const path of [
      undefined,
      "",
      "projects",
      "https://other.example/",
      "//other.example",
      "/\\other.example",
      "/\t/other.example",
      "/\n/other.example",
      "\\\\other.example",
      "javascript:alert(1)",
    ]) {
      expect(localPath(path)).toBeUndefined();
    }
  });

  it("never returns a path that starts with two slashes", () => {
    expect(localPath("/.//other.example")).toBe("/other.example");
  });
});
