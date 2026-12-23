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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@ui-sdk/solid/select";
import { toast } from "@ui-sdk/solid/toast";
import { convexQuery, useConvexMutation } from "@zelto/convex-solid";
import {
  Avatar,
  Badge,
  Button,
  Card,
  FormDrawer,
  Icon,
  RelativeTime,
  SelectField,
  SwitchField,
  TextField,
  tableClasses,
} from "@zelto/ui";
import { createSignal, For, Loading, Show } from "solid-js";
import { Spinner } from "~/components/Spinner";
import { t } from "~/i18n";
import { Trans } from "~/i18n/Trans";
import { api, type Id } from "~/lib/convex";
import { fieldErrorsOf, toAppError } from "~/lib/errors";
import { createForm, type FormErrors } from "~/lib/form";
import { roleText } from "~/lib/permissionText";
import { useWorkspace } from "~/lib/workspace";
import {
  type Confirmation,
  ConfirmDialog,
  FormError,
  RowMenu,
  RowsSkeleton,
  SettingsSection,
  ViewOnlyBadge,
} from "./parts";

interface InviteLink {
  url: string;
  email: string | null;
  roleName: string;
  /** The link was emailed to `email` (convex/invitations.ts, lib/email.ts). */
  emailed: boolean;
}

/** Roles the caller may hand out: those whose every permission they hold themselves. */
function useGrantableRoles() {
  const workspace = useWorkspace();
  const roles = useQuery(() => convexQuery(api.roles.list, { projectId: workspace().project._id }));
  return () =>
    roles.data.filter((role) =>
      role.permissions.every((permission) =>
        workspace().permissions.some((held) => held === permission),
      ),
    );
}

export function MembersSection() {
  const workspace = useWorkspace();
  const canManage = () => workspace().permissions.includes("members:manage");
  const [link, setLink] = createSignal<InviteLink | null>(null);

  return (
    <SettingsSection
      id="members"
      title={t("common.members")}
      description={t("membersSection.peopleInThisProjectTheirRole")}
      actions={
        <Show when={canManage()} fallback={<ViewOnlyBadge permission="members:manage" />}>
          {/* Waits for whether email is set up: the drawer offers to send the invitation. */}
          <Loading>
            <InviteDrawer onCreated={setLink} />
          </Loading>
        </Show>
      }
    >
      <Card flush>
        <Loading fallback={<RowsSkeleton />}>
          <MembersTable />
        </Loading>
      </Card>
      <Show when={canManage()}>
        <Loading>
          <PendingInvitations />
        </Loading>
      </Show>
      <InviteLinkDialog link={link()} onClose={() => setLink(null)} />
    </SettingsSection>
  );
}

