import { Portal } from "@solidjs/web";
import { useQuery, useQueryClient } from "@tanstack/solid-query";
import { Link, useLocation } from "@tanstack/solid-router";
import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  createConfirm,
} from "@ui-sdk/solid/alert-dialog";
import {
  Menu,
  MenuContent,
  MenuGroupLabel,
  MenuItemIndicator,
  MenuRadioGroup,
  MenuRadioItem,
  MenuTrigger,
} from "@ui-sdk/solid/menu";
import { toast } from "@ui-sdk/solid/toast";
import { convexQuery, useConvexMutation } from "@zelto/convex-solid";
import { resolvePreviewUrl } from "@zelto/core";
import { Button, EmptyState, Icon, IconButton, type IconName, Kbd } from "@zelto/ui";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Loading,
  Match,
  onCleanup,
  onSettled,
  Show,
  Switch,
} from "solid-js";
import { announceRestored } from "~/components/entries/restoredValues";
import { Spinner, SpinnerIcon } from "~/components/Spinner";
import { AiLimitNotice } from "~/components/usage/AiLimitNotice";
import { t } from "~/i18n";
import { Trans } from "~/i18n/Trans";
import { api, type Id } from "~/lib/convex";
import { toAppError } from "~/lib/errors";
import { PAGE_TOOLS, runPageTool, setPageAgentAsk } from "~/lib/pageAgent";
import { createPreviewToken } from "~/lib/preview";
import { useWorkspace } from "~/lib/workspace";
import { markCopilotEdit } from "./copilotEdits";
import { EntryChange, PublishRequest } from "./EntryCards";
import { COPILOT_SURFACE, LayoutButton, LayoutMenuButton, useCopilot } from "./layout";
import { Markdown } from "./Markdown";
import {
  Composer,
  ContextChip,
  CopilotAlert,
  CopilotMark,
  type Part,
  record,
  type ToolPart,
  ToolStep,
  UserMessage,
} from "./parts";
import { SampleEntries } from "./SampleEntries";

/**
 * The Copilot, in the layout the person chose (layout.tsx): a docked sidebar beside the page
 * (CopilotDock, in the shell's aside), an ask bar inline at the bottom of the page
 * (CopilotInline, in the shell's page), or a floating panel, a command bar or writing mode over
 * it (CopilotOverlays). Each layout's surface holds the same conversation (useSession), kept
 * from the page agent's view.
 */

const PAGE_TOOL_NAMES: Partial<Record<string, true>> = Object.fromEntries(
  PAGE_TOOLS.map((tool) => [tool.name, true]),
);
/** Tools the backend leaves to the Studio that wait for the person (convex/copilot.ts). */
const STUDIO_TOOL_NAMES: Partial<Record<string, true>> = { publishEntry: true };

/** An entry editor's path: its model and entry id. */
const ENTRY_PATH = /\/projects\/[^/]+\/content\/([^/]+)\/([^/]+)\/?$/;

/** The header's Copilot button, which opens or closes it, and the layouts beside it. */
export function CopilotButton() {
  const copilot = useCopilot();
  return (
    <span
      class={`flex h-8 items-center rounded-lg transition-colors ${copilot.open() ? "bg-brand-soft" : ""}`}
    >
      <Button
        variant="ghost"
        data-copilot-toggle
        class="h-8 w-8 gap-1.5 rounded-e-none px-0 text-[0.8125rem] aria-pressed:text-brand @2xl/header:w-auto @2xl/header:px-2.5"
        aria-pressed={copilot.open() ? "true" : "false"}
        title={t("copilot.openOrCloseTheCopilot")}
        onClick={() => copilot.setOpen(!copilot.open())}
      >
        <Icon name="sparkles" class="size-4 text-brand" />
        <span class="sr-only @2xl/header:not-sr-only">{t("copilot.copilot")}</span>
      </Button>
      <LayoutMenuButton />
    </span>
  );
}

/** Closing hands focus back to the header's Copilot button, not to the page's body. */
function useClose() {
  const copilot = useCopilot();
  return () => {
    copilot.setOpen(false);
    document.querySelector<HTMLElement>("[data-copilot-toggle]")?.focus();
  };
}

const closeOnEscape = (close: () => void) => (event: KeyboardEvent) => {
  if (event.key === "Escape" && !event.defaultPrevented) close();
};

/** The docked sidebar: a column beside the page (the shell's aside); over the page on phones. */
export function CopilotDock() {
  const copilot = useCopilot();
  const close = useClose();
  return (
    <Show when={copilot.open() && copilot.layout() === "docked"}>
      <aside
        data-agent-hidden
        aria-label={t("copilot.copilot")}
        class={`fixed inset-x-2 top-14 bottom-2 z-30 flex flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-2xl md:static md:z-auto md:my-2 md:me-2 md:h-[calc(100svh-1rem)] md:w-[25rem] md:shrink-0 md:shadow-sm dark:border-zinc-800/80 ${COPILOT_SURFACE}`}
        onKeyDown={closeOnEscape(close)}
      >
        <Loading fallback={<Spinner label={t("copilot.openingTheCopilot")} />}>
          <PanelSurface onClose={close} />
        </Loading>
      </aside>
    </Show>
  );
}

/** The ask bar at the bottom of the page, with the latest answer above it (the shell's page). */
export function CopilotInline() {
  const copilot = useCopilot();
  const close = useClose();
  return (
    <Show when={copilot.open() && copilot.layout() === "inline"}>
      <div
        data-agent-hidden
        class="pointer-events-none sticky bottom-0 z-20 flex justify-center px-3 pt-2 pb-3 sm:px-6 sm:pb-5"
      >
        <section
          aria-label={t("copilot.copilot")}
          class={`pointer-events-auto flex w-full max-w-2xl flex-col gap-2 ${COPILOT_SURFACE}`}
          onKeyDown={closeOnEscape(close)}
        >
          <Loading fallback={<Spinner label={t("copilot.openingTheCopilot")} />}>
            <InlineSurface onClose={close} />
          </Loading>
        </section>
      </div>
    </Show>
  );
}

