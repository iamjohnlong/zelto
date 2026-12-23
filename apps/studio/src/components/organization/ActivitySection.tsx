import { useQuery } from "@tanstack/solid-query";
import { Menu, MenuContent, MenuItem, MenuItemIcon, MenuTrigger } from "@ui-sdk/solid/menu";
import { toast } from "@ui-sdk/solid/toast";
import { convexQuery, createPaginatedQuery, useConvexAction } from "@zelto/convex-solid";
import {
  Avatar,
  Button,
  Card,
  EmptyState,
  Icon,
  IconButton,
  RelativeTime,
  Toolbar,
  tableClasses,
} from "@zelto/ui";
import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { createSignal, For, Loading, Show } from "solid-js";
import { FilterSelect } from "~/components/settings/AuditSection";
import { Mono, RowsSkeleton, SettingsSection } from "~/components/settings/parts";
import { locale, t } from "~/i18n";
import { api } from "~/lib/convex";
import { toAppError } from "~/lib/errors";

type ActivityEntry = FunctionReturnType<typeof api.instanceAudit.list>["page"][number];
type ActivityFilters = Omit<FunctionArgs<typeof api.instanceAudit.list>, "paginationOpts">;
type Details = Record<string, unknown>;

const text = (value: unknown) => (typeof value === "string" ? value : "");
const quoted = (value: unknown) => (typeof value === "string" && value ? ` “${value}”` : "");
const count = (value: unknown) => (Array.isArray(value) ? value.length : 0);

const REASONS: Record<string, string> = {
  get scim() {
    return t("activitySection.identityProvider");
  },
  get studio() {
    return t("activitySection.organizationPage");
  },
};

/**
 * Every instance action (convex/lib/directory.ts `InstanceAuditAction`): its filter label and how a
 * row says what happened, after the actor's name. `target` is the target user's name, if known.
 */
const ACTIONS: Record<
  string,
  { label: string; describe: (details: Details, target: string) => string }
> = {
  "sso.update": {
    get label() {
      return t("activitySection.ssoConnectionSaved");
    },
    describe: (d) => t("activitySection.savedTheSsoConnection", { name: quoted(d.name) }),
  },
  "sso.remove": {
    get label() {
      return t("activitySection.ssoConnectionRemoved");
    },
    describe: () => t("activitySection.removedTheSsoConnection"),
  },
  "sso.signIn": {
    get label() {
      return t("activitySection.signedInWithSso");
    },
    describe: () => t("activitySection.signedInWithSso2"),
  },
  "user.provision": {
    get label() {
      return t("activitySection.userProvisioned");
    },
    describe: (d, target) =>
      d.source === "scim"
        ? t("activitySection.provisioned", { userName: text(d.userName) || target })
        : t("activitySection.joinedWithSso", { value: d.email ? ` as ${text(d.email)}` : "" }),
  },
  "user.update": {
    get label() {
      return t("activitySection.userUpdated");
    },
    describe: (_d, target) => t("activitySection.updated", { target }),
  },
  "user.deactivate": {
    get label() {
      return t("activitySection.userDeactivated");
    },
    describe: (d, target) =>
      t("activitySection.deactivated", { target, value: REASONS[text(d.reason)] ?? "" }),
  },
  "user.reactivate": {
    get label() {
      return t("activitySection.userReactivated");
    },
    describe: (_d, target) => t("activitySection.reactivated", { target }),
  },
  "user.delete": {
    get label() {
      return t("activitySection.userDeprovisioned");
    },
    describe: (d, target) =>
      t("activitySection.deprovisioned", { userName: text(d.userName) || target }),
  },
  "user.scimLink": {
    get label() {
      return t("activitySection.accountLinkedToScim");
    },
    describe: (_d, target) => t("activitySection.linkedToScim", { target }),
  },
  "user.scimUnlink": {
    get label() {
      return t("activitySection.accountUnlinkedFromScim");
    },
    describe: (_d, target) => t("activitySection.unlinkedFromScim", { target }),
  },
  "user.freeUsername": {
    get label() {
      return t("activitySection.usernameFreed");
    },
    describe: (d) => t("activitySection.freedTheUsername", { from: text(d.from), to: text(d.to) }),
  },
  "user.passwordResetLink": {
    get label() {
      return t("activitySection.passwordResetLinkCreated");
    },
    describe: (_d, target) => t("activitySection.createdAPasswordResetLink", { target }),
  },
  "user.passwordReset": {
    get label() {
      return t("activitySection.passwordReset");
    },
    describe: () => t("activitySection.setANewPasswordWithAResetLink"),
  },
  "scimToken.create": {
    get label() {
      return t("activitySection.scimTokenCreated");
    },
    describe: (d) => t("activitySection.createdTheScimToken", { name: quoted(d.name) }),
  },
  "scimToken.revoke": {
    get label() {
      return t("activitySection.scimTokenRevoked");
    },
    describe: (d) => t("activitySection.revokedTheScimToken", { name: quoted(d.name) }),
  },
  "group.create": {
    get label() {
      return t("activitySection.groupCreated");
    },
    describe: (d) =>
      t("activitySection.createdTheGroup", {
        displayName: quoted(d.displayName),
        value: count(d.members) ? t("activitySection.with", { members: count(d.members) }) : "",
      }),
  },
  "group.update": {
    get label() {
      return t("activitySection.groupChanged");
    },
    describe: (d) => {
      const changes = [
        count(d.added) ? t("activitySection.added", { added: count(d.added) }) : "",
        count(d.removed) ? t("activitySection.removed", { removed: count(d.removed) }) : "",
      ].filter(Boolean);
      return t("activitySection.changedTheGroup", {
        displayName: quoted(d.displayName),
        value: changes.length ? `: ${changes.join(", ")}` : "",
      });
    },
  },
  "group.delete": {
    get label() {
      return t("activitySection.groupDeleted");
    },
    describe: (d) => t("activitySection.deletedTheGroup", { displayName: quoted(d.displayName) }),
  },
  "branding.update": {
    get label() {
      return t("activitySection.themeChanged");
    },
    describe: (d) =>
      d.reset
        ? t("activitySection.resetTheStudiosTheme")
        : t("activitySection.changedTheStudiosTheme"),
  },
  "signups.update": {
    get label() {
      return t("activitySection.signUpsChanged");
    },
    describe: (d) =>
      d.signups === "open"
        ? t("activitySection.openedSignUpsToAnyone")
        : t("activitySection.madeSignUpsInviteOnly"),
  },
};

