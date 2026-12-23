import { useQuery } from "@tanstack/solid-query";
import { createConfirm } from "@ui-sdk/solid/alert-dialog";
import {
  Drawer,
  DrawerBackdrop,
  DrawerClose,
  DrawerContent,
  DrawerTitle,
} from "@ui-sdk/solid/drawer";
import { MenuItem, MenuItemIcon } from "@ui-sdk/solid/menu";
import { toast } from "@ui-sdk/solid/toast";
import { convexQuery, createPaginatedQuery, useConvexMutation } from "@zelto/convex-solid";
import {
  movesOrigin,
  WEBHOOK_EVENTS,
  WEBHOOK_PRESETS,
  WEBHOOK_SOURCES,
  type WebhookEvent,
  type WebhookPreset,
  type WebhookSource,
} from "@zelto/core";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  FormDrawer,
  Icon,
  IconButton,
  MultiSelectField,
  RelativeTime,
  SelectField,
  SwitchField,
  TextField,
  Toolbar,
  tableClasses,
} from "@zelto/ui";
import type { FunctionReturnType } from "convex/server";
import { createEffect, createSignal, For, Loading, Show } from "solid-js";
import { CodeField } from "~/components/remote/remoteUi";
import { Spinner } from "~/components/Spinner";
import { locale, t } from "~/i18n";
import { Trans } from "~/i18n/Trans";
import { api, type Id } from "~/lib/convex";
import { fieldErrorsOf, toAppError } from "~/lib/errors";
import { createForm } from "~/lib/form";
import { useWorkspace } from "~/lib/workspace";
import { FilterSelect } from "./AuditSection";
import {
  type Confirmation,
  ConfirmDialog,
  CopyButton,
  FormError,
  FormGroup,
  REVEAL_ON_HOVER,
  RowMenu,
  RowsSkeleton,
  SettingsSection,
  ViewOnlyBadge,
} from "./parts";

const SOURCE_LABELS: Record<WebhookSource, string> = {
  get member() {
    return t("webhooksSection.membersStudio");
  },
  get token() {
    return t("common.apiTokens");
  },
  get app() {
    return t("common.apps");
  },
  get public() {
    return t("webhooksSection.publicApiNoToken");
  },
};

/** A template to start from when switching to a custom payload. */
const STARTER_TEMPLATE = `{
  "event": "{{ type }}",
  "model": "{{ entry.model }}",
  "title": "{{ data.title | default: entry.id }}",
  "url": "{{ links.studio }}"
}`;

const ALL = "all";

/** The presets by id, for lookups by a stored or picked id. */
const PRESETS: Record<string, WebhookPreset> = WEBHOOK_PRESETS;

const DELIVERY_STATUSES = ["succeeded", "failed", "retrying", "pending"] as const;

type Webhook = FunctionReturnType<typeof api.webhooks.list>[number];

const EVENT_LABELS: Record<WebhookEvent, string> = {
  get "entry.create"() {
    return t("webhooksSection.entryCreated");
  },
  get "entry.update"() {
    return t("webhooksSection.entryDraftSaved");
  },
  get "entry.publish"() {
    return t("common.entryPublished");
  },
  get "entry.unpublish"() {
    return t("common.entryUnpublished");
  },
  get "entry.delete"() {
    return t("common.entryDeleted");
  },
  get "entry.transition"() {
    return t("webhooksSection.entryMovedToAWorkflowStep");
  },
  get "variant.publish"() {
    return t("common.variantPublished");
  },
  get "variant.unpublish"() {
    return t("common.variantUnpublished");
  },
  get "variant.delete"() {
    return t("common.variantDeleted");
  },
  get "asset.create"() {
    return t("common.assetUploaded");
  },
  get "asset.replace"() {
    return t("webhooksSection.assetFileReplaced");
  },
  get "asset.delete"() {
    return t("common.assetDeleted");
  },
  get "environment.promote"() {
    return t("webhooksSection.environmentAliasPromotedOrRolledBack");
  },
  get "task.create"() {
    return t("webhooksSection.taskCreated");
  },
  get "task.complete"() {
    return t("webhooksSection.taskCompleted");
  },
};

const STATUSES: Record<
  string,
  { label: string; tone: "success" | "danger" | "warning" | "neutral" }