/** The layouts over the page: the floating panel, the command bar and writing mode. */
export function CopilotOverlays() {
  const copilot = useCopilot();
  const close = useClose();
  return (
    <Show when={copilot.open()}>
      {/* The page's header is a containing block for fixed elements (backdrop blur). */}
      <Portal>
        <Switch>
          <Match when={copilot.layout() === "floating"}>
            <aside
              data-agent-hidden
              aria-label={t("copilot.copilot")}
              class={`fixed top-16 end-2 bottom-2 z-30 flex w-[26rem] max-w-[calc(100vw-1rem)] flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-2xl ring-1 ring-black/[0.03] dark:border-zinc-800 dark:ring-white/[0.03] ${COPILOT_SURFACE}`}
              onKeyDown={closeOnEscape(close)}
            >
              <Loading fallback={<Spinner label={t("copilot.openingTheCopilot")} />}>
                <PanelSurface onClose={close} />
              </Loading>
            </aside>
          </Match>
          <Match when={copilot.layout() === "command"}>
            <div
              class="fixed inset-0 z-40 flex items-start justify-center bg-zinc-950/30 px-4 pt-[12vh] backdrop-blur-[2px]"
              onPointerDown={(event) => {
                if (event.target === event.currentTarget) close();
              }}
            >
              <div
                role="dialog"
                aria-modal="true"
                aria-label={t("copilot.copilot")}
                data-agent-hidden
                class={`flex max-h-[76vh] w-[min(40rem,100%)] flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-2xl dark:border-zinc-800 ${COPILOT_SURFACE}`}
                onKeyDown={closeOnEscape(close)}
              >
                <Loading fallback={<Spinner label={t("copilot.openingTheCopilot")} />}>
                  <CommandSurface />
                </Loading>
              </div>
            </div>
          </Match>
          <Match when={copilot.layout() === "writing"}>
            <div
              role="dialog"
              aria-modal="true"
              aria-label={t("copilotLayout.writingName")}
              data-agent-hidden
              class="fixed inset-0 z-40 flex flex-col bg-canvas"
              onKeyDown={closeOnEscape(close)}
            >
              <Loading fallback={<Spinner label={t("copilot.openingTheCopilot")} />}>
                <WritingSurface onClose={close} />
              </Loading>
            </div>
          </Match>
        </Switch>
      </Portal>
    </Show>
  );
}

// --- The conversation -----------------------------------------------------------------------

const EXAMPLES: { icon: IconName; prompt: string }[] = [
  {
    icon: "database",
    get prompt() {
      return t("copilot.addAnEventModelWithA");
    },
  },
  {
    icon: "braces",
    get prompt() {
      return t("copilot.heresAJsonSampleOfOur");
    },
  },
  {
    icon: "pencil",
    get prompt() {
      return t("copilot.fillInThisEntrysExcerptFrom");
    },
  },
];

/** One-shot requests for the entry that's open, in the command bar. */
const ENTRY_ACTIONS: { icon: IconName; label: () => string; prompt: () => string; asks?: true }[] =
  [
    {
      icon: "pencil",
      label: () => t("copilotCommand.proofreadIt"),
      prompt: () => t("copilotCommand.proofreadItPrompt"),
    },
    {
      icon: "type",
      label: () => t("copilotCommand.suggestABetterTitle"),
      prompt: () => t("copilotCommand.suggestABetterTitlePrompt"),
    },
    {
      icon: "alignLeft",
      label: () => t("copilotCommand.writeASummary"),
      prompt: () => t("copilotCommand.writeASummaryPrompt"),
    },
    {
      icon: "upload",
      label: () => t("copilotCommand.publishIt"),
      prompt: () => t("copilotCommand.publishItPrompt"),
      asks: true,
    },
  ];

/** The entry open in an editor: its model, id and locale; null on any other page. */
function useOpenEntry() {
  const location = useLocation();
  const workspace = useWorkspace();
  return () => {
    const match = ENTRY_PATH.exec(location().pathname);
    if (!match?.[1] || !match[2] || match[2] === "new") return null;
    const search = location().search as { locale?: unknown };
    return {
      model: decodeURIComponent(match[1]),
      entryId: match[2],
      locale:
        typeof search.locale === "string" ? search.locale : workspace().environment.defaultLocale,
    };
  };
}

/**
 * The conversation behind every layout: its state, sending, the page tools the Copilot runs
 * here, the answers it waits for, and its edits shown in an open editor. What carries across
 * layouts lives in the provider's session store.
 */
