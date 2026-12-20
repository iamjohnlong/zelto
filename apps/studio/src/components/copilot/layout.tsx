import type { JSX } from "@solidjs/web";
import { useQuery } from "@tanstack/solid-query";
import { toast } from "@ui-sdk/solid/toast";
import { convexQuery, useConvexMutation } from "@zelto/convex-solid";
import { Icon, Kbd } from "@zelto/ui";
import {
  type Accessor,
  createContext,
  createSignal,
  For,
  flush,
  Match,
  onCleanup,
  onSettled,
  Show,
  Switch,
  useContext,
} from "solid-js";
import { t } from "~/i18n";
import { api } from "~/lib/convex";
import type { AppError } from "~/lib/errors";
import { toAppError } from "~/lib/errors";

/**
 * Where the Copilot shows, and switching it: the person's choice of layout (kept with them,
 * convex/preferences.ts), whether it's open, and the picker, shortcuts and confirmation that
 * change it. Copilot.tsx draws the layouts.
 *
 * Shortcuts, from anywhere in a project: ⌘J opens or closes the Copilot, ⌥1–⌥5 switch to a
 * layout and ⌥\ to the next. A switch morphs the Copilot's surface (each layout gives it the
 * `copilot` view-transition name) from its old place to its new one.
 */

export type CopilotLayout = "docked" | "floating" | "inline" | "command" | "writing";

export const LAYOUTS: CopilotLayout[] = ["docked", "floating", "inline", "command", "writing"];
const DEFAULT_LAYOUT: CopilotLayout = "docked";
/** The last layout this browser saw, so the first paint doesn't wait for the server. */
const CACHE_KEY = "zelto:copilot-layout";
/** A hovered or focused layout in the picker shows after this long, so passing over doesn't flash. */
const PREVIEW_DELAY_MS = 160;
const NOTICE_MS = 1400;

/** The Copilot's surface in every layout carries this view-transition name. */
export const COPILOT_SURFACE = "[view-transition-name:copilot]";

const LAYOUT_TEXT: Record<
  CopilotLayout,
  { short: () => string; name: () => string; pitch: () => string }
> = {
  docked: {
    short: () => t("copilotLayout.dockedShort"),
    name: () => t("copilotLayout.dockedName"),
    pitch: () => t("copilotLayout.dockedPitch"),
  },
  floating: {
    short: () => t("copilotLayout.floatingShort"),
    name: () => t("copilotLayout.floatingName"),
    pitch: () => t("copilotLayout.floatingPitch"),
  },
  inline: {
    short: () => t("copilotLayout.inlineShort"),
    name: () => t("copilotLayout.inlineName"),
    pitch: () => t("copilotLayout.inlinePitch"),
  },
  command: {
    short: () => t("copilotLayout.commandShort"),
    name: () => t("copilotLayout.commandName"),
    pitch: () => t("copilotLayout.commandPitch"),
  },
  writing: {
    short: () => t("copilotLayout.writingShort"),
    name: () => t("copilotLayout.writingName"),
    pitch: () => t("copilotLayout.writingPitch"),
  },
};

export const layoutName = (layout: CopilotLayout) => LAYOUT_TEXT[layout].name();
// i18n-ignore: keyboard shortcuts
const shortcutOf = (layout: CopilotLayout) => `⌥${LAYOUTS.indexOf(layout) + 1}`;

/**
 * What a conversation keeps across layouts: one layout's surface goes and the next comes, and
 * the draft message and what's been answered or shown carry over (Copilot.tsx).
 */
export interface CopilotSessionStore {
  text: Accessor<string>;
  setText: (text: string) => void;
  limited: Accessor<AppError | null>;
  setLimited: (error: AppError | null) => void;
  /** The model ref picked for the next message (convex/aiModels.ts); null keeps the current one. */
  model: Accessor<string | null>;
  setModel: (ref: string | null) => void;
  /** Page tool calls already run. */
  handled: Set<string>;
  /** Answers to a step's calls, sent once every call of it has one. */
  answers: Map<string, { toolCallId: string; tool: string; output: unknown }>;
  /** Edits already put into an open editor; null until the first conversation load. */
  shown: { ids: Set<string> | null };
}

