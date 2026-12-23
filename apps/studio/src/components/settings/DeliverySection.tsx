import { useQuery } from "@tanstack/solid-query";
import { createConfirm } from "@ui-sdk/solid/alert-dialog";
import { MenuItem, MenuItemIcon } from "@ui-sdk/solid/menu";
import { toast } from "@ui-sdk/solid/toast";
import { convexQuery, useConvexMutation } from "@zelto/convex-solid";
import { movesOrigin } from "@zelto/core";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Icon,
  NumberField,
  PasswordField,
  RelativeTime,
  SwitchField,
  TextField,
  tableClasses,
} from "@zelto/ui";
import { createSignal, For, Loading, Show } from "solid-js";
import { t } from "~/i18n";
import { Trans } from "~/i18n/Trans";
import { api } from "~/lib/convex";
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

/** Delivery settings as the backend returns them (convex/delivery.ts `get`). */
interface Saved {
  enabled: boolean;
  sMaxAge: number;
  staleWhileRevalidate: number;
  staleIfError: number;
  cacheTokenReads: boolean;
  edgePurgeUrl: string | null;
  hasEdgePurgeSecret: boolean;
  cloudflareZoneId: string | null;
  hasCloudflareApiToken: boolean;
  canSealSecrets: boolean;
}

/** The form: secrets are only ever typed in, never shown; `clear…` removes a stored one. */
interface Draft {
  enabled: boolean;
  sMaxAge: number;
  staleWhileRevalidate: number;
  staleIfError: number;
  cacheTokenReads: boolean;
  edgePurgeUrl: string;
  edgePurgeSecret: string;
  clearEdgePurgeSecret: boolean;
  cloudflareZoneId: string;
  cloudflareApiToken: string;
  clearCloudflareApiToken: boolean;
}

const toDraft = (saved: Saved): Draft => ({
  enabled: saved.enabled,
  sMaxAge: saved.sMaxAge,
  staleWhileRevalidate: saved.staleWhileRevalidate,
  staleIfError: saved.staleIfError,
  cacheTokenReads: saved.cacheTokenReads,
  edgePurgeUrl: saved.edgePurgeUrl ?? "",
  edgePurgeSecret: "",
  clearEdgePurgeSecret: false,
  cloudflareZoneId: saved.cloudflareZoneId ?? "",
  cloudflareApiToken: "",
  clearCloudflareApiToken: false,
});

const PURGE_STATUSES: Record<
  string,
  { label: string; tone: "success" | "danger" | "warning" | "neutral" }
> = {
  done: {
    get label() {
      return t("deliverySection.purged");
    },
    tone: "success",
  },
  failed: {
    get label() {
      return t("common.failed");
    },
    tone: "danger",
  },
  sending: {
    get label() {
      return t("deliverySection.sending");
    },
    tone: "neutral",
  },
  queued: {
    get label() {
      return t("deliverySection.queued");
    },
    tone: "warning",
  },
};

/** What caused a purge, in the Studio's words. */
const REASONS: Record<string, string> = {
  get "entry.publish"() {
    return t("common.entryPublished");
  },
  get "entry.unpublish"() {
    return t("common.entryUnpublished");
  },
  get "entry.delete"() {
    return t("common.entryDeleted");
  },
  get "entry.restore"() {
    return t("deliverySection.entryRestored");
  },
  get "entry.purge"() {
    return t("deliverySection.entryPurgedFromTrash");
  },
  get "asset.create"() {
    return t("common.assetUploaded");
  },
  get "asset.update"() {
    return t("deliverySection.assetChanged");
  },
  get "asset.delete"() {
    return t("common.assetDeleted");
  },
  get "schema.apply"() {
    return t("deliverySection.schemaChanged");
  },
  get "publicAccess.update"() {
    return t("deliverySection.publicApiChanged");
  },
  get "environment.promote"() {
    return t("deliverySection.aliasPromoted");
  },
  get "token.revoke"() {
    return t("common.tokenRevoked");
  },
  get "token.update"() {
    return t("deliverySection.tokenRestricted");
  },
  get "delivery.update"() {
    return t("deliverySection.cachingTurnedOff");
  },
  get manual() {
    return t("deliverySection.purgeEverything");
  },
  get test() {
    return t("deliverySection.testPurge");
  },
};

