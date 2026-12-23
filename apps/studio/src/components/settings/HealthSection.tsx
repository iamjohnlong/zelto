import { useQuery } from "@tanstack/solid-query";
import { convexQuery } from "@zelto/convex-solid";
import { Badge, Card, Icon, type IconName, RelativeTime } from "@zelto/ui";
import { For, Loading, Show } from "solid-js";
import { t } from "~/i18n";
import { Trans } from "~/i18n/Trans";
import { api } from "~/lib/convex";
import { useWorkspace } from "~/lib/workspace";
import { CopyButton, DetailRow, Mono, RowsSkeleton, SettingsSection } from "./parts";

const SITE_URL = import.meta.env.VITE_CONVEX_SITE_URL as string | undefined;

type Status = "ok" | "warn" | "error" | "off";

/** Each status's badge and icon. */
const STATUS: Record<
  Status,
  {
    label: string;
    tone: "success" | "warning" | "danger" | "neutral";
    icon: IconName;
    color: string;
  }
> = {
  ok: {
    get label() {
      return t("healthSection.healthy");
    },
    tone: "success",
    icon: "circleCheck",
    color: "text-emerald-600 dark:text-emerald-400",
  },
  warn: {
    get label() {
      return t("healthSection.degraded");
    },
    tone: "warning",
    icon: "clock",
    color: "text-amber-600 dark:text-amber-400",
  },
  error: {
    get label() {
      return t("healthSection.failing");
    },
    tone: "danger",
    icon: "x",
    color: "text-red-600 dark:text-red-400",
  },
  off: {
    get label() {
      return t("common.off");
    },
    tone: "neutral",
    icon: "toggleLeft",
    color: "text-muted",
  },
};

/** Each check's icon, by check id. */
const CHECK_ICONS: Record<string, IconName> = {
  crons: "clock",
  webhooks: "zap",
  purges: "globe",
  search: "search",
  semantic: "sparkles",
  schedules: "calendar",
  agents: "sparkles",
  exports: "database",
  privateFiles: "lock",
  telemetry: "terminal",
};

/**
 * Settings → Health (OPS-04, docs/OBSERVABILITY.md): how the project's background jobs are
 * doing — webhook deliveries, CDN purges, search and semantic indexing, scheduled publishing,
 * AI agent runs, warehouse exports, OpenTelemetry — and the uptime endpoint.
 */
export function HealthSection() {
  const workspace = useWorkspace();
  const report = useQuery(() =>
    convexQuery(api.health.details, { projectId: workspace().project._id }),
  );

  return (
    <SettingsSection
      id="health"
      title={t("healthSection.health")}
      description={t("healthSection.backgroundJobsOfThisProjectJudged")}
      actions={
        <Show when={report.data}>
          {(data) => (
            <Badge tone={STATUS[data().status].tone}>
              <Icon name={STATUS[data().status].icon} class="size-3" />
              {data().status === "off"
                ? t("healthSection.nothingToCheck")
                : STATUS[data().status].label}
            </Badge>
          )}
        </Show>
      }
    >
      <Card title={t("healthSection.backgroundJobs")} flush>
        <Loading fallback={<RowsSkeleton rows={8} />}>
          <Show when={report.data}>
            {(data) => (
              <ul
                class="m-0 list-none divide-y divide-line p-0"
                aria-label={t("healthSection.healthChecks")}
              >
                <For each={data().checks}>
                  {(check) => {
                    const status = () => STATUS[check.status as Status] ?? STATUS.off;
                    return (
                      <li class="flex gap-3 px-5 py-3.5">
                        <span
                          aria-hidden="true"
                          class="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-line bg-canvas text-muted"
                        >
                          <Icon name={CHECK_ICONS[check.id] ?? "zap"} class="size-4" />
                        </span>
                        <div class="flex min-w-0 flex-1 flex-col gap-1">
                          <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
                            <span class="text-sm font-medium">{check.label}</span>
                            <Badge tone={status().tone}>
                              <Icon name={status().icon} class="size-3" />
                              {status().label}
                            </Badge>
                          </div>
                          <p class="text-[0.8125rem] text-muted">{check.summary}</p>
                          <Show when={check.issues.length > 0}>
                            <ul class="m-0 mt-1 flex list-none flex-col gap-1 p-0">
                              <For each={check.issues}>
                                {(issue) => (
                                  <li class="flex flex-wrap items-baseline gap-x-2 text-xs">
                                    <Show when={issue.environment}>
                                      {(environment) => (
                                        <span class="inline-flex items-center gap-1 rounded bg-zinc-100 px-1.5 py-px font-medium text-zinc-600 dark:bg-white/6 dark:text-zinc-400">
                                          <Icon name="gitBranch" class="size-3" />
                                          {environment()}
                                        </span>
                                      )}
                                    </Show>
                                    <span class={`min-w-0 break-words ${status().color}`}>
                                      {issue.message}
                                    </span>
                                    <Show when={issue.at}>
                                      {(at) => <RelativeTime time={at()} class="text-muted" />}
                                    </Show>
                                  </li>
                                )}
                              </For>
                            </ul>
                          </Show>
                        </div>
                      </li>
                    );
                  }}
                </For>
              </ul>
            )}
          </Show>
        </Loading>
      </Card>

      <Card
        title={t("healthSection.monitoringEndpoints")}
        description={t("healthSection.pointAnUptimeMonitorAtThe")}
        flush
      >
        <dl class="m-0 divide-y divide-line">
          <DetailRow label={t("healthSection.healthEndpoint")}>
            <Show when={SITE_URL} fallback={<Mono>/health</Mono>}>
              {(site) => (
                <>
                  <Mono class="truncate">{`${site()}/health`}</Mono>
                  <CopyButton
                    value={`${site()}/health`}
                    label={t("healthSection.copyTheHealthEndpointUrl")}
                    copied={t("common.urlCopied")}
                  />
                </>
              )}
            </Show>
          </DetailRow>
          <DetailRow label={t("healthSection.logs")}>
            <span class="text-[0.8125rem] text-muted">
              <Trans
                message="healthSection.oneJsonLinePerApiRequest"
                tags={{ mono: (children) => <Mono>{children}</Mono> }}
              />
            </span>
          </DetailRow>
          <DetailRow label={t("healthSection.tracesAndMetrics")}>
            <span class="text-[0.8125rem] text-muted">
              <Trans
                message="healthSection.setZeltoOtelEndpointOnThe"
                tags={{ mono: (children) => <Mono>{children}</Mono> }}
              />
            </span>
          </DetailRow>
          <Show when={report.data}>
            {(data) => (
              <DetailRow label={t("healthSection.checked")}>
                <RelativeTime time={data().checkedAt} class="text-[0.8125rem] text-muted" />
              </DetailRow>
            )}
          </Show>
        </dl>
      </Card>
    </SettingsSection>
  );
}