function useSession() {
  const copilot = useCopilot();
  const store = copilot.session;
  const workspace = useWorkspace();
  const queryClient = useQueryClient();
  const location = useLocation();
  const openEntry = useOpenEntry();
  const environmentId = () => workspace().environment._id;
  const state = useQuery(() => convexQuery(api.copilot.state, { environmentId: environmentId() }));
  const send = useConvexMutation(api.copilot.send);
  const reset = useConvexMutation(api.copilot.reset);
  const pageResults = useConvexMutation(api.copilot.pageResults);
  const confirm = createConfirm<{ question: string }>();

  // The page agent asks here before it presses a button or touches something marked for people.
  onSettled(() => setPageAgentAsk((question) => confirm({ question })));
  onCleanup(() => setPageAgentAsk(null));

  // Calls the Studio answers: page tools run here right away, Studio tools (publishEntry) wait
  // for the person. A step's answers go back together, once every call of it has one.
  const waitingCalls = () => {
    const current = state.data;
    if (current?.status !== "waitingForPage") return [];
    return (current.messages.at(-1)?.parts ?? []).filter(
      (part): part is ToolPart =>
        part.kind === "tool" &&
        part.state === "input-available" &&
        (PAGE_TOOL_NAMES[part.name] === true || STUDIO_TOOL_NAMES[part.name] === true),
    );
  };
  const answer = (call: ToolPart, output: unknown) => {
    // Page state is plain data; anything else doesn't travel.
    store.answers.set(call.toolCallId, {
      toolCallId: call.toolCallId,
      tool: call.name,
      output: JSON.parse(JSON.stringify(output ?? null)),
    });
    const calls = waitingCalls();
    const results = calls.flatMap((pending) => {
      const result = store.answers.get(pending.toolCallId);
      return result ? [result] : [];
    });
    if (results.length === 0 || results.length < calls.length) return;
    for (const result of results) store.answers.delete(result.toolCallId);
    void pageResults({ environmentId: environmentId(), results }).catch((error) =>
      toast(t("copilot.theCopilotCouldntUseThePage"), { description: toAppError(error).message }),
    );
  };
  const waitingForPerson = () => waitingCalls().some((call) => STUDIO_TOOL_NAMES[call.name]);
  createEffect(
    () =>
      waitingCalls().filter(
        (call) => PAGE_TOOL_NAMES[call.name] === true && !store.handled.has(call.toolCallId),
      ),
    (calls) => {
      if (calls.length === 0) return;
      for (const call of calls) store.handled.add(call.toolCallId);
      void (async () => {
        for (const call of calls) {
          let output: unknown;
          try {
            output = await runPageTool(call.name, call.input);
          } catch (error) {
            output = { error: toAppError(error).message };
          }
          answer(call, output);
        }
      })();
    },
  );

  // What the Copilot saves in a draft goes into the entry's open editor, once per edit, and its
  // fields are marked there (EditMark.tsx); the edits from before it opened are in the editor
  // already.
  const showInEditor = async (edit: ToolPart) => {
    const output = record(edit.output);
    const fields = (Array.isArray(output.changes) ? output.changes : []).map((change: unknown) =>
      String(record(change).field ?? ""),
    );
    if (typeof output.id !== "string" || typeof output.locale !== "string") return;
    if (fields.length === 0) return;
    if (typeof output.changeId === "string") {
      markCopilotEdit({
        changeId: output.changeId,
        entryId: output.id,
        locale: output.locale,
        fields,
      });
    }
    const view = await queryClient.query({
      ...convexQuery(api.entries.get, {
        entryId: output.id as Id<"entries">,
        stage: "DRAFT",
        locale: output.locale,
      }),
      staleTime: 0,
    });
    if (!view) return;
    announceRestored({
      entryId: output.id,
      locale: output.locale,
      data: Object.fromEntries(fields.map((apiId) => [apiId, view.data[apiId] ?? null])),
      at: Date.now(),
    });
  };
  createEffect(
    () =>
      (state.data?.messages ?? [])
        .flatMap((message) => message.parts)
        .filter(
          (part): part is ToolPart =>
            part.kind === "tool" &&
            part.name === "updateEntry" &&
            part.state === "output-available",
        ),
    (edits) => {
      const shown = store.shown.ids;
      if (!shown) {
        store.shown.ids = new Set(edits.map((edit) => edit.toolCallId));
        return;
      }
      for (const edit of edits) {
        if (shown.has(edit.toolCallId)) continue;
        shown.add(edit.toolCallId);
        void showInEditor(edit).catch(() => {
          // The editor keeps what it shows; the draft has the change either way.
        });
      }
    },
  );

  const busy = () => state.data !== null && state.data?.status !== "idle";
  /** Sends `prompt`, or what's in the composer. */
  const submit = async (prompt = store.text().trim()) => {
    if (!prompt || busy()) return;
    try {
      // The page the person has open: its path, and the entry in an editor.
      const entry = openEntry();
      const path = location().pathname;
      const page = entry ? { path, model: entry.model, entryId: entry.entryId } : { path };
      // The model picked in the composer's menu; none keeps the conversation's.
      const model = store.model() ?? undefined;
      await send({
        environmentId: environmentId(),
        prompt,
        pageTools: PAGE_TOOLS,
        page,
        ...(model ? { model } : {}),
      });
      if (prompt === store.text().trim()) store.setText("");
      store.setLimited(null);
    } catch (error) {
      const failure = toAppError(error);
      if (failure.code === "BUDGET_EXCEEDED" || failure.code === "RATE_LIMITED") {
        store.setLimited(failure);
      } else toast(t("copilot.couldntSendIt"), { description: failure.message });
    }
  };

  // Consecutive messages from one side read as one turn, under one avatar.
  const turns = createMemo(() => {
    const result: { id: string; user: boolean; parts: Part[] }[] = [];
    for (const message of state.data?.messages ?? []) {
      const user = message.role === "user";
      const last = result.at(-1);
      if (last && last.user === user) last.parts.push(...message.parts);
      else result.push({ id: message.id, user, parts: [...message.parts] });
    }
    return result;
  });

  /** The entry open in an editor, for the composer's context. */
  const openModel = () => {
    const entry = openEntry();
    if (!entry) return null;
    return workspace().snapshot.models.find((model) => model.apiId === entry.model) ?? null;
  };

  return {
    state,
    turns,
    busy,
    waitingForPerson,
    answer,
    submit,
    reset: () => void reset({ environmentId: environmentId() }),
    store,
    confirm,
    openEntry,
    openModel,
  };
}

type Session = ReturnType<typeof useSession>;

/**
 * The turns of the conversation and what it's doing now; `latest` shows only the last request
 * and what came of it (the inline bar, the command bar).
 */