interface CopilotUi {
  /** The layout showing: the one previewed in the picker, else the chosen one. */
  layout: Accessor<CopilotLayout>;
  chosen: Accessor<CopilotLayout>;
  open: Accessor<boolean>;
  setOpen: (open: boolean) => void;
  /** Switches to a layout and keeps it; `notice` confirms it (for shortcuts). */
  choose: (layout: CopilotLayout, notice?: boolean) => void;
  pickerOpen: Accessor<boolean>;
  openPicker: () => void;
  session: CopilotSessionStore;
}

const CopilotContext = createContext<CopilotUi>();

export function useCopilot() {
  const copilot = useContext(CopilotContext);
  if (!copilot) throw new Error("useCopilot outside CopilotProvider");
  return copilot;
}

/** Runs a layout change as a view transition, so the Copilot moves instead of jumping. */
function morph(update: () => void) {
  if (
    !document.startViewTransition ||
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  ) {
    update();
    return;
  }
  document.startViewTransition(() => {
    update();
    flush();
  });
}

const readCache = (): CopilotLayout | null => {
  const stored = localStorage.getItem(CACHE_KEY);
  return LAYOUTS.find((layout) => layout === stored) ?? null;
};

export function CopilotProvider(props: { children: JSX.Element }) {
  const preferences = useQuery(() => convexQuery(api.preferences.get, {}));
  const save = useConvexMutation(api.preferences.setCopilotLayout);
  // Chosen here this session, else the person's saved choice, else what this browser last saw.
  const [override, setOverride] = createSignal<CopilotLayout | null>(null);
  const cached = readCache();
  const saved = () => (preferences.isSuccess ? preferences.data.copilotLayout : null);
  const chosen = () => override() ?? saved() ?? cached ?? DEFAULT_LAYOUT;
  const [preview, setPreview] = createSignal<CopilotLayout | null>(null);
  const [open, setOpen] = createSignal(false);
  const [pickerOpen, setPickerOpen] = createSignal(false);
  const [notice, setNotice] = createSignal<CopilotLayout | null>(null);
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  let returnFocus: HTMLElement | null = null;

  const [text, setText] = createSignal("");
  const [limited, setLimited] = createSignal<AppError | null>(null);
  const [model, setModel] = createSignal<string | null>(null);
  const session: CopilotSessionStore = {
    text,
    setText,
    limited,
    setLimited,
    model,
    setModel,
    handled: new Set(),
    answers: new Map(),
    shown: { ids: null },
  };

  const layout = () => preview() ?? chosen();

  const choose = (next: CopilotLayout, confirm = false) => {
    const moves = next !== layout() || !open();
    setPickerOpen(false);
    const apply = () => {
      setPreview(null);
      setOverride(next);
      setOpen(true);
    };
    if (moves) morph(apply);
    else apply();
    localStorage.setItem(CACHE_KEY, next);
    if (next !== saved()) {
      void save({ layout: next }).catch((error) =>
        toast(t("copilotLayout.couldntSaveTheLayout"), { description: toAppError(error).message }),
      );
    }
    clearTimeout(noticeTimer);
    setNotice(confirm ? next : null);
    if (confirm) noticeTimer = setTimeout(() => setNotice(null), NOTICE_MS);
  };

  const closePicker = () => {
    setPreview(null);
    setPickerOpen(false);
    returnFocus?.focus();
  };
  const openPicker = () => {
    returnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setNotice(null);
    setPickerOpen(true);
  };

  onSettled(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && pickerOpen()) {
        event.preventDefault();
        closePicker();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.code === "KeyJ") {
        event.preventDefault();
        setOpen(!open());
        return;
      }
      if (!event.altKey || event.metaKey || event.ctrlKey) return;
      // `code`, not `key`: on a Mac ⌥1 types "¡".
      const index = ["Digit1", "Digit2", "Digit3", "Digit4", "Digit5"].indexOf(event.code);
      const next =
        index >= 0
          ? LAYOUTS[index]
          : event.code === "Backslash"
            ? LAYOUTS[(LAYOUTS.indexOf(chosen()) + 1) % LAYOUTS.length]
            : undefined;
      if (!next) return;
      event.preventDefault();
      choose(next, !pickerOpen());
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });
  onCleanup(() => clearTimeout(noticeTimer));

  return (
    <CopilotContext
      value={{ layout, chosen, open, setOpen, choose, pickerOpen, openPicker, session }}
    >
      {props.children}
      <Show when={pickerOpen()}>
        <LayoutPicker
          current={chosen()}
          onPreview={setPreview}
          onPick={(next) => choose(next)}
          onClose={closePicker}
        />
      </Show>
      <Show when={notice()}>
        {(shown) => (
          <div
            role="status"
            class="pointer-events-none fixed top-3 start-1/2 z-[60] flex w-max -translate-x-1/2 items-center gap-3 whitespace-nowrap rounded-2xl border border-line bg-surface/95 p-2 pe-3 shadow-2xl backdrop-blur [view-transition-name:copilot-notice]"
          >
            <span class="block w-20 shrink-0">
              <LayoutThumb layout={shown()} />
            </span>
            <span class="flex flex-col leading-tight">
              <span class="text-sm font-medium">{layoutName(shown())}</span>
              <span class="text-xs text-muted">{t("copilotLayout.copilotLayout")}</span>
            </span>
            <Kbd>{shortcutOf(shown())}</Kbd>
          </div>
        )}
      </Show>
    </CopilotContext>
  );
}