function MembersTable() {
  const workspace = useWorkspace();
  const projectId = () => workspace().project._id;
  const canManage = () => workspace().permissions.includes("members:manage");
  const members = useQuery(() => convexQuery(api.members.list, { projectId: projectId() }));
  const me = useQuery(() => convexQuery(api.instance.me, {}));
  const grantable = useGrantableRoles();
  const changeRole = useConvexMutation(api.members.changeRole);
  const removeMember = useConvexMutation(api.members.remove);
  const confirm = createConfirm<Confirmation>();

  const onChangeRole = async (userId: string, roleId: Id<"roles">) => {
    try {
      await changeRole({ projectId: projectId(), userId, roleId });
      toast(t("membersSection.roleChanged"));
    } catch (error) {
      toast(t("membersSection.couldntChangeTheRole"), { description: toAppError(error).message });
    }
  };
  const onRemove = async (userId: string, name: string) => {
    const leaving = userId === me.data.userId;
    const confirmed = await confirm(
      leaving
        ? {
            title: t("membersSection.leaveThisProject"),
            description: t("membersSection.youLoseAccessUntilSomeoneInvites"),
            action: t("membersSection.leave"),
          }
        : {
            title: t("membersSection.remove", { name }),
            description: t("membersSection.theyLoseAccessToThisProject"),
            action: t("common.remove"),
          },
    );
    if (!confirmed) return;
    try {
      await removeMember({ projectId: projectId(), userId });
      toast(leaving ? t("membersSection.youLeftTheProject") : t("membersSection.memberRemoved"), {
        description: name,
      });
    } catch (error) {
      toast(t("membersSection.couldntRemoveTheMember"), { description: toAppError(error).message });
    }
  };

  return (
    <div class={tableClasses.scroller}>
      <table class={tableClasses.table} aria-label={t("common.members")}>
        <thead class={tableClasses.head}>
          <tr>
            <th class={tableClasses.headCell}>{t("common.member")}</th>
            <th class={tableClasses.headCell}>{t("common.role")}</th>
            <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.sm}`}>
              {t("membersSection.joined")}
            </th>
            <th class={tableClasses.headCell}>
              <span class="sr-only">{t("common.actions")}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          <For each={members.data} keyed={(member) => member.userId}>
            {(member) => {
              const name = () => member().username ?? t("common.unknownUser");
              const isMe = () => member().userId === me.data.userId;
              // A member can be managed when the caller holds everything their role grants.
              const manageable = () =>
                canManage() && grantable().some((role) => role._id === member().roleId);
              return (
                <tr class={tableClasses.row}>
                  <td class={tableClasses.cell}>
                    <div class="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                      <Avatar name={name()} size="md" />
                      <span class="font-medium wrap-anywhere">{name()}</span>
                      <Show when={isMe()}>
                        <Badge>{t("membersSection.you")}</Badge>
                      </Show>
                    </div>
                  </td>
                  <td class={tableClasses.cell}>
                    <Show
                      when={manageable()}
                      fallback={<span class="text-[0.8125rem]">{roleText(member().roleName)}</span>}
                    >
                      <Select<string>
                        items={grantable().map((role) => ({
                          value: role._id,
                          label: roleText(role.name),
                        }))}
                        value={member().roleId}
                        onValueChange={(value) => {
                          const roleId = grantable().find((role) => role._id === value)?._id;
                          if (roleId && roleId !== member().roleId) {
                            void onChangeRole(member().userId, roleId);
                          }
                        }}
                        itemToLabel={(id) =>
                          grantable().find((role) => role._id === id)?.name ??
                          roleText(member().roleName)
                        }
                      >
                        <SelectTrigger
                          aria-label={t("membersSection.roleOf", { name: name() })}
                          class="h-8 min-w-32"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <For each={grantable()} keyed={(role) => role._id}>
                            {(role) => (
                              <SelectItem value={role()._id}>{roleText(role().name)}</SelectItem>
                            )}
                          </For>
                        </SelectContent>
                      </Select>
                    </Show>
                  </td>
                  <td
                    class={`${tableClasses.cell} text-[0.8125rem] text-muted ${tableClasses.hideBelow.sm}`}
                  >
                    <RelativeTime time={member().joinedAt} />
                  </td>
                  <td class={`${tableClasses.cell} w-px`}>
                    <Show when={isMe() || manageable()}>
                      <div class="flex justify-end">
                        <RowMenu label={t("membersSection.actionsFor", { name: name() })}>
                          <MenuItem
                            destructive
                            aria-label={
                              isMe()
                                ? t("membersSection.leaveTheProject")
                                : t("membersSection.remove2", { name: name() })
                            }
                            onSelect={() => void onRemove(member().userId, name())}
                          >
                            <MenuItemIcon>
                              <Icon name={isMe() ? "logOut" : "trash"} class="size-4" />
                            </MenuItemIcon>
                            {isMe()
                              ? t("membersSection.leaveProject")
                              : t("membersSection.removeFromProject")}
                          </MenuItem>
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
      <ConfirmDialog controller={confirm.controller} />
    </div>
  );
}

function PendingInvitations() {
  const workspace = useWorkspace();
  const invitations = useQuery(() =>
    convexQuery(api.invitations.list, { projectId: workspace().project._id }),
  );
  const revoke = useConvexMutation(api.invitations.revoke);
  const confirm = createConfirm<Confirmation>();
  const onRevoke = async (invitationId: Id<"invitations">, label: string) => {
    const confirmed = await confirm({
      title: t("membersSection.revokeTheInvitationForConfirm", { label }),
      description: t("membersSection.theLinkStopsWorkingRightAway"),
      action: t("membersSection.revokeInvitation"),
    });
    if (!confirmed) return;
    try {
      await revoke({ invitationId });
      toast(t("membersSection.invitationRevoked"), { description: label });
    } catch (error) {
      toast(t("membersSection.couldntRevokeTheInvitation"), {
        description: toAppError(error).message,
      });
    }
  };
  return (
    <Show when={invitations.data.length > 0}>
      <Card
        title={t("membersSection.pendingInvitations")}
        description={t("membersSection.linksThatHaventBeenUsedYet")}
        flush
      >
        <div class={tableClasses.scroller}>
          <table class={tableClasses.table} aria-label={t("membersSection.pendingInvitations")}>
            <thead class={tableClasses.head}>
              <tr>
                <th class={tableClasses.headCell}>{t("common.invitation")}</th>
                <th class={tableClasses.headCell}>{t("common.role")}</th>
                <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.md}`}>
                  {t("membersSection.invitedBy")}
                </th>
                <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.sm}`}>
                  {t("common.expires")}
                </th>
                <th class={tableClasses.headCell}>
                  <span class="sr-only">{t("common.actions")}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              <For each={invitations.data} keyed={(invitation) => invitation._id}>
                {(invitation) => {
                  const expired = () => invitation().expiresAt <= Date.now();
                  const label = () => invitation().email ?? t("membersSection.link");
                  return (
                    <tr class={tableClasses.row}>
                      <td class={tableClasses.cell}>
                        <div class="flex items-center gap-2.5">
                          <span class="flex size-8 shrink-0 items-center justify-center rounded-full border border-dashed border-line text-muted">
                            <Icon name={invitation().email ? "send" : "link"} class="size-3.5" />
                          </span>
                          <span class="font-medium">{label()}</span>
                          <Show when={invitation().emailedAt}>
                            <Badge tone="info">{t("membersSection.emailed")}</Badge>
                          </Show>
                        </div>
                      </td>
                      <td class={`${tableClasses.cell} text-[0.8125rem]`}>
                        {roleText(invitation().roleName)}
                      </td>
                      <td
                        class={`${tableClasses.cell} text-[0.8125rem] text-muted ${tableClasses.hideBelow.md}`}
                      >
                        {invitation().invitedBy ?? "—"}
                      </td>
                      <td
                        class={`${tableClasses.cell} text-[0.8125rem] text-muted ${tableClasses.hideBelow.sm}`}
                      >
                        <Show
                          when={!expired()}
                          fallback={<Badge tone="warning">{t("membersSection.expired")}</Badge>}
                        >
                          <RelativeTime time={invitation().expiresAt} />
                        </Show>
                      </td>
                      <td class={`${tableClasses.cell} w-px`}>
                        <div class="flex justify-end">
                          <RowMenu
                            label={t("membersSection.actionsForTheInvitationFor", {
                              label: label(),
                            })}
                          >
                            <MenuItem
                              destructive
                              aria-label={t("membersSection.revokeTheInvitationFor", {
                                label: label(),
                              })}
                              onSelect={() => void onRevoke(invitation()._id, label())}
                            >
                              <MenuItemIcon>
                                <Icon name="x" class="size-4" />
                              </MenuItemIcon>
                              {t("membersSection.revokeInvitation")}
                            </MenuItem>
                          </RowMenu>
                        </div>
                      </td>
                    </tr>
                  );
                }}
              </For>
            </tbody>
          </table>
        </div>
      </Card>
      <ConfirmDialog controller={confirm.controller} />
    </Show>
  );
}

interface InviteFormValues extends Record<string, unknown> {
  email: string;
  roleId: string;
}

function InviteDrawer(props: { onCreated: (link: InviteLink) => void }) {
  const workspace = useWorkspace();
  const grantable = useGrantableRoles();
  const create = useConvexMutation(api.invitations.create);
  const email = useQuery(() => convexQuery(api.notificationEmails.status, {}));
  const [open, setOpen] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [fieldErrors, setFieldErrors] = createSignal<FormErrors>({});
  const [sendEmail, setSendEmail] = createSignal(true);
  const empty = (): InviteFormValues => ({ email: "", roleId: "" });

  const form = createForm<InviteFormValues>({
    defaultValues: empty(),
    onSubmit: async (values) => {
      setError(null);
      setFieldErrors({});
      const role = grantable().find((candidate) => candidate._id === values.roleId);
      if (!role) {
        setFieldErrors({ roleId: t("membersSection.chooseARole") });
        return;
      }
      try {
        const address = values.email.trim();
        const { secret, emailed } = await create({
          projectId: workspace().project._id,
          roleId: role._id,
          ...(address ? { email: address, sendEmail: willSend() } : {}),
        });
        setOpen(false);
        props.onCreated({
          url: `${window.location.origin}/invite/${secret}`,
          email: address || null,
          roleName: roleText(role.name),
          emailed,
        });
      } catch (cause) {
        const appError = toAppError(cause);
        const fields = fieldErrorsOf(appError);
        if (Object.keys(fields).length > 0) setFieldErrors(fields);
        else setError(appError.message);
      }
    },
  });
  /** Whether submitting emails the invitation: an address, email set up, and the switch on. */
  const willSend = () =>
    email.data.configured && sendEmail() && form.values().email.trim().length > 0;

  return (
    <FormDrawer
      trigger={t("membersSection.invitePeople")}
      title={t("membersSection.inviteToTheProject")}
      description={t("membersSection.createsALinkThatAddsOne", { name: workspace().project.name })}
      open={open()}
      onOpenChange={(next) => {
        if (next) {
          form.reset(empty());
          setSendEmail(true);
          setError(null);
          setFieldErrors({});
        }
        setOpen(next);
      }}
      onSubmit={() => void form.submit()}
      submitLabel={
        willSend() ? t("membersSection.sendInvitation") : t("membersSection.createInvitation")
      }
      submitting={form.isSubmitting()}
    >
      <TextField
        label={t("membersSection.emailOptional")}
        description={
          email.data.configured
            ? t("membersSection.whoTheInvitationIsForLeave")
            : t("membersSection.whoTheLinkIsForYou")
        }
        type="email"
        placeholder="name@example.com"
        value={form.values().email}
        error={fieldErrors().email}
        onValueChange={(value) => {
          form.setValue("email", value);
          setFieldErrors(({ email: _cleared, ...rest }) => rest);
        }}
      />
      <Show
        when={email.data.configured}
        fallback={
          <p role="note" class="text-xs text-muted">
            {t("membersSection.emailIsntSetUpOnThis")}
          </p>
        }
      >
        <SwitchField
          label={t("membersSection.sendInvitationEmail")}
          description={t("membersSection.emailsTheLinkToThisAddress")}
          disabled={form.values().email.trim().length === 0}
          checked={sendEmail()}
          onCheckedChange={setSendEmail}
        />
      </Show>
      <Loading fallback={<Spinner />}>
        <SelectField
          label={t("common.role")}
          description={t("membersSection.whatTheyCanDoOnceThey")}
          options={grantable().map((role) => ({ value: role._id, label: roleText(role.name) }))}
          value={form.values().roleId || null}
          error={fieldErrors().roleId}
          onValueChange={(value) => {
            form.setValue("roleId", value ?? "");
            setFieldErrors(({ roleId: _cleared, ...rest }) => rest);
          }}
        />
      </Loading>
      <FormError message={error()} />
    </FormDrawer>
  );
}

function InviteLinkDialog(props: { link: InviteLink | null; onClose: () => void }) {
  const workspace = useWorkspace();
  const mailto = (link: InviteLink) => {
    const subject = t("membersSection.joinOnZelto", { name: workspace().project.name });
    const body = t("membersSection.youreInvitedToAsOpenThis", {
      name: workspace().project.name,
      roleName: roleText(link.roleName),
      url: link.url,
    });
    return `mailto:${encodeURIComponent(link.email ?? "")}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  };
  return (
    <Dialog open={props.link !== null} onOpenChange={(open) => !open && props.onClose()}>
      <DialogBackdrop />
      <DialogContent class="w-full max-w-lg">
        <Show when={props.link}>
          {(link) => (
            <div class="flex flex-col gap-4">
              <div class="flex flex-col gap-1.5">
                <DialogTitle class="text-base font-semibold">
                  {link().emailed
                    ? t("membersSection.invitationSent")
                    : t("membersSection.shareTheInvitation")}
                </DialogTitle>
                <DialogDescription class="text-[0.8125rem] text-muted">
                  <Show
                    when={link().emailed}
                    fallback={t("membersSection.whoeverOpensThisLinkAndSigns", {
                      roleName: roleText(link().roleName),
                    })}
                  >
                    <Trans
                      message="membersSection.weEmailedTheLinkToThey"
                      values={{ email: link().email, roleName: roleText(link().roleName) }}
                      tags={{
                        span: (children) => <span class="font-medium text-ink">{children}</span>,
                      }}
                    />
                  </Show>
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
                <Show when={link().email && !link().emailed}>
                  <a
                    data-slot="button"
                    class="inline-flex items-center gap-1.5"
                    href={mailto(link())}
                  >
                    <Icon name="send" class="size-3.5" />
                    {t("membersSection.sendByEmail")}
                  </a>
                </Show>
                <DialogClose data-variant="solid">{t("common.done")}</DialogClose>
              </div>
            </div>
          )}
        </Show>
      </DialogContent>
    </Dialog>
  );
}