> = {
  succeeded: {
    get label() {
      return t("webhooksSection.succeeded");
    },
    tone: "success",
  },
  failed: {
    get label() {
      return t("common.failed");
    },
    tone: "danger",
  },
  retrying: {
    get label() {
      return t("common.retrying");
    },
    tone: "warning",
  },
  pending: {
    get label() {
      return t("webhooksSection.pending");
    },
    tone: "neutral",
  },
};

/** A delivery status as a sentence-case badge. */
function DeliveryStatus(props: { status: string }) {
  return (
    <Badge tone={STATUSES[props.status]?.tone ?? "neutral"}>
      {STATUSES[props.status]?.label ?? props.status}
    </Badge>
  );
}

/** The environment's webhooks: where content events are sent, and how deliveries went. */
export function WebhooksSection() {
  const workspace = useWorkspace();
  const webhooks = useQuery(() =>
    convexQuery(api.webhooks.list, { environmentId: workspace().environment._id }),
  );
  const remove = useConvexMutation(api.webhooks.remove);
  const confirm = createConfirm<Confirmation>();
  const [deliveriesOf, setDeliveriesOf] = createSignal<Webhook | null>(null);
  const canWrite = () => workspace().permissions.includes("settings:write");

  const onDelete = async (webhook: Webhook) => {
    const confirmed = await confirm({
      title: t("webhooksSection.delete", { name: webhook.name }),
      description: t("webhooksSection.noMoreEventsAreSentTo"),
      action: t("webhooksSection.deleteWebhook"),
    });
    if (!confirmed) return;
    try {
      await remove({ webhookId: webhook._id });
      toast(t("webhooksSection.webhookDeleted"), { description: webhook.name });
    } catch (error) {
      toast(t("webhooksSection.couldntDeleteTheWebhook"), {
        description: toAppError(error).message,
      });
    }
  };

  return (
    <SettingsSection
      id="webhooks"
      title={t("webhooksSection.webhooks")}
      description={t("webhooksSection.signedPostRequestsToYourServices")}
      actions={
        <Show when={canWrite()} fallback={<ViewOnlyBadge permission="settings:write" />}>
          <WebhookDrawer />
        </Show>
      }
    >
      <Card flush>
        <Loading fallback={<RowsSkeleton />}>
          <Show
            when={webhooks.data.length > 0}
            fallback={
              <EmptyState
                icon="zap"
                title={t("webhooksSection.noWebhooksYet")}
                description={t("webhooksSection.addOneToRebuildYourSite")}
              />
            }
          >
            <div class={tableClasses.scroller}>
              <table class={tableClasses.table} aria-label={t("webhooksSection.webhooks")}>
                <thead class={tableClasses.head}>
                  <tr>
                    <th class={tableClasses.headCell}>{t("webhooksSection.webhook")}</th>
                    <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.md}`}>
                      {t("webhooksSection.events")}
                    </th>
                    <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.sm}`}>
                      {t("webhooksSection.lastDelivery")}
                    </th>
                    <th class={tableClasses.headCell}>
                      <span class="sr-only">{t("common.actions")}</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <For each={webhooks.data}>
                    {(webhook) => (
                      <tr class={tableClasses.row}>
                        <td class={`${tableClasses.cell} max-w-72`}>
                          <div class="flex items-center gap-2.5">
                            <span
                              class={`flex size-7 shrink-0 items-center justify-center rounded-md border border-line ${webhook.enabled ? "bg-brand-soft text-brand" : "bg-canvas text-muted"}`}
                            >
                              <Icon name="zap" class="size-3.5" />
                            </span>
                            <div class="flex min-w-0 flex-col">
                              <span class="flex items-center gap-2">
                                <span class="truncate font-medium">{webhook.name}</span>
                                <Show when={!webhook.enabled}>
                                  <Badge>{t("webhooksSection.disabled")}</Badge>
                                </Show>
                                <Show when={webhook.listener}>
                                  {(listener) => (
                                    <span
                                      title={t("webhooksSection.aZeltoListenSessionItEnds", {
                                        date: new Date(listener().expiresAt).toLocaleTimeString(
                                          locale(),
                                        ),
                                      })}
                                    >
                                      <Badge tone="info">{t("webhooksSection.cliListener")}</Badge>
                                    </span>
                                  )}
                                </Show>
                                <Show when={webhook.preset ? PRESETS[webhook.preset] : undefined}>
                                  {(preset) => (
                                    <Show when={webhook.preset !== "generic"}>
                                      <Badge>{preset().label}</Badge>
                                    </Show>
                                  )}
                                </Show>
                              </span>
                              <span
                                class="truncate font-mono text-xs text-muted"
                                title={webhook.url}
                              >
                                {webhook.url}
                              </span>
                            </div>
                          </div>
                        </td>
                        <td class={`${tableClasses.cell} ${tableClasses.hideBelow.md}`}>
                          <span
                            class="line-clamp-2 max-w-64 text-xs text-muted"
                            title={webhook.events
                              .map((event) => EVENT_LABELS[event as WebhookEvent] ?? event)
                              .join(", ")}
                          >
                            {webhook.events
                              .map((event) => EVENT_LABELS[event as WebhookEvent] ?? event)
                              .join(", ")}
                          </span>
                        </td>
                        <td
                          class={`${tableClasses.cell} whitespace-nowrap ${tableClasses.hideBelow.sm}`}
                        >
                          <Show
                            when={webhook.lastDelivery}
                            fallback={
                              <span class="text-[0.8125rem] text-muted">
                                {t("webhooksSection.noneYet")}
                              </span>
                            }
                          >
                            {(last) => (
                              <div class="flex items-center gap-2">
                                <DeliveryStatus status={last().status} />
                                <Show when={last().responseStatus}>
                                  <span class="font-mono text-xs text-muted">
                                    {last().responseStatus}
                                  </span>
                                </Show>
                                <RelativeTime time={last().at} class="text-xs text-muted" />
                              </div>
                            )}
                          </Show>
                        </td>
                        <td class={`${tableClasses.cell} w-px`}>
                          <div class="flex items-center justify-end gap-1">
                            <div class={`flex items-center gap-1 ${REVEAL_ON_HOVER}`}>
                              <Button
                                variant="ghost"
                                size="sm"
                                aria-label={t("webhooksSection.deliveriesOf", {
                                  name: webhook.name,
                                })}
                                onClick={() => setDeliveriesOf(webhook)}
                              >
                                {t("webhooksSection.deliveries")}
                              </Button>
                              <Show when={canWrite() && !webhook.listener}>
                                <WebhookDrawer webhook={webhook} />
                              </Show>
                            </div>
                            <RowMenu
                              label={t("webhooksSection.actionsForWebhook", { name: webhook.name })}
                            >
                              <MenuItem onSelect={() => setDeliveriesOf(webhook)}>
                                <MenuItemIcon>
                                  <Icon name="history" class="size-4" />
                                </MenuItemIcon>
                                {t("webhooksSection.viewDeliveries")}
                              </MenuItem>
                              <Show when={canWrite()}>
                                <MenuItem
                                  destructive
                                  aria-label={t("webhooksSection.deleteWebhook2", {
                                    name: webhook.name,
                                  })}
                                  onSelect={() => void onDelete(webhook)}
                                >
                                  <MenuItemIcon>
                                    <Icon name="trash" class="size-4" />
                                  </MenuItemIcon>
                                  {t("webhooksSection.deleteWebhook")}
                                </MenuItem>
                              </Show>
                            </RowMenu>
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
      <DeliveriesDrawer webhook={deliveriesOf()} onClose={() => setDeliveriesOf(null)} />
      <ConfirmDialog controller={confirm.controller} />
    </SettingsSection>
  );
}

