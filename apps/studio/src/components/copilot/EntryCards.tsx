import type { JSX } from "@solidjs/web";
import { useQuery } from "@tanstack/solid-query";
import { Link } from "@tanstack/solid-router";
import { convexQuery, useConvexMutation } from "@zelto/convex-solid";
import { Button, Icon, Skeleton } from "@zelto/ui";
import { createSignal, Errored, For, Loading, Match, Show, Switch } from "solid-js";
import { t } from "~/i18n";
import { Trans } from "~/i18n/Trans";
import { api, type Id } from "~/lib/convex";
import { toAppError } from "~/lib/errors";
import { useWorkspace } from "~/lib/workspace";
import { isCopilotEditUndone, useUndoCopilotEdit } from "./copilotEdits";
import { CopilotAlert, record, type ToolPart, ToolStep } from "./parts";

/**
 * What the Copilot does to content, in the conversation: the draft changes it saved
 * (`updateEntry`, `createEntry`), with Open and Undo, and its requests to publish
 * (`publishEntry`), which publish only when the person confirms.
 */

export interface FieldChange {
  field: string;
  /** The field's display name. */
  label: string;
  before: string | null;
  after: string | null;
}

/** Changes saved in an entry's draft: each field before and after. */
export function EntryChangesCard(props: {
  created: boolean;
  title: string;
  summary: string;
  changes: FieldChange[];
  actions?: JSX.Element;
}) {
  return (
    <div class="flex w-full flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-xs">
      <div class="flex items-start gap-2.5 border-b border-line bg-canvas/60 px-3 py-2.5">
        <span class="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-brand-soft text-brand">
          <Icon name={props.created ? "plus" : "pencil"} class="size-3.5" />
        </span>
        <div class="flex min-w-0 flex-1 flex-col">
          <p class="truncate text-[0.8125rem] font-medium">
            {props.created
              ? t("copilot.draftedEntry", { title: props.title })
              : t("copilot.editedEntry", { title: props.title })}
          </p>
          <p class="text-xs text-muted">{props.summary}</p>
        </div>
      </div>
      <Show when={props.changes.length > 0}>
        <ul class="flex flex-col divide-y divide-line">
          <For each={props.changes}>
            {(change) => (
              <li class="flex flex-col gap-1 px-3 py-2">
                <span class="text-[11px] font-medium text-muted">{change.label}</span>
                <Show when={!props.created && change.before !== null}>
                  <span class="line-clamp-2 text-xs break-words text-muted line-through decoration-red-400/70">
                    {change.before}
                  </span>
                </Show>
                <span class="line-clamp-3 border-s-2 border-emerald-500/70 ps-2 text-xs break-words whitespace-pre-line text-ink">
                  {change.after ?? t("copilot.empty")}
                </span>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <Show when={props.actions}>
        <div class="flex items-center justify-end gap-1 border-t border-line px-2 py-1.5">
          {props.actions}
        </div>
      </Show>
    </div>
  );
}

export type PublishState = "ask" | "busy" | "published" | "declined" | "failed";

/**
 * The Copilot asking to publish an entry: Publish or Don't publish, then what happened. `title`
 * is the entry's title, or an element that shows it.
 */
export function PublishCard(props: {
  title: JSX.Element;
  state: PublishState;
  detail?: string;
  onPublish?: () => void;
  onDecline?: () => void;
}) {
  return (
    <div
      class={`flex w-full flex-col overflow-hidden rounded-xl border bg-surface shadow-xs ${
        props.state === "ask" || props.state === "busy"
          ? "border-brand/40 ring-3 ring-brand/10"
          : "border-line"
      }`}
    >
      <div class="flex items-start gap-2.5 px-3 py-2.5">
        <span class="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-emerald-100 text-emerald-700 dark:bg-emerald-500/15 dark:text-emerald-300">
          <Icon name="upload" class="size-3.5" />
        </span>
        <div class="flex min-w-0 flex-1 flex-col">
          <p class="text-[0.8125rem] font-medium break-words">
            <Trans message="copilot.publishEntry" values={{ title: props.title }} />
          </p>
          <p class="text-xs text-muted">{t("copilot.theDraftGoesLive")}</p>
        </div>
      </div>
      <Switch>
        <Match when={props.state === "ask" || props.state === "busy"}>
          <div class="flex justify-end gap-2 border-t border-line px-3 py-2">
            <Button
              size="sm"
              variant="ghost"
              disabled={props.state === "busy"}
              onClick={() => props.onDecline?.()}
            >
              {t("copilot.dontPublish")}
            </Button>
            <Button
              size="sm"
              variant="solid"
              disabled={props.state === "busy"}
              onClick={() => props.onPublish?.()}
            >
              {props.state === "busy" ? t("copilot.publishing") : t("common.publish")}
            </Button>
          </div>
        </Match>
        <Match when={props.state === "published"}>
          <p class="flex items-center gap-1.5 border-t border-line px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">
            <Icon name="circleCheck" class="size-3.5" />
            {t("copilot.published")}
          </p>
        </Match>
        <Match when={props.state === "declined"}>
          <p class="flex items-center gap-1.5 border-t border-line px-3 py-2 text-xs text-muted">
            <Icon name="x" class="size-3.5" />
            {t("copilot.notPublished")}
          </p>
        </Match>
        <Match when={props.state === "failed"}>
          <div class="border-t border-line px-3 py-2">
            <CopilotAlert>
              {t("copilot.couldntPublish", { error: props.detail ?? "" })}
            </CopilotAlert>
          </div>
        </Match>
      </Switch>
    </div>
  );
}

const textOrNull = (value: unknown) => (typeof value === "string" ? value : null);

/** `updateEntry` and `createEntry`: what the Copilot saved in a draft, with Open and Undo. */
export function EntryChange(props: { part: ToolPart }) {
  const workspace = useWorkspace();
  const undoEdit = useUndoCopilotEdit();
  const [busy, setBusy] = createSignal(false);
  const created = () => props.part.name === "createEntry";
  const output = () => record(props.part.output);
  const model = () =>
    workspace().snapshot.models.find((candidate) => candidate.apiId === output().model);
  const changes = (): FieldChange[] => {
    const list: unknown = output().changes;
    return (Array.isArray(list) ? list : []).map((value: unknown) => {
      const change = record(value);
      const field = String(change.field ?? "");
      return {
        field,
        label: model()?.fields.find((candidate) => candidate.apiId === field)?.displayName ?? field,
        before: textOrNull(change.before),
        after: textOrNull(change.after),
      };
    });
  };
  const changeId = () => textOrNull(output().changeId);
  // Undone here or from the field's mark in the editor (copilotEdits.ts).
  const undone = () => {
    const id = changeId();
    return id !== null && isCopilotEditUndone(id);
  };
  const canUndo = () =>
    !created() &&
    changeId() !== null &&
    workspace().permissions.some((held) => held === "content:update");
  const onUndo = async () => {
    const id = changeId();
    if (!id) return;
    setBusy(true);
    await undoEdit(id);
    setBusy(false);
  };
  const summary = () => {
    const name = model()?.displayName ?? String(output().model ?? "");
    if (undone()) return t("copilot.changesUndone", { model: name });
    return t("copilot.fieldsInTheDraft", { model: name, count: changes().length });
  };
  return (
    <Switch>
      <Match when={!props.part.state.startsWith("output")}>
        <ToolStep
          icon={created() ? "plus" : "pencil"}
          label={created() ? t("copilot.writingADraft") : t("copilot.editingTheEntry")}
          done={false}
        />
      </Match>
      <Match when={typeof output().id !== "string"}>
        <CopilotAlert>
          {t("copilot.couldntSave", { error: String(output().error ?? props.part.state) })}
        </CopilotAlert>
      </Match>
      <Match when={true}>
        <EntryChangesCard
          created={created()}
          title={textOrNull(output().title) ?? t("copilot.untitled")}
          summary={summary()}
          changes={undone() ? [] : changes()}
          actions={
            <>
              <Show when={canUndo() && !undone()}>
                <Button size="sm" variant="ghost" disabled={busy()} onClick={() => void onUndo()}>
                  {t("common.undo")}
                </Button>
              </Show>
              <Link
                to="/projects/$slug/content/$modelApiId/$entryId"
                params={{
                  slug: workspace().project.slug,
                  modelApiId: String(output().model ?? ""),
                  entryId: String(output().id),
                }}
                search={{ env: workspace().environment.apiId }}
                class="flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium text-brand transition-colors hover:bg-canvas"
              >
                {t("common.open")}
                <Icon name="arrowRight" class="size-3.5" />
              </Link>
            </>
          }
        />
      </Match>
    </Switch>
  );
}

/**
 * `publishEntry`: the Copilot asks; Publish publishes the draft as the person (their own
 * permissions and checks), and the answer goes back to the Copilot through `onAnswer`.
 */
export function PublishRequest(props: { part: ToolPart; onAnswer: (output: unknown) => void }) {
  const publish = useConvexMutation(api.entries.publish);
  const input = () => record(props.part.input);
  const entryId = () => String(input().id ?? "");
  const locales = () => {
    const value = input().locales;
    return Array.isArray(value) ? value.filter((item) => typeof item === "string") : undefined;
  };
  // Answered here, before the conversation shows the answer.
  const [answer, setAnswer] = createSignal<Record<string, unknown> | null>(null);
  const [busy, setBusy] = createSignal(false);
  const result = () =>
    props.part.state.startsWith("output") ? record(props.part.output) : answer();
  const state = (): PublishState => {
    const done = result();
    if (busy()) return "busy";
    if (!done) return "ask";
    if (done.published) return "published";
    if (done.declined) return "declined";
    return "failed";
  };
  const answerWith = (output: Record<string, unknown>) => {
    setAnswer(output);
    props.onAnswer(output);
  };
  const confirm = async () => {
    setBusy(true);
    try {
      const { revision } = await publish({
        entryId: entryId() as Id<"entries">,
        ...(locales() ? { locales: locales() } : {}),
      });
      answerWith({ published: true, revision });
    } catch (error) {
      answerWith({ error: toAppError(error).message });
    } finally {
      setBusy(false);
    }
  };
  return (
    <PublishCard
      title={<EntryTitle entryId={entryId()} />}
      state={state()}
      detail={String(result()?.error ?? "")}
      onPublish={() => void confirm()}
      onDecline={() => answerWith({ declined: true })}
    />
  );
}

/** An entry's title in its draft, by id; "Untitled" when it has none or can't be read. */
function EntryTitle(props: { entryId: string }) {
  return (
    <Errored fallback={() => <>{t("copilot.untitled")}</>}>
      <Loading fallback={<Skeleton class="inline-block h-3 w-24 align-middle" />}>
        <DraftTitle entryId={props.entryId} />
      </Loading>
    </Errored>
  );
}

function DraftTitle(props: { entryId: string }) {
  const workspace = useWorkspace();
  const view = useQuery(() =>
    convexQuery(api.entries.get, {
      entryId: props.entryId as Id<"entries">,
      stage: "DRAFT",
      locale: workspace().environment.defaultLocale,
    }),
  );
  const title = () => {
    const entry = view.data;
    const model = workspace().snapshot.models.find(
      (candidate) => candidate.apiId === entry?.modelApiId,
    );
    const field = model?.fields.find((candidate) => candidate.id === model.titleFieldId);
    const value = field && entry ? entry.data[field.apiId] : null;
    return typeof value === "string" && value ? value : t("copilot.untitled");
  };
  return <>{title()}</>;
}
