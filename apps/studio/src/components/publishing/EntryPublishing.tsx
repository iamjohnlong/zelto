import { useQuery } from "@tanstack/solid-query";
import { Link } from "@tanstack/solid-router";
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
import { Card, Icon } from "@zelto/ui";
import { createSignal, For, Loading, onCleanup, Show } from "solid-js";
import { t } from "~/i18n";
import { api, type Id } from "~/lib/convex";
import { toAppError } from "~/lib/errors";
import { useWorkspace } from "~/lib/workspace";
import { AddToReleaseDialog } from "./AddToReleaseDialog";
import { ScheduleDialog } from "./ScheduleDialog";
import {
  describeAction,
  formatWhen,
  openEntryPublishing,
  publishingRequest,
  ReleaseStatusBadge,
  toastUnscheduled,
} from "./shared";

/**
 * The stages an entry can be scheduled to leave: those it's in now, and those a pending
 * schedule or release publishes it to. Empty while there's nothing to unpublish, now or later.
 */
export function useUnpublishableStages(
  entryId: () => Id<"entries"> | null,
  inStages: () => readonly string[],
): () => string[] {
  const planned = useQuery(() => {
    const id = entryId();
    return convexQuery(api.scheduling.forEntry, id ? { entryId: id } : "skip");
  });
  return () => {
    const later = planned.isSuccess
      ? [...planned.data.schedules, ...planned.data.releases]
          .filter((item) => item.action === "publish")
          .map((item) => item.stage)
      : [];
    return [...new Set([...inStages().filter((stage) => stage !== "DRAFT"), ...later])];
  };
}

/** The schedule and add-to-release dialogs of an entry editor, opened from its ⋯ menu. */
export function EntryPublishingDialogs(props: {
  entryId: Id<"entries">;
  /** Stages a schedule may unpublish from (`useUnpublishableStages`). */
  unpublishFrom: readonly string[];
}) {
  const request = () => {
    const current = publishingRequest();
    return current?.entryId === props.entryId ? current : null;
  };
  const scheduling = () => {
    const current = request();
    return current?.kind === "schedule" ? current : null;
  };
  const close = (open: boolean) => {
    if (!open) openEntryPublishing(null);
  };
  // A request for an editor that's gone mustn't open its dialog when the entry opens again.
  onCleanup(() => {
    if (publishingRequest()?.entryId === props.entryId) openEntryPublishing(null);
  });
  return (
    <>
      <ScheduleDialog
        entryId={props.entryId}
        action={scheduling()?.action ?? "publish"}
        unpublishFrom={props.unpublishFrom}
        open={scheduling() !== null}
        onOpenChange={close}
      />
      <AddToReleaseDialog
        entryIds={[props.entryId]}
        open={request()?.kind === "release"}
        onOpenChange={close}
      />
    </>
  );
}

/**
 * The entry sidebar's "Scheduled" card: its pending publishes and unpublishes, and the releases
 * it waits in, each with a way to change or cancel it. Hidden while there's nothing planned.
 */