interface WebhookValues extends Record<string, unknown> {
  name: string;
  url: string;
  events: string[];
  modelIds: string[];
  stages: string[];
  includePayload: boolean;
  enabled: boolean;
  preset: string;
  sources: string[];
  /** The payload template; "" sends the standard event. */
  template: string;
  /** `stored`: kept as it is when `value` stays empty. */
  headers: { name: string; value: string; stored: boolean }[];
}

/** Adds a webhook, or edits `webhook` (including its signing secret). */
function WebhookDrawer(props: { webhook?: Webhook }) {
  const workspace = useWorkspace();
  const create = useConvexMutation(api.webhooks.create);
  const update = useConvexMutation(api.webhooks.update);
  const rotateSecret = useConvexMutation(api.webhooks.rotateSecret);
  const [open, setOpen] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [revealed, setRevealed] = createSignal(false);

  const initialValues = (): WebhookValues => ({
    name: props.webhook?.name ?? "",
    url: props.webhook?.url ?? "",
    events: props.webhook?.events ?? [...WEBHOOK_PRESETS.generic.events],
    modelIds: props.webhook?.modelIds ?? [],
    stages: props.webhook?.stages ?? [],
    includePayload: props.webhook?.includePayload ?? false,
    enabled: props.webhook?.enabled ?? true,
    preset: props.webhook?.preset ?? "generic",
    sources: props.webhook?.sources ?? [],
    template: props.webhook?.template ?? "",
    headers: (props.webhook?.headers ?? []).map(({ name }) => ({ name, value: "", stored: true })),
  });

  const form = createForm<WebhookValues>({
    defaultValues: initialValues(),
    onSubmit: async ({ preset, template, headers, ...values }) => {
      // Both empty fields at once; the server reports only its first problem.
      const missing: Record<string, string> = {};
      if (values.name.trim() === "") missing.name = t("common.enterAName");
      if (values.url.trim() === "") missing.url = t("common.required");
      if (Object.keys(missing).length > 0) {
        form.setErrors(missing);
        setError(null);
        return;
      }
      const settings = {
        ...values,
        preset,
        template: template.trim() === "" ? null : template,
        headers: headers
          .filter((header) => header.name.trim() !== "")
          .map((header) =>
            header.stored && header.value === ""
              ? { name: header.name }
              : { name: header.name, value: header.value },
          ),
      };
      try {
        if (props.webhook) await update({ webhookId: props.webhook._id, ...settings });
        else await create({ environmentId: workspace().environment._id, ...settings });
        toast(
          props.webhook ? t("webhooksSection.webhookSaved") : t("webhooksSection.webhookAdded"),
          { description: values.name },
        );
        setOpen(false);
      } catch (cause) {
        const appError = toAppError(cause);
        const fieldErrors = fieldErrorsOf(appError);
        form.setErrors(fieldErrors);
        setError(Object.keys(fieldErrors).length > 0 ? null : appError.message);
      }
    },
  });
  const headers = () => form.values().headers;
  /** The URL moved to another origin: stored header values don't go there, so ask for them. */
  const moved = () =>
    props.webhook !== undefined && movesOrigin([props.webhook.url], [form.values().url]);
  const setHeader = (index: number, patch: Partial<WebhookValues["headers"][number]>) =>
    form.setValue(
      "headers",
      headers().map((header, at) => (at === index ? { ...header, ...patch } : header)),
    );

  return (
    <FormDrawer
      trigger={props.webhook ? t("common.edit") : t("webhooksSection.addWebhook")}
      triggerLabel={
        props.webhook ? t("webhooksSection.editWebhook", { name: props.webhook.name }) : undefined
      }
      triggerVariant={props.webhook ? "ghost" : "solid"}
      triggerSize={props.webhook ? "sm" : "md"}
      title={
        props.webhook
          ? t("webhooksSection.edit", { name: props.webhook.name })
          : t("webhooksSection.addWebhook")
      }
      description={t("webhooksSection.eventsOfThisEnvironmentArePosted")}
      open={open()}
      onOpenChange={(next) => {
        if (next) {
          form.reset(initialValues());
          form.setErrors({});
          setError(null);
          setRevealed(false);
        }
        setOpen(next);
      }}
      onSubmit={() => void form.submit()}
      submitLabel={
        props.webhook ? t("webhooksSection.saveWebhook") : t("webhooksSection.addWebhook")
      }
      submitting={form.isSubmitting()}
    >
      <FormGroup title={t("common.endpoint")}>
        <Show when={!props.webhook}>
          <SelectField
            label={t("webhooksSection.startFrom")}
            description={PRESETS[form.values().preset]?.description}
            options={Object.entries(WEBHOOK_PRESETS).map(([value, preset]) => ({
              value,
              label: preset.label,
            }))}
            value={form.values().preset}
            onValueChange={(value) => {
              const preset = value ? PRESETS[value] : undefined;
              if (!value || !preset) return;
              form.setValue("preset", value);
              form.setValue("template", preset.template ?? "");
              form.setValue("events", [...preset.events]);
              form.setValue("includePayload", preset.includePayload);
            }}
          />
        </Show>
        <TextField
          label={t("common.name")}
          placeholder={t("webhooksSection.rebuildWebsite")}
          value={form.values().name}
          error={form.errors().name}
          onValueChange={(value) => form.setValue("name", value)}
        />
        <TextField
          label="URL"
          type="url"
          placeholder="https://example.com/hooks/zelto"
          value={form.values().url}
          error={form.errors().url}
          onValueChange={(value) => form.setValue("url", value)}
        />
      </FormGroup>
      <FormGroup
        title={t("webhooksSection.triggers")}
        description={t("webhooksSection.whichEventsAreSent")}
      >
        <MultiSelectField
          label={t("webhooksSection.events")}
          options={WEBHOOK_EVENTS.map((event) => ({ value: event, label: EVENT_LABELS[event] }))}
          value={form.values().events}
          error={form.errors().events}
          onValueChange={(value) => form.setValue("events", value)}
        />
        <MultiSelectField
          label={t("common.models")}
          description={t("webhooksSection.entryEventsOfTheseModelsOnly")}
          placeholder={t("common.everyModel")}
          options={workspace()
            .snapshot.models.filter((model) => model.kind !== "component")
            .map((model) => ({ value: model.id, label: model.displayName }))}
          value={form.values().modelIds}
          error={form.errors().modelIds}
          onValueChange={(value) => form.setValue("modelIds", value)}
        />
        <MultiSelectField
          label={t("common.stages")}
          description={t("webhooksSection.entryEventsInTheseStagesOnly")}
          placeholder={t("common.everyStage")}
          options={workspace().environment.stages.map((stage) => ({
            value: stage.apiId,
            label: stage.displayName,
          }))}
          value={form.values().stages}
          error={form.errors().stages}
          onValueChange={(value) => form.setValue("stages", value)}
        />
        <MultiSelectField
          label={t("webhooksSection.causedBy")}
          description={t("webhooksSection.eventsFromTheseSourcesOnlyLeave")}
          placeholder={t("webhooksSection.anySource")}
          options={WEBHOOK_SOURCES.map((source) => ({
            value: source,
            label: SOURCE_LABELS[source],
          }))}
          value={form.values().sources}
          error={form.errors().sources}
          onValueChange={(value) => form.setValue("sources", value)}
        />
      </FormGroup>
      <FormGroup title={t("webhooksSection.payload")}>
        <SwitchField
          label={t("webhooksSection.includeEntryData")}
          description={t("webhooksSection.addsTheEntrysFieldsInThe")}
          checked={form.values().includePayload}
          onCheckedChange={(value) => form.setValue("includePayload", value)}
        />
        <SwitchField
          label={t("webhooksSection.customPayloadTemplate")}
          description={t("webhooksSection.sendYourOwnJsonEG")}
          checked={form.values().template !== ""}
          onCheckedChange={(value) => form.setValue("template", value ? STARTER_TEMPLATE : "")}
        />
        <Show when={form.values().template !== ""}>
          <div class="flex flex-col gap-1.5">
            <CodeField
              label={t("webhooksSection.payloadTemplate")}
              language="json"
              value={form.values().template}
              onChange={(value) => form.setValue("template", value)}
              description={
                <Trans
                  message="webhooksSection.jsonWithPlaceholdersOverTheEvent"
                  tags={{
                    code: (children) => <code>{children}</code>,
                    code2: (children) => <code>{children}</code>,
                    code3: (children) => <code>{children}</code>,
                    code4: (children) => <code>{children}</code>,
                    code5: (children) => <code>{children}</code>,
                    code6: (children) => <code>{children}</code>,
                  }}
                />
              }
            />
            <Show when={form.errors().template}>
              <p role="alert" class="m-0 text-xs text-red-600 dark:text-red-400">
                {form.errors().template}
              </p>
            </Show>
          </div>
        </Show>
        <PayloadPreview
          environmentId={workspace().environment._id}
          events={form.values().events}
          template={form.values().template}
          modelIds={form.values().modelIds}
          includePayload={form.values().includePayload}
        />
      </FormGroup>
      <FormGroup
        title={t("common.headers")}
        description={t("webhooksSection.extraRequestHeadersEGA")}
      >
        <For each={headers()} keyed={false}>
          {(header, index) => (
            <div class="flex items-end gap-2">
              <div class="min-w-0 flex-1">
                <TextField
                  label={t("webhooksSection.headerName", { value: index + 1 })}
                  placeholder="Authorization"
                  value={header().name}
                  onValueChange={(name) => setHeader(index, { name })}
                />
              </div>
              <div class="min-w-0 flex-1">
                <TextField
                  label={t("webhooksSection.headerValue", { value: index + 1 })}
                  placeholder={
                    header().stored && !moved()
                      ? t("webhooksSection.unchanged")
                      : t("webhooksSection.bearer")
                  }
                  required={header().stored && moved()}
                  value={header().value}
                  onValueChange={(value) => setHeader(index, { value })}
                />
              </div>
              <IconButton
                icon="x"
                variant="ghost"
                label={t("webhooksSection.removeHeader", { name: header().name || index + 1 })}
                onClick={() =>
                  form.setValue(
                    "headers",
                    headers().filter((_, at) => at !== index),
                  )
                }
              />
            </div>
          )}
        </For>
        <Show when={moved() && headers().some((header) => header.stored && header.value === "")}>
          <p role="status" class="m-0 text-xs text-muted">
            {t("common.enterItAgainForTheNew")}
          </p>
        </Show>
        <Show when={form.errors().headers}>
          <p role="alert" class="m-0 text-xs text-red-600 dark:text-red-400">
            {form.errors().headers}
          </p>
        </Show>
        <div>
          <Button
            size="sm"
            disabled={headers().length >= 10}
            onClick={() =>
              form.setValue("headers", [...headers(), { name: "", value: "", stored: false }])
            }
          >
            <Icon name="plus" class="size-3.5" />
            {t("webhooksSection.addHeader")}
          </Button>
        </div>
      </FormGroup>
      <FormGroup title={t("common.delivery")}>
        <SwitchField
          label={t("webhooksSection.enabled")}
          checked={form.values().enabled}
          onCheckedChange={(value) => form.setValue("enabled", value)}
        />
      </FormGroup>
      <Show when={props.webhook}>
        {(webhook) => (
          <FormGroup
            title={t("webhooksSection.signingSecret")}
            description={t("webhooksSection.verifyTheSignatureHeaderWithIt")}
          >
            <div class="flex items-center gap-1 rounded-lg border border-line bg-canvas py-1 pe-1 ps-3">
              <code class="min-w-0 flex-1 truncate font-mono text-xs">
                {revealed()
                  ? webhook().secret
                  : `${webhook().secret.slice(0, 10)}${"•".repeat(24)}`}
              </code>
              <IconButton
                icon="eye"
                variant="ghost"
                size="sm"
                label={
                  revealed()
                    ? t("webhooksSection.hideTheSecret")
                    : t("webhooksSection.revealTheSecret")
                }
                onClick={() => {
                  setRevealed(!revealed());
                }}
              />
              <CopyButton
                value={webhook().secret}
                label={t("webhooksSection.copyTheSecret")}
                copied={t("webhooksSection.secretCopied")}
              />
            </div>
            <div>
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  void rotateSecret({ webhookId: webhook()._id }).then(() =>
                    toast(t("webhooksSection.secretRotated"), {
                      description: t("webhooksSection.updateYourReceiverWithTheNew"),
                    }),
                  )
                }
              >
                {t("webhooksSection.rotateSecret")}
              </Button>
            </div>
          </FormGroup>
        )}
      </Show>
      <FormError message={error()} />
    </FormDrawer>
  );
}