function Conversation(props: { session: Session; latest?: boolean }) {
  const turns = () => {
    const all = props.session.turns();
    if (!props.latest) return all;
    const lastAsk = all.findLastIndex((turn) => turn.user);
    return lastAsk === -1 ? all : all.slice(lastAsk);
  };
  return (
    <Show when={props.session.state.data}>
      {(current) => (
        <>
          <For each={turns()} keyed={(turn) => turn.id}>
            {(turn) => (
              <Show
                when={!turn().user}
                fallback={
                  <div class="flex flex-col items-end gap-1.5 ps-10">
                    <For each={turn().parts}>
                      {(part) => <PartView part={part} user answer={props.session.answer} />}
                    </For>
                  </div>
                }
              >
                <div class="flex gap-2.5">
                  <CopilotMark size="sm" />
                  <div class="flex min-w-0 flex-1 flex-col items-start gap-2 pt-0.5">
                    <For each={turn().parts}>
                      {(part) => (
                        <PartView part={part} user={false} answer={props.session.answer} />
                      )}
                    </For>
                  </div>
                </div>
              </Show>
            )}
          </For>
          <Switch>
            <Match when={current().status === "thinking"}>
              <p class="flex items-center gap-2.5 ps-0.5 text-xs text-muted" role="status">
                <span class="flex items-center gap-1" aria-hidden="true">
                  <span class="size-1.5 animate-bounce rounded-full bg-brand [animation-delay:-0.3s]" />
                  <span class="size-1.5 animate-bounce rounded-full bg-brand [animation-delay:-0.15s]" />
                  <span class="size-1.5 animate-bounce rounded-full bg-brand" />
                </span>
                {t("copilot.thinking")}
              </p>
            </Match>
            <Match when={current().status === "waitingForPage" && props.session.waitingForPerson()}>
              <p class="flex items-center gap-2 ps-0.5 text-xs text-muted" role="status">
                <Icon name="clock" class="size-3.5 text-brand" />
                {t("copilot.waitingForYourAnswer")}
              </p>
            </Match>
            <Match when={current().status === "waitingForPage"}>
              <p class="flex items-center gap-2 ps-0.5 text-xs text-muted" role="status">
                <SpinnerIcon class="size-3.5 text-brand" />
                {t("copilot.workingOnThePage")}
              </p>
            </Match>
          </Switch>
          <Show when={current().error}>{(error) => <CopilotAlert>{error()}</CopilotAlert>}</Show>
          <Show when={!current().modelAllowed && props.session.store.model() === null}>
            <ModelNotice model={current().model} />
          </Show>
        </>
      )}
    </Show>
  );
}

/** Before the first message: what the Copilot is for, and prompts to start from. */
function Welcome(props: { onPick: (prompt: string) => void }) {
  return (
    <div class="my-auto flex flex-col items-center gap-5 px-2 text-center">
      <CopilotMark size="lg" />
      <div class="flex flex-col gap-1">
        <p class="text-[15px] font-semibold">{t("copilot.howCanIHelp")}</p>
        <p class="text-[0.8125rem] text-pretty text-muted">{t("copilot.askMeToDesignOrChange")}</p>
      </div>
      <ul class="flex w-full flex-col gap-2" aria-label={t("copilot.examplePrompts")}>
        <For each={EXAMPLES}>
          {(example) => (
            <li>
              <button
                type="button"
                class="flex w-full items-center gap-2.5 rounded-lg border border-line bg-surface px-3 py-2.5 text-start text-[0.8125rem] shadow-xs transition-colors hover:border-zinc-300 hover:bg-canvas dark:hover:border-zinc-700"
                onClick={() => props.onPick(example.prompt)}
              >
                <Icon name={example.icon} class="size-4 shrink-0 text-brand" />
                <span class="flex-1">{example.prompt}</span>
                <Icon name="arrowRight" class="size-3.5 shrink-0 text-muted" />
              </button>
            </li>
          )}
        </For>
      </ul>
    </div>
  );
}

/** The composer, with the AI budget's notice above it and, on an entry, the entry as context. */
function SessionComposer(props: {
  session: Session;
  ref?: (element: HTMLTextAreaElement) => void;
  placeholder?: string;
  footnote?: boolean;
}) {
  return (
    <>
      <Show when={props.session.store.limited()}>
        {(failure) => <AiLimitNotice error={failure()} class="mb-2.5" />}
      </Show>
      <Composer
        ref={props.ref}
        value={props.session.store.text()}
        onInput={props.session.store.setText}
        onSubmit={() => void props.session.submit()}
        disabled={props.session.busy()}
        placeholder={props.placeholder}
        above={
          <>
            <ModelMenu session={props.session} />
            <Show when={props.session.openModel()}>
              {(model) => <ContextChip icon="fileText" label={model().displayName} />}
            </Show>
          </>
        }
      />
      <Show when={props.footnote}>
        <p class="mt-2 flex items-center justify-between px-1 text-[11px] text-muted">
          <span>{t("copilot.schemaAndPublishingWaitForYou")}</span>
          <span class="flex items-center gap-1">
            <Trans
              message="copilot.toSend"
              tags={{
                kbd: (children) => <Kbd>{children}</Kbd>,
                kbd2: (children) => <Kbd>{children}</Kbd>,
              }}
            />
          </span>
        </p>
      </Show>
    </>
  );
}

const providerOf = (ref: string) =>
  ref.includes(":") ? ref.slice(0, ref.indexOf(":")) : "anthropic";

const labelOfModel = (model: { family: string; version: string }) =>
  model.version ? `${model.family} ${model.version}` : model.family;

/** The project stopped allowing the conversation's `model`: what the next message does instead. */
function ModelNotice(props: { model: string | null }) {
  const workspace = useWorkspace();
  const options = useQuery(() =>
    convexQuery(api.aiModels.options, { projectId: workspace().project._id }),
  );
  /** The project's default, when it can carry the conversation on: one of the same provider. */
  const next = () => {
    if (!options.isSuccess) return null;
    const ref = options.data.defaults.copilot;
    if (providerOf(ref) !== providerOf(props.model ?? "")) return null;
    const model = options.data.models.find((candidate) => candidate.ref === ref);
    return model ? labelOfModel(model) : ref;
  };
  return (
    <Show when={options.isSuccess}>
      <CopilotAlert>
        <Show when={next()} fallback={t("copilotModels.notAllowedPickAnother")}>
          {(model) => t("copilotModels.notAllowedNextUses", { model: model() })}
        </Show>
      </CopilotAlert>
    </Show>
  );
}