/** CDN caching of the Content API (CDN-01..03): cache lifetimes, purge targets, recent purges. */
export function DeliverySection() {
  const workspace = useWorkspace();
  const environmentId = () => workspace().environment._id;
  const settings = useQuery(() =>
    convexQuery(api.delivery.get, { environmentId: environmentId() }),
  );
  const purgeNow = useConvexMutation(api.delivery.purgeNow);
  const confirm = createConfirm<Confirmation>();
  const canWrite = () => workspace().permissions.includes("settings:write");

  const send = async (kind: "test" | "all") => {
    try {
      await purgeNow({ environmentId: environmentId(), kind });
      toast(kind === "test" ? t("deliverySection.testPurgeSent") : t("deliverySection.purgeSent"), {
        description: t("deliverySection.itsResultShowsInRecentPurges"),
      });
    } catch (error) {
      toast(t("deliverySection.couldntSendThePurge"), { description: toAppError(error).message });
    }
  };

  const onPurgeAll = async () => {
    const confirmed = await confirm({
      title: t("deliverySection.purgeEveryCachedRead"),
      description: t("deliverySection.edgeCachesDropEverythingTheyHold", {
        displayName: workspace().environment.displayName,
      }),
      action: t("deliverySection.purgeEverything"),
    });
    if (confirmed) await send("all");
  };

  return (
    <SettingsSection
      id="delivery"
      title={t("common.delivery")}
      description={t("deliverySection.howCdnsCachePublishedContentApi")}
      actions={
        <Show when={canWrite()} fallback={<ViewOnlyBadge permission="settings:write" />}>
          <Button onClick={() => void send("test")}>
            <Icon name="send" class="size-4" />
            {t("deliverySection.testPurge")}
          </Button>
          <RowMenu label={t("deliverySection.moreDeliveryActions")}>
            <MenuItem
              destructive
              data-agent-confirm={t("deliverySection.dropsEveryCachedReadOfThis")}
              onSelect={() => void onPurgeAll()}
            >
              <MenuItemIcon>
                <Icon name="trash" class="size-4" />
              </MenuItemIcon>
              {t("deliverySection.purgeEverything")}
            </MenuItem>
          </RowMenu>
        </Show>
      }
    >
      <Loading fallback={<RowsSkeleton rows={6} />}>
        <Show when={settings.data}>
          {(saved) => <DeliveryForm saved={saved()} canWrite={canWrite()} />}
        </Show>
      </Loading>
      <PurgeLog />
      <ConfirmDialog controller={confirm.controller} />
    </SettingsSection>
  );
}