/** Opens the layout picker, from the Copilot's own surfaces. */
export function LayoutButton(props: { withText?: boolean }) {
  const copilot = useCopilot();
  return (
    <button
      type="button"
      aria-label={props.withText ? undefined : t("copilotLayout.changeTheLayout")}
      title={t("copilotLayout.changeTheLayout")}
      aria-haspopup="dialog"
      aria-expanded={copilot.pickerOpen() ? "true" : "false"}
      class="flex h-7 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-xs text-muted transition-colors hover:bg-canvas hover:text-ink aria-expanded:bg-canvas aria-expanded:text-ink"
      onClick={() => copilot.openPicker()}
    >
      <Icon name="layoutGrid" class="size-4" />
      <Show when={props.withText}>
        <span>{t("copilotLayout.layout")}</span>
      </Show>
    </button>
  );
}

/** The header's menu button for the layouts, beside the Copilot button. */
export function LayoutMenuButton() {
  const copilot = useCopilot();
  return (
    <button
      type="button"
      aria-label={t("copilotLayout.changeTheLayout")}
      title={t("copilotLayout.changeTheLayout")}
      aria-haspopup="dialog"
      aria-expanded={copilot.pickerOpen() ? "true" : "false"}
      class="flex h-8 w-6 items-center justify-center rounded-e-lg text-muted transition-colors hover:bg-canvas hover:text-ink aria-expanded:bg-canvas aria-expanded:text-ink"
      onClick={() => copilot.openPicker()}
    >
      <Icon name="chevronDown" class="size-3.5" />
    </button>
  );
}

/**
 * The layouts as miniatures: hovering or focusing one shows it behind the picker, clicking (or
 * 1–5) keeps it. Positioned on its own, since previewing writing mode replaces the header.
 */
