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
  Avatar,
  Badge,
  Button,
  Card,
  EmptyState,
  Icon,
  RelativeTime,
  TextField,
  tableClasses,
} from "@zelto/ui";
import { createSignal, For, Loading, Show, untrack } from "solid-js";
import {
  type Confirmation,
  ConfirmDialog,
  FormError,
  RowMenu,
  RowsSkeleton,
  SettingsSection,
} from "~/components/settings/parts";
import { t } from "~/i18n";
import { api } from "~/lib/convex";
import { toAppError } from "~/lib/errors";

const ROLE_LABELS: Record<string, string> = {
  get owner() {
    return t("common.owner");
  },
  get admin() {
    return t("common.admin");
  },
  get member() {
    return t("common.member");
  },
};

/** Everyone in the install: role, how they sign in, last sign-in; deactivate or reactivate. */
export function InstanceMembersSection() {
  return (
    <SettingsSection
      id="members"
      title={t("common.members")}
      description={t("instanceMembersSection.everyoneWhoHasJoinedThisZelto")}
    >
      <Card flush>
        <Loading fallback={<RowsSkeleton rows={4} />}>
          <MembersTable />
        </Loading>
      </Card>
    </SettingsSection>
  );
}

function MembersTable() {
  const data = useQuery(() => convexQuery(api.organization.members, {}));
  const deactivate = useConvexMutation(api.organization.deactivate);
  const reactivate = useConvexMutation(api.organization.reactivate);
  const unlinkFromScim = useConvexMutation(api.organization.unlinkFromScim);
  const freeUsername = useConvexMutation(api.organization.freeUsername);
  const confirm = createConfirm<Confirmation>();
  const [linking, setLinking] = createSignal<LinkTarget | null>(null);

  const onDeactivate = async (userId: string, name: string) => {
    const confirmed = await confirm({
      title: t("instanceMembersSection.deactivate", { name }),
      description: t("instanceMembersSection.theyAreSignedOutEverywhereCant"),
      action: t("instanceMembersSection.deactivate2"),
    });
    if (!confirmed) return;
    try {
      await deactivate({ userId });
      toast(t("instanceMembersSection.memberDeactivated"), { description: name });
    } catch (error) {
      toast(t("instanceMembersSection.couldntDeactivate"), {
        description: toAppError(error).message,
      });
    }
  };

  const onReactivate = async (userId: string, name: string) => {
    try {
      await reactivate({ userId });
      toast(t("instanceMembersSection.memberReactivated"), { description: name });
    } catch (error) {
      toast(t("instanceMembersSection.couldntReactivate"), {
        description: toAppError(error).message,
      });
    }
  };

  const onUnlinkFromScim = async (userId: string, name: string) => {
    const confirmed = await confirm({
      title: t("instanceMembersSection.unlinkFromScimTitle", { name }),
      description: t("instanceMembersSection.unlinkFromScimCheck"),
      action: t("instanceMembersSection.unlinkFromScim"),
    });
    if (!confirmed) return;
    try {
      await unlinkFromScim({ userId });
      toast(t("instanceMembersSection.accountUnlinkedFromScim"), { description: name });
    } catch (error) {
      toast(t("instanceMembersSection.couldntUnlinkFromScim"), {
        description: toAppError(error).message,
      });
    }
  };

  const resetPassword = useConvexMutation(api.organization.resetPassword);
  const [resetLink, setResetLink] = createSignal<ResetLink | null>(null);
  const onResetPassword = async (userId: string, name: string) => {
    const confirmed = await confirm({
      title: t("instanceMembersSection.resetPasswordTitle", { name }),
      description: t("instanceMembersSection.resetPasswordCheck", { name }),
      action: t("instanceMembersSection.createResetLink"),
    });
    if (!confirmed) return;
    try {
      const { secret } = await resetPassword({ userId });
      setResetLink({ name, url: `${window.location.origin}/reset/${secret}` });
    } catch (error) {
      toast(t("instanceMembersSection.couldntResetPassword"), {
        description: toAppError(error).message,
      });
    }
  };

  const onFreeUsername = async (userId: string, name: string) => {
    const confirmed = await confirm({
      title: t("instanceMembersSection.freeUsernameTitle", { name }),
      description: t("instanceMembersSection.freeUsernameCheck", { name }),
      action: t("instanceMembersSection.freeUsername"),
    });
    if (!confirmed) return;
    try {
      const { username } = await freeUsername({ userId });
      toast(t("instanceMembersSection.usernameFreed"), {
        description: t("instanceMembersSection.theirUsernameIsNow", { username }),
      });
    } catch (error) {
      toast(t("instanceMembersSection.couldntFreeUsername"), {
        description: toAppError(error).message,
      });
    }
  };

  return (
    <Show
      when={data.data.members.length > 0}
      fallback={<EmptyState icon="users" title={t("instanceMembersSection.noMembersYet")} />}
    >
      <div class={tableClasses.scroller}>
        <table class={tableClasses.table} aria-label={t("instanceMembersSection.instanceMembers")}>
          <thead class={tableClasses.head}>
            <tr>
              <th class={tableClasses.headCell}>{t("common.member")}</th>
              <th class={tableClasses.headCell}>{t("common.role")}</th>
              <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.md}`}>
                {t("instanceMembersSection.provisioning")}
              </th>
              <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.sm}`}>
                {t("instanceMembersSection.lastSignIn")}
              </th>
              <th class={tableClasses.headCell}>
                <span class="sr-only">{t("common.actions")}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            <For each={data.data.members}>
              {(member) => {
                const name =
                  member.username ?? member.email ?? t("instanceMembersSection.unnamedUser");
                const self = member.userId === data.data.callerId;
                const manageable =
                  !self && (member.role !== "owner" || data.data.callerRole === "owner");
                return (
                  <tr class={tableClasses.row}>
                    <td class={`${tableClasses.cell} w-full max-w-0`}>
                      <div class="flex min-w-0 items-center gap-2.5">
                        <Avatar name={name} size="sm" />
                        <span class="flex min-w-0 flex-col leading-tight">
                          <span
                            title={name}
                            class={`truncate font-medium ${member.deactivatedAt ? "text-muted line-through decoration-1" : ""}`}
                          >
                            {name}
                            <Show when={self}>
                              <span class="ms-1.5 text-xs font-normal text-muted">
                                {t("instanceMembersSection.you")}
                              </span>
                            </Show>
                          </span>
                          <Show when={member.email && member.email !== name}>
                            <span
                              class="truncate text-xs text-muted"
                              title={member.email ?? undefined}
                            >
                              {member.email}
                            </span>
                          </Show>
                        </span>
                      </div>
                    </td>
                    <td class={tableClasses.cell}>
                      <div class="flex flex-wrap items-center gap-1.5">
                        <Badge tone={member.role === "member" ? "neutral" : "info"}>
                          {ROLE_LABELS[member.role]}
                        </Badge>
                        <Show when={member.deactivatedAt}>
                          <Badge tone="danger">{t("instanceMembersSection.deactivated")}</Badge>
                        </Show>
                      </div>
                    </td>
                    <td
                      class={`${tableClasses.cell} whitespace-nowrap ${tableClasses.hideBelow.md}`}
                    >
                      <div class="flex items-center gap-1.5">
                        <Show when={member.scim}>
                          <Badge>SCIM</Badge>
                        </Show>
                        <Show when={member.scimUnverified}>
                          <Badge tone="warning">
                            <span title={t("instanceMembersSection.checkOwnerHint")}>
                              {t("instanceMembersSection.checkOwner")}
                            </span>
                          </Badge>
                        </Show>
                        <Show when={member.sso}>
                          <Badge>SSO</Badge>
                        </Show>
                        <Show when={!member.scim && !member.sso}>
                          <span class="text-[0.8125rem] text-muted">{t("common.studio")}</span>
                        </Show>
                      </div>
                    </td>
                    <td
                      class={`${tableClasses.cell} text-[0.8125rem] whitespace-nowrap text-muted ${tableClasses.hideBelow.sm}`}
                    >
                      <Show when={member.lastSignInAt} fallback={t("common.never")}>
                        {(time) => <RelativeTime time={time()} />}
                      </Show>
                    </td>
                    <td class={`${tableClasses.cell} w-px`}>
                      <Show when={manageable}>
                        <div class="flex justify-end">
                          <RowMenu label={t("instanceMembersSection.actionsFor", { name })}>
                            <Show when={data.data.callerRole === "owner"}>
                              <Show
                                when={!member.scim}
                                fallback={
                                  <MenuItem
                                    destructive
                                    data-agent-confirm
                                    aria-label={t("instanceMembersSection.unlinkNameFromScim", {
                                      name,
                                    })}
                                    onSelect={() => void onUnlinkFromScim(member.userId, name)}
                                  >
                                    <MenuItemIcon>
                                      <Icon name="link" class="size-4" />
                                    </MenuItemIcon>
                                    {t("instanceMembersSection.unlinkFromScim")}
                                  </MenuItem>
                                }
                              >
                                <MenuItem
                                  data-agent-confirm
                                  aria-label={t("instanceMembersSection.linkNameToScim", { name })}
                                  onSelect={() =>
                                    setLinking({
                                      userId: member.userId,
                                      name,
                                      userName: member.suggestedUserName ?? "",
                                    })
                                  }
                                >
                                  <MenuItemIcon>
                                    <Icon name="link" class="size-4" />
                                  </MenuItemIcon>
                                  {t("instanceMembersSection.linkToScim")}
                                </MenuItem>
                              </Show>
                              <Show
                                when={
                                  member.username &&
                                  member.role !== "owner" &&
                                  !member.deactivatedAt
                                }
                              >
                                <MenuItem
                                  data-agent-confirm
                                  aria-label={t("instanceMembersSection.resetThePasswordOf", {
                                    name,
                                  })}
                                  onSelect={() => void onResetPassword(member.userId, name)}
                                >
                                  <MenuItemIcon>
                                    <Icon name="key" class="size-4" />
                                  </MenuItemIcon>
                                  {t("instanceMembersSection.resetPassword")}
                                </MenuItem>
                              </Show>
                              <Show when={member.username && !member.scimUsername}>
                                <MenuItem
                                  data-agent-confirm
                                  aria-label={t("instanceMembersSection.freeTheUsername", { name })}
                                  onSelect={() => void onFreeUsername(member.userId, name)}
                                >
                                  <MenuItemIcon>
                                    <Icon name="pencil" class="size-4" />
                                  </MenuItemIcon>
                                  {t("instanceMembersSection.freeUsername")}
                                </MenuItem>
                              </Show>
                            </Show>
                            <Show
                              when={member.deactivatedAt}
                              fallback={
                                <MenuItem
                                  destructive
                                  data-agent-confirm
                                  aria-label={t("instanceMembersSection.deactivate3", { name })}
                                  onSelect={() => void onDeactivate(member.userId, name)}
                                >
                                  <MenuItemIcon>
                                    <Icon name="x" class="size-4" />
                                  </MenuItemIcon>
                                  {t("instanceMembersSection.deactivate2")}
                                </MenuItem>
                              }
                            >
                              <MenuItem
                                data-agent-confirm={t("instanceMembersSection.letsThemSignInAgain")}
                                aria-label={t("instanceMembersSection.reactivate", { name })}
                                onSelect={() => void onReactivate(member.userId, name)}
                              >
                                <MenuItemIcon>
                                  <Icon name="check" class="size-4" />
                                </MenuItemIcon>
                                {t("instanceMembersSection.reactivate2")}
                              </MenuItem>
                            </Show>
                          </RowMenu>
                        </div>
                      </Show>
                    </td>
                  </tr>
                );
              }}
            </For>
          </tbody>
        </table>
      </div>
      <ConfirmDialog controller={confirm.controller} />
      <ResetLinkDialog link={resetLink()} onClose={() => setResetLink(null)} />
      <Dialog open={linking() !== null} onOpenChange={(open) => !open && setLinking(null)}>
        <DialogBackdrop />
        <DialogContent class="w-full max-w-md">
          <Show when={linking()}>
            {(target) => <LinkForm target={target()} onDone={() => setLinking(null)} />}
          </Show>
        </DialogContent>
      </Dialog>
    </Show>
  );
}

