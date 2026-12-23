import { useQuery } from "@tanstack/solid-query";
import { createFileRoute, Link } from "@tanstack/solid-router";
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
  MenuItem,
  MenuItemIcon,
  MenuSeparator,
  MenuTrigger,
} from "@ui-sdk/solid/menu";
import { toast } from "@ui-sdk/solid/toast";
import { convexQuery, useConvexMutation } from "@zelto/convex-solid";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Icon,
  ListSkeleton,
  Page,
  PageHeader,
  PageHeaderSkeleton,
  RelativeTime,
  Skeleton,
  tableClasses,
} from "@zelto/ui";
import type { FunctionReturnType } from "convex/server";
import { createSignal, For, Loading, Show } from "solid-js";
import { EntryPicker } from "~/components/entries/EntryPicker";
import {
  MergeReleaseDialog,
  ReleaseDialog,
  ScheduleReleaseDialog,
} from "~/components/publishing/ReleaseDialogs";
import {
  describeAction,
  EDITABLE_RELEASE,
  formatWhen,
  ReleaseStatusBadge,
  toastUnscheduled,
} from "~/components/publishing/shared";
import { locale, t } from "~/i18n";
import { Trans } from "~/i18n/Trans";
import { api, type Id } from "~/lib/convex";
import { toAppError } from "~/lib/errors";
import { useWorkspace } from "~/lib/workspace";

export const Route = createFileRoute("/_authed/projects/$slug/releases/$releaseId")({
  ssr: false,
  component: ReleasePage,
});

type ReleaseDetail = NonNullable<FunctionReturnType<typeof api.releases.get>>;
type ReleaseItem = ReleaseDetail["items"][number];

const ITEM_STATUS: Record<
  ReleaseItem["status"],
  { label: string; tone: "neutral" | "success" | "danger" }
> = {
  pending: {
    get label() {
      return t("releaseDetail.waiting");
    },
    tone: "neutral",
  },
  done: {
    get label() {
      return t("common.done");
    },
    tone: "success",
  },
  failed: {
    get label() {
      return t("common.failed");
    },
    tone: "danger",
  },
};

function ReleasePage() {
  const workspace = useWorkspace();
  const params = Route.useParams();
  const detail = useQuery(() =>
    convexQuery(api.releases.get, { releaseId: params().releaseId as Id<"releases"> }),
  );
  return (
    <Loading
      fallback={
        <Page width="wide">
          <PageHeaderSkeleton eyebrow={t("common.releases")} actions={3} />
          <Card title={t("common.entries")} actions={<Skeleton class="h-7 w-28" />} flush>
            <ListSkeleton rows={3} />
          </Card>
        </Page>
      }
    >
      <Show
        when={detail.data}
        fallback={
          <Page width="wide">
            <Card>
              <EmptyState
                icon="search"
                title={t("releaseDetail.releaseNotFound")}
                description={t("releaseDetail.itMayHaveBeenDeletedOr")}
                action={
                  <Button
                    size="sm"
                    render={(attributes) => (
                      <Link
                        {...attributes}
                        to="/projects/$slug/releases"
                        params={{ slug: workspace().project.slug }}
                        search={{ env: workspace().environment.apiId }}
                      />
                    )}
                  >
                    {t("releaseDetail.allReleases")}
                  </Button>
                }
              />
            </Card>
          </Page>
        }
      >
        {(data) => <ReleaseView detail={data()} />}
      </Show>
    </Loading>
  );
}

