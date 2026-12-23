import { useQuery } from "@tanstack/solid-query";
import { createConfirm } from "@ui-sdk/solid/alert-dialog";
import {
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/solid/dialog";
import { MenuItem, MenuItemIcon } from "@ui-sdk/solid/menu";
import { toast } from "@ui-sdk/solid/toast";
import { convexQuery, useConvexMutation } from "@zelto/convex-solid";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  FormDrawer,
  Icon,
  MultiSelectField,
  RelativeTime,
  SelectField,
  TextField,
  tableClasses,
} from "@zelto/ui";
import { createSignal, For, Loading, Show } from "solid-js";
import { TokenAliasField } from "~/components/environments/TokenAliasField";
import { t } from "~/i18n";
import { Trans } from "~/i18n/Trans";
import { api, type Id } from "~/lib/convex";
import { toAppError } from "~/lib/errors";
import { createForm } from "~/lib/form";
import { permissionLabel } from "~/lib/permissionText";
import { useWorkspace } from "~/lib/workspace";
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
} from "./parts";
import { TokenRoleField } from "./RoleAccess";
import {
  IpAllowlistDialog,
  IpAllowlistField,
  ipAllowlistEntries,
  ipAllowlistError,
  type RestrictableToken,
} from "./TokenIpAllowlist";

/** Where the deployment serves HTTP actions; the GraphQL endpoint lives there. */
const SITE_URL = import.meta.env.VITE_CONVEX_SITE_URL as string | undefined;

const ACCESS_OPTIONS = [
  {
    value: "published",
    get label() {
      return t("apiTokensSection.publishedContent");
    },
  },
  {
    value: "preview",
    get label() {
      return t("apiTokensSection.publishedAndDraftContentPreview");
    },
  },
];
/** Offered where the environment has stages of its own, like QA. */
const EVERY_STAGE_OPTION = {
  value: "all",
  get label() {
    return t("apiTokensSection.everyStage");
  },
};
const STAGES_BY_ACCESS: Record<string, string[]> = {
  published: ["PUBLISHED"],
  preview: ["DRAFT", "PUBLISHED"],
};
/** Write permissions a token may have, with the short label the token list shows. */
const WRITE_OPTIONS = (
  [
    ["content:create", "common.create"],
    ["content:update", "apiTokensSection.update"],
    ["content:delete", "common.delete"],
    ["content:publish", "common.publish"],
    ["schema:write", "common.schema"],
    ["settings:write", "common.settings"],
    ["environments:manage", "common.environments"],
    ["members:manage", "common.roles"],
  ] as const
).map(([permission, short]) => ({
  value: permission,
  get label() {
    return permission === "members:manage"
      ? t("apiTokensSection.editCustomRolesForTheCli")
      : permission === "schema:write" ||
          permission === "settings:write" ||
          permission === "environments:manage"
        ? t("apiTokensSection.forTheCli", { label: permissionLabel(permission) })
        : permissionLabel(permission);
  },
  get short() {
    return t(short);
  },
}));
const EXPIRY_OPTIONS = [
  {
    value: "never",
    get label() {
      return t("common.never");
    },
  },
  {
    value: "30",
    get label() {
      return t("apiTokensSection.in30Days");
    },
  },
  {
    value: "90",
    get label() {
      return t("apiTokensSection.in90Days");
    },
  },
  {
    value: "365",
    get label() {
      return t("apiTokensSection.inAYear");
    },
  },
];

const DAY_MS = 24 * 60 * 60 * 1000;
/** MCP OAuth access levels (backend lib/oauth.ts `OAUTH_SCOPES`), as the token list names them. */
const OAUTH_LEVELS: Record<string, string> = {
  get "content:read"() {
    return t("common.readContent");
  },
  get "content:write"() {
    return t("common.editContent");
  },
  get "schema:write"() {
    return t("common.manageSchema");
  },
};