interface ResetLink {
  name: string;
  url: string;
}

/** The link that lets someone set a new password: shown once, for the owner to hand over. */
function ResetLinkDialog(props: { link: ResetLink | null; onClose: () => void }) {
  return (
    <Dialog open={props.link !== null} onOpenChange={(open) => !open && props.onClose()}>
      <DialogBackdrop />
      <DialogContent class="w-full max-w-lg">
        <Show when={props.link}>
          {(link) => (
            <div class="flex flex-col gap-4">
              <div class="flex flex-col gap-1.5">
                <DialogTitle class="text-base font-semibold">
                  {t("instanceMembersSection.giveThisLinkTo", { name: link().name })}
                </DialogTitle>
                <DialogDescription class="text-[0.8125rem] text-muted">
                  {t("instanceMembersSection.whoeverOpensItSetsThePassword")}
                </DialogDescription>
              </div>
              <div class="flex items-center rounded-lg border border-line bg-canvas px-3 py-2.5">
                <code class="min-w-0 flex-1 font-mono text-xs break-all select-all">
                  {link().url}
                </code>
              </div>
              <div class="flex justify-end gap-2">
                <Button
                  variant="outline"
                  onClick={() => {
                    void navigator.clipboard.writeText(link().url);
                    toast(t("common.linkCopied"));
                  }}
                >
                  {t("common.copyLink")}
                </Button>
                <DialogClose data-variant="solid">{t("common.done")}</DialogClose>
              </div>
            </div>
          )}
        </Show>
      </DialogContent>
    </Dialog>
  );
}

