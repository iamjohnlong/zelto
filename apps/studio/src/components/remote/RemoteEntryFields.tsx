import type { JSX } from "@solidjs/web";
import { useQuery } from "@tanstack/solid-query";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/solid/dialog";
import { Input } from "@ui-sdk/solid/input";
import { toast } from "@ui-sdk/solid/toast";
import { convexQuery, useConvexAction } from "@zelto/convex-solid";
import { type ExternalReferenceValue, type FieldDef, isExternalReferenceValue } from "@zelto/core";
import { Badge, Button, EmptyState, Icon, IconButton, Skeleton } from "@zelto/ui";
import type { FunctionReturnType } from "convex/server";
import { createEffect, createSignal, For, Loading, Show } from "solid-js";
import { FieldFooter, FieldHeading, FieldName } from "~/components/entries/FieldInput";
import { t } from "~/i18n";
import { Trans } from "~/i18n/Trans";
import { api } from "~/lib/convex";
import { toAppError } from "~/lib/errors";
import { useWorkspace } from "~/lib/workspace";
import { OutcomeData } from "./remoteUi";

type Preview = FunctionReturnType<typeof api.remoteSources.previewField>;
type Found = FunctionReturnType<typeof api.remoteSources.search>["results"][number];

/** The saved entry a remote field previews: it re-fetches when the draft is saved again. */
export interface SavedEntry {
  id: string;
  updatedAt: number;
}

/**
 * A remote field in the editor: read-only data fetched from its source for the entry's saved
 * draft in this locale, with a refresh. It has no form value and is never sent.
 */
export function RemoteFieldCard(props: {
  field: FieldDef;
  name: string;
  locale: string;
  description?: string | undefined;
  /** The saved entry; null while it's new, or inside a component (fetched when it's read). */
  entry: SavedEntry | null;
  addon?: JSX.Element;
}) {
  const preview = useConvexAction(api.remoteSources.previewField);
  const [result, setResult] = createSignal<Preview | null>(null);
  const [loading, setLoading] = createSignal(false);
  let latest = 0;

  const load = async (entryId: string, fresh: boolean) => {
    const call = ++latest;
    setLoading(true);
    try {
      const next = await preview({
        entryId,
        fieldApiId: props.field.apiId,
        locale: props.locale,
        fresh,
      });
      if (call === latest) setResult(next);
    } catch (error) {
      if (call === latest) {
        const appError = toAppError(error);
        setResult({
          sourceName: "",
          outcome: { ok: false, code: appError.code, message: appError.message },
        });
      }
    } finally {
      if (call === latest) setLoading(false);
    }
  };

  // Fetch again when the entry is saved or the locale changes (cached responses are reused).
  createEffect(
    () => [props.entry?.id, props.entry?.updatedAt, props.locale] as const,
    ([entryId]) => {
      if (entryId) void load(entryId, false);
    },
  );

  return (
    <section class="flex min-w-0 flex-col gap-1.5" aria-labelledby={`${props.name}-label`}>
      <FieldHeading
        field={props.field}
        locale={props.locale}
        addon={props.addon}
        label={
          <span id={`${props.name}-label`} class="text-sm font-medium">
            <FieldName field={props.field} />
          </span>
        }
      />
      <div class="overflow-hidden rounded-lg border border-line bg-canvas/40">
        <div class="flex min-h-9 items-center gap-2 border-b border-line px-3 py-1.5 text-xs text-muted">
          <Icon name="database" class="size-3.5 shrink-0" />
          <span class="min-w-0 flex-1 truncate">
            <Show
              when={result()?.sourceName}
              fallback={t("remoteEntryFields.fetchedFromItsRemoteSource")}
            >
              {(name) => (
                <>
                  <Trans
                    message="remoteEntryFields.fetchedFrom"
                    values={{ name: name() }}
                    tags={{
                      span: (children) => <span class="font-medium text-ink">{children}</span>,
                    }}
                  />
                </>
              )}
            </Show>
            <Show when={result()?.outcome.cache}>{(cache) => <> · {cache()}</>}</Show>
          </span>
          <Badge>{t("common.readOnly")}</Badge>
          <Show when={props.entry}>
            {(entry) => (
              <IconButton
                icon="history"
                variant="ghost"
                size="sm"
                label={t("remoteEntryFields.refresh", { displayName: props.field.displayName })}
                disabled={loading()}
                onClick={() => void load(entry().id, true)}
              />
            )}
          </Show>
        </div>
        <div class="max-h-80 overflow-auto px-3 py-2.5">
          <Show
            when={props.entry}
            fallback={
              <p class="m-0 text-xs text-muted">
                {t("remoteEntryFields.saveTheEntryToFetchFrom", {
                  displayName: props.field.displayName,
                })}
              </p>
            }
          >
            <Show
              when={result()}
              fallback={
                <div class="flex flex-col gap-2 py-1">
                  <Skeleton class="h-3.5 w-2/3" />
                  <Skeleton class="h-3.5 w-1/2" />
                </div>
              }
            >
              {(current) => (
                <Show
                  when={current().outcome.ok}
                  fallback={
                    <div role="alert" class="flex items-start gap-2 text-xs">
                      <Badge tone="danger">{current().outcome.code ?? t("common.error")}</Badge>
                      <span class="text-red-700 dark:text-red-300">
                        {current().outcome.message}
                      </span>
                    </div>
                  }
                >
                  <div class={loading() ? "opacity-60 transition-opacity" : ""}>
                    <OutcomeData text={current().outcome.data} />
                  </div>
                </Show>
              )}
            </Show>
          </Show>
        </div>
      </div>
      <FieldFooter id={props.name} description={props.description} />
    </section>
  );
}

