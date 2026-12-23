import { useQuery } from "@tanstack/solid-query";
import { createConfirm } from "@ui-sdk/solid/alert-dialog";
import { MenuItem, MenuItemIcon } from "@ui-sdk/solid/menu";
import { toast } from "@ui-sdk/solid/toast";
import { convexQuery, useConvexAction, useConvexMutation } from "@zelto/convex-solid";
import { movesOrigin } from "@zelto/core";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Icon,
  MultiSelectField,
  PasswordField,
  RelativeTime,
  SelectField,
  SwitchField,
  TextField,
  tableClasses,
} from "@zelto/ui";
import { createSignal, For, Loading, Show } from "solid-js";
import { locale, t } from "~/i18n";
import { Trans } from "~/i18n/Trans";
import { api, type Id } from "~/lib/convex";
import { fieldErrorsOf, toAppError } from "~/lib/errors";
import type { FormErrors } from "~/lib/form";
import { useWorkspace } from "~/lib/workspace";
import {
  type Confirmation,
  ConfirmDialog,
  FormError,
  Mono,
  RowMenu,
  RowsSkeleton,
  SettingsSection,
  ViewOnlyBadge,
} from "./parts";

const INTERVALS = [
  {
    value: "15",
    get label() {
      return t("dataExportSection.every15Minutes");
    },
  },
  {
    value: "60",
    get label() {
      return t("dataExportSection.everyHour");
    },
  },
  {
    value: "360",
    get label() {
      return t("dataExportSection.every6Hours");
    },
  },
  {
    value: "1440",
    get label() {
      return t("dataExportSection.everyDay");
    },
  },
];

const RUN_STATUS: Record<string, { label: string; tone: "success" | "danger" | "neutral" }> = {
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
  running: {
    get label() {
      return t("common.running");
    },
    tone: "neutral",
  },
};

interface Draft {
  enabled: boolean;
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  pathStyle: boolean;
  accessKeyId: string;
  secretAccessKey: string;
  intervalMinutes: string;
  environmentIds: string[];
  stages: string[];
}

interface Saved {
  enabled: boolean;
  endpoint: string;
  region: string;
  bucket: string;
  prefix: string;
  pathStyle: boolean;
  accessKeyId: string;
  intervalMinutes: number;
  environmentIds: string[];
  stages: string[];
  hasSecret: boolean;
}

const toDraft = (saved: Saved | null, mainEnvironment: string): Draft => ({
  enabled: saved?.enabled ?? true,
  endpoint: saved?.endpoint ?? "",
  region: saved?.region ?? "us-east-1",
  bucket: saved?.bucket ?? "",
  prefix: saved?.prefix ?? "zelto",
  pathStyle: saved?.pathStyle ?? false,
  accessKeyId: saved?.accessKeyId ?? "",
  secretAccessKey: "",
  intervalMinutes: String(saved?.intervalMinutes ?? 60),
  environmentIds: saved?.environmentIds ?? [mainEnvironment],
  stages: saved?.stages ?? ["PUBLISHED"],
});

/**
 * Settings → Data export (OPS-05, docs/DATA-EXPORT.md): JSON Lines snapshots and change files of
 * the project's content in an S3-compatible bucket, for a data warehouse to load.
 */
