import { useQuery } from "@tanstack/solid-query";
import {
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
} from "@ui-sdk/solid/segmented-control";
import { toast } from "@ui-sdk/solid/toast";
import { convexQuery, useConvexMutation } from "@zelto/convex-solid";
import { Badge, Button, Card, Icon, SwitchField, TextField } from "@zelto/ui";
import type { FunctionArgs } from "convex/server";
import { createSignal, For, Show } from "solid-js";
import { t } from "~/i18n";
import { Trans } from "~/i18n/Trans";
import { api } from "~/lib/convex";
import { toAppError } from "~/lib/errors";

/**
 * Account → Notifications (COL-05, docs/NOTIFICATIONS.md): where each kind of notification
 * goes (the bell, the bell and email, or nowhere), the daily digest, and the address emails go
 * to. Backed by convex/notificationEmails.ts.
 */

type Channel = "inApp" | "email" | "off";
type PreferencesChange = FunctionArgs<typeof api.notificationEmails.updatePreferences>;

const KINDS: Record<string, { label: string; description: string }> = {
  mention: {
    get label() {
      return t("notificationSettings.mentions");
    },
    get description() {
      return t("notificationSettings.someoneMentionsYouInAComment");
    },
  },
  reply: {
    get label() {
      return t("notificationSettings.replies");
    },
    get description() {
      return t("notificationSettings.someoneRepliesInACommentThread");
    },
  },
  workflow: {
    get label() {
      return t("notificationSettings.workflowSteps");
    },
    get description() {
      return t("notificationSettings.anEntryMovesIntoAWorkflow");
    },
  },
  taskAssigned: {
    get label() {
      return t("notificationSettings.taskAssignments");
    },
    get description() {
      return t("notificationSettings.youreAssignedATask");
    },
  },
  taskDue: {
    get label() {
      return t("notificationSettings.tasksDueSoon");
    },
    get description() {
      return t("notificationSettings.aTaskOfYoursIsDue");
    },
  },
  taskOverdue: {
    get label() {
      return t("notificationSettings.overdueTasks");
    },
    get description() {
      return t("notificationSettings.aTaskOfYoursIsPast");
    },
  },
  taskCompleted: {
    get label() {
      return t("notificationSettings.completedTasks");
    },
    get description() {
      return t("notificationSettings.aTaskYouCreatedIsCompleted");
    },
  },
  publishFailed: {
    get label() {
      return t("notificationSettings.failedScheduledPublishing");
    },
    get description() {
      return t("notificationSettings.aPublishYouScheduledOrA");
    },
  },
  scheduleChanged: {
    get label() {
      return t("notificationSettings.changedSchedules");
    },
    get description() {
      return t("notificationSettings.someoneChangesWhatYouScheduled");
    },
  },
  aiBudget: {
    get label() {
      return t("notificationSettings.aiBudgetWarnings");
    },
    get description() {
      return t("notificationSettings.aProjectYouOwnUsed80");
    },
  },
};

const CHANNELS: { value: Channel; label: string }[] = [
  {
    value: "inApp",
    get label() {
      return t("notificationSettings.inApp");
    },
  },
  {
    value: "email",
    get label() {
      return t("common.email");
    },
  },
  {
    value: "off",
    get label() {
      return t("common.off");
    },
  },
];

export function NotificationSettings() {
  const settings = useQuery(() => convexQuery(api.notificationEmails.settings, {}));
  const update = useConvexMutation(api.notificationEmails.updatePreferences);

  const save = (change: PreferencesChange) =>
    void update(change).catch((error) =>
      toast(t("notificationSettings.couldntSaveYourNotificationSettings"), {
        description: toAppError(error).message,
      }),
    );

  return (
    <Card
      id="notifications"
      title={t("notificationSettings.notifications")}
      description={t("notificationSettings.chooseWhereEachKindOfNotification")}
      flush
    >
      <Show when={!settings.data.emailConfigured}>
        <p
          role="note"
          class="mx-5 mt-4 rounded-lg border border-amber-300/60 bg-amber-50 px-3 py-2 text-[0.8125rem] text-amber-900 dark:border-amber-400/20 dark:bg-amber-400/10 dark:text-amber-200"
        >
          {t("notificationSettings.emailIsntSetUpOnThis")}
        </p>
      </Show>
      <EmailAddress />
      <ul class="divide-y divide-line" aria-label={t("notificationSettings.notificationChannels")}>
        <For each={settings.data.channels}>
          {(row) => {
            const kind = () => KINDS[row.kind] ?? { label: row.kind, description: "" };
            return (
              <li class="flex flex-col gap-2 px-5 py-3 sm:flex-row sm:items-center sm:gap-4">
                <span class="flex min-w-0 flex-1 flex-col">
                  <span class="text-sm font-medium">{kind().label}</span>
                  <span class="text-xs text-muted">{kind().description}</span>
                </span>
                <SegmentedControl<Channel>
                  aria-label={t("notificationSettings.whereGo", {
                    label: kind().label.toLowerCase(),
                  })}
                  value={row.channel}
                  onValueChange={(channel) =>
                    channel &&
                    channel !== row.channel &&
                    save({ channels: { [row.kind]: channel } })
                  }
                  class="shrink-0 self-start text-[0.8125rem] sm:self-auto"
                >
                  <SegmentedControlIndicator />
                  <For each={CHANNELS}>
                    {(channel) => (
                      <SegmentedControlItem value={channel.value}>
                        {channel.label}
                      </SegmentedControlItem>
                    )}
                  </For>
                </SegmentedControl>
              </li>
            );
          }}
        </For>
      </ul>
      <div class="border-t border-line bg-canvas/60 px-5 py-4">
        <SwitchField
          label={t("notificationSettings.dailyDigest")}
          description={t("notificationSettings.collectNotificationEmailsIntoOneEmail")}
          checked={settings.data.digest}
          onCheckedChange={(digest) => save({ digest })}
        />
      </div>
    </Card>
  );
}

