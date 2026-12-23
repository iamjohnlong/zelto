import { useQuery } from "@tanstack/solid-query";
import { createConfirm } from "@ui-sdk/solid/alert-dialog";
import { MenuItem, MenuItemIcon } from "@ui-sdk/solid/menu";
import { toast } from "@ui-sdk/solid/toast";
import { convexQuery, useConvexMutation } from "@zelto/convex-solid";
import { FREEZE_ACTION_LABELS, FREEZE_ACTIONS, type FreezeAction, freezeActive } from "@zelto/core";
import {
  Badge,
  Card,
  DateTimeField,
  EmptyState,
  FormDrawer,
  Icon,
  MultiSelectField,
  TextField,
  tableClasses,
} from "@zelto/ui";
import { createSignal, For, Loading, Show } from "solid-js";
import { createClock, type Freeze, formatFreezeTime } from "~/components/freeze/Freeze";
import { t } from "~/i18n";
import { api } from "~/lib/convex";
import { fieldErrorsOf, toAppError } from "~/lib/errors";
import { createForm } from "~/lib/form";
import { roleText } from "~/lib/permissionText";
import { useWorkspace } from "~/lib/workspace";
import {
  type Confirmation,
  ConfirmDialog,
  FormError,
  FormGroup,
  REVEAL_ON_HOVER,
  RowMenu,
  RowsSkeleton,
  SettingsSection,
  ViewOnlyBadge,
} from "./parts";

type FreezeState = "active" | "scheduled" | "ended";

const STATE_BADGES: Record<FreezeState, { label: string; tone: "warning" | "info" | "neutral" }> = {
  active: {
    get label() {
      return t("freezeSection.active");
    },
    tone: "warning",
  },
  scheduled: {
    get label() {
      return t("common.scheduled");
    },
    tone: "info",
  },
  ended: {
    get label() {
      return t("freezeSection.ended");
    },
    tone: "neutral",
  },
};

/** Active freezes first, then those to come (soonest first), then past ones (latest first). */
const STATE_ORDER: Record<FreezeState, number> = { active: 0, scheduled: 1, ended: 2 };

