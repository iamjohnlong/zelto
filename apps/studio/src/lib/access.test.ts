import { describe, expect, test } from "vitest";
import { accessKey, isUsable } from "./access";

const access = accessKey({ membership: "m1:0", permissions: ["content:read", "content:update"] });
const kept = { token: "zlt_x", expiresAt: Date.now() + 60_000, access };

describe("a kept token", () => {
  test("is used again while the access is the same", () => {
    const same = accessKey({ membership: "m1:0", permissions: ["content:update", "content:read"] });
    expect(isUsable(kept, same, 10_000)).toBe(true);
  });

  test("isn't used after a role change, even back to a role with the same permissions", () => {
    const permissions = ["content:read", "content:update"];
    expect(isUsable(kept, accessKey({ membership: "m1:2", permissions }), 10_000)).toBe(false);
    expect(isUsable(kept, accessKey({ membership: null, permissions }), 10_000)).toBe(false);
  });

  test("isn't used once the role's permissions change", () => {
    const narrower = accessKey({ membership: "m1:0", permissions: ["content:read"] });
    expect(isUsable(kept, narrower, 10_000)).toBe(false);
  });

  test("isn't used shortly before it expires", () => {
    expect(isUsable(kept, access, 120_000)).toBe(false);
  });
});