export function ApiTokensSection() {
  const workspace = useWorkspace();
  const [created, setCreated] = createSignal<string | null>(null);

  return (
    <SettingsSection
      id="api-tokens"
      title={t("common.apiTokens")}
      description={
        <Trans
          message="apiTokensSection.tokensReadAndWithWritePermissions"
          tags={{
            code: (children) => <code class="font-mono text-xs text-ink">{children}</code>,
          }}
        />
      }
      actions={
        <Show
          when={workspace().permissions.includes("settings:write")}
          fallback={<ViewOnlyBadge permission="settings:write" />}
        >
          <TokenDrawer onCreated={setCreated} />
        </Show>
      }
    >
      <Show when={SITE_URL}>
        {(site) => (
          <Card title={t("apiTokensSection.endpoints")} flush>
            <dl class="m-0 divide-y divide-line">
              <DetailRow label="GraphQL">
                <Mono class="min-w-0 truncate">{`${site()}/graphql`}</Mono>
                <CopyButton
                  value={`${site()}/graphql`}
                  label={t("apiTokensSection.copyTheGraphqlEndpoint")}
                  copied={t("apiTokensSection.endpointCopied")}
                />
              </DetailRow>
              <DetailRow label="REST">
                <Mono class="min-w-0 truncate">{`${site()}/rest/v1`}</Mono>
                <CopyButton
                  value={`${site()}/rest/v1`}
                  label={t("apiTokensSection.copyTheRestBaseUrl")}
                  copied={t("apiTokensSection.endpointCopied")}
                />
              </DetailRow>
              <DetailRow label="OpenAPI">
                <Mono class="min-w-0 truncate">{`${site()}/rest/v1/openapi.json`}</Mono>
                <CopyButton
                  value={`${site()}/rest/v1/openapi.json`}
                  label={t("apiTokensSection.copyTheOpenapiDocumentUrl")}
                  copied={t("common.urlCopied")}
                />
              </DetailRow>
              {/* AI-04: MCP clients connect here, with a token or through OAuth (docs/MCP.md). */}
              <DetailRow label="MCP">
                <Mono class="min-w-0 truncate">{`${site()}/mcp`}</Mono>
                <CopyButton
                  value={`${site()}/mcp`}
                  label={t("apiTokensSection.copyTheMcpServerUrl")}
                  copied={t("common.urlCopied")}
                />
              </DetailRow>
            </dl>
          </Card>
        )}
      </Show>
      <Card title={t("common.tokens")} flush>
        <Loading fallback={<RowsSkeleton />}>
          <TokensTable />
        </Loading>
      </Card>
      <Dialog open={created() !== null} onOpenChange={(open) => !open && setCreated(null)}>
        <DialogBackdrop />
        <DialogContent class="w-full max-w-lg">
          <div class="flex flex-col gap-4">
            <div class="flex flex-col gap-1.5">
              <DialogTitle class="text-base font-semibold">
                {t("apiTokensSection.copyYourToken")}
              </DialogTitle>
              <DialogDescription class="text-[0.8125rem] text-muted">
                {t("apiTokensSection.thisIsTheOnlyTimeIt")}
              </DialogDescription>
            </div>
            <div class="flex items-start gap-2 rounded-lg border border-line bg-canvas py-2 pe-2 ps-3">
              <Icon name="key" class="mt-0.5 size-3.5 shrink-0 text-muted" />
              <code class="min-w-0 flex-1 font-mono text-xs leading-5 break-all select-all">
                {created()}
              </code>
            </div>
            <div class="flex justify-end gap-2">
              <Button
                variant="outline"
                onClick={() => {
                  void navigator.clipboard.writeText(created() ?? "");
                  toast(t("common.tokenCopied"));
                }}
              >
                <Icon name="copy" class="size-3.5" />
                {t("apiTokensSection.copy")}
              </Button>
              <DialogClose data-variant="solid">{t("common.done")}</DialogClose>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </SettingsSection>
  );
}

/** Who made a token, or null once they're gone. */
function creatorText(createdBy: { kind: "user" | "token"; name: string | null }): string | null {
  const { kind, name } = createdBy;
  if (name === null) return null;
  return kind === "token"
    ? t("apiTokensSection.createdWithToken", { name })
    : t("apiTokensSection.createdBy", { name });
}

