import { describe, expect, it } from "vitest";
import { movesOrigin, sameOrigin } from "./origin";

describe("origins", () => {
  it("compare scheme, host and port, not the path", () => {
    expect(sameOrigin("https://a.example/x", "https://A.example:443/y?z")).toBe(true);
    expect(sameOrigin("https://a.example", "http://a.example")).toBe(false);
    expect(sameOrigin("https://a.example", "https://a.example:8443")).toBe(false);
    expect(sameOrigin("https://a.example", "https://a.example.evil.example")).toBe(false);
    expect(sameOrigin("not a url", "not a url")).toBe(false);
  });

  it("move when an address gets an origin that wasn't there before", () => {
    const from = ["https://api.example/v1", "https://login.example/token"];
    expect(movesOrigin(from, ["https://api.example/v2", undefined])).toBe(false);
    expect(movesOrigin(from, ["https://api.example/v1", "https://other.example/token"])).toBe(true);
    // An address given where there was none has no origin a secret was saved for.
    expect(movesOrigin([undefined], ["https://api.example"])).toBe(true);
    expect(movesOrigin(from, ["", null])).toBe(false);
  });
});
