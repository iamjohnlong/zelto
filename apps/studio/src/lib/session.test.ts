import { beforeEach, describe, expect, test, vi } from "vitest";
import { forgetPerson, rememberPerson } from "./session";

/** A `Storage` in memory. */
function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    key: (index) => [...items.keys()][index] ?? null,
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
    clear: () => items.clear(),
  };
}

const keysOf = (storage: Storage) =>
  Array.from({ length: storage.length }, (_, index) => storage.key(index)).sort();

beforeEach(() => {
  vi.stubGlobal("sessionStorage", memoryStorage());
  vi.stubGlobal("localStorage", memoryStorage());
  sessionStorage.setItem("zelto:preview:env1", "token");
  sessionStorage.setItem("zelto:playground:project1:tokens", "{}");
  localStorage.setItem("zelto:playground:project1:drafts", "{}");
  localStorage.setItem("zelto:recent:env1", "[]");
  localStorage.setItem("zelto:theme", "dark");
  localStorage.setItem("zelto:lang", "de");
  localStorage.setItem("another-app", "1");
});

describe("what the browser keeps for a person", () => {
  test("goes when their session ends, except the theme and the language", () => {
    rememberPerson("ada");
    forgetPerson();
    expect(keysOf(sessionStorage)).toEqual([]);
    expect(keysOf(localStorage)).toEqual(["another-app", "zelto:lang", "zelto:theme"]);
  });

  test("stays while the same person is signed in", () => {
    expect(rememberPerson("ada")).toBe(false);
    expect(rememberPerson("ada")).toBe(false);
    expect(sessionStorage.getItem("zelto:preview:env1")).toBe("token");
  });

  test("goes when someone else signs in", () => {
    rememberPerson("ada");
    expect(rememberPerson("grace")).toBe(true);
    expect(sessionStorage.getItem("zelto:preview:env1")).toBeNull();
    expect(localStorage.getItem("zelto:playground:project1:drafts")).toBeNull();
    expect(localStorage.getItem("zelto:theme")).toBe("dark");
    expect(rememberPerson("grace")).toBe(false);
  });
});
