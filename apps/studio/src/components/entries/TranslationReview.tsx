import { useQuery } from "@tanstack/solid-query";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/solid/dialog";
import { toast } from "@ui-sdk/solid/toast";
import { convexQuery, useConvexAction, useConvexMutation } from "@zelto/convex-solid";
import { innerValueKey, type ModelDef } from "@zelto/core";
import { Badge, Button, Icon, SelectField } from "@zelto/ui";
import type { FunctionArgs } from "convex/server";
import { createSignal, For, Match, onSettled, Show, Switch } from "solid-js";
import { SpinnerIcon } from "~/components/Spinner";
import { AiLimitNotice } from "~/components/usage/AiLimitNotice";
import { t } from "~/i18n";
import { api, type Id } from "~/lib/convex";
import { type AppError, toAppError } from "~/lib/errors";
import { useWorkspace } from "~/lib/workspace";
import { ValuePreview } from "./LocaleCompare";
import { richTextBlocks, textDirection } from "./locales";

/** A translated text inside a block, to read: rich text by paragraph. */
const partText = (value: unknown) =>
  typeof value === "string" ? value : richTextBlocks(value).join("\n");

/** A translated text inside a component field: its block (by item id) and inner field. */
interface SuggestionPart {
  path: string;
  /** Readable names on the way, e.g. ["Blocks", "Hero #2", "Heading"]. */
  labels: string[];
  itemId: string;
  /** The inner field's apiId. */
  field: string;
  source: unknown;
  suggestion: unknown;
}

interface Suggestion {
  apiId: string;
  source: unknown;
  suggestion: unknown;
  /** The whole suggestion came from the translation memory. */
  fromMemory?: boolean | undefined;
  /** Component fields: the texts translated inside their blocks. */
  parts?: SuggestionPart[] | undefined;
}

/**
 * AI translation, reviewed field by field: the source value beside the suggestion, each
 * accepted or rejected; a component field lists the texts translated in its blocks. `onApply`
 * gets the accepted values (API data by field apiId) and, for shared blocks, the translated
 * inner values by field apiId then `innerValueKey`, which go into the blocks as this locale's
 * own; the editor puts them in the form and autosave saves them.
 */
