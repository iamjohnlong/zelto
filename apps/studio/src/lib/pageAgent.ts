import type { RegisteredRouter, RouteIds } from "@tanstack/solid-router";
import {
  type AgentAction,
  type AgentComponent,
  agentTools,
  createAgent,
  registerTools,
} from "@ui-sdk/solid/agent";
import { t } from "~/i18n";

type RouteId = RouteIds<RegisteredRouter["routeTree"]>;

/**
 * The Studio's agent bridge (ui-sdk): what the Copilot uses to read and work the open page, and
 * what browsers with a built-in agent get through WebMCP (AI-10, docs/AI.md). Pressing a button,
 * changing a setting, or touching anything marked `data-agent-confirm` waits for the person.
 * Fields an agent changes are saved as the agent's, so they can be undone
 * (components/entries/agentEdits.ts).
 */

/** Asks the person; resolves with their answer. The Copilot panel provides it while open. */
type Ask = (question: string, signal: AbortSignal) => Promise<boolean>;
let ask: Ask | null = null;

export function setPageAgentAsk(next: Ask | null) {
  ask = next;
}

/**
 * Pages where a control may take effect as soon as it changes: Organization, Account and a
 * project's Settings, by route id (the URL can be written in more than one way).
 */
const SETTINGS_ROUTES: readonly RouteId[] = [
  "/_authed/organization",
  "/_authed/account",
  "/_authed/projects/$slug/settings",
];

/** The ids of the routes on screen, outermost first; the signed-in layout provides them. */
let shownRoutes: (() => readonly string[]) | null = null;

export function setPageAgentRoutes(next: (() => readonly string[]) | null) {
  shownRoutes = next;
}

/** Whether a settings page is on screen; also when nothing says which page is. */
export const onSettingsPage = (routes: readonly string[] | undefined) =>
  !routes || routes.some((id) => SETTINGS_ROUTES.some((settings) => settings === id));

type Names = Partial<Record<string, true>>;

/** Fields a person types into: what's typed there waits for their own Save or Enter. */
const TEXT_FIELDS: Names = {
  input: true,
  textarea: true,
  "password-input": true,
  "number-input": true,
};
const TEXT_ACTIONS: Names = { setValue: true, clear: true, increment: true, decrement: true };

/** Actions that only show something: searching or paging in a list, unfolding it. */
const VIEW_ACTIONS: Names = {
  setQuery: true,
  setMonth: true,
  setPages: true,
  setExpanded: true,
  expand: true,
  collapse: true,
  expandAll: true,
  collapseAll: true,
  setSnapPoint: true,
  setLayout: true,
  setVisible: true,
  toggleVisible: true,
  pause: true,
};

/** Components that only choose which part of the page shows, and how that's asked of them. */
const VIEW_COMPONENTS: Names = {
  tabs: true,
  accordion: true,
  collapsible: true,
  "navigation-menu": true,
  pagination: true,
  carousel: true,
};
const TURNING_ACTIONS: Names = {
  setValue: true,
  setPage: true,
  next: true,
  previous: true,
  first: true,
  last: true,
  open: true,
  close: true,
  toggle: true,
  openAll: true,
  closeAll: true,
};

/** Controls that hold a value to pick. Off the settings pages, picking one is a form's or a draft's. */
const PICKERS: Names = {
  autocomplete: true,
  calendar: true,
  checkbox: true,
  "color-picker": true,
  combobox: true,
  "date-input": true,
  "date-picker": true,
  "file-input": true,
  "image-cropper": true,
  listbox: true,
  "otp-input": true,
  radio: true,
  rating: true,
  "segmented-control": true,
  select: true,
  slider: true,
  switch: true,
  "time-input": true,
  toggle: true,
  "token-input": true,
  tree: true,
  "trigger-menu": true,
};
const PICK_ACTIONS: Names = {
  setValue: true,
  setChecked: true,
  setPressed: true,
  setAll: true,
  select: true,
  selectAll: true,
  toggle: true,
  clear: true,
  previous: true,
  next: true,
  insert: true,
  removeToken: true,
  removeFile: true,
  setCrop: true,
  setZoom: true,
  rotate: true,
  flip: true,
};

const isPlain = (value: unknown): boolean =>
  value === null ||
  typeof value !== "object" ||
  (Array.isArray(value) && value.every((item) => item === null || typeof item !== "object"));