const TARGET_TYPES: Record<string, string> = {
  get user() {
    return t("activitySection.user");
  },
  get ssoConnection() {
    return t("activitySection.ssoConnection");
  },
  get scimToken() {
    return t("activitySection.scimToken");
  },
  get group() {
    return t("common.group");
  },
  get branding() {
    return t("common.theme");
  },
  get signups() {
    return t("signupsSection.signUps");
  },
};

const RANGES = [
  {
    value: "any",
    get label() {
      return t("common.anyTime");
    },
    ms: 0,
  },
  {
    value: "24h",
    get label() {
      return t("activitySection.last24Hours");
    },
    ms: 24 * 60 * 60_000,
  },
  {
    value: "7d",
    get label() {
      return t("activitySection.last7Days");
    },
    ms: 7 * 24 * 60 * 60_000,
  },
  {
    value: "30d",
    get label() {
      return t("activitySection.last30Days");
    },
    ms: 30 * 24 * 60 * 60_000,
  },
] as const;

const ALL = "all";

/** The instance audit log: SSO, SCIM and member changes, with filters and export. */
export function ActivitySection() {
  const [action, setAction] = createSignal<string>(ALL);
  const [actor, setActor] = createSignal<string>(ALL);
  const [range, setRange] = createSignal<string>("any");
  // Fixed when the range is chosen, so the subscription's arguments stay put.
  const [from, setFrom] = createSignal<number | undefined>(undefined);
  const [exporting, setExporting] = createSignal(false);
  const exportLog = useConvexAction(api.instanceAudit.exportLog);

  const filters = (): ActivityFilters => ({
    ...(action() !== ALL ? { action: action() } : {}),
    ...(actor() !== ALL ? { actorId: actor() } : {}),
    ...(from() !== undefined ? { from: from() } : {}),
  });
  const filtered = () => action() !== ALL || actor() !== ALL || range() !== "any";

  const download = async (format: "csv" | "jsonl") => {
    setExporting(true);
    try {
      const file = await exportLog({ ...filters(), format });
      const url = URL.createObjectURL(
        new Blob([file.content], {
          type: format === "csv" ? "text/csv" : "application/x-ndjson",
        }),
      );
      const link = document.createElement("a");
      link.href = url;
      link.download = file.filename;
      link.click();
      URL.revokeObjectURL(url);
      toast(t("activitySection.exported", { rows: file.rows }), {
        description: file.truncated
          ? t("activitySection.thatsTheMostOneExportHolds")
          : file.filename,
      });
    } catch (error) {
      toast(t("activitySection.couldntExportTheActivity"), {
        description: toAppError(error).message,
      });
    } finally {
      setExporting(false);
    }
  };

  return (
    <SettingsSection
      id="activity"
      title={t("common.activity")}
      description={t("activitySection.singleSignOnSettingsAndSign")}
      actions={
        <Menu>
          <MenuTrigger
            data-variant="outline"
            disabled={exporting()}
            aria-label={t("activitySection.exportTheActivity")}
          >
            <Icon name="arrowDown" class="size-3.5" />
            {exporting() ? t("common.exporting") : t("common.export")}
            <Icon name="chevronDown" class="size-3 text-muted" />
          </MenuTrigger>
          <MenuContent align="end" class="min-w-48">
            <MenuItem onSelect={() => void download("csv")}>
              <MenuItemIcon>
                <Icon name="fileText" class="size-4" />
              </MenuItemIcon>
              CSV
            </MenuItem>
            <MenuItem onSelect={() => void download("jsonl")}>
              <MenuItemIcon>
                <Icon name="braces" class="size-4" />
              </MenuItemIcon>
              {t("activitySection.jsonLines")}
            </MenuItem>
          </MenuContent>
        </Menu>
      }
    >
      <Toolbar label={t("activitySection.activityFilters")}>
        <FilterSelect
          label={t("common.action")}
          icon="zap"
          value={action()}
          onChange={setAction}
          options={[
            { value: ALL, label: t("activitySection.allActions") },
            ...Object.entries(ACTIONS).map(([value, info]) => ({ value, label: info.label })),
          ]}
        />
        <Loading
          fallback={
            <FilterSelect
              label={t("activitySection.actor")}
              icon="users"
              value={ALL}
              onChange={setActor}
              options={[{ value: ALL, label: t("common.anyone") }]}
            />
          }
        >
          <ActorFilter value={actor()} onChange={setActor} />
        </Loading>
        <FilterSelect
          label={t("activitySection.time")}
          icon="calendar"
          value={range()}
          onChange={(value) => {
            setRange(value);
            const ms = RANGES.find((option) => option.value === value)?.ms ?? 0;
            setFrom(ms > 0 ? Date.now() - ms : undefined);
          }}
          options={RANGES.map(({ value, label }) => ({ value, label }))}
        />
        <Show when={filtered()}>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setAction(ALL);
              setActor(ALL);
              setRange("any");
              setFrom(undefined);
            }}
          >
            {t("common.clearFilters")}
          </Button>
        </Show>
      </Toolbar>
      <Card flush>
        <ActivityTable filters={filters()} filtered={filtered()} />
      </Card>
    </SettingsSection>
  );
}