export function TranslationReview(props: {
  entryId: Id<"entries">;
  model: ModelDef;
  sourceLocale: string;
  targetLocale: string;
  fieldApiIds: string[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onApply: (
    values: Record<string, unknown>,
    inner: Record<string, Record<string, unknown>>,
  ) => void;
}) {
  const workspace = useWorkspace();
  const languageOf = (code: string) =>
    workspace().environment.locales.find((locale) => locale.code === code)?.displayName ?? code;
  // Translation connectors (L10N-08): DeepL, Google and webhook connectors besides the AI model.
  const providers = useQuery(() =>
    convexQuery(
      api.translations.providers,
      props.open ? { environmentId: workspace().environment._id } : "skip",
    ),
  );
  const providerOptions = () => [
    { value: "ai", label: t("translationReview.aiModel") },
    ...(providers.data?.deepl ? [{ value: "deepl", label: "DeepL" }] : []),
    ...(providers.data?.google
      ? [{ value: "google", label: t("translationReview.googleTranslate") }]
      : []),
    ...(providers.data?.connectors ?? []).map((connector) => ({
      value: `webhook:${connector._id}`,
      label: connector.name,
    })),
  ];
  const [provider, setProvider] = createSignal("ai");
  type Provider = FunctionArgs<typeof api.translate.fields>["provider"];
  const providerArg = (): Provider => {
    const value = provider();
    if (value === "deepl" || value === "google") return { kind: value };
    const connector = providers.data?.connectors.find(
      (candidate) => `webhook:${candidate._id}` === value,
    );
    return connector ? { kind: "webhook", connectorId: connector._id } : undefined;
  };
  return (
    <Dialog open={props.open} onOpenChange={(open) => props.onOpenChange(open)}>
      <DialogBackdrop />
      <DialogContent class="w-full max-w-3xl gap-0 p-0">
        <div class="flex max-h-[85dvh] flex-col">
          <header class="flex flex-col gap-1 px-5 pt-5 pb-4">
            <DialogTitle class="flex items-center gap-2 text-base font-semibold">
              <Icon name="sparkles" class="size-4 text-brand" />
              {t("translationReview.translateFromInto", {
                language: languageOf(props.sourceLocale),
                language2: languageOf(props.targetLocale),
              })}
            </DialogTitle>
            <DialogDescription class="text-[0.8125rem] text-muted">
              {t("translationReview.suggestionsFollowTheGlossarySettingsLocales")}
            </DialogDescription>
            <Show when={providerOptions().length > 1}>
              <div
                class="mt-2 max-w-60"
                data-agent-confirm={t("translationReview.theTextIsSentToTheProvider")}
              >
                <SelectField
                  label={t("translationReview.translateWith")}
                  options={providerOptions()}
                  value={provider()}
                  onValueChange={(value) => value && setProvider(value)}
                />
              </div>
            </Show>
          </header>
          {/* A fresh body per provider: each asks for its own suggestions. */}
          <Show when={provider()} keyed>
            <ReviewBody {...props} languageOf={languageOf} provider={providerArg()} />
          </Show>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** The dialog's body; created when it opens, so each opening asks for fresh suggestions. */
function ReviewBody(
  props: Parameters<typeof TranslationReview>[0] & {
    languageOf: (code: string) => string;
    /** A translation connector; absent: the AI model. */
    provider: FunctionArgs<typeof api.translate.fields>["provider"];
  },
) {
  const workspace = useWorkspace();
  const translate = useConvexAction(api.translate.fields);
  const remember = useConvexMutation(api.translations.rememberApproved);
  const [results, setResults] = createSignal<Suggestion[] | null>(null);
  const [error, setError] = createSignal<AppError | null>(null);
  // Field apiId → accepted; every suggestion starts accepted.
  const [accepted, setAccepted] = createSignal<Partial<Record<string, boolean>>>({});
  const fieldOf = (apiId: string) => props.model.fields.find((field) => field.apiId === apiId);
  const usable = () => (results() ?? []).filter((result) => result.suggestion !== null);
  const chosen = () => usable().filter((result) => accepted()[result.apiId] !== false);

  onSettled(() => {
    const provider = props.provider;
    translate({
      entryId: props.entryId,
      sourceLocale: props.sourceLocale,
      targetLocale: props.targetLocale,
      fieldApiIds: props.fieldApiIds,
      ...(provider ? { provider } : {}),
    }).then(setResults, (cause: unknown) => setError(toAppError(cause)));
  });

  return (
    <>
      <div class="min-h-0 flex-1 overflow-y-auto border-y border-line">
        <Switch>
          <Match when={error()}>
            {/* AI budgets (components/usage): a used-up budget says when it resets. */}
            {(failure) => <AiLimitNotice error={failure()} class="mx-5 my-6" />}
          </Match>
          <Match when={results()}>
            {(list) => (
              <ul
                class="m-0 flex list-none flex-col divide-y divide-line p-0"
                aria-label={t("common.fields")}
              >
                <For each={list()}>
                  {(result) => {
                    const field = fieldOf(result.apiId);
                    const isAccepted = () => accepted()[result.apiId] !== false;
                    return (
                      <Show when={field}>
                        {(def) => (
                          <li class="flex flex-col gap-2.5 px-5 py-4">
                            <div class="flex items-center gap-2">
                              <span class="text-sm font-medium">{def().displayName}</span>
                              <Show when={result.fromMemory}>
                                <Badge tone="success">
                                  {t("translationReview.fromTranslationMemory")}
                                </Badge>
                              </Show>
                              <Show
                                when={result.suggestion !== null}
                                fallback={
                                  <span class="ms-auto text-xs text-muted">
                                    {result.source === null
                                      ? t("translationReview.nothingToTranslate")
                                      : t("translationReview.noSuggestion")}
                                  </span>
                                }
                              >
                                <fieldset
                                  class="m-0 ms-auto flex shrink-0 rounded-md border-0 p-0 ring-1 ring-line ring-inset"
                                  aria-label={t("translationReview.translation", {
                                    displayName: def().displayName,
                                  })}
                                >
                                  <button
                                    type="button"
                                    aria-pressed={isAccepted() ? "true" : "false"}
                                    class="inline-flex h-7 items-center gap-1 rounded-s-md px-2.5 text-xs font-medium text-muted transition-colors aria-pressed:bg-brand-soft aria-pressed:text-brand"
                                    onClick={() =>
                                      setAccepted({ ...accepted(), [result.apiId]: true })
                                    }
                                  >
                                    <Icon name="check" class="size-3" />
                                    {t("translationReview.accept")}
                                  </button>
                                  <button
                                    type="button"
                                    aria-pressed={isAccepted() ? "false" : "true"}
                                    class="inline-flex h-7 items-center gap-1 rounded-e-md px-2.5 text-xs font-medium text-muted transition-colors aria-pressed:bg-canvas aria-pressed:text-ink"
                                    onClick={() =>
                                      setAccepted({ ...accepted(), [result.apiId]: false })
                                    }
                                  >
                                    <Icon name="x" class="size-3" />
                                    {t("translationReview.reject")}
                                  </button>
                                </fieldset>
                              </Show>
                            </div>
                            <Show
                              when={def().type === "component" && result.parts}
                              fallback={
                                <div class="grid gap-3 sm:grid-cols-2">
                                  <div class="flex min-w-0 flex-col gap-1">
                                    <span class="text-xs text-muted">
                                      {props.languageOf(props.sourceLocale)}
                                    </span>
                                    <div class="rounded-lg bg-canvas px-3 py-2 ring-1 ring-line ring-inset">
                                      <ValuePreview
                                        field={def()}
                                        value={result.source}
                                        dir={textDirection(props.sourceLocale)}
                                      />
                                    </div>
                                  </div>
                                  <Show when={result.suggestion !== null}>
                                    <div class="flex min-w-0 flex-col gap-1">
                                      <span class="text-xs text-muted">
                                        {t("translationReview.suggestion", {
                                          language: props.languageOf(props.targetLocale),
                                        })}
                                      </span>
                                      <div
                                        class={`rounded-lg px-3 py-2 ring-1 ring-inset transition-opacity ${
                                          isAccepted()
                                            ? "bg-brand-soft/40 ring-brand/30"
                                            : "bg-canvas opacity-50 ring-line"
                                        }`}
                                      >
                                        <ValuePreview
                                          field={def()}
                                          value={result.suggestion}
                                          dir={textDirection(props.targetLocale)}
                                        />
                                      </div>
                                    </div>
                                  </Show>
                                </div>
                              }
                            >
                              {(parts) => (
                                <ul class="m-0 flex list-none flex-col gap-3 p-0">
                                  <For each={parts()}>
                                    {(part) => (
                                      <li class="flex min-w-0 flex-col gap-1.5">
                                        <span
                                          class="truncate text-xs font-medium text-muted"
                                          title={part.labels.join(" › ")}
                                        >
                                          {part.labels.join(" › ")}
                                        </span>
                                        <div class="grid gap-3 sm:grid-cols-2">
                                          <p
                                            dir={textDirection(props.sourceLocale)}
                                            class="m-0 rounded-lg bg-canvas px-3 py-2 text-sm whitespace-pre-line break-words ring-1 ring-line ring-inset"
                                          >
                                            {partText(part.source)}
                                          </p>
                                          <p
                                            dir={textDirection(props.targetLocale)}
                                            class={`m-0 rounded-lg px-3 py-2 text-sm whitespace-pre-line break-words ring-1 ring-inset transition-opacity ${
                                              isAccepted()
                                                ? "bg-brand-soft/40 ring-brand/30"
                                                : "bg-canvas opacity-50 ring-line"
                                            }`}
                                          >
                                            {partText(part.suggestion)}
                                          </p>
                                        </div>
                                      </li>
                                    )}
                                  </For>
                                </ul>
                              )}
                            </Show>
                          </li>
                        )}
                      </Show>
                    );
                  }}
                </For>
              </ul>
            )}
          </Match>
          <Match when>
            <p class="m-0 flex items-center gap-2 px-5 py-6 text-sm text-muted" role="status">
              <SpinnerIcon class="size-3.5 text-brand" />
              {t("translationReview.translating", { count: props.fieldApiIds.length })}
            </p>
          </Match>
        </Switch>
      </div>
      <footer class="flex items-center justify-end gap-2 px-5 py-3.5">
        <Show when={results()}>
          <span class="me-auto text-xs text-muted">
            {t("translationReview.ofAccepted", { count: chosen().length, count2: usable().length })}
          </span>
        </Show>
        <DialogClose>{t("common.cancel")}</DialogClose>
        <Button
          variant="solid"
          disabled={chosen().length === 0}
          onClick={() => {
            // Shared blocks take their translated texts block by block; the others, whole.
            const sharedBlocks = (result: Suggestion) =>
              Boolean(fieldOf(result.apiId) && !fieldOf(result.apiId)?.localized && result.parts);
            props.onApply(
              Object.fromEntries(
                chosen()
                  .filter((result) => !sharedBlocks(result))
                  .map((result) => [result.apiId, result.suggestion]),
              ),
              Object.fromEntries(
                chosen()
                  .filter(sharedBlocks)
                  .map((result) => [
                    result.apiId,
                    Object.fromEntries(
                      (result.parts ?? []).map((part) => [
                        innerValueKey(part.itemId, part.field),
                        part.suggestion,
                      ]),
                    ),
                  ]),
              ),
            );
            // Accepted translations teach the translation memory (L10N-08).
            const texts = chosen().flatMap((result) =>
              result.parts
                ? result.parts
                    .filter((part) => part.suggestion !== null && part.source !== null)
                    .map((part) => ({
                      type: typeof part.source === "string" ? "text" : "richText",
                      source: part.source,
                      target: part.suggestion,
                      field: result.apiId,
                    }))
                : [
                    {
                      type: fieldOf(result.apiId)?.type ?? "text",
                      source: result.source,
                      target: result.suggestion,
                      field: result.apiId,
                    },
                  ],
            );
            if (texts.length > 0) {
              void remember({
                environmentId: workspace().environment._id,
                sourceLocale: props.sourceLocale,
                targetLocale: props.targetLocale,
                texts: texts.slice(0, 200),
                entryId: props.entryId,
              }).catch((cause: unknown) =>
                toast(t("translationReview.theTranslationsWerentRemembered"), {
                  description: toAppError(cause).message,
                }),
              );
            }
            props.onOpenChange(false);
          }}
        >
          {t("translationReview.applyTranslations", { count: chosen().length })}
        </Button>
      </footer>
    </>
  );
}