function ReleaseView(props: { detail: ReleaseDetail }) {
  const workspace = useWorkspace();
  const navigate = Route.useNavigate();
  const check = useConvexMutation(api.releases.check);
  const run = useConvexMutation(api.releases.run);
  const unschedule = useConvexMutation(api.releases.unschedule);
  const remove = useConvexMutation(api.releases.remove);
  const addItems = useConvexMutation(api.releases.addItems);
  const removeItem = useConvexMutation(api.releases.removeItem);
  const confirmRun = createConfirm<number>();
  const confirmDelete = createConfirm<string>();
  const [busy, setBusy] = createSignal(false);
  const [editing, setEditing] = createSignal(false);
  const [scheduling, setScheduling] = createSignal(false);
  const [merging, setMerging] = createSignal(false);
  const [picking, setPicking] = createSignal(false);
  const release = () => props.detail.release;
  const editable = () => EDITABLE_RELEASE[release().status];
  const canPublish = () => workspace().permissions.includes("content:publish");
  const runnable = () => canPublish() && editable() && release().itemCount > 0;
  const stageName = (apiId: string) =>
    workspace().environment.stages.find((stage) => stage.apiId === apiId)?.displayName ?? apiId;
  const attempt = async (action: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    try {
      await action();
      if (done) toast(done);
      return true;
    } catch (caught) {
      toast(t("common.somethingWentWrong"), { description: toAppError(caught).message });
      return false;
    } finally {
      setBusy(false);
    }
  };
  /** Changes the entries: someone else's schedule doesn't survive that, so say it's gone. */
  const changeEntries = (change: () => Promise<{ unscheduled: boolean }>, done?: string) =>
    void attempt(async () => {
      if ((await change()).unscheduled) toastUnscheduled(release().name);
    }, done);
  const runCheck = () =>
    void attempt(async () => {
      const result = await check({ releaseId: release()._id });
      toast(
        result.problems === 0
          ? t("releaseDetail.everyItemCanRun")
          : t("releaseDetail.attention", { problems: result.problems }),
        {
          description:
            result.checked < result.total
              ? t("releaseDetail.checkedOfItemsTheRestDont", {
                  checked: result.checked,
                  total: result.total,
                })
              : result.atomic
                ? t("releaseDetail.itFitsOneTransactionSoIt")
                : t("releaseDetail.itsTooBigForOneTransaction"),
        },
      );
    });
  const counts = () => release().counts;
  const contentModelIds = () =>
    workspace()
      .snapshot.models.filter((model) => model.kind !== "component")
      .map((model) => model.id);

  return (
    <Page width="wide">
      <PageHeader
        eyebrow={
          <Link
            to="/projects/$slug/releases"
            params={{ slug: workspace().project.slug }}
            search={{ env: workspace().environment.apiId }}
            class="hover:text-ink"
          >
            {t("common.releases")}
          </Link>
        }
        title={release().name}
        description={release().description}
        meta={
          <span class="flex flex-wrap items-center gap-2 text-xs text-muted">
            <ReleaseStatusBadge status={release().status} />
            <Show when={release().status === "scheduled" && release().runAt}>
              {(runAt) => (
                <span>
                  {t("releaseDetail.runs", {
                    when: formatWhen(runAt()),
                    value: props.detail.runBy
                      ? t("releaseDetail.as", { runBy: props.detail.runBy })
                      : "",
                  })}
                </span>
              )}
            </Show>
            <Show when={release().finishedAt}>
              {(finishedAt) => (
                <span>
                  <Trans
                    message="releaseDetail.ran"
                    values={{
                      relativeTime: <RelativeTime time={finishedAt()} />,
                      value: release().mode === "batched" ? t("releaseDetail.inBatches") : "",
                      value2: props.detail.runBy
                        ? t("releaseDetail.as", { runBy: props.detail.runBy })
                        : "",
                    }}
                  />
                </span>
              )}
            </Show>
            <span>{t("releaseDetail.entries", { itemCount: release().itemCount })}</span>
          </span>
        }
        actions={
          <Show when={canPublish()}>
            <Show when={editable()}>
              <Button
                disabled={busy() || release().itemCount === 0}
                onClick={runCheck}
                title={t("releaseDetail.checkTheReleaseForProblems")}
                class="max-sm:w-8 max-sm:px-0"
              >
                <Icon name="circleCheck" />
                <span class="max-sm:sr-only">{t("releaseDetail.check")}</span>
              </Button>
              <Show
                when={release().status === "scheduled"}
                fallback={
                  <Button disabled={!runnable()} onClick={() => setScheduling(true)}>
                    <Icon name="calendar" />
                    {t("releaseDetail.schedule")}
                  </Button>
                }
              >
                <Button
                  disabled={busy()}
                  onClick={() =>
                    void attempt(
                      () => unschedule({ releaseId: release()._id }),
                      t("releaseDetail.releaseUnscheduled"),
                    )
                  }
                >
                  <Icon name="x" />
                  {t("releaseDetail.unschedule")}
                </Button>
              </Show>
              <Button
                variant="solid"
                disabled={busy() || !runnable()}
                onClick={() =>
                  void confirmRun(release().itemCount).then((confirmed) => {
                    if (confirmed)
                      void attempt(
                        () => run({ releaseId: release()._id }),
                        t("releaseDetail.releaseStarted"),
                      );
                  })
                }
              >
                <Icon name="send" />
                {t("releaseDetail.runNow")}
              </Button>
            </Show>
            <Menu>
              <MenuTrigger
                data-variant="ghost"
                data-icon-only=""
                aria-label={t("releaseDetail.moreReleaseActions")}
                title={t("common.moreActions")}
              >
                <Icon name="ellipsis" />
              </MenuTrigger>
              <MenuContent align="end" class="min-w-48">
                <MenuItem
                  disabled={release().status === "running"}
                  onSelect={() => setEditing(true)}
                >
                  <MenuItemIcon>
                    <Icon name="pencil" />
                  </MenuItemIcon>
                  {t("releaseDetail.editRelease")}
                </MenuItem>
                <Show when={editable()}>
                  <MenuItem onSelect={() => setMerging(true)}>
                    <MenuItemIcon>
                      <Icon name="gitBranch" />
                    </MenuItemIcon>
                    {t("releaseDetail.mergeInto")}
                  </MenuItem>
                </Show>
                <Show when={release().status !== "running"}>
                  <MenuSeparator />
                  <MenuItem
                    class="text-red-600 dark:text-red-400"
                    data-agent-confirm={t("releaseDetail.deletesThisReleaseItsEntriesDont")}
                    onSelect={() =>
                      void confirmDelete(release().name).then(async (confirmed) => {
                        if (!confirmed) return;
                        const deleted = await attempt(
                          () => remove({ releaseId: release()._id }),
                          t("common.releaseDeleted"),
                        );
                        if (deleted) {
                          void navigate({
                            to: "/projects/$slug/releases",
                            params: { slug: workspace().project.slug },
                            search: { env: workspace().environment.apiId },
                          });
                        }
                      })
                    }
                  >
                    <MenuItemIcon>
                      <Icon name="trash" />
                    </MenuItemIcon>
                    {t("releaseDetail.deleteRelease")}
                  </MenuItem>
                </Show>
              </MenuContent>
            </Menu>
          </Show>
        }
      />

      <Show when={release().status === "running"}>
        <Card>
          <div class="flex items-center gap-3 text-sm">
            <span class="size-2 animate-pulse rounded-full bg-amber-500" />
            <span class="font-medium">
              {t("releaseDetail.running", {
                value: release().mode === "batched" ? t("releaseDetail.inBatches") : "",
              })}
            </span>
            <span class="text-muted tabular-nums">
              {t("releaseDetail.ofDone", {
                done: counts().done,
                itemCount: release().itemCount,
                value:
                  counts().failed > 0 ? t("releaseDetail.failed", { failed: counts().failed }) : "",
              })}
            </span>
          </div>
          <Show when={release().mode === "batched"}>
            <div class="mt-3 h-1.5 overflow-hidden rounded-full bg-canvas">
              <div
                class="h-full rounded-full bg-brand transition-[width]"
                style={{
                  width: `${Math.round(((counts().done + counts().failed) / Math.max(release().itemCount, 1)) * 100)}%`,
                }}
              />
            </div>
          </Show>
        </Card>
      </Show>

      <Show when={release().error}>
        {(error) => (
          <section
            aria-label={t("releaseDetail.runReport")}
            class={`flex items-start gap-3 rounded-xl border px-4 py-3 text-sm ${
              release().status === "partial"
                ? "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-200"
                : "border-red-200 bg-red-50 text-red-800 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-200"
            }`}
          >
            <Icon name="zap" class="mt-0.5 size-4 shrink-0" />
            <div class="flex min-w-0 flex-col gap-0.5">
              <span class="font-medium">
                {release().status === "partial"
                  ? t("releaseDetail.someItemsFailed")
                  : t("releaseDetail.theRunFailed")}
              </span>
              <span class="text-[0.8125rem] opacity-90">{error().message}</span>
              <Show when={editable()}>
                <span class="text-[0.8125rem] opacity-90">
                  {t("releaseDetail.fixTheItemsBelowThenRun")}
                </span>
              </Show>
            </div>
          </section>
        )}
      </Show>

      <Show when={release().notes}>
        {(notes) => (
          <ul
            aria-label={t("releaseDetail.releaseNotes")}
            class="m-0 flex list-none flex-col gap-1 rounded-xl border border-line bg-surface px-4 py-3 text-[0.8125rem] text-muted"
          >
            <For each={notes()}>
              {(note) => (
                <li class="flex items-center gap-2">
                  <Icon name="inbox" class="size-3.5 shrink-0" />
                  <span class="text-ink">{note.message}</span>
                  <RelativeTime time={note.at} class="text-xs" />
                </li>
              )}
            </For>
          </ul>
        )}
      </Show>

      <Card
        title={t("common.entries")}
        description={
          !editable() ? undefined : release().checkedAt !== undefined ? (
            <span>
              <Trans
                message="releaseDetail.checked"
                values={{
                  relativeTime: <RelativeTime time={release().checkedAt ?? 0} />,
                  value:
                    release().problems === 0
                      ? t("releaseDetail.noProblems")
                      : t("releaseDetail.problems", { problems: release().problems }),
                  value2: release().estimate
                    ? release().estimate?.atomic
                      ? t("releaseDetail.fitsOneTransactionAboutOfWrites", {
                          writes: release().estimate?.writes.toLocaleString(locale()),
                          writes2: props.detail.budget.writes.toLocaleString(locale()),
                        })
                      : release().allowBatched
                        ? t("releaseDetail.tooBigForOneTransactionIt")
                        : t("releaseDetail.tooBigForOneTransactionAllow")
                    : "",
                }}
              />
            </span>
          ) : props.detail.items.length > 0 ? (
            t("releaseDetail.checkTheReleaseToFindProblems")
          ) : undefined
        }
        actions={
          <Show when={canPublish() && editable()}>
            <Button size="sm" onClick={() => setPicking(true)}>
              <Icon name="plus" />
              {t("releaseDetail.addEntries")}
            </Button>
          </Show>
        }
        flush
      >
        <Show
          when={props.detail.items.length > 0}
          fallback={
            <Show when={props.detail.hidden === 0}>
              <EmptyState
                icon="layers"
                title={t("releaseDetail.noEntriesYet")}
                description={t("releaseDetail.addEntriesHereFromAnEntrys")}
              />
            </Show>
          }
        >
          <div class={tableClasses.scroller}>
            <table class={tableClasses.table} aria-label={t("releaseDetail.releaseEntries")}>
              <thead class={tableClasses.head}>
                <tr>
                  <th class={tableClasses.headCell}>{t("common.entry2")}</th>
                  <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.md}`}>
                    {t("common.action")}
                  </th>
                  <th class={tableClasses.headCell}>{t("common.status")}</th>
                  <th class={tableClasses.headCell}>
                    <span class="sr-only">{t("common.actions")}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                <For each={props.detail.items}>
                  {(item) => (
                    <tr class={tableClasses.row}>
                      <td class={`${tableClasses.cell} w-full max-w-0`}>
                        <div class="flex min-w-0 flex-col">
                          <Show
                            when={item.entry}
                            fallback={
                              <span class="text-muted italic">{t("common.deletedEntry")}</span>
                            }
                          >
                            {(entry) => (
                              <Link
                                to="/projects/$slug/content/$modelApiId/$entryId"
                                params={{
                                  slug: workspace().project.slug,
                                  modelApiId: entry().modelApiId,
                                  entryId: entry().id,
                                }}
                                search={{ env: workspace().environment.apiId }}
                                class={`truncate font-medium hover:text-brand ${entry().title ? "" : "text-muted italic"}`}
                                title={entry().title ?? t("common.untitled")}
                              >
                                {entry().title ?? t("common.untitled")}
                              </Link>
                            )}
                          </Show>
                          <span class="truncate text-xs text-muted">{item.entry?.modelName}</span>
                          <span class="mt-0.5 flex items-center gap-1.5 text-xs text-muted @2xl/table:hidden">
                            <Icon
                              name={item.action === "publish" ? "send" : "eye"}
                              class="size-3 shrink-0"
                            />
                            <span class="truncate">{describeAction(item, stageName)}</span>
                          </span>
                          <Show when={item.status === "failed" ? item.error : item.problem}>
                            {(issue) => (
                              <span class="mt-0.5 text-xs text-red-600 dark:text-red-400">
                                {issue().message}
                              </span>
                            )}
                          </Show>
                        </div>
                      </td>
                      <td
                        class={`${tableClasses.cell} ${tableClasses.hideBelow.md} text-[0.8125rem] whitespace-nowrap`}
                      >
                        <span class="flex items-center gap-1.5">
                          <Icon
                            name={item.action === "publish" ? "send" : "eye"}
                            class="size-3.5 text-muted"
                          />
                          {describeAction(item, stageName)}
                        </span>
                      </td>
                      <td class={tableClasses.cell}>
                        <Show
                          when={item.status === "pending" && item.problem}
                          fallback={
                            <Badge tone={ITEM_STATUS[item.status].tone}>
                              {ITEM_STATUS[item.status].label}
                            </Badge>
                          }
                        >
                          <Badge tone="warning">{t("releaseDetail.needsAttention")}</Badge>
                        </Show>
                      </td>
                      <td class={`${tableClasses.cell} w-10 text-end`}>
                        <Show when={canPublish() && editable()}>
                          <Menu>
                            <MenuTrigger
                              data-variant="ghost"
                              data-icon-only=""
                              data-size="sm"
                              aria-label={t("releaseDetail.optionsFor", {
                                title: item.entry?.title ?? t("common.entry"),
                              })}
                              title={t("common.options")}
                            >
                              <Icon name="ellipsis" />
                            </MenuTrigger>
                            <MenuContent align="end" class="min-w-48">
                              <MenuItem
                                onSelect={() =>
                                  changeEntries(() =>
                                    addItems({
                                      releaseId: release()._id,
                                      entryIds: [item.entryId],
                                      action: item.action === "publish" ? "unpublish" : "publish",
                                      stage: item.stage,
                                      ...(item.locales ? { locales: item.locales } : {}),
                                    }),
                                  )
                                }
                              >
                                <MenuItemIcon>
                                  <Icon name={item.action === "publish" ? "eye" : "send"} />
                                </MenuItemIcon>
                                {item.action === "publish"
                                  ? t("releaseDetail.unpublishInstead")
                                  : t("releaseDetail.publishInstead")}
                              </MenuItem>
                              <MenuSeparator />
                              <MenuItem
                                class="text-red-600 dark:text-red-400"
                                onSelect={() =>
                                  changeEntries(
                                    () => removeItem({ itemId: item._id }),
                                    t("releaseDetail.removedFromTheRelease"),
                                  )
                                }
                              >
                                <MenuItemIcon>
                                  <Icon name="x" />
                                </MenuItemIcon>
                                {t("releaseDetail.removeFromRelease")}
                              </MenuItem>
                            </MenuContent>
                          </Menu>
                        </Show>
                      </td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        </Show>
        <Show when={props.detail.hidden}>
          {(hidden) => (
            <p class="m-0 px-4 py-3 text-xs text-muted">
              {t("releaseDetail.moreYouCantOpen", { hidden: hidden() })}
            </p>
          )}
        </Show>
        <Show when={props.detail.more}>
          {(more) => (
            <p class="m-0 px-4 py-3 text-xs text-muted">
              {t("releaseDetail.moreThanShown", { more: more() })}
            </p>
          )}
        </Show>
      </Card>

      <EntryPicker
        open={picking()}
        onOpenChange={setPicking}
        title={t("releaseDetail.addEntriesTo", { name: release().name })}
        modelIds={contentModelIds()}
        locale={workspace().environment.defaultLocale}
        multiple
        excludeIds={props.detail.items.map((item) => item.entryId)}
        onPick={(entryIds) =>
          changeEntries(
            () => addItems({ releaseId: release()._id, entryIds, action: "publish" }),
            t("releaseDetail.addedToPublish", { count: entryIds.length }),
          )
        }
      />
      <ReleaseDialog open={editing()} onOpenChange={setEditing} release={release()} />
      <ScheduleReleaseDialog
        releaseId={release()._id}
        runAt={release().runAt}
        open={scheduling()}
        onOpenChange={setScheduling}
      />
      <MergeReleaseDialog
        release={release()}
        open={merging()}
        onOpenChange={setMerging}
        onMerged={(targetId) =>
          void navigate({
            to: "/projects/$slug/releases/$releaseId",
            params: { slug: workspace().project.slug, releaseId: targetId },
            search: { env: workspace().environment.apiId },
          })
        }
      />
      <AlertDialog controller={confirmRun.controller}>
        <AlertDialogBackdrop />
        <AlertDialogContent<number>>
          {(state) => (
            <div class="flex flex-col gap-4">
              <AlertDialogTitle class="text-lg font-semibold">
                {t("releaseDetail.runNow2", { name: release().name })}
              </AlertDialogTitle>
              <AlertDialogDescription class="text-sm text-muted">
                {t("releaseDetail.itsLiveOrOfflineTogetherIf", {
                  payload: state.payload,
                  value: release().allowBatched ? t("releaseDetail.unlessTheReleaseIsTooBig") : "",
                })}
              </AlertDialogDescription>
              <div class="flex justify-end gap-2">
                <AlertDialogClose>{t("common.cancel")}</AlertDialogClose>
                <AlertDialogClose data-variant="solid" value="confirm">
                  {t("releaseDetail.runRelease")}
                </AlertDialogClose>
              </div>
            </div>
          )}
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog controller={confirmDelete.controller}>
        <AlertDialogBackdrop />
        <AlertDialogContent<string>>
          {(state) => (
            <div class="flex flex-col gap-4">
              <AlertDialogTitle class="text-lg font-semibold">
                {t("releaseDetail.delete", { payload: state.payload })}
              </AlertDialogTitle>
              <AlertDialogDescription class="text-sm text-muted">
                {t("releaseDetail.theReleaseAndItsScheduleGo")}
              </AlertDialogDescription>
              <div class="flex justify-end gap-2">
                <AlertDialogClose>{t("common.cancel")}</AlertDialogClose>
                <AlertDialogClose data-variant="destructive" value="confirm">
                  {t("releaseDetail.deleteRelease")}
                </AlertDialogClose>
              </div>
            </div>
          )}
        </AlertDialogContent>
      </AlertDialog>
    </Page>
  );
}
