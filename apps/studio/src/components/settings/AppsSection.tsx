import { useQuery } from "@tanstack/solid-query";
import { createConfirm } from "@ui-sdk/solid/alert-dialog";
import { MenuItem, MenuItemIcon } from "@ui-sdk/solid/menu";
import { toast } from "@ui-sdk/solid/toast";
import {
  APP_LOCATION_INFO,
  APP_SCOPE_INFO,
  type AppConfigField,
  type AppManifest,
} from "@zelto/app-sdk/manifest";
import { convexQuery, useConvexAction, useConvexMutation } from "@zelto/convex-solid";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  FormDrawer,
  Icon,
  MultiSelectField,
  NumberField,
  RelativeTime,
  SelectField,
  SwitchField,
  TextAreaField,
  TextField,
  tableClasses,
} from "@zelto/ui";
import type { FunctionReturnType } from "convex/server";
import { createSignal, For, Loading, Match, Show, Switch } from "solid-js";
import { AppIcon } from "~/components/apps/AppIcon";
import { t } from "~/i18n";
import { api, type Id } from "~/lib/convex";
import { toAppError } from "~/lib/errors";
import { appScopeDescription, appScopeLabel } from "~/lib/permissionText";
import { useWorkspace } from "~/lib/workspace";
import {
  type Confirmation,
  ConfirmDialog,
  CopyButton,
  DetailRow,
  FormError,
  FormGroup,
  Mono,
  REVEAL_ON_HOVER,
  RowMenu,
  RowsSkeleton,
  SettingsSection,
  ViewOnlyBadge,
} from "./parts";

type Installation = FunctionReturnType<typeof api.apps.list>[number];

/** The settings form an app's manifest asks for, by type. */
function ConfigFields(props: {
  fields: readonly AppConfigField[];
  values: Record<string, unknown>;
  onChange: (key: string, value: unknown) => void;
}) {
  return (
    <For each={props.fields}>
      {(field) => {
        const value = () => props.values[field.key] ?? field.default;
        const common = () => ({
          label: field.label,
          required: field.required ?? false,
          ...(field.description ? { description: field.description } : {}),
        });
        return (
          <Switch>
            <Match when={field.type === "boolean"}>
              <SwitchField
                {...common()}
                checked={value() === true}
                onCheckedChange={(checked) => props.onChange(field.key, checked)}
              />
            </Match>
            <Match when={field.type === "number"}>
              <NumberField
                {...common()}
                value={typeof value() === "number" ? Number(value()) : null}
                onValueChange={(next) => props.onChange(field.key, next)}
              />
            </Match>
            <Match when={field.type === "select"}>
              <SelectField
                {...common()}
                options={field.options ?? []}
                value={typeof value() === "string" ? String(value()) : null}
                onValueChange={(next) => props.onChange(field.key, next)}
              />
            </Match>
            <Match when={field.type === "text"}>
              <TextAreaField
                {...common()}
                value={typeof value() === "string" ? String(value()) : ""}
                onValueChange={(next) => props.onChange(field.key, next)}
                rows={3}
              />
            </Match>
            <Match when={field.type === "string"}>
              <TextField
                {...common()}
                value={typeof value() === "string" ? String(value()) : ""}
                onValueChange={(next) => props.onChange(field.key, next)}
              />
            </Match>
          </Switch>
        );
      }}
    </For>
  );
}

/** Environments to make an app available in. */
function useEnvironmentOptions() {
  const workspace = useWorkspace();
  const environments = useQuery(() =>
    convexQuery(api.environments.listByProject, { projectId: workspace().project._id }),
  );
  return () =>
    (environments.isSuccess ? environments.data : [workspace().environment]).map((environment) => ({
      value: environment._id,
      label: environment.displayName,
    }));
}

/** The secret shown once after install or a new token. */
function TokenOnce(props: { token: string }) {
  return (
    <div class="flex flex-col gap-2 rounded-lg border border-line bg-canvas/60 p-3">
      <p class="m-0 text-[0.8125rem]">{t("appsSection.theAppsApiTokenForIts")}</p>
      <div class="flex min-w-0 items-center gap-1">
        <Mono class="min-w-0 truncate">{props.token}</Mono>
        <CopyButton
          value={props.token}
          label={t("appsSection.copyToken")}
          copied={t("common.tokenCopied")}
        />
      </div>
    </div>
  );
}