export function DataExportSection() {
  const workspace = useWorkspace();
  const projectId = () => workspace().project._id;
  const status = useQuery(() => convexQuery(api.warehouseExports.get, { projectId: projectId() }));
  const environments = useQuery(() =>
    convexQuery(api.environments.listByProject, { projectId: projectId() }),
  );
  const runNow = useConvexMutation(api.warehouseExports.runNow);
  const remove = useConvexMutation(api.warehouseExports.remove);
  const confirm = createConfirm<Confirmation>();
  const canWrite = () => workspace().permissions.includes("settings:write");

  const start = async (kind: "snapshot" | "incremental") => {
    try {
      const started = await runNow({ projectId: projectId(), kind });
      toast(
        started > 0
          ? t("dataExportSection.exportStarted")
          : t("dataExportSection.anExportIsAlreadyRunning"),
        {
          description:
            kind === "snapshot"
              ? t("dataExportSection.aFullSnapshotOfEachEnvironment")
              : t("dataExportSection.theChangesSinceTheLastRun"),
        },
      );
    } catch (error) {
      toast(t("dataExportSection.couldntStartTheExport"), {
        description: toAppError(error).message,
      });
    }
  };

  const onDelete = async () => {
    const confirmed = await confirm({
      title: t("dataExportSection.deleteTheDataExport"),
      description: t("dataExportSection.runsStopAndTheSettingsAnd"),
      action: t("dataExportSection.deleteExport"),
    });
    if (!confirmed) return;
    try {
      await remove({ projectId: projectId() });
      toast(t("dataExportSection.dataExportDeleted"));
    } catch (error) {
      toast(t("dataExportSection.couldntDeleteTheExport"), {
        description: toAppError(error).message,
      });
    }
  };

  return (
    <SettingsSection
      id="data-export"
      title={t("dataExportSection.dataExport")}
      description={t("dataExportSection.copiesThisProjectsContentToS3")}
      actions={
        <Show when={canWrite()} fallback={<ViewOnlyBadge permission="settings:write" />}>
          <Show when={status.data?.settings}>
            <Button
              data-agent-confirm={t("dataExportSection.sendsContentToTheStorage")}
              onClick={() => void start("incremental")}
            >
              <Icon name="upload" class="size-4" />
              {t("dataExportSection.exportChangesNow")}
            </Button>
            <RowMenu label={t("dataExportSection.moreExportActions")}>
              <MenuItem
                data-agent-confirm={t("dataExportSection.sendsContentToTheStorage")}
                onSelect={() => void start("snapshot")}
              >
                <MenuItemIcon>
                  <Icon name="database" class="size-4" />
                </MenuItemIcon>
                {t("dataExportSection.exportAFullSnapshot")}
              </MenuItem>
              <MenuItem
                destructive
                data-agent-confirm={t("dataExportSection.deletesTheExportsSettingsAndRun")}
                onSelect={() => void onDelete()}
              >
                <MenuItemIcon>
                  <Icon name="trash" class="size-4" />
                </MenuItemIcon>
                {t("dataExportSection.deleteExport")}
              </MenuItem>
            </RowMenu>
          </Show>
        </Show>
      }
    >
      <Loading fallback={<RowsSkeleton rows={8} />}>
        <Show when={status.data && environments.data}>
          <ExportForm
            saved={status.data?.settings ?? null}
            canSealSecrets={status.data?.canSealSecrets ?? false}
            canWrite={canWrite()}
            environments={(environments.data ?? []).map((environment) => ({
              id: environment._id,
              name: environment.displayName,
              stages: environment.stages.map((stage) => ({
                apiId: stage.apiId,
                displayName: stage.displayName,
              })),
            }))}
          />
          <Show when={status.data?.settings}>
            <ExportStatus
              states={status.data?.states ?? []}
              runs={status.data?.runs ?? []}
              prefix={status.data?.settings?.prefix ?? ""}
              bucket={status.data?.settings?.bucket ?? ""}
              scheduled={status.data?.settings?.enabled ?? false}
            />
          </Show>
        </Show>
      </Loading>
      <ConfirmDialog controller={confirm.controller} />
    </SettingsSection>
  );
}