function LayoutPicker(props: {
  current: CopilotLayout;
  onPreview: (layout: CopilotLayout | null) => void;
  onPick: (layout: CopilotLayout) => void;
  onClose: () => void;
}) {
  // The description follows the pointer at once; the page behind waits for PREVIEW_DELAY_MS.
  const [hovered, setHovered] = createSignal<CopilotLayout | null>(null);
  const cards: HTMLButtonElement[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const intend = (layout: CopilotLayout | null) => {
    setHovered(layout);
    clearTimeout(timer);
    if (layout === null) props.onPreview(null);
    else {
      timer = setTimeout(
        () => props.onPreview(layout === props.current ? null : layout),
        PREVIEW_DELAY_MS,
      );
    }
  };
  onCleanup(() => clearTimeout(timer));
  onSettled(() => cards[LAYOUTS.indexOf(props.current)]?.focus());
  const described = () => LAYOUT_TEXT[hovered() ?? props.current];

  const onKeyDown = (event: KeyboardEvent) => {
    const digit = ["1", "2", "3", "4", "5"].indexOf(event.key);
    if (digit >= 0 && !event.altKey && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      const layout = LAYOUTS[digit];
      if (layout) props.onPick(layout);
      return;
    }
    const forward = event.key === "ArrowRight" || event.key === "ArrowDown";
    const back = event.key === "ArrowLeft" || event.key === "ArrowUp";
    if (!forward && !back) return;
    event.preventDefault();
    const horizontal = event.key === "ArrowRight" || event.key === "ArrowLeft";
    const rtl = getComputedStyle(event.currentTarget as Element).direction === "rtl";
    const step = (forward ? 1 : -1) * (rtl && horizontal ? -1 : 1);
    const index = cards.indexOf(document.activeElement as HTMLButtonElement);
    cards[(index + step + cards.length) % cards.length]?.focus();
  };

  return (
    <>
      <div class="fixed inset-0 z-[59]" onPointerDown={() => props.onClose()} />
      <div
        role="dialog"
        aria-label={t("copilotLayout.copilotLayout")}
        data-agent-hidden
        class="fixed top-14 end-4 z-[60] flex w-[min(40rem,calc(100vw-2rem))] flex-col gap-3 rounded-2xl border border-line bg-surface/95 p-3 shadow-2xl ring-1 ring-black/[0.03] backdrop-blur [view-transition-name:copilot-picker] dark:border-zinc-800"
      >
        <div class="flex items-center gap-2 px-1">
          <Icon name="layoutGrid" class="size-4 text-brand" />
          <span class="text-sm font-semibold">{t("copilotLayout.copilotLayout")}</span>
          <span class="ms-auto hidden text-xs text-muted sm:inline">
            {t("copilotLayout.hoverToPreviewClickToKeep")}
          </span>
        </div>
        <div
          role="menu"
          aria-label={t("copilotLayout.copilotLayout")}
          class="grid grid-cols-3 gap-1.5 sm:grid-cols-5"
          onPointerLeave={() => intend(null)}
          onKeyDown={onKeyDown}
        >
          <For each={LAYOUTS}>
            {(layout, index) => (
              <button
                ref={(element) => {
                  cards[index()] = element;
                }}
                type="button"
                role="menuitemradio"
                aria-checked={layout === props.current ? "true" : "false"}
                tabindex={layout === props.current ? 0 : -1}
                class={`flex flex-col gap-1.5 rounded-xl p-1.5 text-start outline-none transition-colors focus-visible:ring-2 focus-visible:ring-brand aria-checked:bg-brand-soft ${
                  hovered() === layout ? "bg-canvas" : ""
                }`}
                onPointerEnter={() => intend(layout)}
                onFocus={() => intend(layout)}
                onClick={() => props.onPick(layout)}
              >
                <LayoutThumb
                  layout={layout}
                  class={
                    layout === props.current
                      ? "ring-2 ring-brand"
                      : hovered() === layout
                        ? "-translate-y-0.5 shadow-md ring-1 ring-brand/50 transition-transform"
                        : "transition-transform"
                  }
                />
                <span class="flex items-center justify-between gap-1 px-0.5">
                  <span class="truncate text-xs font-medium">{LAYOUT_TEXT[layout].short()}</span>
                  <Kbd>{shortcutOf(layout)}</Kbd>
                </span>
              </button>
            )}
          </For>
        </div>
        <div class="flex items-start gap-3 border-t border-line px-1 pt-2.5">
          <p class="min-h-9 flex-1 text-xs leading-relaxed text-muted">
            <span class="font-medium text-ink">{described().name()}.</span> {described().pitch()}
          </p>
          <span class="flex shrink-0 items-center gap-1.5 pt-0.5 text-[11px] text-muted">
            {/* i18n-ignore: a keyboard shortcut */}
            <Kbd>⌥\</Kbd>
            {t("copilotLayout.nextLayout")}
          </span>
        </div>
      </div>
    </>
  );
}

/** A miniature of the Studio with the Copilot's place filled in the brand color. */
export function LayoutThumb(props: { layout: CopilotLayout; class?: string }) {
  const copilot = "absolute bg-brand/85 shadow-sm";
  return (
    <div
      aria-hidden="true"
      class={`relative aspect-[16/10] w-full overflow-hidden rounded-md border border-line bg-canvas ${props.class ?? ""}`}
    >
      <Show
        when={props.layout !== "writing"}
        fallback={
          <>
            <span class="absolute inset-x-0 top-0 h-[13%] border-b border-line bg-muted/10" />
            <span class={`${copilot} top-[13%] bottom-0 start-0 w-[36%] shadow-none`} />
            <span class="absolute top-[20%] bottom-[7%] start-[41%] end-[4%] rounded-[3px] bg-zinc-900 ring-1 ring-zinc-700/60">
              <span class="absolute top-[14%] start-[10%] end-[22%] h-[13%] rounded-sm bg-emerald-400/40" />
              <span class="absolute top-[36%] start-[10%] end-[10%] h-[9%] rounded-sm bg-emerald-400/25" />
              <span class="absolute top-[56%] start-[10%] end-[16%] h-[6%] rounded-sm bg-zinc-600" />
              <span class="absolute top-[70%] start-[10%] end-[28%] h-[6%] rounded-sm bg-zinc-600" />
            </span>
          </>
        }
      >
        <span class="absolute inset-y-0 start-0 w-[17%] border-e border-line bg-muted/10" />
        <span class="absolute top-0 start-[17%] end-0 h-[13%] border-b border-line bg-muted/10" />
        <div
          class="absolute top-[22%] bottom-[8%] start-[23%] flex flex-col gap-[6%]"
          style={{ "inset-inline-end": props.layout === "docked" ? "33%" : "6%" }}
        >
          <span class="h-[8%] w-1/2 rounded-sm bg-muted/40" />
          <span
            class={`h-[14%] w-full rounded-sm ${
              props.layout === "inline"
                ? "bg-emerald-500/40 ring-1 ring-emerald-500/60"
                : "bg-muted/20"
            }`}
          />
          <span class="h-[14%] w-full rounded-sm bg-muted/20" />
          <span class="h-[30%] w-full rounded-sm bg-muted/20" />
        </div>
        <Switch>
          <Match when={props.layout === "docked"}>
            <span class={`${copilot} top-[4%] bottom-[4%] end-[3%] w-[27%] rounded-[3px]`} />
          </Match>
          <Match when={props.layout === "floating"}>
            <span
              class={`${copilot} top-[20%] bottom-[7%] end-[4%] w-[29%] rounded-[3px] shadow-lg ring-1 ring-black/10`}
            />
          </Match>
          <Match when={props.layout === "inline"}>
            <span class={`${copilot} bottom-[8%] start-[36%] end-[12%] h-[11%] rounded-full`} />
          </Match>
          <Match when={props.layout === "command"}>
            <span class="absolute inset-0 bg-zinc-950/35" />
            <span
              class={`${copilot} top-[17%] start-[27%] end-[27%] h-[52%] rounded-[3px] shadow-lg`}
            />
          </Match>
        </Switch>
      </Show>
    </div>
  );
}