/**
 * The request body a sample event would send, rendered on the server from the form's current
 * settings (after typing pauses), so templates can be checked before saving.
 */
function PayloadPreview(props: {
  environmentId: Id<"environments">;
  events: string[];
  template: string;
  modelIds: string[];
  includePayload: boolean;
}) {
  const [chosen, setChosen] = createSignal<string | null>(null);
  const [template, setTemplate] = createSignal(props.template);
  createEffect(
    () => props.template,
    (value) => {
      const timer = window.setTimeout(() => setTemplate(value), 400);
      return () => window.clearTimeout(timer);
    },
  );
  const event = () => {
    const picked = chosen();
    return picked && props.events.includes(picked) ? picked : (props.events[0] ?? "entry.publish");
  };
  const preview = useQuery(() =>
    convexQuery(api.webhooks.preview, {
      environmentId: props.environmentId,
      event: event(),
      template: template().trim() === "" ? null : template(),
      modelIds: props.modelIds,
      includePayload: props.includePayload,
    }),
  );
  return (
    <div class="flex flex-col gap-2">
      <div class="flex items-center justify-between gap-3">
        <span class="text-sm font-medium">{t("common.preview")}</span>
        <FilterSelect
          label={t("webhooksSection.sampleEvent")}
          icon="zap"
          value={event()}
          onChange={setChosen}
          options={(props.events.length > 0 ? props.events : ["entry.publish"]).map((value) => ({
            value,
            label: EVENT_LABELS[value as WebhookEvent] ?? value,
          }))}
        />
      </div>
      <Loading fallback={<RowsSkeleton rows={2} />}>
        <Show
          when={"body" in preview.data ? preview.data.body : null}
          fallback={
            <Show
              when={"error" in preview.data ? preview.data.error : null}
              fallback={<p class="m-0 text-xs text-muted">{t("webhooksSection.contentHidden")}</p>}
            >
              {(error) => (
                <p
                  role="alert"
                  class="m-0 rounded-md border border-red-200 bg-red-50 p-2.5 text-xs text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300"
                >
                  {error()}
                </p>
              )}
            </Show>
          }
        >
          {(body) => (
            <pre class="m-0 max-h-64 overflow-auto rounded-md border border-line bg-canvas p-2.5 font-mono text-xs break-all whitespace-pre-wrap">
              {body()}
            </pre>
          )}
        </Show>
      </Loading>
      <p class="m-0 text-xs text-muted">{t("webhooksSection.renderedAgainstTheNewestEntryOf")}</p>
    </div>
  );
}