/**
 * The conversation's model (convex/aiModels.ts): pick one before the first message. Once the
 * conversation has started, only models of its provider are offered; another provider needs a
 * new chat, since it can't read this one's turns.
 */
function ModelMenu(props: { session: Session }) {
  const workspace = useWorkspace();
  const options = useQuery(() =>
    convexQuery(api.aiModels.options, { projectId: workspace().project._id }),
  );
  const data = () => (options.isSuccess ? options.data : null);
  const conversation = () => props.session.state.data;
  const current = () =>
    props.session.store.model() ??
    (conversation()?.modelAllowed ? conversation()?.model : null) ??
    data()?.defaults.copilot ??
    null;
  const lockedTo = () => {
    const started = conversation();
    if (!started || started.messages.length === 0) return null;
    const ref = started.model ?? data()?.defaults.copilot;
    return ref ? providerOf(ref) : null;
  };
  const choices = () => {
    const known = data();
    if (!known) return [];
    return known.models.filter((model) => !known.pickable || known.pickable.includes(model.ref));
  };
  const providers = () => [...new Set(choices().map((model) => model.provider))];
  const shown = () => {
    const ref = current();
    const model = choices().find((choice) => choice.ref === ref);
    return model ? labelOfModel(model) : ref ? ref.slice(ref.indexOf(":") + 1) : "";
  };
  return (
    <Show when={data() && choices().length > 0}>
      <Menu>
        <MenuTrigger
          class="inline-flex max-w-full items-center gap-1 rounded-md border border-line bg-canvas px-1.5 py-0.5 text-[11px] text-muted transition-colors hover:text-ink"
          aria-label={t("copilotModels.modelShown", { model: shown() })}
        >
          <Icon name="box" class="size-3 shrink-0" />
          <span class="truncate">{shown()}</span>
          <Icon name="chevronDown" class="size-3 shrink-0" />
        </MenuTrigger>
        <MenuContent class="max-h-80 min-w-60 overflow-y-auto">
          <Show when={lockedTo()}>
            {(provider) => (
              <p class="max-w-64 px-2 py-1.5 text-[11px] text-muted">
                {t("copilotModels.startANewChatForOther", {
                  provider:
                    choices().find((model) => model.provider === provider())?.providerName ??
                    provider(),
                })}
              </p>
            )}
          </Show>
          <For each={providers()}>
            {(provider) => (
              <MenuRadioGroup
                value={
                  current() !== null && providerOf(current() ?? "") === provider
                    ? (current() ?? undefined)
                    : undefined
                }
                onValueChange={(ref) => props.session.store.setModel(String(ref))}
              >
                <MenuGroupLabel>
                  {choices().find((model) => model.provider === provider)?.providerName}
                </MenuGroupLabel>
                <For each={choices().filter((model) => model.provider === provider)}>
                  {(model) => (
                    <MenuRadioItem
                      value={model.ref}
                      disabled={lockedTo() !== null && lockedTo() !== provider}
                    >
                      <MenuItemIndicator />
                      {labelOfModel(model)}
                    </MenuRadioItem>
                  )}
                </For>
              </MenuRadioGroup>
            )}
          </For>
        </MenuContent>
      </Menu>
    </Show>
  );
}

