import { useQuery } from "@tanstack/solid-query";
import { Menu, MenuContent, MenuItem, MenuItemIcon, MenuTrigger } from "@ui-sdk/solid/menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@ui-sdk/solid/select";
import { toast } from "@ui-sdk/solid/toast";
import { convexQuery, createPaginatedQuery, useConvexAction } from "@zelto/convex-solid";
import {
  Avatar,
  Button,
  Card,
  EmptyState,
  Icon,
  IconButton,
  type IconName,
  RelativeTime,
  Toolbar,
  tableClasses,
} from "@zelto/ui";
import type { FunctionArgs, FunctionReturnType } from "convex/server";
import { createSignal, For, Loading, Show } from "solid-js";
import { locale, t } from "~/i18n";
import { api } from "~/lib/convex";
import { toAppError } from "~/lib/errors";
import { useWorkspace } from "~/lib/workspace";
import { ACTIONS, type Details } from "./auditActions";
import { Mono, RowsSkeleton, SettingsSection } from "./parts";

type AuditEntry = FunctionReturnType<typeof api.audit.list>["page"][number];
type AuditFilters = Omit<FunctionArgs<typeof api.audit.list>, "paginationOpts">;

/** The target types audit entries use, with the label the Studio shows. */
const TARGET_TYPES: Record<string, string> = {
  get project() {
    return t("common.project");
  },
  get user() {
    return t("common.member");
  },
  get role() {
    return t("common.role");
  },
  get invitation() {
    return t("common.invitation");
  },
  get environment() {
    return t("common.environment");
  },
  get schemaChangeset() {
    return t("auditSection.schemaChange");
  },
  get entry() {
    return t("common.entry2");
  },
  get apiToken() {
    return t("auditSection.tokenOrLink");
  },
  get previewUrl() {
    return t("previewDrawer.previewUrl");
  },
  get asset() {
    return t("common.asset");
  },
  get webhook() {
    return t("auditSection.webhook");
  },
  get componentPreset() {
    return t("auditSection.blockPreset");
  },
  get release() {
    return t("common.release");
  },
  get freeze() {
    return t("common.contentFreeze");
  },
  get entryTemplate() {
    return t("auditSection.entryTemplate");
  },
  get workflow() {
    return t("common.workflow");
  },
  get migration() {
    return t("auditSection.migration");
  },
  get branding() {
    return t("common.theme");
  },
  get segment() {
    return t("auditSection.segment");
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
      return t("auditSection.last24Hours");
    },
    ms: 24 * 60 * 60_000,
  },
  {
    value: "7d",
    get label() {
      return t("auditSection.last7Days");
    },
    ms: 7 * 24 * 60 * 60_000,
  },
  {
    value: "30d",
    get label() {
      return t("auditSection.last30Days");
    },
    ms: 30 * 24 * 60 * 60_000,
  },
] as const;

const ALL = "all";

/** The project's audit log, with filters and export; needs audit:read. */
export function AuditSection() {
  const workspace = useWorkspace();
  const [action, setAction] = createSignal<string>(ALL);
  const [actor, setActor] = createSignal<string>(ALL);
  const [target, setTarget] = createSignal<string>(ALL);
  const [range, setRange] = createSignal<string>("any");
  // Fixed when the range is chosen, so the subscription's arguments stay put.
  const [from, setFrom] = createSignal<number | undefined>(undefined);
  const [exporting, setExporting] = createSignal(false);
  const exportLog = useConvexAction(api.audit.exportLog);

  const filters = () => ({
    projectId: workspace().project._id,
    ...(action() !== ALL ? { action: action() } : {}),
    ...(actor() !== ALL ? { actorId: actor() } : {}),
    ...(target() !== ALL ? { targetType: target() } : {}),
    ...(from() !== undefined ? { from: from() } : {}),
  });
  const filtered = () =>
    action() !== ALL || actor() !== ALL || target() !== ALL || range() !== "any";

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
      toast(t("auditSection.exported", { rows: file.rows }), {
        description: file.truncated ? t("auditSection.thatsTheMostOneExportHolds") : file.filename,
      });
    } catch (error) {
      toast(t("auditSection.couldntExportTheAuditLog"), { description: toAppError(error).message });
    } finally {
      setExporting(false);
    }
  };

  return (
    <SettingsSection
      id="audit-log"
      title={t("auditSection.auditLog")}
      description={t("auditSection.whoChangedWhatInThisProject")}
      actions={
        <Menu>
          <MenuTrigger
            data-variant="outline"
            disabled={exporting()}
            aria-label={t("auditSection.exportTheAuditLog")}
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
              {t("auditSection.jsonLines")}
            </MenuItem>
          </MenuContent>
        </Menu>
      }
    >
      <Toolbar label={t("auditSection.auditLogFilters")}>
        <FilterSelect
          label={t("common.action")}
          icon="zap"
          value={action()}
          onChange={setAction}
          options={[
            { value: ALL, label: t("auditSection.allActions") },
            ...Object.entries(ACTIONS).map(([value, info]) => ({ value, label: info.label })),
          ]}
        />
        <Loading
          fallback={
            <FilterSelect
              label={t("auditSection.actor")}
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
          label={t("common.target")}
          icon="box"
          value={target()}
          onChange={setTarget}
          options={[
            { value: ALL, label: t("auditSection.anyTarget") },
            ...Object.entries(TARGET_TYPES).map(([value, label]) => ({ value, label })),
          ]}
        />
        <FilterSelect
          label={t("auditSection.time")}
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
              setTarget(ALL);
              setRange("any");
              setFrom(undefined);
            }}
          >
            {t("common.clearFilters")}
          </Button>
        </Show>
      </Toolbar>
      <Card flush>
        <AuditTable filters={filters()} filtered={filtered()} />
      </Card>
    </SettingsSection>
  );
}