/** The environment's content freezes: create, edit, end and delete them; active ones stand out. */
export function FreezeSection() {
  const workspace = useWorkspace();
  const freezes = useQuery(() =>
    convexQuery(api.freezes.list, { environmentId: workspace().environment._id }),
  );
  const end = useConvexMutation(api.freezes.end);
  const remove = useConvexMutation(api.freezes.remove);
  const confirm = createConfirm<Confirmation>();
  const now = createClock();
  const canWrite = () => workspace().permissions.includes("settings:write");
  const stateOf = (freeze: Freeze): FreezeState =>
    freezeActive(freeze, now()) ? "active" : freeze.startsAt > now() ? "scheduled" : "ended";
  const sorted = () =>
    [...freezes.data].sort(
      (a, b) =>
        STATE_ORDER[stateOf(a)] - STATE_ORDER[stateOf(b)] ||
        (stateOf(a) === "scheduled" ? a.startsAt - b.startsAt : b.startsAt - a.startsAt),
    );
  const modelNames = (freeze: Freeze) =>
    freeze.modelIds.length === 0
      ? t("freezeSection.allModels")
      : freeze.modelIds
          .map(
            (id) => workspace().snapshot.models.find((model) => model.id === id)?.displayName ?? id,
          )
          .join(", ");
  const stageNames = (freeze: Freeze) =>
    freeze.stages
      .map(
        (apiId) =>
          workspace().environment.stages.find((stage) => stage.apiId === apiId)?.displayName ??
          apiId,
      )
      .join(", ");

  const onEnd = async (freeze: Freeze) => {
    try {
      await end({ freezeId: freeze._id });
      toast(t("freezeSection.freezeEnded"), { description: freeze.name });
    } catch (error) {
      toast(t("freezeSection.couldntEndTheFreeze"), { description: toAppError(error).message });
    }
  };
  const onDelete = async (freeze: Freeze) => {
    const confirmed = await confirm({
      title: t("freezeSection.delete", { name: freeze.name }),
      description:
        stateOf(freeze) === "active"
          ? t("freezeSection.itStopsBlockingChangesAtOnce")
          : t("freezeSection.itsNoLongerListedHereThe"),
      action: t("freezeSection.deleteFreeze"),
    });
    if (!confirmed) return;
    try {
      await remove({ freezeId: freeze._id });
      toast(t("freezeSection.freezeDeleted"), { description: freeze.name });
    } catch (error) {
      toast(t("freezeSection.couldntDeleteTheFreeze"), { description: toAppError(error).message });
    }
  };

  return (
    <SettingsSection
      id="content-freeze"
      title={t("common.contentFreeze")}
      description={t("freezeSection.blockEditingPublishingOrUnpublishingFor")}
      actions={
        <Show when={canWrite()} fallback={<ViewOnlyBadge permission="settings:write" />}>
          <FreezeDrawer />
        </Show>
      }
    >
      <Card flush>
        <Loading fallback={<RowsSkeleton />}>
          <Show
            when={freezes.data.length > 0}
            fallback={
              <EmptyState
                icon="snowflake"
                title={t("freezeSection.noFreezes")}
                description={t("freezeSection.addOneToStopChangesGoing")}
              />
            }
          >
            <div class={tableClasses.scroller}>
              <table class={tableClasses.table} aria-label={t("common.contentFreezes")}>
                <thead class={tableClasses.head}>
                  <tr>
                    <th class={tableClasses.headCell}>{t("freezeSection.freeze")}</th>
                    <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.md}`}>
                      {t("freezeSection.blocks")}
                    </th>
                    <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.sm}`}>
                      {t("common.when")}
                    </th>
                    <th class={tableClasses.headCell}>
                      <span class="sr-only">{t("common.actions")}</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <For each={sorted()}>
                    {(freeze) => (
                      <tr
                        class={`${tableClasses.row} ${stateOf(freeze) === "active" ? "bg-amber-50/70 dark:bg-amber-400/[0.06]" : ""}`}
                      >
                        <td class={`${tableClasses.cell} max-w-72`}>
                          <div class="flex items-center gap-2.5">
                            <span
                              class={`flex size-7 shrink-0 items-center justify-center rounded-md border ${
                                stateOf(freeze) === "active"
                                  ? "border-amber-300/70 bg-amber-100 text-amber-700 dark:border-amber-400/30 dark:bg-amber-400/15 dark:text-amber-300"
                                  : "border-line bg-canvas text-muted"
                              }`}
                            >
                              <Icon name="snowflake" class="size-3.5" />
                            </span>
                            <div class="flex min-w-0 flex-col">
                              <span class="flex items-center gap-2">
                                <span class="truncate font-medium">{freeze.name}</span>
                                <Badge tone={STATE_BADGES[stateOf(freeze)].tone}>
                                  {STATE_BADGES[stateOf(freeze)].label}
                                </Badge>
                              </span>
                              <span class="truncate text-xs text-muted" title={modelNames(freeze)}>
                                {modelNames(freeze)}
                              </span>
                            </div>
                          </div>
                        </td>
                        <td class={`${tableClasses.cell} ${tableClasses.hideBelow.md}`}>
                          <div class="flex flex-col gap-0.5">
                            <span class="text-[0.8125rem]">
                              {freeze.actions
                                .map((action) => FREEZE_ACTION_LABELS[action])
                                .join(", ")}
                            </span>
                            <span class="text-xs text-muted">
                              {freeze.stages.length > 0
                                ? t("freezeSection.to", { stageNames: stageNames(freeze) })
                                : t("common.everyStage")}
                              <Show when={freeze.exemptRoleKeys.length > 0}>
                                {t("freezeSection.canOverride", {
                                  count: freeze.exemptRoleKeys.length,
                                })}
                              </Show>
                            </span>
                          </div>
                        </td>
                        <td
                          class={`${tableClasses.cell} whitespace-nowrap text-[0.8125rem] ${tableClasses.hideBelow.sm}`}
                        >
                          {formatFreezeTime(freeze.startsAt)}
                          <span class="text-muted"> → </span>
                          {freeze.endsAt === undefined
                            ? t("freezeSection.untilEnded")
                            : formatFreezeTime(freeze.endsAt)}
                        </td>
                        <td class={`${tableClasses.cell} w-px`}>
                          <div class="flex items-center justify-end gap-1">
                            <Show when={canWrite() && stateOf(freeze) !== "ended"}>
                              <div class={REVEAL_ON_HOVER}>
                                <FreezeDrawer freeze={freeze} />
                              </div>
                            </Show>
                            <Show when={canWrite()}>
                              <RowMenu
                                label={t("freezeSection.actionsForFreeze", { name: freeze.name })}
                              >
                                <Show when={stateOf(freeze) !== "ended"}>
                                  <MenuItem
                                    data-agent-confirm={t(
                                      "freezeSection.theFreezeNoLongerBlocksChanges",
                                    )}
                                    onSelect={() => void onEnd(freeze)}
                                  >
                                    <MenuItemIcon>
                                      <Icon name="check" class="size-4" />
                                    </MenuItemIcon>
                                    {stateOf(freeze) === "active"
                                      ? t("freezeSection.endNow")
                                      : t("common.cancel")}
                                  </MenuItem>
                                </Show>
                                <MenuItem
                                  destructive
                                  aria-label={t("freezeSection.deleteFreeze2", {
                                    name: freeze.name,
                                  })}
                                  onSelect={() => void onDelete(freeze)}
                                >
                                  <MenuItemIcon>
                                    <Icon name="trash" class="size-4" />
                                  </MenuItemIcon>
                                  {t("freezeSection.deleteFreeze")}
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

interface FreezeValues extends Record<string, unknown> {
  name: string;
  actions: string[];
  modelIds: string[];
  stages: string[];
  startsAt: string | null;
  endsAt: string | null;
  exemptRoleKeys: string[];
}

const toIso = (time: number | undefined) =>
  time === undefined ? null : new Date(time).toISOString();

/** Adds a freeze, or edits `freeze`. */
function FreezeDrawer(props: { freeze?: Freeze }) {
  const workspace = useWorkspace();
  const create = useConvexMutation(api.freezes.create);
  const update = useConvexMutation(api.freezes.update);
  const roles = useQuery(() => convexQuery(api.roles.list, { projectId: workspace().project._id }));
  const [open, setOpen] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);

  const initialValues = (): FreezeValues => ({
    name: props.freeze?.name ?? "",
    actions: props.freeze?.actions ?? ["publish"],
    modelIds: props.freeze?.modelIds ?? [],
    stages: props.freeze?.stages ?? [],
    startsAt: toIso(props.freeze?.startsAt),
    endsAt: toIso(props.freeze?.endsAt),
    exemptRoleKeys: props.freeze?.exemptRoleKeys ?? [],
  });

  const form = createForm<FreezeValues>({
    defaultValues: initialValues(),
    onSubmit: async (values) => {
      const fields = {
        name: values.name,
        actions: FREEZE_ACTIONS.filter((action) => values.actions.includes(action)),
        modelIds: values.modelIds,
        stages: values.stages,
        exemptRoleKeys: values.exemptRoleKeys,
        ...(values.startsAt ? { startsAt: Date.parse(values.startsAt) } : {}),
        ...(values.endsAt ? { endsAt: Date.parse(values.endsAt) } : {}),
      };
      try {
        if (props.freeze) await update({ freezeId: props.freeze._id, ...fields });
        else await create({ environmentId: workspace().environment._id, ...fields });
        toast(props.freeze ? t("freezeSection.freezeSaved") : t("freezeSection.freezeAdded"), {
          description: values.name,
        });
        setOpen(false);
      } catch (cause) {
        const appError = toAppError(cause);
        const fieldErrors = fieldErrorsOf(appError);
        form.setErrors(fieldErrors);
        setError(Object.keys(fieldErrors).length > 0 ? null : appError.message);
      }
    },
  });

  return (
    <FormDrawer
      trigger={props.freeze ? t("common.edit") : t("freezeSection.addFreeze")}
      triggerLabel={
        props.freeze ? t("freezeSection.editFreeze", { name: props.freeze.name }) : undefined
      }
      triggerVariant={props.freeze ? "ghost" : "solid"}
      triggerSize={props.freeze ? "sm" : "md"}
      title={
        props.freeze
          ? t("freezeSection.edit", { name: props.freeze.name })
          : t("freezeSection.addContentFreeze")
      }
      description={t("freezeSection.whileItsInForceTheBlocked")}
      open={open()}
      onOpenChange={(next) => {
        if (next) {
          form.reset(initialValues());
          setError(null);
        }
        setOpen(next);
      }}
      onSubmit={() => void form.submit()}
      submitLabel={props.freeze ? t("freezeSection.saveFreeze") : t("freezeSection.addFreeze")}
      submitting={form.isSubmitting()}
    >
      <FormGroup title={t("freezeSection.freeze")}>
        <TextField
          label={t("common.name")}
          placeholder={t("freezeSection.launchFreeze")}
          value={form.values().name}
          error={form.errors().name}
          onValueChange={(value) => form.setValue("name", value)}
        />
        <MultiSelectField
          label={t("freezeSection.block")}
          options={FREEZE_ACTIONS.map((action: FreezeAction) => ({
            value: action,
            label:
              action === "edit"
                ? t("freezeSection.editingDraftsCreateEditDelete")
                : FREEZE_ACTION_LABELS[action],
          }))}
          value={form.values().actions}
          error={form.errors().actions}
          onValueChange={(value) => form.setValue("actions", value)}
        />
        <MultiSelectField
          label={t("common.models")}
          description={t("freezeSection.leaveEmptyToFreezeEveryModel")}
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
          description={t("freezeSection.publishingToAndUnpublishingFromThese")}
          placeholder={t("common.everyStage")}
          options={workspace()
            .environment.stages.filter((stage) => stage.apiId !== "DRAFT")
            .map((stage) => ({ value: stage.apiId, label: stage.displayName }))}
          value={form.values().stages}
          error={form.errors().stages}
          onValueChange={(value) => form.setValue("stages", value)}
        />
      </FormGroup>
      <FormGroup title={t("common.when")} description={t("freezeSection.inYourTimeZone")}>
        <DateTimeField
          label={t("freezeSection.starts")}
          description={t("freezeSection.leaveEmptyToStartNow")}
          value={form.values().startsAt}
          error={form.errors().startsAt}
          onValueChange={(value) => form.setValue("startsAt", value)}
        />
        <DateTimeField
          label={t("freezeSection.ends")}
          description={t("freezeSection.leaveEmptyToKeepItUntil")}
          value={form.values().endsAt}
          error={form.errors().endsAt}
          onValueChange={(value) => form.setValue("endsAt", value)}
        />
      </FormGroup>
      <FormGroup
        title={t("freezeSection.exceptions")}
        description={t("freezeSection.membersWithTheseRolesMayOverride")}
      >
        <Loading fallback={null}>
          <MultiSelectField
            label={t("freezeSection.rolesThatCanOverride")}
            placeholder={t("freezeSection.nobody")}
            options={roles.data.map((role) => ({ value: role.key, label: roleText(role.name) }))}
            value={form.values().exemptRoleKeys}
            error={form.errors().exemptRoleKeys}
            onValueChange={(value) => form.setValue("exemptRoleKeys", value)}
          />
        </Loading>
      </FormGroup>
      <FormError message={error()} />
    </FormDrawer>
  );
}
