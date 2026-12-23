import { useQuery } from "@tanstack/solid-query";
import { useNavigate } from "@tanstack/solid-router";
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
  Avatar,
  Badge,
  Button,
  Card,
  EmptyState,
  Icon,
  Page,
  PageHeader,
  RelativeTime,
  Skeleton,
  TableSkeleton,
  tableClasses,
} from "@zelto/ui";
import type { FunctionReturnType } from "convex/server";
import { createSignal, For, Loading, Show } from "solid-js";
import { t } from "~/i18n";
import { Trans } from "~/i18n/Trans";
import { api, type Id } from "~/lib/convex";
import { toAppError } from "~/lib/errors";
import { useWorkspace } from "~/lib/workspace";

type TrashItem = FunctionReturnType<typeof api.trash.list>["items"][number];

/** Why a restore as published can fail while one as a draft still works. */
const DRAFT_ONLY_CODES: readonly string[] = [
  "UNIQUE_VIOLATION",
  "FORBIDDEN",
  "CONTENT_FROZEN",
  "WORKFLOW_REQUIRED",
];

/**
 * The environment's trash: deleted entries with who deleted them and when they're purged, to
 * restore (published again, or as a draft only) or delete forever.
 */
export function TrashPage() {
  const workspace = useWorkspace();
  const trash = useQuery(() =>
    convexQuery(api.trash.list, { environmentId: workspace().environment._id }),
  );
  return (
    <Page>
      <PageHeader
        title={t("trashPage.trash")}
        description={
          <Loading fallback={<Skeleton class="my-[3px] h-3.5 w-64 max-w-full" />}>
            {t("trashPage.deletedEntriesStayHereForDays", {
              retentionDays: trash.data.retentionDays,
            })}
          </Loading>
        }
      />
      <Loading
        fallback={
          <Card flush>
            <TableSkeleton
              rowClass="h-[3.3rem]"
              columns={[
                { label: t("common.entry2") },
                { label: t("trashPage.deletedBy"), hide: "md", bar: "h-3.5 w-24" },
                { label: t("trashPage.deleted"), hide: "md", bar: "h-3.5 w-20" },
                { label: t("trashPage.purged"), hide: "lg", bar: "h-3.5 w-20" },
                { class: "w-10", bar: "size-8" },
              ]}
            />
          </Card>
        }
      >
        <Show
          when={trash.data.items.length > 0}
          fallback={
            <Card>
              <EmptyState
                icon="trash"
                title={
                  trash.data.partial
                    ? t("trashPage.noneYouCanRead")
                    : t("trashPage.theTrashIsEmpty")
                }
                description={
                  trash.data.partial
                    ? t("trashPage.olderEntriesMayBeMissing")
                    : t("trashPage.deletedEntriesShowUpHereFor", {
                        retentionDays: trash.data.retentionDays,
                      })
                }
              />
            </Card>
          }
        >
          <TrashTable items={trash.data.items} />
          <Show when={trash.data.partial}>
            <p class="m-0 text-xs text-muted">{t("trashPage.olderEntriesMayBeMissing")}</p>
          </Show>
        </Show>
      </Loading>
    </Page>
  );
}