/** A webhook's deliveries, newest first, with their requests, answers and a redeliver button. */
function DeliveriesDrawer(props: { webhook: Webhook | null; onClose: () => void }) {
  return (
    <Drawer
      side="end"
      open={props.webhook !== null}
      onOpenChange={(open) => !open && props.onClose()}
    >
      <DrawerBackdrop />
      <DrawerContent class="w-[min(48rem,95vw)] max-w-none gap-0 p-0">
        <Show when={props.webhook}>{(webhook) => <DeliveriesBody webhook={webhook()} />}</Show>
      </DrawerContent>
    </Drawer>
  );
}

function DeliveriesBody(props: { webhook: Webhook }) {
  const workspace = useWorkspace();
  const canWrite = () => workspace().permissions.includes("settings:write");
  const sendTest = useConvexMutation(api.webhooks.sendTest);
  const redeliver = useConvexMutation(api.webhooks.redeliver);
  const [status, setStatus] = createSignal(ALL);
  const [event, setEvent] = createSignal(ALL);
  const deliveries = createPaginatedQuery(
    api.webhooks.deliveries,
    () => {
      const known = DELIVERY_STATUSES.find((candidate) => candidate === status());
      return {
        webhookId: props.webhook._id,
        ...(known ? { status: known } : {}),
        ...(event() === ALL ? {} : { event: event() }),
      };
    },
    { initialNumItems: 20 },
  );
  const pretty = (body: string) => {
    try {
      return JSON.stringify(JSON.parse(body), null, 2);
    } catch {
      return body;
    }
  };
  const run = (action: () => Promise<unknown>, message: string) =>
    void action()
      .then(() => toast(message))
      .catch((error) =>
        toast(t("common.somethingWentWrong"), { description: toAppError(error).message }),
      );

  return (
    <div class="flex h-full min-h-0 flex-col">
      <div class="flex items-start justify-between gap-3 border-b border-line px-6 py-5">
        <div class="flex min-w-0 flex-col gap-1">
          <DrawerTitle class="truncate text-base font-semibold tracking-tight">
            {t("webhooksSection.deliveries2", { name: props.webhook.name })}
          </DrawerTitle>
          <p class="m-0 truncate font-mono text-xs text-muted">{props.webhook.url}</p>
        </div>
        <div class="flex shrink-0 gap-2">
          <Show when={canWrite()}>
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                run(
                  () => sendTest({ webhookId: props.webhook._id }),
                  t("webhooksSection.testEventSent"),
                )
              }
            >
              <Icon name="send" class="size-3.5" />
              {t("webhooksSection.sendTest")}
            </Button>
          </Show>
          <DrawerClose data-size="sm">{t("common.close")}</DrawerClose>
        </div>
      </div>
      <div class="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <Toolbar label={t("webhooksSection.deliveryFilters")}>
          <FilterSelect
            label={t("common.status")}
            icon="circleCheck"
            value={status()}
            onChange={setStatus}
            options={[
              { value: ALL, label: t("webhooksSection.anyStatus") },
              ...Object.entries(STATUSES).map(([value, { label }]) => ({ value, label })),
            ]}
          />
          <FilterSelect
            label={t("webhooksSection.event")}
            icon="zap"
            value={event()}
            onChange={setEvent}
            options={[
              { value: ALL, label: t("webhooksSection.anyEvent") },
              ...[...props.webhook.events, "webhook.test"].map((value) => ({
                value,
                label: EVENT_LABELS[value as WebhookEvent] ?? t("webhooksSection.testEvent"),
              })),
            ]}
          />
        </Toolbar>
        <div class="mt-4" />
        <Show when={deliveries.status() !== "LoadingFirstPage"} fallback={<Spinner />}>
          <Show
            when={deliveries.results().length > 0}
            fallback={
              <Show
                when={status() === ALL && event() === ALL}
                fallback={
                  <EmptyState
                    icon="filter"
                    title={t("webhooksSection.noDeliveriesMatchTheseFilters")}
                  />
                }
              >
                <EmptyState
                  icon="send"
                  title={t("webhooksSection.noDeliveriesYet")}
                  description={t("webhooksSection.sendATestEventToTry")}
                />
              </Show>
            }
          >
            <ul
              class="m-0 flex list-none flex-col gap-2 p-0"
              aria-label={t("webhooksSection.deliveries")}
            >
              <For each={deliveries.results()}>
                {(delivery) => (
                  <li class="overflow-clip rounded-lg border border-line bg-surface">
                    <details class="group/delivery">
                      <summary class="flex cursor-pointer list-none flex-wrap items-center gap-3 px-3 py-2.5 text-sm hover:bg-canvas/70">
                        <Icon
                          name="chevronRight"
                          class="size-3.5 text-muted transition-transform group-open/delivery:rotate-90"
                        />
                        <DeliveryStatus status={delivery.status} />
                        <span class="font-mono text-xs">{delivery.event}</span>
                        <Show when={delivery.responseStatus}>
                          <span class="font-mono text-xs text-muted">
                            HTTP {delivery.responseStatus}
                          </span>
                        </Show>
                        <span class="text-xs text-muted">
                          {t("webhooksSection.attempts", {
                            attempts: delivery.attempts,
                            value:
                              delivery.durationMs !== undefined
                                ? t("webhooksSection.ms", { durationMs: delivery.durationMs })
                                : "",
                          })}
                        </span>
                        <RelativeTime
                          time={delivery._creationTime}
                          class="ms-auto text-xs text-muted"
                        />
                      </summary>
                      <div class="flex flex-col gap-3 border-t border-line px-3 py-3 text-xs">
                        <Show when={delivery.nextAttemptAt}>
                          {(next) => (
                            <p class="m-0 text-muted">
                              <Trans
                                message="webhooksSection.nextAttempt"
                                values={{ relativeTime: <RelativeTime time={next()} /> }}
                              />
                            </p>
                          )}
                        </Show>
                        <Show
                          when={delivery.body !== undefined}
                          fallback={
                            <p class="m-0 text-muted">{t("webhooksSection.contentHidden")}</p>
                          }
                        >
                          <div>
                            <p class="m-0 mb-1.5 font-medium">{t("webhooksSection.requestBody")}</p>
                            <pre class="m-0 max-h-64 overflow-auto rounded-md border border-line bg-canvas p-2.5 font-mono break-all whitespace-pre-wrap">
                              {pretty(delivery.body ?? "")}
                            </pre>
                          </div>
                        </Show>
                        <Show when={delivery.responseText}>
                          <div>
                            <p class="m-0 mb-1.5 font-medium">{t("common.response")}</p>
                            <pre class="m-0 max-h-40 overflow-auto rounded-md border border-line bg-canvas p-2.5 font-mono">
                              {delivery.responseText}
                            </pre>
                          </div>
                        </Show>
                        <Show when={canWrite()}>
                          <div>
                            <Button
                              variant="outline"
                              size="sm"
                              onClick={() =>
                                run(
                                  () => redeliver({ deliveryId: delivery._id }),
                                  t("webhooksSection.redeliveryQueued"),
                                )
                              }
                            >
                              {t("webhooksSection.redeliver")}
                            </Button>
                          </div>
                        </Show>
                      </div>
                    </details>
                  </li>
                )}
              </For>
            </ul>
          </Show>
          <Show when={deliveries.status() === "CanLoadMore"}>
            <div class="mt-3">
              <Button variant="outline" size="sm" onClick={() => deliveries.loadMore(20)}>
                {t("common.loadMore")}
              </Button>
            </div>
          </Show>
        </Show>
      </div>
    </div>
  );
}