/**
 * Settings → Apps (EXT-01, docs/APPS.md): install apps from a manifest URL after reviewing what
 * they ask for, configure them, issue a new token, and uninstall them.
 */
export function AppsSection() {
  const workspace = useWorkspace();
  const installations = useQuery(() =>
    convexQuery(api.apps.list, { projectId: workspace().project._id }),
  );
  const uninstall = useConvexMutation(api.apps.uninstall);
  const reissue = useConvexMutation(api.apps.reissueToken);
  const confirm = createConfirm<Confirmation>();
  const [secret, setSecret] = createSignal<{ name: string; token: string } | null>(null);
  const canWrite = () => workspace().permissions.includes("settings:write");

  const onUninstall = async (installation: Installation) => {
    const confirmed = await confirm({
      title: t("appsSection.uninstall", { name: installation.manifest.name }),
      description: t("appsSection.itsFieldsGoBackToTheir"),
      action: t("appsSection.uninstall2"),
    });
    if (!confirmed) return;
    try {
      await uninstall({ installationId: installation._id });
      toast(t("appsSection.uninstalled", { name: installation.manifest.name }));
    } catch (error) {
      toast(t("appsSection.couldntUninstallTheApp"), { description: toAppError(error).message });
    }
  };

  const onReissue = async (installation: Installation) => {
    const confirmed = await confirm({
      title: t("appsSection.newTokenFor", { name: installation.manifest.name }),
      description: t("appsSection.itsCurrentTokenStopsWorkingAnd"),
      action: t("appsSection.issueNewToken"),
    });
    if (!confirmed) return;
    try {
      const token = await reissue({ installationId: installation._id });
      setSecret({ name: installation.manifest.name, token });
    } catch (error) {
      toast(t("appsSection.couldntIssueAToken"), { description: toAppError(error).message });
    }
  };

  return (
    <SettingsSection
      id="apps"
      title={t("common.apps")}
      description={t("appsSection.extendTheStudioWithAppsCustom")}
      actions={
        <Show when={canWrite()} fallback={<ViewOnlyBadge permission="settings:write" />}>
          <InstallDrawer />
        </Show>
      }
    >
      <Show when={secret()}>
        {(shown) => (
          <Card
            title={t("appsSection.newTokenFor2", { name: shown().name })}
            actions={
              <Button variant="ghost" size="sm" onClick={() => setSecret(null)}>
                {t("common.done")}
              </Button>
            }
          >
            <TokenOnce token={shown().token} />
          </Card>
        )}
      </Show>
      <Card flush>
        <Loading fallback={<RowsSkeleton />}>
          <Show
            when={installations.data.length > 0}
            fallback={
              <EmptyState
                icon="appWindow"
                title={t("appsSection.noAppsInstalled")}
                description={t("appsSection.installOneFromItsManifestUrl")}
              />
            }
          >
            <div class={tableClasses.scroller}>
              <table class={tableClasses.table} aria-label={t("appsSection.installedApps")}>
                <thead class={tableClasses.head}>
                  <tr>
                    <th class={tableClasses.headCell}>{t("appsSection.app")}</th>
                    <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.md}`}>
                      {t("appsSection.showsUpIn")}
                    </th>
                    <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.lg}`}>
                      {t("common.token")}
                    </th>
                    <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.sm}`}>
                      {t("common.updated")}
                    </th>
                    <th class={tableClasses.headCell}>
                      <span class="sr-only">{t("common.actions")}</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <For each={installations.data}>
                    {(installation) => (
                      <tr class={tableClasses.row}>
                        <td class={`${tableClasses.cell} max-w-80 min-w-44`}>
                          <div class="flex items-center gap-2.5">
                            <AppIcon manifest={installation.manifest} />
                            <div class="flex min-w-0 flex-col">
                              <span class="flex flex-wrap items-baseline gap-x-2">
                                <span
                                  class="font-medium wrap-anywhere"
                                  title={installation.manifest.name}
                                >
                                  {installation.manifest.name}
                                </span>
                                <Show when={installation.manifest.version}>
                                  <span class="shrink-0 text-xs text-muted">
                                    v{installation.manifest.version}
                                  </span>
                                </Show>
                              </span>
                              <span
                                class="truncate font-mono text-xs text-muted"
                                title={installation.manifestUrl}
                              >
                                {new URL(installation.manifest.baseUrl).host}
                              </span>
                            </div>
                          </div>
                        </td>
                        <td class={`${tableClasses.cell} ${tableClasses.hideBelow.md}`}>
                          <div class="flex max-w-72 flex-wrap gap-1">
                            <For each={installation.manifest.locations}>
                              {(location) => (
                                <Badge>{APP_LOCATION_INFO[location.type].label}</Badge>
                              )}
                            </For>
                          </div>
                          <Show when={installation.fieldCount > 0}>
                            <p class="mt-1 text-xs text-muted">
                              {t("appsSection.edits", { fieldCount: installation.fieldCount })}
                            </p>
                          </Show>
                        </td>
                        <td
                          class={`${tableClasses.cell} whitespace-nowrap ${tableClasses.hideBelow.lg}`}
                        >
                          <Show
                            when={installation.tokenPrefix}
                            fallback={<Badge tone="warning">{t("appsSection.revoked")}</Badge>}
                          >
                            {(prefix) => <Mono>{prefix()}…</Mono>}
                          </Show>
                        </td>
                        <td
                          class={`${tableClasses.cell} whitespace-nowrap text-xs text-muted ${tableClasses.hideBelow.sm}`}
                        >
                          <RelativeTime time={installation.updatedAt} />
                        </td>
                        <td class={`${tableClasses.cell} w-px`}>
                          <div class="flex items-center justify-end gap-1">
                            <Show when={canWrite()}>
                              <div class={REVEAL_ON_HOVER}>
                                <ConfigureDrawer installation={installation} />
                              </div>
                              <RowMenu
                                label={t("appsSection.actionsForApp", {
                                  name: installation.manifest.name,
                                })}
                              >
                                <MenuItem
                                  data-agent-confirm={t("appsSection.theCurrentTokenStopsWorking")}
                                  onSelect={() => void onReissue(installation)}
                                >
                                  <MenuItemIcon>
                                    <Icon name="key" class="size-4" />
                                  </MenuItemIcon>
                                  {t("appsSection.issueNewToken")}
                                </MenuItem>
                                <MenuItem
                                  destructive
                                  aria-label={t("appsSection.uninstall3", {
                                    name: installation.manifest.name,
                                  })}
                                  data-agent-confirm={t(
                                    "appsSection.uninstallsTheAppItsFieldAssignments",
                                  )}
                                  onSelect={() => void onUninstall(installation)}
                                >
                                  <MenuItemIcon>
                                    <Icon name="trash" class="size-4" />
                                  </MenuItemIcon>
                                  {t("appsSection.uninstall2")}
                                </MenuItem>
                              </RowMenu>
                            </Show>
                          </div>
                        </td>
                      </tr>
                    )}
                  </For>
                </tbody>
              </table>
            </div>
          </Show>
        </Loading>
      </Card>
      <ConfirmDialog controller={confirm.controller} />
    </SettingsSection>
  );
}

/**
 * Installs an app: its manifest URL, then a review of what it is, where it shows up and the
 * permissions it asks for (the consent), its settings and environments, then its token once.
 */
function InstallDrawer() {
  const workspace = useWorkspace();
  const preview = useConvexAction(api.apps.previewManifest);
  const install = useConvexAction(api.apps.install);
  const environmentOptions = useEnvironmentOptions();
  const [open, setOpen] = createSignal(false);
  const [url, setUrl] = createSignal("");
  // The steps: a URL, then its manifest to review, then the installed app's token.
  const [reviewed, setReviewed] = createSignal<{
    manifestUrl: string;
    manifest: AppManifest;
  } | null>(null);
  const [installed, setInstalled] = createSignal<{ name: string; token: string } | null>(null);
  const [config, setConfig] = createSignal<Record<string, unknown>>({});
  const [environmentIds, setEnvironmentIds] = createSignal<Id<"environments">[]>([]);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [issues, setIssues] = createSignal<string[]>([]);
  const holds = (permission: string) => workspace().permissions.some((held) => held === permission);

  const fail = (cause: unknown) => {
    const appError = toAppError(cause);
    const details = appError.details;
    const listed =
      typeof details === "object" && details !== null && "errors" in details
        ? details.errors
        : undefined;
    setIssues(Array.isArray(listed) ? listed.map(String) : []);
    setError(appError.message);
  };

  const submit = async () => {
    const review = reviewed();
    setError(null);
    setIssues([]);
    if (installed()) {
      setOpen(false);
      return;
    }
    setBusy(true);
    try {
      if (!review) {
        const fetched = await preview({ projectId: workspace().project._id, url: url() });
        setConfig({});
        setEnvironmentIds([workspace().environment._id]);
        setReviewed(fetched);
      } else {
        const { token } = await install({
          projectId: workspace().project._id,
          manifestUrl: review.manifestUrl,
          scopes: review.manifest.permissions,
          environmentIds: environmentIds(),
          config: config(),
        });
        toast(t("appsSection.installed", { name: review.manifest.name }));
        setInstalled({ name: review.manifest.name, token });
      }
    } catch (cause) {
      fail(cause);
    } finally {
      setBusy(false);
    }
  };

  return (
    <FormDrawer
      trigger={t("appsSection.installApp")}
      title={t("appsSection.installAnApp")}
      description={t("appsSection.appsAreWebPagesTheStudio")}
      open={open()}
      onOpenChange={(next) => {
        if (next) {
          setReviewed(null);
          setInstalled(null);
          setUrl("");
          setError(null);
          setIssues([]);
        }
        setOpen(next);
      }}
      onSubmit={() => void submit()}
      submitLabel={
        installed()
          ? t("common.done")
          : reviewed()
            ? t("appsSection.install")
            : t("appsSection.reviewApp")
      }
      submitting={busy()}
    >
      <Switch>
        <Match when={!reviewed()}>
          <TextField
            label={t("appsSection.manifestUrl")}
            type="url"
            placeholder="https://apps.example.com/my-app/manifest.json"
            description={t("appsSection.theAppsManifestJsonItsFetched")}
            value={url()}
            onValueChange={setUrl}
            required
          />
        </Match>
        <Match when={!installed() && reviewed()}>
          {(review) => {
            const manifest = () => review().manifest;
            return (
              <>
                <FormGroup title={t("appsSection.app")}>
                  <div class="flex items-start gap-3">
                    <AppIcon manifest={manifest()} />
                    <div class="flex min-w-0 flex-col gap-0.5">
                      <span class="font-medium">{manifest().name}</span>
                      <Show when={manifest().description}>
                        <span class="text-[0.8125rem] text-muted">{manifest().description}</span>
                      </Show>
                      <span class="font-mono text-xs text-muted">{manifest().baseUrl}</span>
                    </div>
                  </div>
                  <dl class="m-0 flex flex-col divide-y divide-line rounded-lg border border-line">
                    <For each={manifest().locations}>
                      {(location) => (
                        <DetailRow label={APP_LOCATION_INFO[location.type].label}>
                          <span class="text-[0.8125rem]">
                            {location.title ?? APP_LOCATION_INFO[location.type].description}
                            <Show when={location.fieldTypes}>
                              {(types) => (
                                <span class="text-muted">
                                  {t("appsSection.fields", { types: types().join(", ") })}
                                </span>
                              )}
                            </Show>
                          </span>
                        </DetailRow>
                      )}
                    </For>
                  </dl>
                </FormGroup>
                <FormGroup
                  title={t("common.permissions")}
                  description={t("appsSection.whatTheAppMayDoIt")}
                >
                  <Show
                    when={manifest().permissions.length > 0}
                    fallback={
                      <p class="m-0 text-[0.8125rem] text-muted">
                        {t("appsSection.noneItOnlyShows")}
                      </p>
                    }
                  >
                    <ul
                      class="m-0 flex list-none flex-col gap-2 p-0"
                      aria-label={t("appsSection.permissionsAskedFor")}
                    >
                      <For each={manifest().permissions}>
                        {(scope) => (
                          <li class="flex items-start gap-2.5">
                            <Icon
                              name={holds(APP_SCOPE_INFO[scope].permission) ? "check" : "x"}
                              class={`mt-0.5 size-4 shrink-0 ${holds(APP_SCOPE_INFO[scope].permission) ? "text-emerald-600 dark:text-emerald-400" : "text-muted"}`}
                            />
                            <span class="flex flex-col">
                              <span class="text-[0.8125rem] font-medium">
                                {appScopeLabel(scope)}
                              </span>
                              <span class="text-xs text-muted">
                                {holds(APP_SCOPE_INFO[scope].permission)
                                  ? appScopeDescription(scope)
                                  : t("appsSection.notGrantedYourRoleDoesntHave", {
                                      permission: APP_SCOPE_INFO[scope].permission,
                                    })}
                              </span>
                            </span>
                          </li>
                        )}
                      </For>
                    </ul>
                  </Show>
                </FormGroup>
                <FormGroup title={t("appsSection.availability")}>
                  <MultiSelectField
                    label={t("common.environments")}
                    options={environmentOptions()}
                    value={environmentIds()}
                    // The options' values are environment ids.
                    onValueChange={(ids) => setEnvironmentIds(ids as Id<"environments">[])}
                    required
                  />
                </FormGroup>
                <Show when={(manifest().config ?? []).length > 0}>
                  <FormGroup
                    title={t("common.settings")}
                    description={t("appsSection.appsCanReadTheseDontPut")}
                  >
                    <ConfigFields
                      fields={manifest().config ?? []}
                      values={config()}
                      onChange={(key, value) =>
                        setConfig((values) => ({ ...values, [key]: value }))
                      }
                    />
                  </FormGroup>
                </Show>
              </>
            );
          }}
        </Match>
        <Match when={installed()}>
          {(done) => (
            <div class="flex flex-col gap-3">
              <p class="m-0 flex items-center gap-2 text-sm font-medium">
                <Icon name="circleCheck" class="size-4 text-emerald-600 dark:text-emerald-400" />
                {t("appsSection.isInstalled", { name: done().name })}
              </p>
              <TokenOnce token={done().token} />
              <p class="m-0 text-xs text-muted">{t("appsSection.assignItsFieldEditorToFields")}</p>
            </div>
          )}
        </Match>
      </Switch>
      <FormError message={error()} />
      <Show when={issues().length > 1}>
        <ul class="m-0 mt-2 list-disc ps-5 text-xs text-red-600 dark:text-red-400">
          <For each={issues()}>{(issue) => <li>{issue}</li>}</For>
        </ul>
      </Show>
    </FormDrawer>
  );
}

/** Changes an installed app's settings and the environments it's available in. */
function ConfigureDrawer(props: { installation: Installation }) {
  const configure = useConvexMutation(api.apps.configure);
  const environmentOptions = useEnvironmentOptions();
  const [open, setOpen] = createSignal(false);
  const [config, setConfig] = createSignal<Record<string, unknown>>({});
  const [environmentIds, setEnvironmentIds] = createSignal<Id<"environments">[]>([]);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  return (
    <FormDrawer
      trigger={t("appsSection.configure")}
      triggerLabel={t("appsSection.configure2", { name: props.installation.manifest.name })}
      triggerVariant="ghost"
      triggerSize="sm"
      title={t("appsSection.configure2", { name: props.installation.manifest.name })}
      description={t("appsSection.itsSettingsAndWhereItsAvailable")}
      open={open()}
      onOpenChange={(next) => {
        if (next) {
          setConfig({ ...props.installation.config });
          setEnvironmentIds([...props.installation.environmentIds]);
          setError(null);
        }
        setOpen(next);
      }}
      onSubmit={() => {
        setBusy(true);
        setError(null);
        configure({
          installationId: props.installation._id,
          config: config(),
          environmentIds: environmentIds(),
        })
          .then(() => {
            toast(t("appsSection.saved", { name: props.installation.manifest.name }));
            setOpen(false);
          })
          .catch((cause: unknown) => setError(toAppError(cause).message))
          .finally(() => setBusy(false));
      }}
      submitLabel={t("common.save")}
      submitting={busy()}
    >
      <FormGroup title={t("appsSection.availability")}>
        <MultiSelectField
          label={t("common.environments")}
          options={environmentOptions()}
          value={environmentIds()}
          // The options' values are environment ids.
          onValueChange={(ids) => setEnvironmentIds(ids as Id<"environments">[])}
          required
        />
      </FormGroup>
      <Show when={(props.installation.manifest.config ?? []).length > 0}>
        <FormGroup
          title={t("common.settings")}
          description={t("appsSection.appsCanReadTheseDontPut")}
        >
          <ConfigFields
            fields={props.installation.manifest.config ?? []}
            values={config()}
            onChange={(key, value) => setConfig((values) => ({ ...values, [key]: value }))}
          />
        </FormGroup>
      </Show>
      <FormGroup title={t("appsSection.permissionsGranted")}>
        <div class="flex flex-wrap gap-1">
          <For
            each={props.installation.scopes}
            fallback={<span class="text-[0.8125rem] text-muted">{t("common.none")}</span>}
          >
            {(scope) => <Badge>{appScopeLabel(scope)}</Badge>}
          </For>
        </div>
      </FormGroup>
      <FormError message={error()} />
    </FormDrawer>
  );
}