/** The page agent's question before it presses a button or touches something marked for people. */
function AskDialog(props: { session: Session }) {
  return (
    <AlertDialog controller={props.session.confirm.controller}>
      <AlertDialogBackdrop />
      <AlertDialogContent<{ question: string }>
        data-agent-hidden
        class="w-[min(26rem,calc(100%-2rem))]"
      >
        {(dialog) => (
          <div class="flex flex-col gap-5">
            <div class="flex gap-3.5">
              <CopilotMark size="md" />
              <div class="flex flex-col gap-1">
                <AlertDialogTitle class="text-[15px] font-semibold">
                  {t("copilot.allowThis")}
                </AlertDialogTitle>
                <AlertDialogDescription class="text-[0.8125rem] text-muted">
                  {dialog.payload?.question}
                </AlertDialogDescription>
              </div>
            </div>
            <div class="flex justify-end gap-2">
              <AlertDialogClose>{t("copilot.dontAllow")}</AlertDialogClose>
              <AlertDialogClose data-variant="solid" value="confirm">
                {t("copilot.allow")}
              </AlertDialogClose>
            </div>
          </div>
        )}
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** Keeps a scrolling conversation at its newest message. */
function followNewest(session: Session, list: () => HTMLElement | undefined) {
  createEffect(
    () => [session.state.data?.messages.length, session.state.data?.status],
    () => {
      const element = list();
      element?.scrollTo({ top: element.scrollHeight });
    },
  );
}

// --- Docked sidebar and floating panel ------------------------------------------------------

function PanelSurface(props: { onClose: () => void }) {
  const session = useSession();
  let list: HTMLDivElement | undefined;
  let input: HTMLTextAreaElement | undefined;
  followNewest(session, () => list);
  // Opening the panel puts the cursor in the composer, so Esc and typing reach the panel.
  onSettled(() => input?.focus());
  return (
    <>
      <header class="flex h-14 shrink-0 items-center gap-2.5 border-b border-line pe-2 ps-4">
        <CopilotMark size="md" />
        <div class="flex min-w-0 flex-1 flex-col leading-tight">
          <h2 class="text-sm font-semibold">{t("copilot.copilot")}</h2>
          <p class="truncate text-xs text-muted">{t("copilot.contentSchemaAndPageAssistant")}</p>
        </div>
        <LayoutButton />
        <IconButton
          icon="pencil"
          label={t("copilot.newChat")}
          variant="ghost"
          size="sm"
          disabled={session.busy() || !session.state.data}
          onClick={session.reset}
        />
        <IconButton
          icon="x"
          label={t("copilot.closeTheCopilot")}
          variant="ghost"
          size="sm"
          onClick={() => props.onClose()}
        />
      </header>
      <div
        ref={(element) => {
          list = element;
        }}
        class="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-4 py-5"
      >
        <Show
          when={session.state.data}
          fallback={
            <Welcome
              onPick={(prompt) => {
                session.store.setText(prompt);
                input?.focus();
              }}
            />
          }
        >
          <Conversation session={session} />
        </Show>
      </div>
      <div class="shrink-0 border-t border-line p-3">
        <SessionComposer
          session={session}
          ref={(element) => {
            input = element;
          }}
          footnote
        />
      </div>
      <AskDialog session={session} />
    </>
  );
}

// --- Inline -----------------------------------------------------------------------------------

function InlineSurface(props: { onClose: () => void }) {
  const session = useSession();
  const [expanded, setExpanded] = createSignal(false);
  let list: HTMLDivElement | undefined;
  let input: HTMLTextAreaElement | undefined;
  followNewest(session, () => list);
  onSettled(() => input?.focus());
  return (
    <>
      <Show when={session.state.data}>
        <div class="flex max-h-[55vh] flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-xl dark:border-zinc-800">
          <div class="flex h-10 shrink-0 items-center gap-1 border-b border-line ps-3 pe-1.5">
            <span class="flex-1 truncate text-xs font-medium text-muted">
              {t("copilot.copilot")}
            </span>
            <Button size="sm" variant="ghost" onClick={() => setExpanded(!expanded())}>
              {expanded() ? t("copilotInline.showTheLatest") : t("copilotInline.showItAll")}
            </Button>
            <LayoutButton />
            <IconButton
              icon="pencil"
              label={t("copilot.newChat")}
              variant="ghost"
              size="sm"
              disabled={session.busy()}
              onClick={session.reset}
            />
            <IconButton
              icon="x"
              label={t("copilot.closeTheCopilot")}
              variant="ghost"
              size="sm"
              onClick={() => props.onClose()}
            />
          </div>
          <div
            ref={(element) => {
              list = element;
            }}
            class="flex min-h-0 flex-col gap-4 overflow-y-auto px-3 py-3"
          >
            <Conversation session={session} latest={!expanded()} />
          </div>
        </div>
      </Show>
      <div class="rounded-2xl shadow-xl">
        <SessionComposer
          session={session}
          ref={(element) => {
            input = element;
          }}
        />
      </div>
      <Show when={!session.state.data}>
        <div class="flex justify-end gap-1">
          <LayoutButton withText />
          <Button size="sm" variant="ghost" onClick={() => props.onClose()}>
            {t("common.close")}
          </Button>
        </div>
      </Show>
      <AskDialog session={session} />
    </>
  );
}

// --- Command bar ------------------------------------------------------------------------------

function CommandSurface() {
  const session = useSession();
  const copilot = useCopilot();
  let input: HTMLInputElement | undefined;
  let list: HTMLDivElement | undefined;
  followNewest(session, () => list);
  onSettled(() => input?.focus());
  const actions = () =>
    session.openEntry()
      ? ENTRY_ACTIONS.map((action) => ({
          icon: action.icon,
          label: action.label(),
          prompt: action.prompt(),
          hint: action.asks ? t("copilotCommand.asksFirst") : undefined,
        }))
      : EXAMPLES.map((example) => ({
          icon: example.icon,
          label: example.prompt,
          prompt: example.prompt,
          hint: undefined,
        }));
  return (
    <>
      <div class="flex items-center gap-2.5 border-b border-line px-4 py-3">
        <CopilotMark size="sm" />
        <input
          ref={(element) => {
            input = element;
          }}
          class="min-w-0 flex-1 bg-transparent text-[15px] outline-none placeholder:text-muted"
          placeholder={t("copilot.askTheCopilot")}
          aria-label={t("copilot.messageToTheCopilot")}
          value={session.store.text()}
          disabled={session.busy()}
          onInput={(event) => session.store.setText(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.isComposing) {
              event.preventDefault();
              void session.submit();
            }
          }}
        />
        <LayoutButton />
        {/* i18n-ignore: a keyboard shortcut */}
        <Kbd>⌘J</Kbd>
      </div>
      <div
        ref={(element) => {
          list = element;
        }}
        class="flex min-h-0 flex-col overflow-y-auto"
      >
        <Show when={!session.store.text().trim() && !session.busy()}>
          <div class="flex flex-col p-2">
            <span class="px-2 py-1.5 text-[11px] font-medium tracking-wide text-muted uppercase">
              {session.openEntry() ? t("copilotCommand.thisEntry") : t("copilot.examplePrompts")}
            </span>
            <For each={actions()}>
              {(action) => (
                <button
                  type="button"
                  class="flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-start text-[0.8125rem] transition-colors hover:bg-brand-soft focus-visible:bg-brand-soft focus-visible:outline-none"
                  onClick={() => void session.submit(action.prompt)}
                >
                  <Icon name={action.icon} class="size-4 shrink-0 text-brand" />
                  <span class="flex-1">{action.label}</span>
                  <Show when={action.hint}>
                    <span class="text-xs text-muted">{action.hint}</span>
                  </Show>
                </button>
              )}
            </For>
          </div>
        </Show>
        <Show when={session.state.data}>
          <div class="flex flex-col gap-4 border-t border-line bg-canvas/50 p-4">
            <Conversation session={session} latest />
          </div>
        </Show>
      </div>
      <div class="flex items-center gap-2 border-t border-line px-3 py-2">
        <span class="flex flex-1 items-center gap-2 text-[11px] text-muted">
          <ModelMenu session={session} />
          {t("copilotCommand.enterToSendEscToClose")}
        </span>
        <Show when={session.state.data}>
          <Button size="sm" variant="ghost" onClick={() => copilot.choose("docked")}>
            {t("copilotCommand.continueInTheSidebar")}
            <Icon name="arrowRight" class="size-3.5" />
          </Button>
        </Show>
      </div>
      <AskDialog session={session} />
    </>
  );
}

// --- Writing mode -----------------------------------------------------------------------------

function WritingSurface(props: { onClose: () => void }) {
  const session = useSession();
  let list: HTMLDivElement | undefined;
  let input: HTMLTextAreaElement | undefined;
  followNewest(session, () => list);
  onSettled(() => input?.focus());
  const entryPage = session.openEntry;
  return (
    <>
      <header class="flex h-12 shrink-0 items-center gap-3 border-b border-line bg-surface px-4">
        <CopilotMark size="sm" />
        <span class="text-[0.8125rem] font-semibold">{t("copilotLayout.writingName")}</span>
        <Show when={session.openModel()}>
          {(model) => (
            <>
              <span class="h-4 w-px bg-line" />
              <span class="truncate text-[0.8125rem] text-muted">{model().displayName}</span>
            </>
          )}
        </Show>
        <span class="ms-auto flex items-center gap-1.5">
          <LayoutButton withText />
          <IconButton
            icon="pencil"
            label={t("copilot.newChat")}
            variant="ghost"
            size="sm"
            disabled={session.busy() || !session.state.data}
            onClick={session.reset}
          />
          <Button size="sm" onClick={() => props.onClose()}>
            <Icon name="x" class="size-4" />
            {t("copilotWriting.exitWritingMode")}
          </Button>
        </span>
      </header>
      <div class={`flex min-h-0 flex-1 flex-col md:flex-row`}>
        <section
          aria-label={t("copilot.copilot")}
          class={`flex min-h-0 flex-1 flex-col border-line bg-surface md:w-[28rem] md:flex-none md:border-e ${COPILOT_SURFACE}`}
        >
          <div
            ref={(element) => {
              list = element;
            }}
            class="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-4 py-5"
          >
            <Show
              when={session.state.data}
              fallback={
                <Welcome
                  onPick={(prompt) => {
                    session.store.setText(prompt);
                    input?.focus();
                  }}
                />
              }
            >
              <Conversation session={session} />
            </Show>
          </div>
          <div class="shrink-0 border-t border-line p-3">
            <SessionComposer
              session={session}
              ref={(element) => {
                input = element;
              }}
              footnote
            />
          </div>
        </section>
        <section class="hidden min-w-0 flex-1 flex-col gap-2 p-4 md:flex">
          <Show
            when={entryPage()}
            fallback={
              <div class="flex flex-1 items-center justify-center">
                <EmptyState
                  icon="eye"
                  title={t("copilotWriting.openAnEntryToSeeIt")}
                  description={t("copilotWriting.itsPreviewShowsHereAndUpdates")}
                />
              </div>
            }
          >
            {(page) => (
              <Loading fallback={<Spinner label={t("previewDrawer.startingPreview")} />}>
                <WritingPreview
                  model={page().model}
                  entryId={page().entryId}
                  locale={page().locale}
                />
              </Loading>
            )}
          </Show>
        </section>
      </div>
      <AskDialog session={session} />
    </>
  );
}

/**
 * The open entry's draft on the site, through its model's first preview URL; it loads again
 * whenever the draft is saved, so the Copilot's edits show as they land.
 */
function WritingPreview(props: { model: string; entryId: string; locale: string }) {
  const workspace = useWorkspace();
  const urls = useQuery(() =>
    convexQuery(api.previews.listUrls, { environmentId: workspace().environment._id }),
  );
  const draft = useQuery(() =>
    convexQuery(api.entries.get, {
      entryId: props.entryId as Id<"entries">,
      stage: "DRAFT",
      locale: props.locale,
    }),
  );
  const token = createPreviewToken();
  const model = () => workspace().snapshot.models.find((each) => each.apiId === props.model);
  const template = () => urls.data.find((url) => url.modelId === model()?.id)?.template;
  const src = (previewToken: string) => {
    const view = draft.data;
    const path = template();
    if (!view || !path) return null;
    return resolvePreviewUrl(path, {
      ...view.data,
      id: view.id,
      locale: props.locale,
      stage: "DRAFT",
      token: previewToken,
      model: props.model,
      environment: workspace().environment.apiId,
    });
  };
  const [reloads, setReloads] = createSignal(0);
  return (
    <Show
      when={template()}
      fallback={
        <div class="flex flex-1 items-center justify-center">
          <EmptyState
            icon="eye"
            title={t("copilotWriting.thisModelHasNoPreviewUrl")}
            description={t("copilotWriting.addOneToSeeTheEntry")}
            action={
              <Show when={workspace().permissions.includes("settings:write")}>
                <Link
                  to="/projects/$slug/settings"
                  params={{ slug: workspace().project.slug }}
                  search={{ env: workspace().environment.apiId }}
                  hash="previews"
                  class="link text-sm"
                >
                  {t("previewDrawer.addOneInSettings")}
                </Link>
              </Show>
            }
          />
        </div>
      }
    >
      <div class="flex items-center gap-2 text-xs text-muted">
        <span class="size-1.5 rounded-full bg-emerald-500" />
        <span class="flex-1">{t("copilotWriting.liveDraft")}</span>
        <Button size="sm" variant="ghost" onClick={() => setReloads(reloads() + 1)}>
          <Icon name="history" class="size-3.5" />
          {t("previewDrawer.reload")}
        </Button>
        <Show when={token() && src(token() as string)}>
          {(href) => (
            <a href={href()} target="_blank" rel="noreferrer" class="link flex items-center gap-1">
              {t("previewDrawer.openInNewTab")}
              <Icon name="externalLink" class="size-3.5" />
            </a>
          )}
        </Show>
      </div>
      <Show
        when={token() && src(token() as string)}
        fallback={<Spinner label={t("previewDrawer.startingPreview")} />}
      >
        {(href) => (
          // Keyed by the draft's last save and Reload: a new frame loads the page again.
          <For each={[`${draft.data?.updatedAt}:${reloads()}`]}>
            {() => (
              <iframe
                title={t("previewDrawer.previewOf", { title: model()?.displayName ?? "" })}
                src={href()}
                class="min-h-0 w-full flex-1 rounded-xl border border-line bg-white shadow-sm"
              />
            )}
          </For>
        )}
      </Show>
    </Show>
  );
}

// --- Parts ------------------------------------------------------------------------------------

const TOOLS: Record<string, { label: string; icon: IconName }> = {
  getSchema: {
    get label() {
      return t("copilot.readTheSchema");
    },
    icon: "database",
  },
  snapshot: {
    get label() {
      return t("copilot.lookedAtThePage");
    },
    icon: "eye",
  },
  query: {
    get label() {
      return t("copilot.searchedThePage");
    },
    icon: "search",
  },
  act: {
    get label() {
      return t("copilot.workedOnThePage");
    },
    icon: "zap",
  },
  // AI-01 (convex/copilot.ts).
  inferSchemaFromSample: {
    get label() {
      return t("copilot.readTheSample");
    },
    icon: "braces",
  },
  explainChangeset: {
    get label() {
      return t("copilot.readTheProposedChanges");
    },
    icon: "gitBranch",
  },
  readDocs: {
    get label() {
      return t("copilot.readDocs");
    },
    icon: "fileText",
  },
  readEntries: {
    get label() {
      return t("copilot.readEntries");
    },
    icon: "fileText",
  },
};

const textOf = (part: Part) => (part.kind === "text" && part.text ? part.text : null);
const toolOf = (part: Part, ...names: string[]): ToolPart | null =>
  part.kind === "tool" && (names.length === 0 || names.includes(part.name)) ? part : null;

function PartView(props: {
  part: Part;
  user: boolean;
  /** Answers a Studio tool's call (publishEntry). */
  answer: (call: ToolPart, output: unknown) => void;
}) {
  return (
    <Switch>
      <Match when={textOf(props.part)}>
        {(text) => (
          <Show when={!props.user} fallback={<UserMessage text={text()} />}>
            <Markdown source={text()} />
          </Show>
        )}
      </Match>
      <Match when={toolOf(props.part, "proposeChangeset")}>
        {(part) => <Proposal part={part()} />}
      </Match>
      <Match when={toolOf(props.part, "updateEntry", "createEntry")}>
        {(part) => <EntryChange part={part()} />}
      </Match>
      <Match when={toolOf(props.part, "publishEntry")}>
        {(part) => (
          <PublishRequest part={part()} onAnswer={(output) => props.answer(part(), output)} />
        )}
      </Match>
      <Match
        when={(() => {
          const part = toolOf(props.part, "generateSampleEntries");
          return part?.state === "output-available" && Array.isArray(record(part.output).created)
            ? part
            : null;
        })()}
      >
        {(part) => (
          <SampleEntries
            model={String(record(part().input).model ?? "")}
            output={record(part().output)}
          />
        )}
      </Match>
      <Match when={toolOf(props.part)}>
        {(part) => (
          <ToolStep
            icon={TOOLS[part().name]?.icon ?? "zap"}
            label={TOOLS[part().name]?.label ?? part().name}
            done={part().state.startsWith("output")}
          />
        )}
      </Match>
    </Switch>
  );
}

/** A schema change the Copilot proposed: what it changes, and where to review it. */
function Proposal(props: { part: ToolPart }) {
  const workspace = useWorkspace();
  const output = () => record(props.part.output);
  const title = () => String(record(props.part.input).title ?? "");
  const changes = () => {
    const value = output().changes;
    return Array.isArray(value) ? value.filter((change) => typeof change === "string") : null;
  };
  return (
    <Show
      when={changes()}
      fallback={
        <Show
          when={output().error}
          fallback={
            <span class="flex items-center gap-2 text-xs text-muted">
              <span class="flex size-5 items-center justify-center rounded-full border border-line bg-canvas">
                <SpinnerIcon class="size-3 text-brand" />
              </span>
              {t("copilot.proposingAChange")}
            </span>
          }
        >
          {(error) => (
            <p class="flex w-full gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-200">
              <Icon name="zap" class="mt-px size-3.5 shrink-0" />
              {t("copilot.couldntPropose", { error: String(error()) })}
            </p>
          )}
        </Show>
      }
    >
      {(list) => (
        <div class="flex w-full flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-xs">
          <div class="flex items-start gap-2.5 border-b border-line bg-canvas/60 px-3 py-2.5">
            <span class="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-amber-100 text-amber-700 dark:bg-amber-500/15 dark:text-amber-300">
              <Icon name="gitBranch" class="size-3.5" />
            </span>
            <div class="flex min-w-0 flex-1 flex-col">
              <p class="text-[0.8125rem] font-medium">
                {t("copilot.proposed", { title: title() })}
              </p>
              <p class="text-xs text-muted">
                {t("copilot.draftChangeset", { count: list().length })}
              </p>
            </div>
          </div>
          <ul class="flex flex-col gap-1 px-3 py-2.5 font-mono text-[11px] leading-relaxed">
            <For each={list()}>
              {(change) => (
                <li class={`break-words ${CHANGE_TONES[change.charAt(0)] ?? "text-ink"}`}>
                  {change}
                </li>
              )}
            </For>
          </ul>
          <Link
            to="/projects/$slug/schema"
            params={{ slug: workspace().project.slug }}
            search={{ env: workspace().environment.apiId }}
            class="flex items-center justify-between border-t border-line px-3 py-2 text-xs font-medium text-brand transition-colors hover:bg-canvas"
          >
            {t("copilot.reviewItUnderSchema")}
            <Icon name="arrowRight" class="size-3.5" />
          </Link>
        </div>
      )}
    </Show>
  );
}

/** Proposal lines start with + (added), - (removed) or ~ (changed). */
const CHANGE_TONES: Record<string, string> = {
  "+": "text-emerald-700 dark:text-emerald-300",
  "-": "text-red-700 dark:text-red-300",
  "~": "text-amber-700 dark:text-amber-300",
};