/** Whether `step` opens or closes something and says nothing more: ui-sdk passes arguments on. */
function onlyOpensOrCloses({ component, action, args }: AgentAction): boolean {
  const open =
    action === "setOpen" && args.length === 1
      ? args[0]
      : args.length === 0
        ? (
            { open: true, show: true, close: false, hide: false } as Partial<
              Record<string, boolean>
            >
          )[action]
        : undefined;
  // Closing a confirmation without an answer cancels it.
  return component === "alert-dialog" ? open === false : typeof open === "boolean";
}

/**
 * Whether `step` may run without a yes: it reads, opens, closes or looks around, types into a
 * field, or, off the settings pages, picks a value. Anything else asks, so an action or an
 * argument this doesn't know does too.
 */
function isHarmless(step: AgentAction, settings: boolean): boolean {
  const { component, action, args } = step;
  if (action === "expect" || onlyOpensOrCloses(step)) return true;
  // One value at most, and only a `set…` takes one with parts, like a date range.
  if (args.length > 1 || (args.length === 1 && !/^set[A-Z]/.test(action) && !isPlain(args[0]))) {
    return false;
  }
  if (VIEW_ACTIONS[action]) return true;
  if (VIEW_COMPONENTS[component]) return TURNING_ACTIONS[action] === true;
  if (TEXT_FIELDS[component]) return TEXT_ACTIONS[action] === true;
  return !settings && PICKERS[component] === true && PICK_ACTIONS[action] === true;
}

// i18n-ignore: what ui-sdk puts in `step.confirm` for a `data-agent-confirm` without a value
const UNWORDED_MARK = "This needs a person.";

/**
 * What to ask the person before `step` runs, or null when it may just run. Presses and controls
 * marked `data-agent-confirm` always ask, and so does any step that isn't known to be harmless.
 * On a settings page (`settings`) picking a value asks too, in its drawers and dialogs as well,
 * since a select or a switch there may save at once. `labelOf` names an item by its value.
 */
export function questionFor(
  step: AgentAction,
  options: { who: string; settings: boolean; labelOf?: (value: unknown) => string | undefined },
): string | null {
  const press = step.action === "press";
  if (!press && !step.confirm && isHarmless(step, options.settings)) return null;
  const question = press
    ? pressQuestion(step, options.who)
    : changeQuestion(step, options.who, options.labelOf);
  // A mark without words of its own reads as ui-sdk's, which says nothing more.
  return step.confirm && step.confirm !== UNWORDED_MARK ? `${question} ${step.confirm}` : question;
}

const fold = (text: string) =>
  text.normalize("NFKD").replace(/\p{M}/gu, "").replace(/\s+/g, " ").trim().toLowerCase();

/**
 * The step with the text of the button it presses as the page has it. ui-sdk also takes text that
 * only resembles a button's, which the person would be asked about in the agent's words: such a
 * step is refused with the buttons there are, and one for a closed menu with how to open it.
 */
export function pressStep(
  step: AgentAction,
  component: Pick<AgentComponent, "buttons" | "actions"> | undefined,
): AgentAction {
  const [text] = step.args;
  if (typeof text !== "string") return step;
  const name = step.label ?? t("pageAgent.thisControl");
  const buttons = component?.buttons ?? [];
  const button = buttons.find((candidate) => fold(candidate) === fold(text));
  if (button !== undefined) return { ...step, args: [button] };
  if (buttons.length > 0) {
    throw new Error(
      t("pageAgent.noSuchButton", { button: text, name, buttons: buttons.join(", ") }),
    );
  }
  if (!component || component.actions.includes("setOpen")) {
    throw new Error(t("pageAgent.openItFirst", { name }));
  }
  // A button of its own: there's nothing else in it to press.
  return { ...step, args: [] };
}

/** The button a step presses, and the menu or row it's in. */
function pressQuestion(step: AgentAction, who: string): string {
  const button = typeof step.args[0] === "string" ? step.args[0] : undefined;
  const name =
    button && step.label && button !== step.label
      ? t("pageAgent.buttonOf", { button, name: step.label })
      : (step.label ?? button ?? t("pageAgent.thisButton"));
  return t("pageAgent.wantsToPress", { who, name });
}

