import type { AgentAction } from "@ui-sdk/solid/agent";
import { describe, expect, test, vi } from "vitest";
import { formatMessage } from "~/i18n/format";
import { en, type MessageKey } from "~/i18n/locales/en";

vi.mock("~/i18n", () => ({
  t: (key: MessageKey, values?: Record<string, string>) => formatMessage(en[key], "en", values),
}));

const { onSettingsPage, pressStep, questionFor } = await import("./pageAgent");

const step = (action: Partial<AgentAction>): AgentAction => ({
  ref: "c1",
  component: "select",
  label: "Role of ada",
  action: "setValue",
  args: ["role1"],
  ...action,
});
const ask = (action: Partial<AgentAction>, page: "settings" | "content" = "settings") =>
  questionFor(step(action), {
    who: "The Copilot",
    settings: page === "settings",
    labelOf: (value) => (value === "role1" ? "Admin" : undefined),
  });

describe("what an agent's step asks the person", () => {
  test("a changed setting names the control and its new value", () => {
    expect(ask({})).toBe("The Copilot wants to set “Role of ada” to “Admin”.");
    expect(ask({ args: [["role1", "other"]] })).toBe(
      "The Copilot wants to set “Role of ada” to “Admin, other”.",
    );
    const lockdown = { component: "switch", action: "setChecked", label: "Lockdown" };
    expect(ask({ ...lockdown, args: [true] })).toBe("The Copilot wants to turn on “Lockdown”.");
    expect(ask({ ...lockdown, args: [false] })).toBe("The Copilot wants to turn off “Lockdown”.");
    expect(ask({ action: "clear", args: [] })).toBe("The Copilot wants to clear “Role of ada”.");
  });

  test("the routes on screen say whether it's a settings page", () => {
    const project = ["__root__", "/_authed", "/_authed/projects/$slug"];
    for (const id of [
      "/_authed/organization",
      "/_authed/account",
      "/_authed/projects/$slug/settings",
    ]) {
      expect(onSettingsPage([...project, id])).toBe(true);
    }
    expect(onSettingsPage([...project, "/_authed/projects/$slug/assets"])).toBe(false);
    // Nothing says which page it is: as on a settings page.
    expect(onSettingsPage(undefined)).toBe(true);
  });

  test("typing, opening and looking around never ask", () => {
    for (const page of ["settings", "content"] as const) {
      for (const component of ["input", "textarea", "password-input", "number-input"]) {
        expect(ask({ component, args: ["text"] }, page)).toBeNull();
      }
      for (const component of ["select", "menu", "dialog", "drawer", "popover"]) {
        expect(ask({ component, action: "setOpen", args: [true] }, page)).toBeNull();
        expect(ask({ component, action: "setOpen", args: [false] }, page)).toBeNull();
        for (const action of ["open", "show", "close", "hide"]) {
          expect(ask({ component, action, args: [] }, page)).toBeNull();
        }
      }
      expect(ask({ component: "tabs", args: ["debug"] }, page)).toBeNull();
      expect(ask({ component: "accordion", action: "open", args: ["more"] }, page)).toBeNull();
      expect(ask({ component: "combobox", action: "setQuery", args: ["a"] }, page)).toBeNull();
      expect(ask({ action: "expect", args: ["Admin"] }, page)).toBeNull();
    }
  });

  test("picking a value on a content page doesn't ask", () => {
    expect(ask({}, "content")).toBeNull();
    expect(ask({ args: [["a", "b"]] }, "content")).toBeNull();
    expect(
      ask({ component: "checkbox", action: "setChecked", args: [true] }, "content"),
    ).toBeNull();
    expect(
      ask({ component: "date-picker", args: [{ start: "2026-01-01", end: null }] }, "content"),
    ).toBeNull();
    expect(ask({ component: "number-input", action: "increment", args: [] }, "content")).toBeNull();
  });

  test("answering a confirmation asks on every page, canceling it doesn't", () => {
    const dialog = { label: "Delete 3 files?" };
    const yes = { returnValue: "confirm" };
    for (const page of ["settings", "content"] as const) {
      for (const component of ["alert-dialog", "dialog", "drawer"]) {
        for (const [action, args] of [
          ["close", [yes]],
          ["hide", [yes]],
          ["toggle", [yes]],
          ["open", [{ payload: {} }]],
          ["setOpen", [false, yes]],
        ] as const) {
          expect(ask({ ...dialog, component, action, args: [...args] }, page)).not.toBeNull();
        }
      }
      const alert = { ...dialog, component: "alert-dialog" };
      expect(ask({ ...alert, action: "close", args: [yes] }, page)).toBe(
        "The Copilot wants to answer “Delete 3 files?” with “confirm”.",
      );
      expect(ask({ ...alert, action: "setOpen", args: [false, yes] }, page)).toBe(
        "The Copilot wants to answer “Delete 3 files?” with “confirm”.",
      );
      for (const [action, args] of [
        ["setOpen", [true]],
        ["open", []],
        ["toggle", []],
      ] as const) {
        expect(ask({ ...alert, action, args: [...args] }, page)).not.toBeNull();
      }
      expect(ask({ ...alert, action: "setOpen", args: [false] }, page)).toBeNull();
      expect(ask({ ...alert, action: "close", args: [] }, page)).toBeNull();
    }
  });

  test("a component, an action or an argument it doesn't know asks on every page", () => {
    for (const page of ["settings", "content"] as const) {
      expect(ask({ component: "board", action: "moveCard", args: ["a", "b"] }, page)).toBe(
        "The Copilot wants to set “Role of ada” to “a, b”.",
      );
      expect(ask({ component: "command", action: "run", args: ["publish"] }, page)).not.toBeNull();
      expect(ask({ args: ["role1", { reason: "x" }] }, page)).not.toBeNull();
      expect(ask({ action: "clear", args: [{ reason: "x" }] }, page)).not.toBeNull();
      expect(ask({ component: "input", action: "submit", args: [] }, page)).not.toBeNull();
    }
  });

  test("a marked control asks everywhere, typing into it too", () => {
    expect(ask({ confirm: "This changes who can open the file." }, "content")).toBe(
      "The Copilot wants to set “Role of ada” to “Admin”. This changes who can open the file.",
    );
    const search = { component: "input", label: "Search records", args: ["lamp"] };
    expect(ask({ ...search, confirm: "It's sent to the source." }, "content")).toBe(
      "The Copilot wants to set “Search records” to “lamp”. It's sent to the source.",
    );
  });

  test("typing in the command menu asks once its text goes to a provider", () => {
    const search = { component: "command", label: "Search the project", action: "setQuery" };
    expect(ask({ ...search, args: ["lamps"] }, "content")).toBeNull();
    expect(ask({ ...search, args: ["lamps"], confirm: "It's sent on." }, "content")).toBe(
      "The Copilot wants to set “Search the project” to “lamps”. It's sent on.",
    );
  });

  test("a press asks on every page and names the button", () => {
    const press = { component: "menu", action: "press", label: "Actions for ada" };
    expect(ask({ ...press, args: ["Remove"] }, "content")).toBe(
      "The Copilot wants to press “Remove (Actions for ada)”.",
    );
    expect(ask({ ...press, args: [], label: "Save" }, "content")).toBe(
      "The Copilot wants to press “Save”.",
    );
    expect(ask({ ...press, args: ["Remove"], confirm: "This needs a person." })).toBe(
      "The Copilot wants to press “Remove (Actions for ada)”.",
    );
  });
});

