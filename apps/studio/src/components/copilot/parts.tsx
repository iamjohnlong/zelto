import type { JSX } from "@solidjs/web";
import { Icon, IconButton, type IconName } from "@zelto/ui";
import type { FunctionReturnType } from "convex/server";
import { createEffect, Show } from "solid-js";
import { SpinnerIcon } from "~/components/Spinner";
import { t } from "~/i18n";
import type { api } from "~/lib/convex";

/**
 * The Copilot's building blocks, without data: its mark, a tool step, the person's message and
 * the composer. The panel (Copilot.tsx) puts them together.
 */

type CopilotState = NonNullable<FunctionReturnType<typeof api.copilot.state>>;
/** A piece of a message: text, or a tool the Copilot called with its result. */
export type Part = CopilotState["messages"][number]["parts"][number];
export type ToolPart = Extract<Part, { kind: "tool" }>;

/** A tool's input or output as an object: the model's input isn't trusted to be one. */
export const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value)) : {};

/** The Copilot's mark: a sparkle on the brand gradient. */
export function CopilotMark(props: { size: "sm" | "md" | "lg" }) {
  return (
    <span
      aria-hidden="true"
      class={`flex shrink-0 items-center justify-center bg-linear-to-br from-indigo-500 to-violet-600 text-white shadow-sm ring-1 ring-white/20 ring-inset ${
        props.size === "lg"
          ? "size-11 rounded-xl"
          : props.size === "md"
            ? "size-7 rounded-lg"
            : "size-6 rounded-md"
      }`}
    >
      <Icon name="sparkles" class={props.size === "lg" ? "size-5" : "size-3.5"} />
    </span>
  );
}

/** One tool the Copilot used: running, or done. */
export function ToolStep(props: { icon: IconName; label: string; done: boolean }) {
  return (
    <span class="flex items-center gap-2 text-xs text-muted">
      <span class="flex size-5 items-center justify-center rounded-full border border-line bg-canvas">
        <Show when={props.done} fallback={<SpinnerIcon class="size-3 text-brand" />}>
          <Icon name={props.icon} class="size-3" />
        </Show>
      </span>
      {props.label}
      <Show when={props.done}>
        <Icon name="check" class="size-3 text-emerald-600 dark:text-emerald-400" />
      </Show>
    </span>
  );
}

/** What the person wrote. */
export function UserMessage(props: { text: string }) {
  return (
    <p class="max-w-full rounded-2xl rounded-ee-md bg-brand-soft px-3.5 py-2 text-sm leading-relaxed break-words whitespace-pre-wrap text-ink">
      {props.text}
    </p>
  );
}

/** A failure in the conversation. */
export function CopilotAlert(props: { children: JSX.Element }) {
  return (
    <p
      role="alert"
      class="flex w-full gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-200"
    >
      <Icon name="zap" class="mt-px size-3.5 shrink-0" />
      <span class="min-w-0 break-words">{props.children}</span>
    </p>
  );
}

/**
 * Where the person writes: grows with its text up to a few lines; ⌘↵ or the button sends.
 * `above` sits inside the box over the text (context, attachments).
 */
export function Composer(props: {
  value: string;
  onInput: (value: string) => void;
  onSubmit: () => void;
  disabled: boolean;
  placeholder?: string;
  above?: JSX.Element;
  ref?: (element: HTMLTextAreaElement) => void;
}) {
  let input: HTMLTextAreaElement | undefined;
  createEffect(
    () => props.value,
    () => {
      if (!input) return;
      input.style.height = "auto";
      input.style.height = `${input.scrollHeight}px`;
    },
  );
  return (
    <div class="flex flex-col gap-1.5 rounded-xl border border-line bg-surface p-1.5 ps-3 shadow-xs transition-[border-color,box-shadow] focus-within:border-brand focus-within:ring-3 focus-within:ring-brand/15">
      <Show when={props.above}>
        <div class="flex flex-wrap gap-1.5 pt-1">{props.above}</div>
      </Show>
      <div class="flex items-end gap-2">
        <textarea
          ref={(element) => {
            input = element;
            props.ref?.(element);
          }}
          rows={1}
          class="max-h-40 min-h-7 flex-1 resize-none bg-transparent py-1 text-sm leading-5 outline-none placeholder:text-muted"
          placeholder={props.placeholder ?? t("copilot.askTheCopilot")}
          aria-label={t("copilot.messageToTheCopilot")}
          value={props.value}
          onInput={(event) => props.onInput(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) props.onSubmit();
          }}
        />
        <IconButton
          icon="arrowUp"
          label={t("copilot.send")}
          variant="solid"
          size="sm"
          class="rounded-lg"
          disabled={props.disabled || !props.value.trim()}
          onClick={() => props.onSubmit()}
        />
      </div>
    </div>
  );
}

/** A chip naming what a message is about, like the open entry. */
export function ContextChip(props: { icon: IconName; label: string }) {
  return (
    <span class="inline-flex max-w-full items-center gap-1 rounded-md border border-line bg-canvas px-1.5 py-0.5 text-[11px] text-muted">
      <Icon name={props.icon} class="size-3 shrink-0" />
      <span class="truncate">{props.label}</span>
    </span>
  );
}