function TrashTable(props: { items: TrashItem[] }) {
  const workspace = useWorkspace();
  const navigate = useNavigate();
  const restore = useConvexMutation(api.trash.restore);
  const purge = useConvexMutation(api.trash.purge);
  const confirmPurge = createConfirm<string>();
  const [busy, setBusy] = createSignal<Id<"entries"> | null>(null);
  const can = (permission: string) => workspace().permissions.some((held) => held === permission);
  const titleOf = (item: TrashItem) => item.title ?? t("common.untitled");

  // Rows are reused as the list changes, so handlers copy what they need before awaiting.
  const open = (modelApiId: string, entryId: Id<"entries">) =>
    void navigate({
      to: "/projects/$slug/content/$modelApiId/$entryId",
      params: { slug: workspace().project.slug, modelApiId, entryId },
      search: { env: workspace().environment.apiId },
    });
  const onRestore = async (item: TrashItem, published: boolean) => {
    const { entryId, modelApiId } = item;
    const copy = { ...item };
    const title = titleOf(item);
    setBusy(entryId);
    try {
      const result = await restore({ entryId, published });
      const [conflict] = result.conflicts;
      toast(
        published && result.stages.length > 1
          ? t("trashPage.restoredPublishedAgain", { title })
          : t("trashPage.restoredAsADraft", { title }),
        {
          description: conflict
            ? t("trashPage.anotherPublishedEntryUsesChangeIt", {
                field: conflict.field,
                value: conflict.value,
              })
            : result.droppedLocales.length > 0
              ? t("trashPage.contentInWasLeftOutThose", {
                  droppedLocales: result.droppedLocales.join(", "),
                })
              : undefined,
          ...(modelApiId
            ? { action: { label: t("common.open"), onAction: () => open(modelApiId, entryId) } }
            : {}),
        },
      );
    } catch (error) {
      const appError = toAppError(error);
      // A unique value was taken meanwhile, or publishing isn't allowed now: the draft can still
      // come back.
      toast(t("trashPage.couldntRestoreAsPublished", { title }), {
        description: appError.message,
        ...(published && DRAFT_ONLY_CODES.includes(appError.code)
          ? {
              action: {
                label: t("trashPage.restoreAsDraft"),
                onAction: () => onRestore(copy, false),
              },
            }
          : {}),
      });
    } finally {
      setBusy(null);
    }
  };
  const onPurge = async (item: TrashItem) => {
    const { entryId } = item;
    const title = titleOf(item);
    if (!(await confirmPurge(title))) return;
    setBusy(entryId);
    try {
      await purge({ entryId });
      toast(t("trashPage.deletedForever", { title }));
    } catch (error) {
      toast(t("trashPage.couldntDelete"), { description: toAppError(error).message });
    } finally {
      setBusy(null);
    }
  };

  return (
    <Card flush>
      <div class={tableClasses.scroller}>
        <table class={tableClasses.table}>
          <thead class={tableClasses.head}>
            <tr>
              <th class={tableClasses.headCell}>{t("common.entry2")}</th>
              <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.md}`}>
                {t("trashPage.deletedBy")}
              </th>
              <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.md}`}>
                {t("trashPage.deleted")}
              </th>
              <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.lg}`}>
                {t("trashPage.purged")}
              </th>
              <th class={tableClasses.headCell}>
                <span class="sr-only">{t("common.actions")}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            <For each={props.items}>
              {(item) => {
                const deletedBy = () =>
                  item.byToken ? t("common.apiToken") : (item.deletedBy ?? t("common.unknownUser"));
                const wasPublished = () => item.stages.length > 0;
                return (
                  <tr class={tableClasses.row}>
                    <td class={`${tableClasses.cell} w-full max-w-0`}>
                      <div class="flex min-w-0 flex-col">
                        <span class="flex min-w-0 items-center gap-2 font-medium">
                          <span class="truncate" title={titleOf(item)}>
                            {titleOf(item)}
                          </span>
                          <Show when={wasPublished()}>
                            <span class="shrink-0">
                              <Badge tone="success">{t("trashPage.wasPublished")}</Badge>
                            </span>
                          </Show>
                        </span>
                        <span class="text-xs text-muted">
                          {item.modelName}
                          <span class="@2xl/table:hidden">
                            <Trans
                              message="trashPage.deletedBy2"
                              values={{
                                relativeTime: <RelativeTime time={item.deletedAt} />,
                                deletedBy: deletedBy(),
                              }}
                            />
                          </span>
                        </span>
                      </div>
                    </td>
                    <td class={`${tableClasses.cell} ${tableClasses.hideBelow.md}`}>
                      <span class="flex items-center gap-2 text-[0.8125rem] whitespace-nowrap">
                        <Avatar name={deletedBy()} size="xs" />
                        {deletedBy()}
                      </span>
                    </td>
                    <td
                      class={`${tableClasses.cell} ${tableClasses.hideBelow.md} text-[0.8125rem] whitespace-nowrap text-muted`}
                    >
                      <RelativeTime time={item.deletedAt} />
                    </td>
                    <td
                      class={`${tableClasses.cell} ${tableClasses.hideBelow.lg} text-[0.8125rem] whitespace-nowrap text-muted`}
                    >
                      <RelativeTime time={item.purgeAt} />
                    </td>
                    <td class={`${tableClasses.cell} w-0 whitespace-nowrap`}>
                      <Show when={can("content:delete")}>
                        <div class="flex items-center justify-end gap-1">
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy() !== null || !item.modelApiId}
                            onClick={() =>
                              void onRestore(item, wasPublished() && can("content:publish"))
                            }
                          >
                            <Icon name="history" class="size-3.5" />
                            <span aria-hidden="true">{t("common.restore")}</span>
                            <span class="sr-only">
                              {t("trashPage.restore", { title: titleOf(item) })}
                            </span>
                          </Button>
                          <Menu>
                            <MenuTrigger
                              data-variant="ghost"
                              data-size="sm"
                              data-icon-only=""
                              aria-label={t("trashPage.moreActionsFor", { title: titleOf(item) })}
                              title={t("common.moreActions")}
                              disabled={busy() !== null}
                            >
                              <Icon name="ellipsis" />
                            </MenuTrigger>
                            <MenuContent align="end" class="min-w-52">
                              <Show when={wasPublished() && item.modelApiId}>
                                <MenuItem onSelect={() => void onRestore(item, false)}>
                                  <MenuItemIcon>
                                    <Icon name="pencil" />
                                  </MenuItemIcon>
                                  {t("trashPage.restoreAsDraftOnly")}
                                </MenuItem>
                                <MenuSeparator />
                              </Show>
                              <MenuItem
                                class="text-red-600 dark:text-red-400"
                                data-agent-confirm={t("trashPage.deletesThisEntryForGoodIt")}
                                onSelect={() => void onPurge(item)}
                              >
                                <MenuItemIcon>
                                  <Icon name="trash" />
                                </MenuItemIcon>
                                {t("trashPage.deleteForever")}
                              </MenuItem>
                            </MenuContent>
                          </Menu>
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
      <AlertDialog controller={confirmPurge.controller}>
        <AlertDialogBackdrop />
        <AlertDialogContent<string>>
          {(state) => (
            <div class="flex flex-col gap-4">
              <AlertDialogTitle class="text-base font-semibold">
                {t("trashPage.deleteForever2", { payload: state.payload })}
              </AlertDialogTitle>
              <AlertDialogDescription class="text-sm text-muted">
                {t("trashPage.itsDraftsPublishedVersionsHistoryAnd")}
              </AlertDialogDescription>
              <div class="flex justify-end gap-2">
                <AlertDialogClose>{t("common.cancel")}</AlertDialogClose>
                <AlertDialogClose data-variant="destructive" value="confirm">
                  {t("trashPage.deleteForever")}
                </AlertDialogClose>
              </div>
            </div>
          )}
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}