function ActorFilter(props: { value: string; onChange: (value: string) => void }) {
  const actors = useQuery(() => convexQuery(api.instanceAudit.actors, {}));
  return (
    <FilterSelect
      label={t("activitySection.actor")}
      icon="users"
      value={props.value}
      onChange={props.onChange}
      options={[
        { value: ALL, label: t("common.anyone") },
        ...actors.data.map((actor) => ({
          value: actor.id,
          label:
            actor.kind === "token"
              ? t("activitySection.scimToken2", { name: actor.name })
              : actor.name,
        })),
      ]}
    />
  );
}

function ActivityTable(props: { filters: ActivityFilters; filtered: boolean }) {
  const log = createPaginatedQuery(api.instanceAudit.list, () => props.filters, {
    initialNumItems: 30,
  });
  return (
    <Show when={log.status() !== "LoadingFirstPage"} fallback={<RowsSkeleton rows={6} />}>
      <Show
        when={log.results().length > 0}
        fallback={
          <EmptyState
            icon="history"
            title={
              props.filtered
                ? t("activitySection.nothingMatchesTheseFilters")
                : t("activitySection.nothingRecordedYet")
            }
            description={
              props.filtered
                ? t("activitySection.tryAnotherActionPersonOrTime")
                : t("activitySection.ssoProvisioningAndMemberChangesShow")
            }
          />
        }
      >
        <div class={tableClasses.scroller}>
          <table class={tableClasses.table} aria-label={t("common.activity")}>
            <thead class={tableClasses.head}>
              <tr>
                <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.md}`}>
                  {t("common.who")}
                </th>
                <th class={tableClasses.headCell}>{t("activitySection.what")}</th>
                <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.md}`}>
                  {t("common.target")}
                </th>
                <th class={tableClasses.headCell}>{t("common.when")}</th>
                <th class={tableClasses.headCell}>
                  <span class="sr-only">{t("common.details")}</span>
                </th>
              </tr>
            </thead>
            <For each={log.results()}>{(entry) => <ActivityRow entry={entry} />}</For>
          </table>
        </div>
        <Show when={log.status() !== "Exhausted"}>
          <div class="flex justify-center border-t border-line px-4 py-3">
            <Button
              variant="outline"
              size="sm"
              disabled={log.status() === "LoadingMore"}
              onClick={() => log.loadMore(30)}
            >
              {log.status() === "LoadingMore" ? t("common.loading") : t("common.loadMore")}
            </Button>
          </div>
        </Show>
      </Show>
    </Show>
  );
}

