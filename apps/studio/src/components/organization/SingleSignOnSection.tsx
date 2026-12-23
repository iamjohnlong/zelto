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
  FormDrawer,
  Icon,
  PasswordField,
  SelectField,
  Skeleton,
  SwitchField,
  TextField,
} from "@zelto/ui";
import { createSignal, For, Loading, Show } from "solid-js";
import {
  type Confirmation,
  ConfirmDialog,
  CopyButton,
  DetailRow,
  FormError,
  FormGroup,
  Mono,
  RowMenu,
  RowsSkeleton,
  SettingsSection,
  ViewOnlyBadge,
} from "~/components/settings/parts";
import { t } from "~/i18n";
import { api } from "~/lib/convex";
import { toAppError } from "~/lib/errors";
import { createForm } from "~/lib/form";

const ROLE_OPTIONS = [
  {
    value: "member",
    get label() {
      return t("singleSignOnSection.memberNoProjectAccessUntilGranted");
    },
  },
  {
    value: "admin",
    get label() {
      return t("singleSignOnSection.adminEveryProject");
    },
  },
];

/** What "Test connection" found at the issuer. */
type TestResult =
  | {
      ok: true;
      issuer: string;
      authorizationEndpoint: string;
      tokenEndpoint: string;
      jwksUri: string;
      keys: number;
      scopes: string[];
    }
  | { ok: false; error: string };

/** Single sign-on over OIDC for the whole install (docs/SSO.md). */
export function SingleSignOnSection() {
  return (
    <Loading
      fallback={
        <SettingsSection
          id="sso"
          title={t("common.singleSignOn")}
          description={t("singleSignOnSection.letPeopleSignInWithYour")}
          actions={<Skeleton class="h-8 w-24" />}
        >
          <Card flush>
            <RowsSkeleton rows={4} />
          </Card>
        </SettingsSection>
      }
    >
      <SingleSignOn />
    </Loading>
  );
}