function ExportForm(props: {
  saved: Saved | null;
  canSealSecrets: boolean;
  canWrite: boolean;
  environments: { id: string; name: string; stages: { apiId: string; displayName: string }[] }[];
}) {
  const workspace = useWorkspace();
  const save = useConvexMutation(api.warehouseExports.save);
  const testConnection = useConvexAction(api.warehouseExports.testConnection);
  const initial = () => toDraft(props.saved, workspace().environment._id);
  const [draft, setDraft] = createSignal(initial());
  const [saving, setSaving] = createSignal(false);
  const [testing, setTesting] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [fieldErrors, setFieldErrors] = createSignal<FormErrors>({});
  const patch = (next: Partial<Draft>) => setDraft({ ...draft(), ...next });
  const dirty = () => JSON.stringify(draft()) !== JSON.stringify(initial());
  /** The endpoint moved to another origin: the stored key doesn't go there. */
  const secretAgain = () =>
    (props.saved?.hasSecret ?? false) && movesOrigin([props.saved?.endpoint], [draft().endpoint]);
  const stageOptions = () => {
    const seen: Record<string, string> = {};
    for (const environment of props.environments) {
      if (!draft().environmentIds.includes(environment.id)) continue;
      for (const stage of environment.stages) seen[stage.apiId] ??= stage.displayName;
    }
    return Object.entries(seen).map(([value, label]) => ({ value, label }));
  };

  const submit = async () => {
    const value = draft();
    setSaving(true);
    setError(null);
    setFieldErrors({});
    try {
      await save({
        projectId: workspace().project._id,
        enabled: value.enabled,
        endpoint: value.endpoint,
        region: value.region,
        bucket: value.bucket,
        prefix: value.prefix,
        pathStyle: value.pathStyle,
        accessKeyId: value.accessKeyId,
        ...(value.secretAccessKey.trim() ? { secretAccessKey: value.secretAccessKey } : {}),
        intervalMinutes: Number(value.intervalMinutes),
        environmentIds: value.environmentIds as Id<"environments">[],
        stages: value.stages,
      });
      patch({ secretAccessKey: "" });
      toast(t("dataExportSection.savedTheDataExport"), {
        description: props.saved ? undefined : t("dataExportSection.theFirstRunAFullSnapshot"),
      });
    } catch (cause) {
      const appError = toAppError(cause);
      const byField = fieldErrorsOf(appError);
      setFieldErrors(byField);
      if (Object.keys(byField).length === 0) setError(appError.message);
    } finally {
      setSaving(false);
    }
  };

  const test = async () => {
    setTesting(true);
    try {
      const result = await testConnection({ projectId: workspace().project._id });
      toast(
        result.ok
          ? t("dataExportSection.connected")
          : t("dataExportSection.couldntWriteToTheBucket"),
        {
          description: result.message,
        },
      );
    } catch (cause) {
      toast(t("dataExportSection.couldntTestTheConnection"), {
        description: toAppError(cause).message,
      });
    } finally {
      setTesting(false);
    }
  };

  return (
    <form
      class="flex flex-col gap-5"
      aria-label={t("dataExportSection.dataExportSettings")}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <Card
        title={t("dataExportSection.bucket")}
        description={t("dataExportSection.anyS3CompatibleStorageZeltoSigns")}
      >
        <div class="flex flex-col gap-5">
          <Show when={!props.canSealSecrets}>
            <p class="rounded-lg border border-amber-300/60 bg-amber-50 px-3 py-2 text-[0.8125rem] text-amber-900 dark:border-amber-400/20 dark:bg-amber-400/10 dark:text-amber-200">
              <Trans
                message="dataExportSection.setTheZeltoEncryptionKeyDeployment"
                tags={{ mono: (children) => <Mono>{children}</Mono> }}
              />
            </p>
          </Show>
          <div class="grid gap-x-6 gap-y-4 md:grid-cols-2">
            <TextField
              label={t("common.endpoint")}
              type="url"
              placeholder="https://s3.eu-west-1.amazonaws.com"
              description={t("dataExportSection.r2HttpsR2CloudflarestorageComMinio")}
              disabled={!props.canWrite}
              error={fieldErrors().endpoint}
              value={draft().endpoint}
              onValueChange={(endpoint) => patch({ endpoint })}
            />
            <TextField
              label={t("dataExportSection.region")}
              placeholder="us-east-1"
              description={t("dataExportSection.r2UsesAuto")}
              disabled={!props.canWrite}
              error={fieldErrors().region}
              value={draft().region}
              onValueChange={(region) => patch({ region })}
            />
            <TextField
              label={t("dataExportSection.bucket")}
              disabled={!props.canWrite}
              error={fieldErrors().bucket}
              value={draft().bucket}
              onValueChange={(bucket) => patch({ bucket })}
            />
            <TextField
              label={t("dataExportSection.keyPrefix")}
              description={t("dataExportSection.filesGoUnder")}
              disabled={!props.canWrite}
              error={fieldErrors().prefix}
              value={draft().prefix}
              onValueChange={(prefix) => patch({ prefix })}
            />
            <TextField
              label={t("dataExportSection.accessKeyId")}
              autocomplete="off"
              disabled={!props.canWrite}
              error={fieldErrors().accessKeyId}
              value={draft().accessKeyId}
              onValueChange={(accessKeyId) => patch({ accessKeyId })}
            />
            <PasswordField
              label={t("dataExportSection.secretAccessKey")}
              description={
                secretAgain()
                  ? t("common.enterItAgainForTheNew")
                  : props.saved?.hasSecret
                    ? t("dataExportSection.storedSealedTypeANewOne")
                    : t("dataExportSection.storedSealedNeverShownAgain")
              }
              required={secretAgain()}
              autocomplete="new-password"
              disabled={!props.canWrite}
              error={fieldErrors().secretAccessKey}
              value={draft().secretAccessKey}
              onValueChange={(secretAccessKey) => patch({ secretAccessKey })}
            />
          </div>
          <SwitchField
            label={t("dataExportSection.pathStyleUrls")}
            description={t("dataExportSection.endpointBucketKeyAsMinioAnd")}
            disabled={!props.canWrite}
            checked={draft().pathStyle}
            onCheckedChange={(pathStyle) => patch({ pathStyle })}
          />
        </div>
      </Card>

      <Card
        title={t("dataExportSection.whatAndWhen")}
        description={t("dataExportSection.eachRunWritesOnlyWhatChanged")}
      >
        <div class="flex flex-col gap-5">
          <SwitchField
            label={t("dataExportSection.exportOnASchedule")}
            description={t("dataExportSection.offRunsOnlyWhenYouStart")}
            disabled={!props.canWrite}
            checked={draft().enabled}
            onCheckedChange={(enabled) => patch({ enabled })}
          />
          <div class="grid gap-x-6 gap-y-4 md:grid-cols-3">
            <SelectField
              label={t("dataExportSection.interval")}
              options={INTERVALS}
              disabled={!props.canWrite || !draft().enabled}
              error={fieldErrors().intervalMinutes}
              value={draft().intervalMinutes}
              onValueChange={(value) => patch({ intervalMinutes: value ?? "60" })}
            />
            <MultiSelectField
              label={t("common.environments")}
              options={props.environments.map((environment) => ({
                value: environment.id,
                label: environment.name,
              }))}
              disabled={!props.canWrite}
              error={fieldErrors().environmentIds}
              value={draft().environmentIds}
              onValueChange={(environmentIds) => patch({ environmentIds })}
            />
            <MultiSelectField
              label={t("common.stages")}
              options={stageOptions()}
              disabled={!props.canWrite}
              error={fieldErrors().stages}
              value={draft().stages}
              onValueChange={(stages) => patch({ stages })}
            />
          </div>
        </div>
      </Card>

      <FormError message={error()} />
      <Show when={props.canWrite}>
        <div class="flex items-center justify-end gap-3">
          <Show when={dirty()}>
            <span class="text-xs text-muted">{t("common.unsavedChanges")}</span>
            <Button variant="ghost" onClick={() => setDraft(initial())}>
              {t("common.discard")}
            </Button>
          </Show>
          <Show when={props.saved}>
            <Button onClick={() => void test()} disabled={testing() || dirty()}>
              <Icon name="send" class="size-4" />
              {t("dataExportSection.testConnection")}
            </Button>
          </Show>
          <Button type="submit" variant="solid" disabled={saving() || !dirty()}>
            {t("dataExportSection.saveDataExport")}
          </Button>
        </div>
      </Show>
    </form>
  );
}