/** The change a step makes, in words: the control and its new value. */
function changeQuestion(
  step: AgentAction,
  who: string,
  labelOf: (value: unknown) => string | undefined = () => undefined,
): string {
  const name = step.label ?? t("pageAgent.thisControl");
  const [value] = step.args;
  const answer = step.args
    .map((arg) => (typeof arg === "object" && arg !== null && "returnValue" in arg ? arg : null))
    .find((arg) => arg !== null)?.returnValue;
  if (answer !== undefined) return t("pageAgent.wantsToAnswer", { who, name, value: `${answer}` });
  if (typeof value === "boolean" && (step.action === "setChecked" || step.action === "setPressed"))
    return value
      ? t("pageAgent.wantsToTurnOn", { who, name })
      : t("pageAgent.wantsToTurnOff", { who, name });
  const words = step.args
    .flat()
    .filter((item) => item !== undefined && item !== null && item !== "")
    .map((item) => labelOf(item) ?? (typeof item === "object" ? JSON.stringify(item) : `${item}`));
  if (words.length > 0) return t("pageAgent.wantsToSet", { who, name, value: words.join(", ") });
  return step.action === "clear" || step.action === "setValue"
    ? t("pageAgent.wantsToClear", { who, name })
    : t("pageAgent.wantsToChange", { who, name });
}

/**
 * The component a step names, with its items that match `text`. Read through a bridge of its own:
 * the one running the step answers nothing else until the person has.
 */
async function componentOf(step: AgentAction, text?: string): Promise<AgentComponent | undefined> {
  reader ??= createAgent({ allow: () => false });
  const found = await reader.query({ within: step.ref, ...(text === undefined ? {} : { text }) });
  return "error" in found ? undefined : found[0];
}

/** The labels of the items a step chooses, by value. */
async function itemLabels(step: AgentAction): Promise<Map<string, string>> {
  const labels = new Map<string, string>();
  for (const value of [step.args[0]].flat()) {
    if (typeof value !== "string") continue;
    const component = await componentOf(step, value);
    const item = component?.items?.find((candidate) => candidate.value === value);
    if (item) labels.set(value, item.label);
  }
  return labels;
}

/** Asks about `step` when it needs a yes. */
async function permit(
  step: AgentAction,
  who: string,
  answer: (question: string) => boolean | Promise<boolean>,
): Promise<boolean> {
  const settings = onSettingsPage(shownRoutes?.());
  const ask = (named: AgentAction, labelOf?: (value: unknown) => string | undefined) =>
    questionFor(named, { who, settings, ...(labelOf ? { labelOf } : {}) });
  const question = ask(step);
  if (question === null) return true;
  if (step.action === "press") {
    return await answer(ask(pressStep(step, await componentOf(step))) ?? question);
  }
  const labels = await itemLabels(step);
  const labelOf = (value: unknown) => labels.get(String(value));
  return await answer(ask(step, labelOf) ?? question);
}

// ui-sdk doesn't name the bridge's type; `registerTools` takes the whole of it.
type Bridge = ReturnType<typeof createAgent>;
let bridge: Bridge | undefined;
let reader: Bridge | undefined;
/** Calls the Copilot is making through the bridge; others come from the browser's agent. */
let copilotCalls = 0;

/** The bridge, created on first use in the browser: it finds the components already on the page and hears new ones. */
function pageBridge(): Bridge {
  bridge ??= createAgent({
    // The browser agent's steps are decided by `registerWebMcp`'s own `allow`, which runs next.
    allow: (step, { signal }) =>
      copilotCalls === 0 ||
      permit(step, t("pageAgent.theCopilot"), (question) => ask?.(question, signal) ?? false),
  });
  return bridge;
}

/** The tools the Copilot may call on the page: their names, descriptions and input schemas. */
export const PAGE_TOOLS = agentTools.map(({ name, description, inputSchema }) => ({
  name,
  description,
  inputSchema,
}));

/** Runs one of the page tools for the Copilot. */
export async function runPageTool(name: string, input: unknown): Promise<unknown> {
  const page = pageBridge();
  copilotCalls += 1;
  try {
    switch (name) {
      case "snapshot":
        return page.snapshot();
      // The model's input is checked by the bridge, which reports a bad step in its result.
      case "act":
        return await page.act(input as never);
      case "query":
        return await page.query(input as never);
      default:
        return { error: t("pageAgent.noPageTool", { name }) };
    }
  } finally {
    copilotCalls -= 1;
  }
}

/**
 * Offers the bridge's tools to the browser's own agent through WebMCP
 * (`document.modelContext.registerTool`, https://webmachinelearning.github.io/webmcp/), where
 * the browser has it; elsewhere it does nothing. The browser's agent isn't ours, so its
 * steps ask the person, in the Copilot panel when it's open and else in a dialog.
 * Returns a function that unregisters the tools.
 */
export function registerWebMcp(): () => void {
  if (typeof document === "undefined" || !("modelContext" in document)) return () => {};
  return registerTools(pageBridge(), {
    allow: (step, { signal }) =>
      permit(
        step,
        t("pageAgent.aBrowserAgent"),
        (question) => ask?.(question, signal) ?? window.confirm(question),
      ),
  });
}