function SingleSignOn() {
  const settings = useQuery(() => convexQuery(api.sso.settings, {}));
  const test = useConvexAction(api.sso.testConnection);
  const remove = useConvexMutation(api.sso.removeConnection);
  const confirm = createConfirm<Confirmation>();
  const [result, setResult] = createSignal<TestResult | null>(null);
  const [testing, setTesting] = createSignal(false);

  const runTest = async (issuer: string) => {
    setTesting(true);
    try {
      const outcome = await test({ issuer });
      setResult(outcome);
      if (outcome.ok) {
        toast(t("singleSignOnSection.connectionWorks"), {
          description: t("singleSignOnSection.signing", { keys: outcome.keys }),
        });
      }
    } catch (error) {
      setResult({ ok: false, error: toAppError(error).message });
    } finally {
      setTesting(false);
    }
  };

  const onRemove = async () => {
    const confirmed = await confirm({
      title: t("singleSignOnSection.removeTheSsoConnection"),
      description: t("singleSignOnSection.peopleCanNoLongerSignIn"),
      action: t("singleSignOnSection.removeConnection"),
    });
    if (!confirmed) return;
    try {
      await remove({});
      setResult(null);
      toast(t("singleSignOnSection.ssoConnectionRemoved"));
    } catch (error) {
      toast(t("singleSignOnSection.couldntRemoveTheConnection"), {
        description: toAppError(error).message,
      });
    }
  };

  return (
    <SettingsSection
      id="sso"
      title={t("common.singleSignOn")}
      description={t("singleSignOnSection.letPeopleSignInWithYour")}
      actions={
        <Show
          when={settings.data.canEdit}
          fallback={<ViewOnlyBadge permission={t("singleSignOnSection.instanceOwner")} />}
        >
          <ConnectionDrawer />
        </Show>
      }
    >
      <Card
        title={t("singleSignOnSection.redirectUri")}
        description={t("singleSignOnSection.registerThisCallbackWithYourIdentity")}
        flush
      >
        <dl class="m-0 divide-y divide-line">
          <DetailRow label={t("singleSignOnSection.signInRedirectUri")}>
            <Mono class="min-w-0 truncate">{settings.data.redirectUri}</Mono>
            <CopyButton
              value={settings.data.redirectUri}
              label={t("singleSignOnSection.copyTheRedirectUri")}
              copied={t("singleSignOnSection.redirectUriCopied")}
            />
          </DetailRow>
          <DetailRow label={t("singleSignOnSection.scopes")}>
            <Mono>{t("singleSignOnSection.openidEmailProfile")}</Mono>
          </DetailRow>
        </dl>
      </Card>
      <Show
        when={settings.data.connection}
        fallback={
          <Card flush>
            <EmptyState
              icon="shield"
              title={t("singleSignOnSection.noSsoConnection")}
              description={t("singleSignOnSection.setOneUpWithYourIdentity")}
            />
          </Card>
        }
      >
        {(connection) => (
          <Card
            title={connection().name}
            actions={
              <div class="flex items-center gap-1">
                <Show when={settings.data.canEdit}>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={testing()}
                    onClick={() => void runTest(connection().issuer)}
                  >
                    <Icon name="zap" class="size-3.5" />
                    {testing()
                      ? t("singleSignOnSection.testing")
                      : t("singleSignOnSection.testConnection")}
                  </Button>
                  <RowMenu label={t("singleSignOnSection.actionsForTheSsoConnection")}>
                    <MenuItem
                      destructive
                      data-agent-confirm
                      aria-label={t("singleSignOnSection.removeTheSsoConnection2")}
                      onSelect={() => void onRemove()}
                    >
                      <MenuItemIcon>
                        <Icon name="trash" class="size-4" />
                      </MenuItemIcon>
                      {t("singleSignOnSection.removeConnection")}
                    </MenuItem>
                  </RowMenu>
                </Show>
              </div>
            }
            flush
          >
            <dl class="m-0 divide-y divide-line">
              <DetailRow label={t("common.status")}>
                <Show
                  when={connection().enabled}
                  fallback={<Badge tone="neutral">{t("singleSignOnSection.disabled")}</Badge>}
                >
                  <Badge tone="success">{t("singleSignOnSection.enabled")}</Badge>
                </Show>
                <Show when={connection().requireSso}>
                  <Badge tone="warning">{t("singleSignOnSection.requiredForItsDomains")}</Badge>
                </Show>
              </DetailRow>
              <DetailRow label={t("singleSignOnSection.issuer")}>
                <Mono class="min-w-0 truncate">{connection().issuer}</Mono>
              </DetailRow>
              <DetailRow label={t("singleSignOnSection.clientId")}>
                <Mono class="min-w-0 truncate">{connection().clientId}</Mono>
              </DetailRow>
              <DetailRow label={t("singleSignOnSection.clientSecret")}>
                <span class="text-[0.8125rem] text-muted">
                  {connection().hasClientSecret
                    ? t("singleSignOnSection.storedEncryptedNeverShownAgain")
                    : t("singleSignOnSection.nonePublicClientWithPkce")}
                </span>
              </DetailRow>
              <DetailRow label={t("singleSignOnSection.emailDomains")}>
                <div class="flex flex-wrap gap-1">
                  <For each={connection().domains}>{(domain) => <Badge>{domain}</Badge>}</For>
                </div>
              </DetailRow>
              <DetailRow label={t("singleSignOnSection.newPeopleJoinAs")}>
                <span class="text-sm">
                  {connection().defaultRole === "admin" ? t("common.admin") : t("common.member")}
                </span>
              </DetailRow>
              <Show when={connection().trustEmail}>
                <DetailRow label={t("singleSignOnSection.emailVerification")}>
                  <span class="text-[0.8125rem] text-muted">
                    {t("singleSignOnSection.trustedWithoutAnEmailVerifiedClaim")}
                  </span>
                </DetailRow>
              </Show>
            </dl>
            <Show when={result()}>{(outcome) => <TestOutcome result={outcome()} />}</Show>
          </Card>
        )}
      </Show>
      <ConfirmDialog controller={confirm.controller} />
    </SettingsSection>
  );
}