/**
 * An external reference in the editor: the picked records as rows (cached label, type, id) with
 * refresh, reorder and remove, and a picker that searches the source.
 */
export function ExternalReferenceField(props: {
  field: FieldDef;
  label: string;
  name: string;
  locale: string;
  description?: string | undefined;
  error?: string | undefined;
  required?: boolean;
  value: unknown;
  onValueChange: (value: ExternalReferenceValue | ExternalReferenceValue[] | null) => void;
  addon?: JSX.Element;
}) {
  const workspace = useWorkspace();
  const lookup = useConvexAction(api.remoteSources.lookup);
  const sources = useQuery(() =>
    convexQuery(api.remoteSources.list, { environmentId: workspace().environment._id }),
  );
  const [picking, setPicking] = createSignal(false);
  const [refreshing, setRefreshing] = createSignal<string | null>(null);
  const refs = () =>
    (Array.isArray(props.value) ? props.value : [props.value]).filter(isExternalReferenceValue);
  const setRefs = (next: ExternalReferenceValue[]) =>
    props.onValueChange(props.field.list ? next : (next[0] ?? null));
  const move = (index: number, by: number) => {
    const next = [...refs()];
    const [item] = next.splice(index, 1);
    if (item === undefined) return;
    next.splice(index + by, 0, item);
    setRefs(next);
  };
  const typeName = (reference: ExternalReferenceValue) => {
    const source = sources.data.find((candidate) => candidate.sourceId === reference.source);
    return `${source?.typePrefix ?? ""}${reference.type}`;
  };
  const refresh = async (reference: ExternalReferenceValue) => {
    setRefreshing(reference.id);
    try {
      const found = await lookup({
        environmentId: workspace().environment._id,
        reference,
        locale: props.locale,
      });
      if (!found.record) {
        toast(t("remoteEntryFields.couldntRefreshTheLabel"), {
          description: found.error ?? t("remoteEntryFields.notFound"),
        });
        return;
      }
      const title = found.record.title;
      setRefs(refs().map((item) => (item.id === reference.id ? { ...item, label: title } : item)));
      toast(t("remoteEntryFields.labelRefreshed"), { description: title });
    } catch (error) {
      toast(t("remoteEntryFields.couldntRefreshTheLabel"), {
        description: toAppError(error).message,
      });
    } finally {
      setRefreshing(null);
    }
  };
  const canAdd = () =>
    Boolean(props.field.config?.remoteSourceId) && (props.field.list || refs().length === 0);

  return (
    <fieldset
      class="m-0 flex min-w-0 flex-col gap-1.5 border-0 p-0"
      aria-labelledby={`${props.name}-label`}
      aria-describedby={props.error ? `${props.name}-error` : undefined}
    >
      <FieldHeading
        field={props.field}
        locale={props.locale}
        addon={props.addon}
        label={
          <span id={`${props.name}-label`} class="text-sm font-medium">
            <FieldName field={props.field} />
          </span>
        }
      />
      <div
        class={`flex flex-col overflow-hidden rounded-lg border ${
          props.error
            ? "border-red-400 dark:border-red-500/60"
            : refs().length > 0
              ? "border-line bg-surface shadow-xs"
              : "border-dashed border-zinc-300 dark:border-zinc-700"
        }`}
      >
        <Show when={refs().length > 0}>
          <Loading fallback={<Skeleton class="m-3 h-9 w-auto" />}>
            <ul
              class="m-0 flex list-none flex-col divide-y divide-line p-0"
              aria-label={props.label}
            >
              <For each={refs()}>
                {(reference, index) => (
                  <li class="group/row flex items-center gap-3 px-3 py-2 text-sm">
                    <span class="flex size-8 shrink-0 items-center justify-center rounded-md bg-canvas text-muted ring-1 ring-line ring-inset">
                      <Icon name="box" />
                    </span>
                    <span class="min-w-0 flex-1">
                      <span class="block truncate font-medium">
                        {reference.label ?? reference.id}
                      </span>
                      <span class="flex items-center gap-1.5 text-xs text-muted">
                        {typeName(reference)}
                        <span aria-hidden="true">·</span>
                        <span class="truncate font-mono">{reference.id}</span>
                      </span>
                    </span>
                    <span class="flex items-center opacity-0 transition-opacity group-hover/row:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
                      <IconButton
                        icon="history"
                        variant="ghost"
                        size="sm"
                        label={t("remoteEntryFields.refreshTheLabelOf", {
                          label: reference.label ?? reference.id,
                        })}
                        disabled={refreshing() === reference.id}
                        onClick={() => void refresh(reference)}
                      />
                      <Show when={props.field.list}>
                        <IconButton
                          icon="arrowUp"
                          variant="ghost"
                          size="sm"
                          label={t("common.moveUp")}
                          disabled={index() === 0}
                          onClick={() => move(index(), -1)}
                        />
                        <IconButton
                          icon="arrowDown"
                          variant="ghost"
                          size="sm"
                          label={t("common.moveDown")}
                          disabled={index() === refs().length - 1}
                          onClick={() => move(index(), 1)}
                        />
                      </Show>
                    </span>
                    <IconButton
                      icon="x"
                      variant="ghost"
                      size="sm"
                      label={t("remoteEntryFields.remove", {
                        label: reference.label ?? reference.id,
                      })}
                      onClick={() => setRefs(refs().filter((_, i) => i !== index()))}
                    />
                  </li>
                )}
              </For>
            </ul>
          </Loading>
        </Show>
        <Show when={canAdd()}>
          <div
            class={`flex flex-wrap items-center gap-2 px-3 py-2.5 ${
              refs().length > 0 ? "border-t border-line bg-canvas/50" : ""
            }`}
          >
            <Button size="sm" variant="outline" onClick={() => setPicking(true)}>
              <Icon name="search" class="size-3.5" />
              {props.field.list
                ? t("remoteEntryFields.addRecord")
                : t("remoteEntryFields.chooseRecord")}
            </Button>
            <Show when={refs().length === 0}>
              <span class="ms-auto text-xs text-muted">
                {t("remoteEntryFields.nothingPickedYet")}
              </span>
            </Show>
          </div>
        </Show>
      </div>
      <FieldFooter id={props.name} description={props.description} error={props.error} />
      <Dialog open={picking()} onOpenChange={setPicking}>
        <DialogBackdrop />
        <DialogContent class="w-full max-w-xl gap-0 p-0">
          <Show when={picking()}>
            <RecordPicker
              field={props.field}
              locale={props.locale}
              excludeIds={refs().map((reference) => reference.id)}
              onPick={(record) => {
                const reference: ExternalReferenceValue = {
                  source: props.field.config?.remoteSourceId ?? "",
                  type: props.field.config?.remoteType ?? "",
                  id: record.id,
                  label: record.title,
                };
                setRefs(props.field.list ? [...refs(), reference] : [reference]);
                setPicking(false);
              }}
            />
          </Show>
        </DialogContent>
      </Dialog>
    </fieldset>
  );
}