interface LinkTarget {
  userId: string;
  name: string;
  /** What the field starts with. */
  userName: string;
}

/** Links an account to SCIM under the `userName` the identity provider has for the person. */
function LinkForm(props: { target: LinkTarget; onDone: () => void }) {
  const linkToScim = useConvexMutation(api.organization.linkToScim);
  const [userName, setUserName] = createSignal(untrack(() => props.target.userName));
  const [error, setError] = createSignal<string | null>(null);
  const [saving, setSaving] = createSignal(false);

  const onSubmit = async (event: SubmitEvent) => {
    event.preventDefault();
    const { userId, name } = props.target;
    setError(null);
    setSaving(true);
    try {
      await linkToScim({ userId, userName: userName() });
      props.onDone();
      toast(t("instanceMembersSection.accountLinkedToScim"), { description: name });
    } catch (cause) {
      setError(toAppError(cause).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <form class="flex flex-col gap-4" onSubmit={(event) => void onSubmit(event)}>
      <div class="flex flex-col gap-1.5">
        <DialogTitle class="text-base font-semibold">
          {t("instanceMembersSection.linkToScimTitle", { name: props.target.name })}
        </DialogTitle>
        <DialogDescription class="text-[0.8125rem] text-muted">
          {t("instanceMembersSection.linkToScimCheck", { name: props.target.name })}
        </DialogDescription>
      </div>
      <TextField
        label={t("instanceMembersSection.providerUserName")}
        description={t("instanceMembersSection.providerUserNameHint")}
        required
        value={userName()}
        onValueChange={setUserName}
      />
      <FormError message={error()} />
      <div class="flex justify-end gap-2">
        <DialogClose>{t("common.cancel")}</DialogClose>
        <Button type="submit" variant="solid" disabled={saving()} data-agent-confirm>
          {t("instanceMembersSection.linkToScim")}
        </Button>
      </div>
    </form>
  );
}