function TestOutcome(props: { result: TestResult }) {
  return (
    <div
      role="status"
      class={`flex items-start gap-2.5 border-t px-5 py-3 text-[0.8125rem] ${
        props.result.ok
          ? "border-line bg-emerald-50/60 text-emerald-800 dark:bg-emerald-500/10 dark:text-emerald-200"
          : "border-line bg-red-50 text-red-700 dark:bg-red-500/10 dark:text-red-300"
      }`}
    >
      <Icon name={props.result.ok ? "circleCheck" : "x"} class="mt-0.5 size-4 shrink-0" />
      {props.result.ok ? (
        <span class="flex min-w-0 flex-col gap-0.5">
          <span class="font-medium">
            {t("singleSignOnSection.discoveryDocumentAndSigningFound", { keys: props.result.keys })}
          </span>
          <span class="truncate opacity-80">
            {t("singleSignOnSection.authorize", {
              authorizationEndpoint: props.result.authorizationEndpoint,
            })}
          </span>
          <span class="truncate opacity-80">
            {t("singleSignOnSection.token", { tokenEndpoint: props.result.tokenEndpoint })}
          </span>
        </span>
      ) : (
        <span>{props.result.error}</span>
      )}
    </div>
  );
}

interface ConnectionValues extends Record<string, unknown> {
  name: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  domains: string;
  defaultRole: string;
  enabled: boolean;
  requireSso: boolean;
  trustEmail: boolean;
}