export function EntryScheduleCard(props: { entryId: Id<"entries"> }) {
  const workspace = useWorkspace();
  const planned = useQuery(() => convexQuery(api.scheduling.forEntry, { entryId: props.entryId }));
  const cancel = useConvexMutation(api.scheduling.cancel);
  const removeItem = useConvexMutation(api.releases.removeItem);
  const [moving, setMoving] = createSignal<{
    scheduleId: Id<"scheduledActions">;
    runAt: number;
    action: "publish" | "unpublish";
  } | null>(null);
  const canPublish = () => workspace().permissions.includes("content:publish");
  const stageName = (apiId: string) =>
    workspace().environment.stages.find((stage) => stage.apiId === apiId)?.displayName ?? apiId;
  const attempt = async (run: () => Promise<unknown>, done: string) => {
    try {
      await run();
      toast(done);
    } catch (caught) {
      toast(t("common.somethingWentWrong"), { description: toAppError(caught).message });
    }
  };
  const count = () => (planned.data?.schedules.length ?? 0) + (planned.data?.releases.length ?? 0);

  return (
    <Loading fallback={null}>
      <Show when={count() > 0}>
        <Card title={t("common.scheduled")} flush>
          <ul class="m-0 flex list-none flex-col divide-y divide-line p-0 text-[0.8125rem]">
            <For each={planned.data?.schedules ?? []}>
              {(item) => (
                <li class="flex items-start gap-3 px-4 py-3">
                  <span class="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-brand-soft text-brand">
                    <Icon name="clock" class="size-3.5" />
                  </span>
                  <div class="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span class="font-medium">{describeAction(item, stageName)}</span>
                    <span class="text-xs text-muted">{formatWhen(item.runAt)}</span>
                  </div>
                  <Show when={canPublish()}>
                    <Menu>
                      <MenuTrigger
                        data-variant="ghost"
                        data-icon-only=""
                        data-size="sm"
                        aria-label={t("entryPublishing.scheduledActionOptions")}
                        title={t("common.options")}
                      >
                        <Icon name="ellipsis" />
                      </MenuTrigger>
                      <MenuContent align="end" class="min-w-44">
                        <MenuItem
                          onSelect={() =>
                            setMoving({
                              scheduleId: item.id,
                              runAt: item.runAt,
                              action: item.action,
                            })
                          }
                        >
                          <MenuItemIcon>
                            <Icon name="calendar" />
                          </MenuItemIcon>
                          {t("entryPublishing.reschedule")}
                        </MenuItem>
                        <MenuSeparator />
                        <MenuItem
                          class="text-red-600 dark:text-red-400"
                          data-agent-confirm={t("entryPublishing.cancelsThisScheduledAction")}
                          onSelect={() =>
                            void attempt(
                              () => cancel({ scheduleId: item.id }),
                              t("common.scheduleCancelled"),
                            )
                          }
                        >
                          <MenuItemIcon>
                            <Icon name="x" />
                          </MenuItemIcon>
                          {t("entryPublishing.cancelSchedule")}
                        </MenuItem>
                      </MenuContent>
                    </Menu>
                  </Show>
                </li>
              )}
            </For>
            <For each={planned.data?.releases ?? []}>
              {(release) => (
                <li class="flex items-start gap-3 px-4 py-3">
                  <span class="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-canvas text-muted ring-1 ring-line ring-inset">
                    <Icon name="layers" class="size-3.5" />
                  </span>
                  <div class="flex min-w-0 flex-1 flex-col gap-0.5">
                    <Link
                      to="/projects/$slug/releases/$releaseId"
                      params={{ slug: workspace().project.slug, releaseId: release.id }}
                      search={{ env: workspace().environment.apiId }}
                      class="truncate font-medium hover:text-brand"
                    >
                      {release.name}
                    </Link>
                    <span class="text-xs text-muted">
                      {describeAction(release, stageName)}
                      {release.runAt !== undefined && release.status === "scheduled"
                        ? ` · ${formatWhen(release.runAt)}`
                        : ""}
                    </span>
                  </div>
                  <ReleaseStatusBadge status={release.status} />
                  <Show when={canPublish()}>
                    <Menu>
                      <MenuTrigger
                        data-variant="ghost"
                        data-icon-only=""
                        data-size="sm"
                        aria-label={t("entryPublishing.optionsFor", { name: release.name })}
                        title={t("common.options")}
                      >
                        <Icon name="ellipsis" />
                      </MenuTrigger>
                      <MenuContent align="end" class="min-w-44">
                        <MenuItem
                          class="text-red-600 dark:text-red-400"
                          onSelect={() =>
                            void attempt(
                              async () => {
                                const { name } = release;
                                const { unscheduled } = await removeItem({
                                  itemId: release.itemId,
                                });
                                if (unscheduled) toastUnscheduled(name);
                              },
                              t("entryPublishing.removedFrom", { name: release.name }),
                            )
                          }
                        >
                          <MenuItemIcon>
                            <Icon name="x" />
                          </MenuItemIcon>
                          {t("entryPublishing.removeFromRelease")}
                        </MenuItem>
                      </MenuContent>
                    </Menu>
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Card>
        <ScheduleDialog
          entryId={props.entryId}
          action={moving()?.action ?? "publish"}
          reschedule={moving() ?? undefined}
          open={moving() !== null}
          onOpenChange={(open) => {
            if (!open) setMoving(null);
          }}
        />
      </Show>
    </Loading>
  );
}