function ExportStatus(props: {
  bucket: string;
  scheduled: boolean;
  prefix: string;
  states: {
    environmentId: string;
    environment: string;
    apiId: string | null;
    cursor: string | null;
    lastSnapshotAt: number | null;
    lastSuccessAt: number | null;
    running: boolean;
  }[];
  runs: {
    _id: string;
    environment: string;
    kind: "snapshot" | "incremental";
    status: string;
    location: string;
    files: number;
    rows: number;
    startedAt: number;
    finishedAt: number | null;
    error: string | null;
  }[];
}) {
  const workspace = useWorkspace();
  const folder = (apiId: string | null) =>
    [props.prefix, workspace().project.slug, apiId ?? "…"].filter(Boolean).join("/");

  return (
    <>
      <Card title={t("common.environments")} flush>
        <ul
          class="m-0 list-none divide-y divide-line p-0"
          aria-label={t("dataExportSection.exportedEnvironments")}
        >
          <For each={props.states}>
            {(state) => (
              <li class="flex flex-wrap items-center gap-x-4 gap-y-1 px-5 py-3">
                <span class="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span class="text-sm font-medium">{state.environment}</span>
                  <Mono class="truncate text-xs text-muted">
                    {`s3://${props.bucket}/${folder(state.apiId)}/`}
                  </Mono>
                </span>
                <span class="text-xs text-muted">
                  <Show when={state.lastSnapshotAt} fallback={t("dataExportSection.noSnapshotYet")}>
                    {(at) => (
                      <>
                        <Trans
                          message="dataExportSection.snapshot"
                          values={{ relativeTime: <RelativeTime time={at()} /> }}
                        />
                      </>
                    )}
                  </Show>
                </span>
                <span class="text-xs text-muted">
                  <Show when={state.lastSuccessAt} fallback={t("dataExportSection.neverExported")}>
                    {(at) => (
                      <>
                        <Trans
                          message="dataExportSection.lastExport"
                          values={{ relativeTime: <RelativeTime time={at()} /> }}
                        />
                      </>
                    )}
                  </Show>
                </span>
                <Show when={state.running}>
                  <Badge>
                    <Icon name="clock" class="size-3" />
                    {t("common.running")}
                  </Badge>
                </Show>
              </li>
            )}
          </For>
        </ul>
      </Card>
      <Card title={t("dataExportSection.recentRuns")} flush>
        <Show
          when={props.runs.length > 0}
          fallback={
            <EmptyState
              icon="database"
              title={t("dataExportSection.noRunsYet")}
              description={
                props.scheduled
                  ? t("dataExportSection.theFirstRunAFullSnapshot2")
                  : t("dataExportSection.scheduledExportsAreOffStartThe")
              }
            />
          }
        >
          <div class={tableClasses.scroller}>
            <table class={tableClasses.table} aria-label={t("dataExportSection.recentExportRuns")}>
              <thead class={tableClasses.head}>
                <tr>
                  <th class={tableClasses.headCell}>{t("common.started")}</th>
                  <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.md}`}>
                    {t("common.environment")}
                  </th>
                  <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.sm}`}>
                    {t("common.kind")}
                  </th>
                  <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.md}`}>
                    {t("dataExportSection.rows")}
                  </th>
                  <th class={tableClasses.headCell}>{t("common.status")}</th>
                </tr>
              </thead>
              <tbody>
                <For each={props.runs}>
                  {(run) => (
                    <tr class={tableClasses.row}>
                      <td class={`${tableClasses.cell} whitespace-nowrap text-muted`}>
                        <RelativeTime time={run.startedAt} />
                      </td>
                      <td
                        class={`${tableClasses.cell} whitespace-nowrap ${tableClasses.hideBelow.md}`}
                      >
                        {run.environment}
                      </td>
                      <td
                        class={`${tableClasses.cell} whitespace-nowrap ${tableClasses.hideBelow.sm}`}
                      >
                        {run.kind === "snapshot"
                          ? t("dataExportSection.snapshot2")
                          : t("dataExportSection.changes")}
                      </td>
                      <td
                        class={`${tableClasses.cell} whitespace-nowrap text-muted tabular-nums ${tableClasses.hideBelow.md}`}
                      >
                        {t("dataExportSection.in", {
                          rows: run.rows.toLocaleString(locale()),
                          files: run.files,
                        })}
                      </td>
                      <td class={`${tableClasses.cell} max-w-0 w-full`}>
                        <span class="flex min-w-0 items-center gap-2">
                          <Badge tone={RUN_STATUS[run.status]?.tone ?? "neutral"}>
                            {RUN_STATUS[run.status]?.label ?? run.status}
                          </Badge>
                          <Show when={run.error}>
                            {(message) => (
                              <span
                                class="truncate text-xs text-red-600 dark:text-red-400"
                                title={message()}
                              >
                                {message()}
                              </span>
                            )}
                          </Show>
                        </span>
                      </td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        </Show>
      </Card>
    </>
  );
}