function TokensTable() {
  const workspace = useWorkspace();
  const tokens = useQuery(() =>
    convexQuery(api.apiTokens.list, { projectId: workspace().project._id }),
  );
  const revoke = useConvexMutation(api.apiTokens.revoke);
  const confirm = createConfirm<Confirmation>();
  // IP allowlists (TokenIpAllowlist.tsx): the token whose allowlist is being edited.
  const [restricting, setRestricting] = createSignal<RestrictableToken | null>(null);
  const environmentTokens = () =>
    tokens.data.filter((token) => token.environmentId === workspace().environment._id);
  const stageName = (apiId: string) =>
    workspace().environment.stages.find((stage) => stage.apiId === apiId)?.displayName ?? apiId;

  const onRevoke = async (tokenId: Id<"apiTokens">, name: string) => {
    const confirmed = await confirm({
      title: t("apiTokensSection.revoke", { name }),
      description: t("apiTokensSection.requestsWithThisTokenFailFrom"),
      action: t("apiTokensSection.revokeToken"),
    });
    if (!confirmed) return;
    try {
      await revoke({ tokenId });
      toast(t("common.tokenRevoked"), { description: name });
    } catch (error) {
      toast(t("apiTokensSection.couldntRevokeTheToken"), {
        description: toAppError(error).message,
      });
    }
  };

  return (
    <Show
      when={environmentTokens().length > 0}
      fallback={
        <EmptyState
          icon="key"
          title={t("apiTokensSection.noApiTokensYet")}
          description={t("apiTokensSection.createOneForEachSiteOr", {
            displayName: workspace().environment.displayName,
          })}
        />
      }
    >
      <div class={tableClasses.scroller}>
        <table class={tableClasses.table} aria-label={t("common.apiTokens")}>
          <thead class={tableClasses.head}>
            <tr>
              <th class={tableClasses.headCell}>{t("common.name")}</th>
              <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.sm}`}>
                {t("common.token")}
              </th>
              <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.lg}`}>
                {t("apiTokensSection.reads")}
              </th>
              <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.lg}`}>
                {t("apiTokensSection.writes")}
              </th>
              <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.md}`}>
                {t("apiTokensSection.lastUsed")}
              </th>
              <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.md}`}>
                {t("common.expires")}
              </th>
              <th class={tableClasses.headCell}>
                <span class="sr-only">{t("common.actions")}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            <For each={environmentTokens()}>
              {(token) => (
                <tr class={tableClasses.row}>
                  <td class={`${tableClasses.cell} font-medium min-w-32 wrap-anywhere`}>
                    <span class="inline-flex items-center gap-2">
                      {token.name}
                      <Show when={token.alias}>
                        {(alias) => (
                          <Badge tone="info">
                            {t("apiTokensSection.follows", { alias: alias() })}
                          </Badge>
                        )}
                      </Show>
                      <Show when={token.ipAllowlist?.length}>
                        {(count) => (
                          <Badge tone="neutral">
                            {t("apiTokensSection.ipRanges", { count: count() })}
                          </Badge>
                        )}
                      </Show>
                      {/* AI-04: an MCP client someone connected through OAuth (docs/MCP.md). */}
                      <Show when={token.oauth}>
                        {(grant) => (
                          <Badge tone="info">
                            {t("apiTokensSection.mcp", {
                              value: OAUTH_LEVELS[grant().scope] ?? grant().scope,
                            })}
                          </Badge>
                        )}
                      </Show>
                    </span>
                    <Show when={creatorText(token.createdBy)}>
                      {(text) => <span class="block text-xs font-normal text-muted">{text()}</span>}
                    </Show>
                  </td>
                  <td class={`${tableClasses.cell} whitespace-nowrap ${tableClasses.hideBelow.sm}`}>
                    <span class="inline-flex items-center gap-0.5">
                      <Mono>{token.prefix}••••••••</Mono>
                      <CopyButton
                        value={token.prefix}
                        label={t("apiTokensSection.copyThePrefixOf", { name: token.name })}
                        copied={t("apiTokensSection.tokenPrefixCopied")}
                      />
                    </span>
                  </td>
                  <td class={`${tableClasses.cell} ${tableClasses.hideBelow.lg}`}>
                    <div class="flex gap-1">
                      <For each={token.stages}>
                        {(stage) => (
                          <Badge tone={stage === "PUBLISHED" ? "success" : "neutral"}>
                            {stageName(stage)}
                          </Badge>
                        )}
                      </For>
                    </div>
                  </td>
                  <td class={`${tableClasses.cell} ${tableClasses.hideBelow.lg}`}>
                    <div class="flex flex-wrap gap-1">
                      <For
                        each={WRITE_OPTIONS.filter((option) =>
                          token.permissions.includes(option.value),
                        )}
                        fallback={
                          <span class="text-[0.8125rem] text-muted">{t("common.readOnly")}</span>
                        }
                      >
                        {(option) => (
                          <Badge tone="warning">
                            {option.value === "content:publish" && token.publishStages.length > 0
                              ? t("apiTokensSection.publishTo", {
                                  stages: token.publishStages.map(stageName).join(", "),
                                })
                              : option.short}
                          </Badge>
                        )}
                      </For>
                    </div>
                  </td>
                  <td
                    class={`${tableClasses.cell} text-[0.8125rem] whitespace-nowrap text-muted ${tableClasses.hideBelow.md}`}
                  >
                    <Show when={token.lastUsedAt} fallback={t("common.never")}>
                      {(time) => <RelativeTime time={time()} />}
                    </Show>
                  </td>
                  <td
                    class={`${tableClasses.cell} text-[0.8125rem] whitespace-nowrap text-muted ${tableClasses.hideBelow.md}`}
                  >
                    <Show
                      when={token.oauth?.refreshExpiresAt ?? token.expiresAt}
                      fallback={t("common.never")}
                    >
                      {(time) => (
                        <Show
                          when={time() > Date.now()}
                          fallback={<Badge tone="danger">{t("apiTokensSection.expired")}</Badge>}
                        >
                          <RelativeTime time={time()} />
                        </Show>
                      )}
                    </Show>
                  </td>
                  <td class={`${tableClasses.cell} w-px`}>
                    <Show when={workspace().permissions.includes("settings:write")}>
                      <div class="flex justify-end">
                        <RowMenu
                          label={t("apiTokensSection.actionsForToken", { name: token.name })}
                        >
                          <MenuItem
                            aria-label={t("apiTokensSection.restrictIpAddressesOf", {
                              name: token.name,
                            })}
                            onSelect={() => setRestricting(token)}
                          >
                            <MenuItemIcon>
                              <Icon name="shield" class="size-4" />
                            </MenuItemIcon>
                            {t("apiTokensSection.restrictIpAddresses")}
                          </MenuItem>
                          <MenuItem
                            destructive
                            aria-label={t("apiTokensSection.revokeToken2", { name: token.name })}
                            onSelect={() => void onRevoke(token._id, token.name)}
                          >
                            <MenuItemIcon>
                              <Icon name="x" class="size-4" />
                            </MenuItemIcon>
                            {t("apiTokensSection.revokeToken")}
                          </MenuItem>
                        </RowMenu>
                      </div>
                    </Show>
                  </td>
                </tr>
              )}
            </For>
          </tbody>
        </table>
      </div>
      <ConfirmDialog controller={confirm.controller} />
      <IpAllowlistDialog token={restricting()} onClose={() => setRestricting(null)} />
    </Show>
  );
}

interface TokenFormValues extends Record<string, unknown> {
  name: string;
  access: string;
  writes: string[];
  expiry: string;
  /** Content permissions: the custom role whose rules the token follows, or "" for none. */
  roleId: Id<"roles"> | "";
  /** An environment alias the token follows (components/environments), or "" for this one. */
  alias: string;
  /** SEC-05: addresses and CIDR ranges, one per line; empty: any address. */
  ipAllowlist: string;
}

const EMPTY_TOKEN: TokenFormValues = {
  name: "",
  access: "published",
  writes: [],
  expiry: "never",
  roleId: "",
  alias: "",
  ipAllowlist: "",
};

function TokenDrawer(props: { onCreated: (token: string) => void }) {
  const workspace = useWorkspace();
  const create = useConvexMutation(api.apiTokens.create);
  const [open, setOpen] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const stages = () => workspace().environment.stages.map((stage) => stage.apiId);
  const accessOptions = () =>
    stages().some((stage) => !STAGES_BY_ACCESS.preview?.includes(stage))
      ? [...ACCESS_OPTIONS, EVERY_STAGE_OPTION]
      : ACCESS_OPTIONS;

  const form = createForm<TokenFormValues>({
    defaultValues: EMPTY_TOKEN,
    onSubmit: async (values) => {
      // Mutations return the draft they wrote, so a token that writes content must read drafts.
      if (
        values.writes.some((permission) => permission.startsWith("content:")) &&
        values.access === "published"
      ) {
        setError(t("apiTokensSection.aTokenThatWritesNeedsTo"));
        return;
      }
      if (ipAllowlistError(values.ipAllowlist)) return;
      const ipAllowlist = ipAllowlistEntries(values.ipAllowlist);
      try {
        const { token } = await create({
          environmentId: workspace().environment._id,
          name: values.name,
          permissions: ["content:read", ...values.writes],
          stages: values.access === "all" ? stages() : (STAGES_BY_ACCESS[values.access] ?? []),
          ...(values.expiry === "never"
            ? {}
            : { expiresAt: Date.now() + Number(values.expiry) * DAY_MS }),
          ...(values.roleId ? { roleId: values.roleId } : {}),
          ...(values.alias ? { alias: values.alias } : {}),
          ...(ipAllowlist.length > 0 ? { ipAllowlist } : {}),
        });
        setOpen(false);
        props.onCreated(token);
      } catch (cause) {
        setError(toAppError(cause).message);
      }
    },
  });

  return (
    <FormDrawer
      trigger={t("apiTokensSection.createToken")}
      title={t("apiTokensSection.createApiToken")}
      description={t("apiTokensSection.forTheEnvironment", {
        displayName: workspace().environment.displayName,
      })}
      open={open()}
      onOpenChange={(next) => {
        if (next) {
          form.reset(EMPTY_TOKEN);
          setError(null);
        }
        setOpen(next);
      }}
      onSubmit={() => void form.submit()}
      submitLabel={t("apiTokensSection.createToken")}
      submitting={form.isSubmitting()}
    >
      <FormGroup title={t("common.token")}>
        <TextField
          label={t("common.name")}
          description={t("apiTokensSection.whereTheTokenIsUsedLike")}
          placeholder={t("apiTokensSection.website")}
          value={form.values().name}
          onValueChange={(value) => form.setValue("name", value)}
        />
        <TokenAliasField
          value={form.values().alias}
          onValueChange={(value) => form.setValue("alias", value)}
        />
        <SelectField
          label={t("common.expires")}
          options={EXPIRY_OPTIONS}
          value={form.values().expiry}
          onValueChange={(value) => form.setValue("expiry", value ?? "never")}
        />
      </FormGroup>
      <FormGroup
        title={t("common.access")}
        description={t("apiTokensSection.whatRequestsWithThisTokenMay")}
      >
        <SelectField
          label={t("apiTokensSection.canRead")}
          options={accessOptions()}
          value={form.values().access}
          onValueChange={(value) => form.setValue("access", value ?? "published")}
        />
        <MultiSelectField
          label={t("apiTokensSection.canWrite")}
          description={t("apiTokensSection.contentWritesLetTheTokenRun")}
          placeholder={t("apiTokensSection.nothingReadOnly")}
          options={WRITE_OPTIONS}
          value={form.values().writes}
          onValueChange={(value) => form.setValue("writes", value)}
        />
        {/* Content permissions: a custom role's content rules and field access (RoleAccess.tsx). */}
        <TokenRoleField
          value={form.values().roleId}
          onValueChange={(value) => form.setValue("roleId", value)}
        />
        <IpAllowlistField
          value={form.values().ipAllowlist}
          onValueChange={(value) => form.setValue("ipAllowlist", value)}
        />
      </FormGroup>
      <FormError message={error()} />
    </FormDrawer>
  );
}
