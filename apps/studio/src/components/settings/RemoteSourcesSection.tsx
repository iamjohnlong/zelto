import { useQuery } from "@tanstack/solid-query";
import { createConfirm } from "@ui-sdk/solid/alert-dialog";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/solid/dialog";
import { MenuItem, MenuItemIcon } from "@ui-sdk/solid/menu";
import { toast } from "@ui-sdk/solid/toast";
import { convexQuery, useConvexMutation } from "@zelto/convex-solid";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Icon,
  PasswordField,
  RelativeTime,
  TextField,
  tableClasses,
} from "@zelto/ui";
import type { FunctionReturnType } from "convex/server";
import { createSignal, For, Loading, Show } from "solid-js";
import { issuesOf } from "~/components/remote/remoteUi";
import { IssueList } from "~/components/schema/schemaEdit";
import { t } from "~/i18n";
import { api, type Id } from "~/lib/convex";
import { toAppError } from "~/lib/errors";
import { useWorkspace } from "~/lib/workspace";
import {
  type Confirmation,
  ConfirmDialog,
  Mono,
  REVEAL_ON_HOVER,
  RowMenu,
  RowsSkeleton,
  SettingsSection,
  ViewOnlyBadge,
} from "./parts";
import { RemoteSourceDrawer } from "./RemoteSourceDrawer";

type Source = FunctionReturnType<typeof api.remoteSources.list>[number];

/** A duration in seconds as short text: "Off", "45 s", "5 min", "2 h", "1 d". */
export function formatSeconds(seconds: number): string {
  if (seconds === 0) return t("common.off");
  if (seconds < 60) return `${seconds} s`;
  if (seconds < 3600) return t("remoteSourcesSection.min", { value: Math.round(seconds / 60) });
  if (seconds < 86_400) return `${Math.round(seconds / 3600)} h`;
  return `${Math.round(seconds / 86_400)} d`;
}

/**
 * The environment's remote sources (FED-01..03, docs/REMOTE-CONTENT.md): REST and GraphQL APIs
 * that remote fields, external references and top-level remote fields read.
 */
