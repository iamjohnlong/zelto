import { toast } from "@ui-sdk/solid/toast";
import { Badge } from "@zelto/ui";
import type { FunctionReturnType } from "convex/server";
import { createSignal } from "solid-js";
import { dateFormatter, locale, t } from "~/i18n";
import type { api, Id } from "~/lib/convex";

/** Scheduled publishing and releases: what the Studio shows of them, and how. */

export type AgendaItem = FunctionReturnType<typeof api.scheduling.agenda>[number];
export type ReleaseSummary = FunctionReturnType<typeof api.releases.list>[number];
export type ReleaseStatus = ReleaseSummary["status"];
export type ScheduleStatus = Extract<AgendaItem, { kind: "schedule" }>["status"];

/** The person's own time zone: times are entered and shown in it, and stored in UTC. */
export const localTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;

const whenFormat = () =>
  dateFormatter({
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
const timeFormat = () => dateFormatter({ hour: "numeric", minute: "2-digit" });

/** "Tue, Dec 9, 2:30 PM GMT+1": a scheduled time in the viewer's zone, with the zone. */
export const formatWhen = (time: number) => whenFormat().format(time);
/** "2:30 PM", for a day cell of the calendar. */
export const formatTime = (time: number) => timeFormat().format(time);

/** "Europe/Berlin (GMT+1)": the zone times are entered in. */
export function zoneLabel(): string {
  const offset = new Intl.DateTimeFormat(locale(), { timeZoneName: "shortOffset" })
    .formatToParts(Date.now())
    .find((part) => part.type === "timeZoneName")?.value;
  return offset ? `${localTimeZone} (${offset})` : localTimeZone;
}

type Tone = "neutral" | "success" | "info" | "warning" | "danger";

const SCHEDULE_STATUS: Record<ScheduleStatus, { label: string; tone: Tone }> = {
  pending: {
    get label() {
      return t("common.scheduled");
    },
    tone: "info",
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
  cancelled: {
    get label() {
      return t("publishingShared.cancelled");
    },
    tone: "neutral",
  },
};

const RELEASE_STATUS: Record<ReleaseStatus, { label: string; tone: Tone }> = {
  open: {
    get label() {
      return t("common.open");
    },
    tone: "neutral",
  },
  scheduled: {
    get label() {
      return t("common.scheduled");
    },
    tone: "info",
  },
  running: {
    get label() {
      return t("common.running");
    },
    tone: "warning",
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
  partial: {
    get label() {
      return t("publishingShared.partlyFailed");
    },
    tone: "warning",
  },
};

export function ScheduleStatusBadge(props: { status: ScheduleStatus }) {
  return (
    <Badge tone={SCHEDULE_STATUS[props.status].tone}>{SCHEDULE_STATUS[props.status].label}</Badge>
  );
}

export function ReleaseStatusBadge(props: { status: ReleaseStatus }) {
  return (
    <Badge tone={RELEASE_STATUS[props.status].tone}>{RELEASE_STATUS[props.status].label}</Badge>
  );
}

/** Releases that can still take items and be run: not running, not done. */
export const EDITABLE_RELEASE: Record<ReleaseStatus, boolean> = {
  open: true,
  scheduled: true,
  running: false,
  done: false,
  failed: true,
  partial: true,
};

/**
 * Says that the person's change took a release someone else had scheduled off the schedule
 * (`unscheduled` from releases.addItems, removeItem and merge).
 */
export function toastUnscheduled(name: string) {
  toast(t("publishingShared.isOffTheSchedule", { name }), {
    description: t("publishingShared.someoneElseHadScheduledIt"),
  });
}

/** "Publish to Published" / "Unpublish from Published", with the chosen locales. */
export function describeAction(
  item: { action: "publish" | "unpublish"; stage: string; locales?: string[] | undefined },
  stageName: (apiId: string) => string,
): string {
  const verb =
    item.action === "publish"
      ? t("publishingShared.publishTo", { stage: stageName(item.stage) })
      : t("publishingShared.unpublishFrom", { stage: stageName(item.stage) });
  return item.locales ? `${verb} · ${item.locales.join(", ")}` : verb;
}

/**
 * Which publishing dialog an entry editor shows: the editor's ⋯ menu asks for one, the editor
 * mounts `EntryPublishingDialogs`, which opens it for its entry.
 */
export type PublishingRequest =
  | { entryId: Id<"entries">; kind: "schedule"; action: "publish" | "unpublish" }
  | { entryId: Id<"entries">; kind: "release" };

export const [publishingRequest, openEntryPublishing] = createSignal<PublishingRequest | null>(
  null,
);