function ConnectionDrawer() {
  const settings = useQuery(() => convexQuery(api.sso.settings, {}));
  const save = useConvexAction(api.sso.saveConnection);
  const test = useConvexAction(api.sso.testConnection);
  const [open, setOpen] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  /** The outcome of "Test connection", shown next to its button. */
  const [checked, setChecked] = createSignal<{ ok: boolean; message: string } | null>(null);

  const initial = (): ConnectionValues => {
    const connection = settings.data.connection;
    return {
      name: connection?.name ?? "",
      issuer: connection?.issuer ?? "",
      clientId: connection?.clientId ?? "",
      clientSecret: "",
      domains: connection?.domains.join(", ") ?? "",
      defaultRole: connection?.defaultRole ?? "member",
      enabled: connection?.enabled ?? true,
      requireSso: connection?.requireSso ?? false,
      trustEmail: connection?.trustEmail ?? false,
    };
  };

  const form = createForm<ConnectionValues>({
    defaultValues: initial(),
    onSubmit: async (values) => {
      setError(null);
      try {
        await save({
          name: values.name,
          issuer: values.issuer,
          clientId: values.clientId,
          // Empty keeps the stored secret; a new value replaces it.
          ...(values.clientSecret ? { clientSecret: values.clientSecret } : {}),
          domains: values.domains.split(/[\s,]+/).filter(Boolean),
          defaultRole: values.defaultRole === "admin" ? "admin" : "member",
          enabled: values.enabled,
          requireSso: values.requireSso,
          trustEmail: values.trustEmail,
        });
        setOpen(false);
        toast(t("singleSignOnSection.ssoConnectionSaved"));
      } catch (cause) {
        setError(toAppError(cause).message);
      }
    },
  });

  /** The stored secret stays with its issuer's origin: moving the issuer needs a new one. */
  const needsNewSecret = () => {
    const connection = settings.data.connection;
    return (
      connection?.hasClientSecret === true &&
      movesOrigin([connection.issuer], [form.values().issuer.trim()])
    );
  };

  const checkIssuer = async () => {
    setChecked(null);
    try {
      const outcome = await test({ issuer: form.values().issuer });
      setChecked(
        outcome.ok
          ? {
              ok: true,
              message: t("singleSignOnSection.foundWithSigning", {
                issuer: outcome.issuer,
                keys: outcome.keys,
              }),
            }
          : { ok: false, message: outcome.error },
      );
    } catch (cause) {
      setChecked({ ok: false, message: toAppError(cause).message });
    }
  };

  return (
    <FormDrawer
      trigger={
        settings.data.connection
          ? t("singleSignOnSection.editConnection")
          : t("singleSignOnSection.setUpSso")
      }
      triggerVariant={settings.data.connection ? "outline" : "solid"}
      title={
        settings.data.connection
          ? t("singleSignOnSection.editSsoConnection")
          : t("singleSignOnSection.setUpSingleSignOn")
      }
      description={t("singleSignOnSection.anOpenidConnectApplicationAtYour")}
      open={open()}
      onOpenChange={(next) => {
        if (next) {
          form.reset(initial());
          setError(null);
          setChecked(null);
        }
        setOpen(next);
      }}
      onSubmit={() => void form.submit()}
      submitLabel={t("singleSignOnSection.saveConnection")}
      submitting={form.isSubmitting()}
    >
      <FormGroup title={t("singleSignOnSection.identityProvider")}>
        <TextField
          label={t("common.name")}
          description={t("singleSignOnSection.shownToPeopleWhenTheySign")}
          placeholder={t("singleSignOnSection.okta")}
          value={form.values().name}
          onValueChange={(value) => form.setValue("name", value)}
        />
        <TextField
          label={t("singleSignOnSection.issuerUrl")}
          type="url"
          description={
            settings.data.connection
              ? t("singleSignOnSection.changingTheIssuerUnlinksAccounts")
              : t("singleSignOnSection.itsDiscoveryDocumentIsReadFrom")
          }
          placeholder="https://example.okta.com"
          value={form.values().issuer}
          onValueChange={(value) => form.setValue("issuer", value)}
        />
        <div class="flex items-center gap-2">
          <Button
            size="sm"
            disabled={!form.values().issuer.trim()}
            onClick={() => void checkIssuer()}
          >
            <Icon name="zap" class="size-3.5" />
            {t("singleSignOnSection.testConnection")}
          </Button>
          <Show when={checked()}>
            {(outcome) => (
              <span
                role={outcome().ok ? "status" : "alert"}
                class={
                  outcome().ok
                    ? "text-xs text-emerald-700 dark:text-emerald-300"
                    : "text-xs text-red-600 dark:text-red-400"
                }
              >
                {outcome().message}
              </span>
            )}
          </Show>
        </div>
        <TextField
          label={t("singleSignOnSection.clientId")}
          value={form.values().clientId}
          onValueChange={(value) => form.setValue("clientId", value)}
        />
        <PasswordField
          label={t("singleSignOnSection.clientSecret")}
          description={
            needsNewSecret()
              ? t("singleSignOnSection.enterTheNewProvidersSecret")
              : settings.data.connection?.hasClientSecret
                ? t("singleSignOnSection.aSecretIsStoredLeaveEmpty")
                : settings.data.canSealSecrets
                  ? t("singleSignOnSection.encryptedBeforeItIsStoredNever")
                  : t("singleSignOnSection.setTheZeltoEncryptionKeyDeployment")
          }
          required={needsNewSecret()}
          autocomplete="new-password"
          value={form.values().clientSecret}
          onValueChange={(value) => form.setValue("clientSecret", value)}
        />
      </FormGroup>
      <FormGroup
        title={t("singleSignOnSection.whoSignsIn")}
        description={t("singleSignOnSection.peopleWhoseVerifiedEmailIsIn")}
      >
        <TextField
          label={t("singleSignOnSection.emailDomains")}
          description={t("singleSignOnSection.separateSeveralWithCommas")}
          placeholder="example.com, example.org"
          value={form.values().domains}
          onValueChange={(value) => form.setValue("domains", value)}
        />
        <SelectField
          label={t("singleSignOnSection.newPeopleJoinAs")}
          options={ROLE_OPTIONS}
          value={form.values().defaultRole}
          onValueChange={(value) => form.setValue("defaultRole", value ?? "member")}
        />
        <SwitchField
          label={t("singleSignOnSection.enabled")}
          description={t("singleSignOnSection.showSignInWithSsoOn")}
          checked={form.values().enabled}
          onCheckedChange={(value) => form.setValue("enabled", value)}
        />
        <SwitchField
          label={t("singleSignOnSection.requireSsoForTheseDomains")}
          description={t("singleSignOnSection.refusePasswordsPasskeysAndOtherProviders")}
          checked={form.values().requireSso}
          onCheckedChange={(value) => form.setValue("requireSso", value)}
        />
        <SwitchField
          label={t("singleSignOnSection.trustEmailsWithoutEmailVerified")}
          description={t("singleSignOnSection.forMicrosoftEntraIdWhichSends")}
          checked={form.values().trustEmail}
          onCheckedChange={(value) => form.setValue("trustEmail", value)}
        />
      </FormGroup>
      <FormError message={error()} />
    </FormDrawer>
  );
}