/** Where notification emails go: a sign-in's verified address, or one confirmed by link. */
function EmailAddress() {
  const settings = useQuery(() => convexQuery(api.notificationEmails.settings, {}));
  const setAddress = useConvexMutation(api.notificationEmails.setAddress);
  const [editing, setEditing] = createSignal(false);
  const [email, setEmail] = createSignal("");
  const [error, setError] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);

  const submit = async (value: string | null) => {
    setBusy(true);
    setError(null);
    try {
      const outcome = await setAddress({ email: value });
      setEditing(false);
      toast(
        outcome === "confirmationSent"
          ? t("notificationSettings.checkYourInboxToConfirmThe")
          : outcome === "set"
            ? t("notificationSettings.notificationEmailUpdated")
            : t("notificationSettings.notificationEmailReset"),
      );
    } catch (cause) {
      setError(toAppError(cause).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div class="flex flex-col gap-3 border-b border-line px-5 py-4">
      <Show
        when={editing()}
        fallback={
          <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
            <span class="flex size-8 shrink-0 items-center justify-center rounded-lg border border-line bg-canvas">
              <Icon name="send" class="size-4 text-muted" />
            </span>
            <span class="flex min-w-52 flex-1 flex-col">
              <span class="text-xs text-muted">{t("notificationSettings.emailsGoTo")}</span>
              <Show
                when={settings.data.address}
                fallback={
                  <Show when={!settings.data.pendingEmail}>
                    <span class="text-sm text-muted">
                      {t("notificationSettings.noAddressYetAddOneOr")}
                    </span>
                  </Show>
                }
              >
                {(address) => (
                  <span class="flex min-w-0 items-center gap-2">
                    <span class="truncate text-sm font-medium" title={address().email}>
                      {address().email}
                    </span>
                    <Badge tone={address().source === "custom" ? "success" : "neutral"}>
                      {address().source === "custom"
                        ? t("notificationSettings.confirmed")
                        : t("notificationSettings.fromSignIn")}
                    </Badge>
                  </span>
                )}
              </Show>
              <Show when={settings.data.pendingEmail}>
                {(pending) => (
                  <span class="text-xs text-muted">
                    <Trans
                      message="notificationSettings.waitingForYouToConfirm"
                      values={{ pending: pending() }}
                      tags={{
                        span: (children) => <span class="font-medium text-ink">{children}</span>,
                      }}
                    />
                  </span>
                )}
              </Show>
            </span>
            <div class="flex gap-2">
              <Show when={settings.data.address?.source === "custom" || settings.data.pendingEmail}>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy()}
                  onClick={() => void submit(null)}
                >
                  {settings.data.signInEmails.length > 0
                    ? t("notificationSettings.useSignInEmail")
                    : t("common.remove")}
                </Button>
              </Show>
              <Button
                size="sm"
                onClick={() => {
                  setEmail(settings.data.pendingEmail ?? settings.data.address?.email ?? "");
                  setError(null);
                  setEditing(true);
                }}
              >
                <Icon name="pencil" class="size-3.5" />
                {settings.data.address || settings.data.pendingEmail
                  ? t("common.change")
                  : t("notificationSettings.addEmail")}
              </Button>
            </div>
          </div>
        }
      >
        <form
          class="flex flex-col gap-2 sm:flex-row sm:items-end"
          onSubmit={(event) => {
            event.preventDefault();
            void submit(email().trim());
          }}
        >
          <div class="min-w-0 flex-1">
            <TextField
              label={t("notificationSettings.notificationEmail")}
              description={t("notificationSettings.anotherAddressThanYourSignIns")}
              type="email"
              autocomplete="email"
              value={email()}
              onValueChange={setEmail}
              error={error() ?? undefined}
            />
          </div>
          <div class="flex gap-2 sm:pb-5">
            <Button type="button" variant="ghost" onClick={() => setEditing(false)}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" variant="solid" disabled={busy() || !email().includes("@")}>
              {t("common.save")}
            </Button>
          </div>
        </form>
      </Show>
    </div>
  );
}