/** A compact filter dropdown for a log toolbar (also used by the Organization page's Activity). */
export function FilterSelect(props: {
  label: string;
  icon: IconName;
  value: string;
  onChange: (value: string) => void;
  options: { value: string; label: string }[];
}) {
  return (
    <Select<string>
      items={props.options}
      value={props.value}
      onValueChange={(value) => {
        if (typeof value === "string") props.onChange(value);
      }}
      itemToLabel={(value) =>
        props.options.find((option) => option.value === value)?.label ?? value
      }
    >
      <SelectTrigger
        aria-label={props.label}
        title={props.label}
        class="h-8 min-w-0 gap-1.5 px-2.5 text-[0.8125rem]"
      >
        <Icon name={props.icon} class="size-3.5 shrink-0 text-muted" />
        <SelectValue />
        <Icon name="chevronDown" class="size-3 shrink-0 text-muted" />
      </SelectTrigger>
      <SelectContent class="max-h-80">
        <For each={props.options}>
          {(option) => <SelectItem value={option.value}>{option.label}</SelectItem>}
        </For>
      </SelectContent>
    </Select>
  );
}

function ActorFilter(props: { value: string; onChange: (value: string) => void }) {
  const workspace = useWorkspace();
  const actors = useQuery(() =>
    convexQuery(api.audit.actors, { projectId: workspace().project._id }),
  );
  return (
    <FilterSelect
      label={t("auditSection.actor")}
      icon="users"
      value={props.value}
      onChange={props.onChange}
      options={[
        { value: ALL, label: t("common.anyone") },
        ...actors.data.map((actor) => ({
          value: actor.id,
          label:
            actor.kind === "token" ? t("auditSection.apiToken", { name: actor.name }) : actor.name,
        })),
      ]}
    />
  );
}

function AuditTable(props: { filters: AuditFilters; filtered: boolean }) {
  const log = createPaginatedQuery(api.audit.list, () => props.filters, { initialNumItems: 30 });
  return (
    <Show when={log.status() !== "LoadingFirstPage"} fallback={<RowsSkeleton rows={6} />}>
      <Show
        when={log.results().length > 0}
        fallback={
          <EmptyState
            icon="history"
            title={
              props.filtered
                ? t("auditSection.nothingMatchesTheseFilters")
                : t("auditSection.nothingRecordedYet")
            }
            description={
              props.filtered
                ? t("auditSection.tryAnotherActionPersonOrTime")
                : t("auditSection.changesToTheSchemaContentMembers")
            }
          />
        }
      >
        <div class={tableClasses.scroller}>
          <table class={tableClasses.table} aria-label={t("auditSection.auditLog")}>
            <thead class={tableClasses.head}>
              <tr>
                <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.md}`}>
                  {t("common.who")}
                </th>
                <th class={tableClasses.headCell}>{t("auditSection.what")}</th>
                <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.md}`}>
                  {t("common.target")}
                </th>
                <th class={tableClasses.headCell}>{t("common.when")}</th>
                <th class={tableClasses.headCell}>
                  <span class="sr-only">{t("common.details")}</span>
                </th>
              </tr>
            </thead>
            <For each={log.results()}>{(entry) => <AuditRow entry={entry} />}</For>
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

/** One log entry; its details open in a row underneath. */
function AuditRow(props: { entry: AuditEntry }) {
  const [open, setOpen] = createSignal(false);
  const details = (): Details => props.entry.details ?? {};
  const what = () => {
    const sentence =
      ACTIONS[props.entry.action]?.describe(details()) ?? props.entry.action.replace(".", " ");
    return sentence.charAt(0).toUpperCase() + sentence.slice(1);
  };
  const detailsId = () => `audit-details-${props.entry._id}`;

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
            <Mono title={props.entry.targetId}>{props.entry.targetId.slice(0, 8)}</Mono>
          </span>
        </td>
        <td class={`${tableClasses.cell} text-[0.8125rem] whitespace-nowrap text-muted`}>
          <RelativeTime time={props.entry._creationTime} />
        </td>
        <td class={`${tableClasses.cell} w-px`}>
          <IconButton
            icon={open() ? "chevronDown" : "chevronRight"}
            label={
              open()
                ? t("auditSection.hideDetailsOf", { what: what() })
                : t("auditSection.showDetailsOf", { what: what() })
            }
            variant="ghost"
            size="sm"
            aria-expanded={open() ? "true" : "false"}
            aria-controls={detailsId()}
            onClick={() => {
              setOpen(!open());
            }}
          />
        </td>
      </tr>
      <Show when={open()}>
        <tr id={detailsId()}>
          <td colspan={5} class="border-b border-line bg-canvas px-4 py-3">
            <dl class="m-0 grid gap-x-6 gap-y-1.5 text-xs sm:grid-cols-[8rem_minmax(0,1fr)]">
              <dt class="text-muted">{t("auditSection.time")}</dt>
              <dd class="m-0">{new Date(props.entry._creationTime).toLocaleString(locale())}</dd>
              <dt class="text-muted">{t("auditSection.actor")}</dt>
              <dd class="m-0">
                {props.entry.actor.name}{" "}
                <span class="font-mono break-all">{props.entry.actor.id}</span>
              </dd>
              <dt class="text-muted">{t("auditSection.targetId")}</dt>
              <dd class="m-0 font-mono break-all">{props.entry.targetId}</dd>
              <Show when={props.entry.environmentId}>
                {(environmentId) => (
                  <>
                    <dt class="text-muted">{t("common.environment")}</dt>
                    <dd class="m-0 font-mono break-all">{environmentId()}</dd>
                  </>
                )}
              </Show>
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