function DeliveryForm(props: { saved: Saved; canWrite: boolean }) {
  const workspace = useWorkspace();
  const update = useConvexMutation(api.delivery.update);
  const [draft, setDraft] = createSignal(toDraft(props.saved));
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [fieldErrors, setFieldErrors] = createSignal<FormErrors>({});
  const patch = (next: Partial<Draft>) => setDraft({ ...draft(), ...next });
  const dirty = () => JSON.stringify(draft()) !== JSON.stringify(toDraft(props.saved));
  const disabled = () => !props.canWrite || !draft().enabled;

  const submit = async () => {
    const value = draft();
    setSaving(true);
    setError(null);
    setFieldErrors({});
    // A typed secret replaces the stored one; "Remove" clears it; otherwise it's kept.
    const secret = (typed: string, clear: boolean) =>
      typed.trim() ? { value: typed.trim() } : clear ? { value: null } : {};
    const edgeSecret = secret(value.edgePurgeSecret, value.clearEdgePurgeSecret);
    const cloudflareToken = secret(value.cloudflareApiToken, value.clearCloudflareApiToken);
    try {
      await update({
        environmentId: workspace().environment._id,
        enabled: value.enabled,
        sMaxAge: value.sMaxAge,
        staleWhileRevalidate: value.staleWhileRevalidate,
        staleIfError: value.staleIfError,
        cacheTokenReads: value.cacheTokenReads,
        edgePurgeUrl: value.edgePurgeUrl.trim() || null,
        cloudflareZoneId: value.cloudflareZoneId.trim() || null,
        ...("value" in edgeSecret ? { edgePurgeSecret: edgeSecret.value } : {}),
        ...("value" in cloudflareToken ? { cloudflareApiToken: cloudflareToken.value } : {}),
      });
      patch({
        edgePurgeSecret: "",
        clearEdgePurgeSecret: false,
        cloudflareApiToken: "",
        clearCloudflareApiToken: false,
      });
      toast(t("deliverySection.savedDeliverySettings"));
    } catch (cause) {
      const appError = toAppError(cause);
      const byField = fieldErrorsOf(appError);
      setFieldErrors(byField);
      if (Object.keys(byField).length === 0) setError(appError.message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      class="flex flex-col gap-5"
      aria-label={t("deliverySection.deliverySettings")}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <Card
        title={t("deliverySection.caching")}
        description={t("deliverySection.publishedReadsWithoutATokenAre")}
      >
        <div class="flex flex-col gap-5">
          <SwitchField
            label={t("deliverySection.cachePublishedReads")}
            description={t("deliverySection.offEveryResponseIsPrivateAnd")}
            disabled={!props.canWrite}
            checked={draft().enabled}
            onCheckedChange={(enabled) => patch({ enabled })}
          />
          <div class="grid gap-x-6 gap-y-4 md:grid-cols-3">
            <NumberField
              label={t("deliverySection.freshForSeconds")}
              description={t("deliverySection.sMaxageServedFromTheCache")}
              disabled={disabled()}
              error={fieldErrors()["s-maxage"]}
              value={draft().sMaxAge}
              onValueChange={(sMaxAge) => patch({ sMaxAge: sMaxAge ?? 0 })}
            />
            <NumberField
              label={t("deliverySection.staleWhileRefreshingSeconds")}
              description={t("deliverySection.staleWhileRevalidateServedWhileA")}
              disabled={disabled()}
              error={fieldErrors()["stale-while-revalidate"]}
              value={draft().staleWhileRevalidate}
              onValueChange={(seconds) => patch({ staleWhileRevalidate: seconds ?? 0 })}
            />
            <NumberField
              label={t("deliverySection.staleOnErrorsSeconds")}
              description={t("deliverySection.staleIfErrorServedWhenZelto")}
              disabled={disabled()}
              error={fieldErrors()["stale-if-error"]}
              value={draft().staleIfError}
              onValueChange={(seconds) => patch({ staleIfError: seconds ?? 0 })}
            />
          </div>
          <SwitchField
            label={t("deliverySection.cacheTokenReadsAtTheEdge")}
            description={t("deliverySection.readsWithAReadOnlyApi")}
            disabled={disabled()}
            checked={draft().cacheTokenReads}
            onCheckedChange={(cacheTokenReads) => patch({ cacheTokenReads })}
          />
        </div>
      </Card>

      <Card
        title={t("deliverySection.purges")}
        description={t("deliverySection.whereZeltoSendsTheSurrogateKeys")}
      >
        <div class="flex flex-col gap-6">
          <Show when={!props.saved.canSealSecrets}>
            <p class="rounded-lg border border-amber-300/60 bg-amber-50 px-3 py-2 text-[0.8125rem] text-amber-900 dark:border-amber-400/20 dark:bg-amber-400/10 dark:text-amber-200">
              <Trans
                message="deliverySection.setTheZeltoEncryptionKeyDeployment"
                tags={{ mono: (children) => <Mono>{children}</Mono> }}
              />
            </p>
          </Show>
          <fieldset class="flex flex-col gap-4">
            <legend class="mb-3 text-sm font-medium">{t("deliverySection.zeltoEdgeWorker")}</legend>
            <TextField
              label={t("deliverySection.purgeUrl")}
              type="url"
              placeholder="https://cdn.example.com/__zelto/purge"
              description={t("deliverySection.theWorkersPurgeEndpointPackagesEdge")}
              disabled={!props.canWrite}
              error={fieldErrors().edgePurgeUrl}
              value={draft().edgePurgeUrl}
              onValueChange={(edgePurgeUrl) => patch({ edgePurgeUrl })}
            />
            <SecretField
              label={t("deliverySection.purgeSecret")}
              description={t("deliverySection.theWorkersPurgeSecret")}
              stored={props.saved.hasEdgePurgeSecret}
              again={movesOrigin([props.saved.edgePurgeUrl], [draft().edgePurgeUrl])}
              error={fieldErrors().edgePurgeSecret}
              value={draft().edgePurgeSecret}
              cleared={draft().clearEdgePurgeSecret}
              disabled={!props.canWrite}
              onValueChange={(edgePurgeSecret) => patch({ edgePurgeSecret })}
              onClear={(clearEdgePurgeSecret) => patch({ clearEdgePurgeSecret })}
            />
          </fieldset>
          <fieldset class="flex flex-col gap-4 border-t border-line pt-5">
            <legend class="sr-only">{t("deliverySection.cloudflare")}</legend>
            <p class="text-sm font-medium" aria-hidden="true">
              {t("deliverySection.cloudflarePurgeByTag")}
            </p>
            <TextField
              label={t("deliverySection.zoneId")}
              placeholder={t("deliverySection.text32HexCharacters")}
              description={t("deliverySection.theZoneServingYourContentApi")}
              disabled={!props.canWrite}
              error={fieldErrors().cloudflareZoneId}
              value={draft().cloudflareZoneId}
              onValueChange={(cloudflareZoneId) => patch({ cloudflareZoneId })}
            />
            <SecretField
              label={t("common.apiToken")}
              description={t("deliverySection.aTokenWithTheZonesCache")}
              stored={props.saved.hasCloudflareApiToken}
              value={draft().cloudflareApiToken}
              cleared={draft().clearCloudflareApiToken}
              disabled={!props.canWrite}
              onValueChange={(cloudflareApiToken) => patch({ cloudflareApiToken })}
              onClear={(clearCloudflareApiToken) => patch({ clearCloudflareApiToken })}
            />
          </fieldset>
        </div>
      </Card>

      <FormError message={error()} />
      <Show when={props.canWrite}>
        <div class="flex items-center justify-end gap-3">
          <Show when={dirty()}>
            <span class="text-xs text-muted">{t("common.unsavedChanges")}</span>
            <Button variant="ghost" onClick={() => setDraft(toDraft(props.saved))}>
              {t("common.discard")}
            </Button>
          </Show>
          <Button type="submit" variant="solid" disabled={saving() || !dirty()}>
            {t("deliverySection.saveDeliverySettings")}
          </Button>
        </div>
      </Show>
    </form>
  );
}

/** A write-only secret: typing replaces the stored one, "Remove" clears it on save. */
function SecretField(props: {
  label: string;
  description: string;
  stored: boolean;
  /** Its address moved to another origin: a stored secret doesn't go there, so ask for it. */
  again?: boolean;
  error?: string | undefined;
  value: string;
  cleared: boolean;
  disabled: boolean;
  onValueChange: (value: string) => void;
  onClear: (cleared: boolean) => void;
}) {
  const again = () => props.stored && !props.cleared && (props.again ?? false);
  return (
    <div class="flex flex-col gap-2">
      <PasswordField
        label={props.label}
        description={
          again()
            ? t("common.enterItAgainForTheNew")
            : props.stored && !props.cleared
              ? t("deliverySection.storedTypeANewOneTo", { description: props.description })
              : props.description
        }
        required={again()}
        error={props.error}
        autocomplete="new-password"
        disabled={props.disabled}
        value={props.value}
        onValueChange={(value) => props.onValueChange(value)}
      />
      <Show when={props.stored && !props.disabled}>
        <div class="flex items-center gap-2 text-xs text-muted">
          <Show
            when={props.cleared}
            fallback={
              <>
                <Show when={!again()}>
                  <Badge tone="success">
                    <Icon name="check" class="size-3" />
                    {t("deliverySection.stored")}
                  </Badge>
                </Show>
                <Button size="sm" variant="ghost" onClick={() => props.onClear(true)}>
                  {t("deliverySection.remove", { label: props.label.toLowerCase() })}
                </Button>
              </>
            }
          >
            <span>{t("deliverySection.removedWhenYouSave")}</span>
            <Button size="sm" variant="ghost" onClick={() => props.onClear(false)}>
              {t("deliverySection.keepIt")}
            </Button>
          </Show>
        </div>
      </Show>
    </div>
  );
}

/** The environment's most recent purges and how each went. */
function PurgeLog() {
  const workspace = useWorkspace();
  const purges = useQuery(() =>
    convexQuery(api.delivery.purges, { environmentId: workspace().environment._id }),
  );

  return (
    <Card title={t("deliverySection.recentPurges")} flush>
      <Loading fallback={<RowsSkeleton />}>
        <Show
          when={purges.data.length > 0}
          fallback={
            <EmptyState
              icon="zap"
              title={t("deliverySection.noPurgesYet")}
              description={t("deliverySection.onceAPurgeTargetIsSet")}
            />
          }
        >
          <div class={tableClasses.scroller}>
            <table class={tableClasses.table} aria-label={t("deliverySection.recentPurges")}>
              <thead class={tableClasses.head}>
                <tr>
                  <th class={tableClasses.headCell}>{t("common.when")}</th>
                  <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.sm}`}>
                    {t("deliverySection.why")}
                  </th>
                  <th class={tableClasses.headCell}>{t("deliverySection.keys")}</th>
                  <th class={tableClasses.headCell}>{t("common.status")}</th>
                </tr>
              </thead>
              <tbody>
                <For each={purges.data}>
                  {(purge) => (
                    <tr class={tableClasses.row}>
                      <td class={`${tableClasses.cell} whitespace-nowrap text-muted`}>
                        <RelativeTime time={purge.completedAt ?? purge._creationTime} />
                      </td>
                      <td
                        class={`${tableClasses.cell} whitespace-nowrap ${tableClasses.hideBelow.sm}`}
                      >
                        {purge.reasons.map((reason) => REASONS[reason] ?? reason).join(", ")}
                      </td>
                      <td class={`${tableClasses.cell} max-w-0 w-full`}>
                        <span
                          class="block truncate font-mono text-xs text-muted"
                          title={purge.tags.join("\n")}
                        >
                          {purge.tags.join(" ")}
                        </span>
                      </td>
                      <td class={`${tableClasses.cell} whitespace-nowrap`}>
                        <span class="flex items-center gap-2" title={purge.lastError ?? undefined}>
                          <Badge tone={PURGE_STATUSES[purge.status]?.tone ?? "neutral"}>
                            {PURGE_STATUSES[purge.status]?.label ?? purge.status}
                          </Badge>
                          <Show when={purge.attempts > 1}>
                            <span class="text-xs text-muted">
                              {t("deliverySection.attempts", { attempts: purge.attempts })}
                            </span>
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
      </Loading>
    </Card>
  );
}