describe("the button a press is asked about", () => {
  const press = (text: string) =>
    step({ component: "menu", action: "press", label: "Actions for ada", args: [text] });
  const menu = { actions: ["setOpen", "press"], buttons: ["Reactivate account", "Löschen"] };

  test("is one of the component's own, as the page writes it", () => {
    expect(pressStep(press("reactivate  ACCOUNT"), menu).args).toEqual(["Reactivate account"]);
    expect(pressStep(press("loschen"), menu).args).toEqual(["Löschen"]);
  });

  test("isn't guessed from text that only resembles it", () => {
    for (const text of ["Reactivate the reminder email for this account", "Reactivate", ""]) {
      expect(() => pressStep(press(text), menu)).toThrow(/Reactivate account, Löschen/);
    }
  });

  test("needs its menu open", () => {
    expect(() => pressStep(press("Remove"), { actions: ["setOpen", "press"] })).toThrow(/first/);
    expect(() => pressStep(press("Remove"), undefined)).toThrow(/first/);
  });

  test("is the component itself when it's a button", () => {
    const button = step({ component: "button", action: "press", label: "Save", args: ["Store"] });
    expect(pressStep(button, { actions: ["press"] }).args).toEqual([]);
    expect(pressStep({ ...button, args: [] }, { actions: ["press"] }).args).toEqual([]);
  });
});