/** One entry; its details open in a row underneath. */
function ActivityRow(props: { entry: ActivityEntry }) {
  const [open, setOpen] = createSignal(false);
  const target = () => props.entry.targetName ?? t("activitySection.aUser");
  /** How the Target column names it: a username, a group or token name, or the issuer. */
  const targetLabel = () => {
    const details: Details = props.entry.details ?? {};
    if (props.entry.targetType === "group") return text(details.displayName);
    if (props.entry.targetType === "scimToken") return text(details.name);
    if (props.entry.targetType === "ssoConnection") return props.entry.targetId;
    return props.entry.targetName ?? "";
  };
  const what = () => {
    const sentence =
      ACTIONS[props.entry.action]?.describe(props.entry.details ?? {}, target()) ??
      props.entry.action.replace(".", " ");
    return sentence.charAt(0).toUpperCase() + sentence.slice(1);
  };
  const detailsId = () => `activity-details-${props.entry._id}`;

  return (
    <tbody>
      <tr class={tableClasses.row}>
        <td class={`${tableClasses.cell} ${tableClasses.hideBelow.md}`}>
          <span class="inline-flex items-center gap-2">
            <Show
              when={props.entry.actor.kind === "token"}
              fallback={<Avatar name={props.entry.actor.name} size="xs" />}
            >
              <span class="flex size-5 items-center justify-center rounded-full bg-slate-100 text-muted dark:bg-white/10">
                <Icon name="key" class="size-3" />
              </span>
            </Show>
            <span
              class={props.entry.actor.kind === "system" ? "text-muted" : "font-medium text-ink"}
            >
              {props.entry.actor.name}
            </span>
          </span>
        </td>
        <td class={tableClasses.cell}>
          <div class="flex min-w-0 flex-col gap-0.5">
            <span class="wrap-anywhere">{what()}</span>
            <span class="font-mono text-xs break-all text-muted">{props.entry.action}</span>
          </div>
        </td>
        <td class={`${tableClasses.cell} ${tableClasses.hideBelow.md}`}>
          <span class="inline-flex flex-wrap items-center gap-x-1.5 text-[0.8125rem]">
            <span class="text-muted">
              {TARGET_TYPES[props.entry.targetType] ?? props.entry.targetType}
            </span>
            <Show
              when={targetLabel()}
              fallback={
                <Mono title={props.entry.targetId}>{props.entry.targetId.slice(0, 8)}</Mono>
              }
            >
              {(label) => (
                <span class="max-w-56 truncate text-ink" title={props.entry.targetId}>
                  {label()}
                </span>
              )}
            </Show>
          </span>
        </td>
        <td class={`${tableClasses.cell} text-[0.8125rem] whitespace-nowrap text-muted`}>
          <RelativeTime time={props.entry._creationTime} />
        </td>
        <td class={`${tableClasses.cell} w-px`}>
          <IconButton
            icon={open() ? "chevronDown" : "chevronRight"}
            label={open() ? t("activitySection.hideDetails") : t("activitySection.showDetails")}
            variant="ghost"
            size="sm"
            aria-expanded={open() ? "true" : "false"}
            aria-controls={detailsId()}
            onClick={() => setOpen(!open())}
          />
        </td>
      </tr>
      <Show when={open()}>
        <tr id={detailsId()}>
          <td colspan={5} class="border-b border-line bg-canvas px-4 py-3">
            <dl class="m-0 grid gap-x-6 gap-y-1.5 text-xs sm:grid-cols-[8rem_minmax(0,1fr)]">
              <dt class="text-muted">{t("activitySection.time")}</dt>
              <dd class="m-0">{new Date(props.entry._creationTime).toLocaleString(locale())}</dd>
              <dt class="text-muted">{t("activitySection.actor")}</dt>
              <dd class="m-0">
                {props.entry.actor.name}{" "}
                <span class="font-mono break-all">{props.entry.actor.id}</span>
              </dd>
              <dt class="text-muted">{t("activitySection.targetId")}</dt>
              <dd class="m-0 font-mono break-all">{props.entry.targetId}</dd>
            </dl>
            <Show when={props.entry.details !== undefined}>
              <pre class="m-0 mt-3 max-h-64 overflow-auto rounded-md border border-line bg-surface p-2.5 font-mono text-xs leading-5 break-all whitespace-pre-wrap">
                {JSON.stringify(props.entry.details, null, 2)}
              </pre>
            </Show>
          </td>
        </tr>
      </Show>
    </tbody>
  );
}
