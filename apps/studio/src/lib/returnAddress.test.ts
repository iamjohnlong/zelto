import { describe, expect, test } from "vitest";
import { returnAddress } from "./returnAddress";

describe("returnAddress", () => {
  test("names a website by its host, whatever the address puts around it", () => {
    expect(returnAddress("https://claude.ai/api/callback")).toEqual({
      kind: "website",
      host: "claude.ai",
    });
    expect(returnAddress("https://claude.ai@other.example:8443/claude.ai")).toEqual({
      kind: "website",
      host: "other.example:8443",
    });
    expect(returnAddress("https://localhost.other.example/")).toEqual({
      kind: "website",
      host: "localhost.other.example",
    });
  });

  test("recognizes this computer in every loopback spelling", () => {
    for (const uri of [
      "http://localhost:3334/callback",
      "http://127.0.0.1:53211/",
      "http://127.8.0.1/",
      "http://[::1]:9000/callback",
    ]) {
      expect(returnAddress(uri)).toEqual({ kind: "thisComputer" });
    }
  });

  test("shows the scheme of an app link", () => {
    expect(returnAddress("cursor://anysphere.cursor/callback")).toEqual({
      kind: "scheme",
      scheme: "cursor://",
    });
  });
});