const SEARCH_DELAY_MS = 300;

/** The picker's body: searches the source as you type; created when it opens. */
function RecordPicker(props: {
  field: FieldDef;
  locale: string;
  excludeIds: readonly string[];
  onPick: (record: Found) => void;
}) {
  const workspace = useWorkspace();
  const search = useConvexAction(api.remoteSources.search);
  const [text, setText] = createSignal("");
  const [results, setResults] = createSignal<Found[] | null>(null);
  const [error, setError] = createSignal<string | null>(null);
  let latest = 0;

  createEffect(text, (value) => {
    const timer = window.setTimeout(() => {
      const call = ++latest;
      void search({
        environmentId: workspace().environment._id,
        sourceId: props.field.config?.remoteSourceId ?? "",
        type: props.field.config?.remoteType ?? "",
        text: value,
        locale: props.locale,
      })
        .then((found) => {
          if (call !== latest) return;
          setResults(found.results);
          setError(found.error ?? null);
        })
        .catch((cause) => {
          if (call !== latest) return;
          setResults([]);
          setError(toAppError(cause).message);
        });
    }, SEARCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  });

  const available = () =>
    (results() ?? []).filter((record) => !props.excludeIds.includes(record.id));

  return (
    <div class="flex max-h-[80dvh] flex-col">
      <header class="flex flex-col gap-1 px-5 pt-5 pb-4">
        <DialogTitle class="text-base font-semibold">
          {t("remoteEntryFields.choose", { displayName: props.field.displayName })}
        </DialogTitle>
        <DialogDescription class="text-[0.8125rem] text-muted">
          {t("remoteEntryFields.searchInTheRemoteSource", {
            remoteType: props.field.config?.remoteType ?? t("remoteEntryFields.records"),
          })}
        </DialogDescription>
      </header>
      <div class="relative mx-5 mb-3">
        <Icon
          name="search"
          class="pointer-events-none absolute top-1/2 start-2.5 size-4 -translate-y-1/2 text-muted"
        />
        <Input
          type="search"
          data-agent-confirm={t("remoteEntryFields.whatsTypedIsSentToTheSource")}
          aria-label={t("remoteEntryFields.searchRecords")}
          placeholder={t("remoteEntryFields.search")}
          class="w-full ps-8"
          value={text()}
          onValueChange={setText}
        />
      </div>
      <div class="min-h-0 flex-1 overflow-y-auto border-y border-line">
        <Show
          when={results()}
          fallback={
            <div class="flex flex-col gap-3 p-4">
              <Skeleton class="h-8" />
              <Skeleton class="h-8" />
              <Skeleton class="h-8" />
            </div>
          }
        >
          <Show when={error()}>
            <p role="alert" class="m-0 px-5 pt-3 text-xs text-red-600 dark:text-red-400">
              {error()}
            </p>
          </Show>
          <Show
            when={available().length > 0}
            fallback={
              <EmptyState
                icon="search"
                title={t("remoteEntryFields.noRecordsFound")}
                description={
                  text()
                    ? t("remoteEntryFields.tryAnotherSearch")
                    : t("remoteEntryFields.theSourceReturnedNoRecords")
                }
              />
            }
          >
            <ul
              class="m-0 flex list-none flex-col divide-y divide-line p-0"
              aria-label={t("remoteEntryFields.records2")}
            >
              <For each={available()}>
                {(record) => (
                  <li>
                    <button
                      type="button"
                      onClick={() => props.onPick(record)}
                      class="flex w-full items-center gap-3 px-5 py-2.5 text-start text-sm transition-colors hover:bg-canvas"
                    >
                      <Show
                        when={record.image}
                        fallback={
                          <span class="flex size-9 shrink-0 items-center justify-center rounded-md bg-canvas text-muted ring-1 ring-line ring-inset">
                            <Icon name="box" class="size-4" />
                          </span>
                        }
                      >
                        {(image) => (
                          <img
                            src={image()}
                            alt=""
                            loading="lazy"
                            class="size-9 shrink-0 rounded-md object-cover ring-1 ring-line"
                          />
                        )}
                      </Show>
                      <span class="min-w-0 flex-1">
                        <span class="block truncate font-medium">{record.title}</span>
                        <span class="block truncate font-mono text-xs text-muted">{record.id}</span>
                      </span>
                    </button>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </Show>
      </div>
      <footer class="flex items-center justify-end gap-2 px-5 py-3.5">
        <DialogClose>{t("common.cancel")}</DialogClose>
      </footer>
    </div>
  );
}