export function RemoteSourcesSection() {
  const workspace = useWorkspace();
  const sources = useQuery(() =>
    convexQuery(api.remoteSources.list, { environmentId: workspace().environment._id }),
  );
  const remove = useConvexMutation(api.remoteSources.remove);
  const clearCache = useConvexMutation(api.remoteSources.clearCache);
  const confirm = createConfirm<Confirmation>();
  const [editing, setEditing] = createSignal<Id<"remoteSources"> | null>(null);
  const [adding, setAdding] = createSignal(false);
  const canWrite = () => workspace().permissions.includes("settings:write");

  const onDelete = async (source: Source) => {
    const confirmed = await confirm({
      title: t("remoteSourcesSection.delete", { name: source.name }),
      description: t("remoteSourcesSection.itsSecretsCachedResponsesAndDebug"),
      action: t("remoteSourcesSection.deleteSource"),
    });
    if (!confirmed) return;
    try {
      await remove({ id: source._id });
      toast(t("remoteSourcesSection.remoteSourceDeleted"), { description: source.name });
    } catch (error) {
      toast(t("remoteSourcesSection.couldntDeleteTheSource"), {
        description: toAppError(error).message,
      });
    }
  };

  const onClearCache = async (source: Source) => {
    try {
      const count = await clearCache({ id: source._id });
      toast(t("remoteSourcesSection.cacheCleared"), {
        description: t("remoteSourcesSection.cachedOfRemoved", { count, name: source.name }),
      });
    } catch (error) {
      toast(t("remoteSourcesSection.couldntClearTheCache"), {
        description: toAppError(error).message,
      });
    }
  };

  return (
    <SettingsSection
      id="remote-sources"
      title={t("remoteSourcesSection.remoteSources")}
      description={t("remoteSourcesSection.restAndGraphqlApisYourContent")}
      actions={
        <Show when={canWrite()} fallback={<ViewOnlyBadge permission="settings:write" />}>
          <Button variant="solid" onClick={() => setAdding(true)}>
            <Icon name="plus" class="size-4" />
            {t("remoteSourcesSection.addSource")}
          </Button>
        </Show>
      }
    >
      <Card flush>
        <Loading fallback={<RowsSkeleton />}>
          <Show
            when={sources.data.length > 0}
            fallback={
              <EmptyState
                icon="database"
                title={t("remoteSourcesSection.noRemoteSourcesYet")}
                description={t("remoteSourcesSection.connectAProductCatalogAPricing")}
                action={
                  <Show when={canWrite()}>
                    <Button variant="outline" size="sm" onClick={() => setAdding(true)}>
                      {t("remoteSourcesSection.addSource")}
                    </Button>
                  </Show>
                }
              />
            }
          >
            <div class={tableClasses.scroller}>
              <table
                class={tableClasses.table}
                aria-label={t("remoteSourcesSection.remoteSources")}
              >
                <thead class={tableClasses.head}>
                  <tr>
                    <th class={tableClasses.headCell}>{t("common.source")}</th>
                    <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.md}`}>
                      {t("remoteSourcesSection.host")}
                    </th>
                    <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.lg}`}>
                      {t("remoteSourcesSection.typePrefix")}
                    </th>
                    <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.lg}`}>
                      {t("remoteSourcesSection.cache")}
                    </th>
                    <th class={tableClasses.headCell}>{t("common.status")}</th>
                    <th class={tableClasses.headCell}>
                      <span class="sr-only">{t("common.actions")}</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <For each={sources.data}>
                    {(source) => {
                      let host = source.url;
                      try {
                        host = new URL(source.url).host;
                      } catch {
                        // An unsaved or odd URL shows as written.
                      }
                      return (
                        <tr class={tableClasses.row}>
                          <td class={`${tableClasses.cell} max-w-72`}>
                            <div class="flex items-center gap-2.5">
                              <span class="flex size-7 shrink-0 items-center justify-center rounded-md border border-line bg-brand-soft text-brand">
                                <Icon
                                  name={source.kind === "graphql" ? "braces" : "database"}
                                  class="size-3.5"
                                />
                              </span>
                              <div class="flex min-w-0 flex-col">
                                <span class="truncate font-medium">{source.name}</span>
                                <span class="truncate text-xs text-muted">
                                  {t("remoteSourcesSection.types", {
                                    value: source.kind === "graphql" ? "GraphQL" : "REST",
                                    value2: source.preset
                                      ? t("remoteSourcesSection.preset", { preset: source.preset })
                                      : "",
                                    count: source.types.length,
                                  })}
                                </span>
                              </div>
                            </div>
                          </td>
                          <td class={`${tableClasses.cell} ${tableClasses.hideBelow.md}`}>
                            <Mono title={source.url} class="max-w-56 truncate">
                              {host}
                            </Mono>
                          </td>
                          <td class={`${tableClasses.cell} ${tableClasses.hideBelow.lg}`}>
                            <Mono>{source.typePrefix}</Mono>
                          </td>
                          <td
                            class={`${tableClasses.cell} text-[0.8125rem] whitespace-nowrap ${tableClasses.hideBelow.lg}`}
                          >
                            {formatSeconds(source.cacheTtlSeconds)}
                          </td>
                          <td class={`${tableClasses.cell} whitespace-nowrap`}>
                            <div class="flex items-center gap-2">
                              <Show
                                when={source.debug}
                                fallback={
                                  <Badge tone="success">{t("remoteSourcesSection.ready")}</Badge>
                                }
                              >
                                <Badge tone="warning">
                                  {t("remoteSourcesSection.debugLogging")}
                                </Badge>
                              </Show>
                              <span class="text-xs text-muted">
                                <RelativeTime time={source.updatedAt} />
                              </span>
                            </div>
                          </td>
                          <td class={`${tableClasses.cell} w-px`}>
                            <Show when={canWrite()}>
                              <div class="flex items-center justify-end gap-1">
                                <div class={REVEAL_ON_HOVER}>
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    aria-label={t("remoteSourcesSection.editRemoteSource", {
                                      name: source.name,
                                    })}
                                    onClick={() => setEditing(source._id)}
                                  >
                                    {t("common.edit")}
                                  </Button>
                                </div>
                                <RowMenu
                                  label={t("remoteSourcesSection.actionsForRemoteSource", {
                                    name: source.name,
                                  })}
                                >
                                  <MenuItem onSelect={() => setEditing(source._id)}>
                                    <MenuItemIcon>
                                      <Icon name="pencil" class="size-4" />
                                    </MenuItemIcon>
                                    {t("remoteSourcesSection.editSource")}
                                  </MenuItem>
                                  <MenuItem
                                    data-agent-confirm={t(
                                      "remoteSourcesSection.dropsEveryCachedAnswer",
                                    )}
                                    onSelect={() => void onClearCache(source)}
                                  >
                                    <MenuItemIcon>
                                      <Icon name="history" class="size-4" />
                                    </MenuItemIcon>
                                    {t("remoteSourcesSection.clearCache")}
                                  </MenuItem>
                                  <MenuItem
                                    destructive
                                    aria-label={t("remoteSourcesSection.deleteRemoteSource", {
                                      name: source.name,
                                    })}
                                    onSelect={() => void onDelete(source)}
                                  >
                                    <MenuItemIcon>
                                      <Icon name="trash" class="size-4" />
                                    </MenuItemIcon>
                                    {t("remoteSourcesSection.deleteSource")}
                                  </MenuItem>
                                </RowMenu>
                              </div>
                            </Show>
                          </td>
                        </tr>
                      );
                    }}
                  </For>
                </tbody>
              </table>
            </div>
          </Show>
        </Loading>
      </Card>
      <AddSourceDialog
        open={adding()}
        onOpenChange={setAdding}
        onCreated={(id) => {
          setAdding(false);
          setEditing(id);
        }}
      />
      <RemoteSourceDrawer id={editing()} onClose={() => setEditing(null)} />
      <ConfirmDialog controller={confirm.controller} />
    </SettingsSection>
  );
}

/** "Add source": a blank REST or GraphQL source, or a commerce preset with its inputs. */
function AddSourceDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCreated: (id: Id<"remoteSources">) => void;
}) {
  return (
    <Dialog open={props.open} onOpenChange={(open) => props.onOpenChange(open)}>
      <DialogBackdrop />
      <DialogContent class="w-full max-w-xl gap-0 p-0">
        <Show when={props.open}>
          <AddSourceBody onCreated={props.onCreated} />
        </Show>
      </DialogContent>
    </Dialog>
  );
}

const BLANK_CHOICES = [
  {
    id: "rest",
    name: "REST",
    get description() {
      return t("remoteSourcesSection.jsonOverHttpYouDescribeThe");
    },
    icon: "database",
  },
  {
    id: "graphql",
    name: "GraphQL",
    get description() {
      return t("remoteSourcesSection.anyGraphqlEndpointImportItsTypes");
    },
    icon: "braces",
  },
] as const;

/** The dialog's body; created when it opens, so each open starts fresh. */
function AddSourceBody(props: { onCreated: (id: Id<"remoteSources">) => void }) {
  const workspace = useWorkspace();
  const presets = useQuery(() => convexQuery(api.remoteSources.presets, {}));
  const create = useConvexMutation(api.remoteSources.create);
  const [choice, setChoice] = createSignal<string>("rest");
  const [name, setName] = createSignal("");
  const [inputs, setInputs] = createSignal<Record<string, string>>({});
  const [issues, setIssues] = createSignal<string[]>([]);
  const [busy, setBusy] = createSignal(false);
  const preset = () => presets.data.find((candidate) => candidate.id === choice());

  const submit = async () => {
    setBusy(true);
    setIssues([]);
    try {
      const chosen = preset();
      const id = await create({
        environmentId: workspace().environment._id,
        kind: chosen?.kind ?? (choice() === "graphql" ? "graphql" : "rest"),
        ...(chosen ? { preset: chosen.id, inputs: inputs() } : {}),
        ...(name().trim() ? { name: name().trim() } : {}),
      });
      toast(t("remoteSourcesSection.remoteSourceAdded"), {
        description: name().trim() || chosen?.name,
      });
      props.onCreated(id);
    } catch (error) {
      setIssues(issuesOf(error));
    } finally {
      setBusy(false);
    }
  };

  const optionClass =
    "flex items-start gap-3 rounded-lg border border-line bg-surface p-3 text-start shadow-xs transition-colors hover:border-zinc-300 hover:bg-canvas/60 focus-visible:outline-2 focus-visible:outline-brand aria-pressed:border-brand aria-pressed:ring-1 aria-pressed:ring-brand dark:hover:border-zinc-700";

  return (
    <form
      class="flex max-h-[85dvh] flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <header class="flex flex-col gap-1 px-5 pt-5 pb-4">
        <DialogTitle class="text-base font-semibold">
          {t("remoteSourcesSection.addRemoteSource")}
        </DialogTitle>
        <DialogDescription class="text-[0.8125rem] text-muted">
          {t("remoteSourcesSection.startBlankOrFromACommerce")}
        </DialogDescription>
      </header>
      <div class="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 pb-5">
        <fieldset class="m-0 flex flex-col gap-2 border-0 p-0">
          <legend class="mb-2 text-xs font-medium text-muted">
            {t("remoteSourcesSection.blank")}
          </legend>
          <div class="grid grid-cols-2 gap-2">
            <For each={BLANK_CHOICES}>
              {(option) => (
                <button
                  type="button"
                  class={optionClass}
                  aria-pressed={choice() === option.id ? "true" : "false"}
                  onClick={() => setChoice(option.id)}
                >
                  <span class="flex size-8 shrink-0 items-center justify-center rounded-md bg-brand-soft text-brand">
                    <Icon name={option.icon} class="size-4" />
                  </span>
                  <span class="flex min-w-0 flex-col">
                    <span class="text-[0.8125rem] font-medium">{option.name}</span>
                    <span class="text-xs text-muted">{option.description}</span>
                  </span>
                </button>
              )}
            </For>
          </div>
        </fieldset>
        <fieldset class="m-0 flex flex-col gap-2 border-0 p-0">
          <legend class="mb-2 text-xs font-medium text-muted">
            {t("remoteSourcesSection.presets")}
          </legend>
          <Loading fallback={<RowsSkeleton rows={2} />}>
            <div class="grid grid-cols-3 gap-2">
              <For each={presets.data}>
                {(option) => (
                  <button
                    type="button"
                    class={`${optionClass} flex-col`}
                    aria-pressed={choice() === option.id ? "true" : "false"}
                    onClick={() => setChoice(option.id)}
                  >
                    <span class="text-[0.8125rem] font-medium">{option.name}</span>
                    <span class="line-clamp-3 text-xs text-muted">{option.description}</span>
                  </button>
                )}
              </For>
            </div>
          </Loading>
        </fieldset>
        <div class="flex flex-col gap-3 border-t border-line pt-4">
          <TextField
            label={t("common.name")}
            placeholder={
              preset()?.name ??
              (choice() === "graphql"
                ? t("remoteSourcesSection.graphqlSource")
                : t("remoteSourcesSection.restSource"))
            }
            value={name()}
            onValueChange={setName}
          />
          <Show when={preset()}>
            {(chosen) => (
              <For each={chosen().inputs}>
                {(input) => (
                  <Show
                    when={input.secret}
                    fallback={
                      <TextField
                        label={input.label}
                        placeholder={input.placeholder}
                        value={inputs()[input.name] ?? ""}
                        onValueChange={(value) => setInputs({ ...inputs(), [input.name]: value })}
                      />
                    }
                  >
                    <PasswordField
                      label={input.label}
                      description={t("remoteSourcesSection.storedSealedAsTheSecretIt", {
                        name: input.name,
                      })}
                      autocomplete="new-password"
                      value={inputs()[input.name] ?? ""}
                      onValueChange={(value) => setInputs({ ...inputs(), [input.name]: value })}
                    />
                  </Show>
                )}
              </For>
            )}
          </Show>
        </div>
        <IssueList issues={issues()} />
      </div>
      <footer class="flex items-center justify-end gap-2 border-t border-line px-5 py-3.5">
        <DialogClose>{t("common.cancel")}</DialogClose>
        <Button type="submit" variant="solid" disabled={busy()}>
          {t("remoteSourcesSection.addSource")}
        </Button>
      </footer>
    </form>
  );
}
