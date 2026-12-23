import { useQuery } from "@tanstack/solid-query";
import { createConfirm } from "@ui-sdk/solid/alert-dialog";
import { MenuItem, MenuItemIcon } from "@ui-sdk/solid/menu";
import { toast } from "@ui-sdk/solid/toast";
import { convexQuery, useConvexMutation } from "@zelto/convex-solid";
import { STAGE_API_ID_PATTERN } from "@zelto/core";
import { Badge, Card, FormDrawer, Icon, IconButton, TextField, tableClasses } from "@zelto/ui";
import type { FunctionReturnType } from "convex/server";
import { createSignal, For, Loading, Show } from "solid-js";
import { StageDot } from "~/components/stages/stageParts";
import { t } from "~/i18n";
import { api } from "~/lib/convex";
import { fieldErrorsOf, toAppError } from "~/lib/errors";
import { createForm } from "~/lib/form";
import { useWorkspace } from "~/lib/workspace";
import {
  type Confirmation,
  ConfirmDialog,
  FormError,
  Mono,
  REVEAL_ON_HOVER,
  RowMenu,
  RowsSkeleton,
  SettingsSection,
  ViewOnlyBadge,
} from "./parts";
import { VersionRetentionCard } from "./VersionRetentionCard";

type Stage = FunctionReturnType<typeof api.stages.list>[number];

/** Colors offered for a stage; any `#rrggbb` can be typed too. */
const PALETTE: { color: string; name: string }[] = [
  {
    color: "#64748b",
    get name() {
      return t("stagesSection.slate");
    },
  },
  {
    color: "#2563eb",
    get name() {
      return t("stagesSection.blue");
    },
  },
  {
    color: "#7c3aed",
    get name() {
      return t("stagesSection.violet");
    },
  },
  {
    color: "#db2777",
    get name() {
      return t("stagesSection.pink");
    },
  },
  {
    color: "#dc2626",
    get name() {
      return t("stagesSection.red");
    },
  },
  {
    color: "#d97706",
    get name() {
      return t("stagesSection.amber");
    },
  },
  {
    color: "#16a34a",
    get name() {
      return t("stagesSection.green");
    },
  },
  {
    color: "#0d9488",
    get name() {
      return t("stagesSection.teal");
    },
  },
];

/** The environment's content stages: Draft and Published, plus custom ones like QA. */
export function StagesSection() {
  const workspace = useWorkspace();
  const canEdit = () => workspace().permissions.includes("settings:write");
  return (
    <SettingsSection
      id="stages"
      title={t("common.stages")}
      description={t("stagesSection.editsAlwaysGoToDraftPublishing")}
      actions={
        <Show when={canEdit()} fallback={<ViewOnlyBadge permission="settings:write" />}>
          <StageDrawer />
        </Show>
      }
    >
      <Card flush>
        <Loading fallback={<RowsSkeleton rows={3} />}>
          <StagesTable />
        </Loading>
      </Card>
      {/* How long publishes' versions are kept (PUB-03). */}
      <Loading fallback={<Card title={t("common.versionHistory")}>{null}</Card>}>
        <VersionRetentionCard />
      </Loading>
    </SettingsSection>
  );
}

function StagesTable() {
  const workspace = useWorkspace();
  const environmentId = () => workspace().environment._id;
  const stages = useQuery(() => convexQuery(api.stages.list, { environmentId: environmentId() }));
  const reorder = useConvexMutation(api.stages.reorder);
  const remove = useConvexMutation(api.stages.remove);
  const confirm = createConfirm<Confirmation>();
  const canEdit = () => workspace().permissions.includes("settings:write");

  /** Moves a custom stage one place up or down; Draft stays first. */
  const move = async (index: number, offset: -1 | 1) => {
    const order = stages.data.map((stage) => stage.apiId);
    const target = index + offset;
    const [moved] = order.splice(index, 1);
    if (moved === undefined) return;
    order.splice(target, 0, moved);
    try {
      await reorder({ environmentId: environmentId(), apiIds: order });
    } catch (error) {
      toast(t("stagesSection.couldntReorderTheStages"), { description: toAppError(error).message });
    }
  };

  /** What deleting the stage does; `entries` is null when the caller can't read them all. */
  const consequence = ({ entries, displayName }: Stage) => {
    if (entries === null) return t("stagesSection.entriesInItAreTakenOut");
    if (entries === 0) return t("stagesSection.noEntriesAreInThisStage");
    const count = entries > 100 ? t("stagesSection.moreThan100") : String(entries);
    return t("stagesSection.inTakenOutOfItDrafts", { count, count2: entries, displayName });
  };

  const onRemove = async (stage: Stage) => {
    const confirmed = await confirm({
      title: t("stagesSection.delete", { displayName: stage.displayName }),
      description: consequence(stage),
      action: t("stagesSection.deleteStage"),
    });
    if (!confirmed) return;
    try {
      await remove({ environmentId: environmentId(), apiId: stage.apiId, confirm: true });
      toast(t("stagesSection.stageDeleted"), { description: stage.displayName });
    } catch (error) {
      toast(t("stagesSection.couldntDeleteTheStage"), { description: toAppError(error).message });
    }
  };

  return (
    <div class={tableClasses.scroller}>
      <table class={tableClasses.table} aria-label={t("common.stages")}>
        <thead class={tableClasses.head}>
          <tr>
            <th class={tableClasses.headCell}>{t("common.stage")}</th>
            <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.sm}`}>
              {t("common.apiId")}
            </th>
            <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.md}`}>
              {t("common.entries")}
            </th>
            <th class={tableClasses.headCell}>
              <span class="sr-only">{t("common.actions")}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          <For each={stages.data} keyed={(stage) => stage.apiId}>
            {(stage, index) => (
              <tr class={tableClasses.row}>
                <td class={tableClasses.cell}>
                  <div class="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                    <span class="flex size-7 shrink-0 items-center justify-center rounded-md border border-line bg-canvas">
                      <StageDot color={stage().color} class="size-2.5" />
                    </span>
                    <span class="font-medium">{stage().displayName}</span>
                    <Show when={stage().system}>
                      <Badge>{t("common.system")}</Badge>
                    </Show>
                  </div>
                </td>
                <td class={`${tableClasses.cell} ${tableClasses.hideBelow.sm}`}>
                  <Mono>{stage().apiId}</Mono>
                </td>
                <td
                  class={`${tableClasses.cell} text-[0.8125rem] whitespace-nowrap text-muted ${tableClasses.hideBelow.md}`}
                >
                  {(stage().entries ?? 0) > 100 ? "100+" : (stage().entries ?? "—")}
                </td>
                <td class={`${tableClasses.cell} w-px`}>
                  <Show when={canEdit()}>
                    <div class="flex items-center justify-end gap-1">
                      <div class={`flex items-center gap-0.5 ${REVEAL_ON_HOVER}`}>
                        <Show when={index() > 0}>
                          <IconButton
                            icon="arrowUp"
                            variant="ghost"
                            size="sm"
                            label={t("stagesSection.moveUp", { displayName: stage().displayName })}
                            disabled={index() <= 1}
                            onClick={() => void move(index(), -1)}
                          />
                          <IconButton
                            icon="arrowDown"
                            variant="ghost"
                            size="sm"
                            label={t("stagesSection.moveDown", {
                              displayName: stage().displayName,
                            })}
                            disabled={index() >= stages.data.length - 1}
                            onClick={() => void move(index(), 1)}
                          />
                        </Show>
                        <StageDrawer stage={stage()} />
                      </div>
                      <Show
                        when={!stage().system}
                        fallback={<span class="inline-block size-7" aria-hidden="true" />}
                      >
                        <RowMenu
                          label={t("stagesSection.actionsForStage", {
                            displayName: stage().displayName,
                          })}
                        >
                          <MenuItem
                            destructive
                            aria-label={t("stagesSection.deleteStage2", {
                              displayName: stage().displayName,
                            })}
                            data-agent-confirm={t("stagesSection.deletesTheStageAndTakesEvery")}
                            onSelect={() => void onRemove(stage())}
                          >
                            <MenuItemIcon>
                              <Icon name="trash" class="size-4" />
                            </MenuItemIcon>
                            {t("stagesSection.deleteStage")}
                          </MenuItem>
                        </RowMenu>
                      </Show>
                    </div>
                  </Show>
                </td>
              </tr>
            )}
          </For>
        </tbody>
      </table>
      <ConfirmDialog controller={confirm.controller} />
    </div>
  );
}

interface StageFormValues extends Record<string, unknown> {
  apiId: string;
  displayName: string;
  color: string;
}

/** Adds a stage, or renames and recolors `stage`. A stage's API ID can't change. */
function StageDrawer(props: { stage?: Stage }) {
  const workspace = useWorkspace();
  const create = useConvexMutation(api.stages.create);
  const update = useConvexMutation(api.stages.update);
  const [open, setOpen] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  // The API ID follows the name until it's edited by hand.
  const [apiIdEdited, setApiIdEdited] = createSignal(false);
  const initial = (): StageFormValues => ({
    apiId: props.stage?.apiId ?? "",
    displayName: props.stage?.displayName ?? "",
    color: props.stage?.color ?? "#d97706",
  });

  const form = createForm<StageFormValues>({
    defaultValues: initial(),
    onSubmit: async (values) => {
      const look = { displayName: values.displayName, color: values.color.trim() };
      const environmentId = workspace().environment._id;
      try {
        if (props.stage) {
          await update({ environmentId, apiId: props.stage.apiId, ...look });
          toast(t("stagesSection.stageSaved"), { description: look.displayName });
        } else {
          await create({ environmentId, apiId: values.apiId.trim(), ...look });
          toast(t("stagesSection.stageAdded"), { description: look.displayName });
        }
        setOpen(false);
      } catch (cause) {
        const appError = toAppError(cause);
        const fieldErrors = fieldErrorsOf(appError);
        form.setErrors(fieldErrors);
        setError(Object.keys(fieldErrors).length > 0 ? null : appError.message);
      }
    },
  });
  const apiIdError = () => {
    const apiId = form.values().apiId.trim();
    return apiId && !STAGE_API_ID_PATTERN.test(apiId)
      ? t("stagesSection.upperCaseALetterThenLetters")
      : form.errors().apiId;
  };

  return (
    <FormDrawer
      trigger={props.stage ? t("common.edit") : t("stagesSection.addStage")}
      triggerLabel={
        props.stage
          ? t("stagesSection.editStage", { displayName: props.stage.displayName })
          : undefined
      }
      triggerVariant={props.stage ? "ghost" : "solid"}
      triggerSize={props.stage ? "sm" : "md"}
      title={
        props.stage
          ? t("stagesSection.edit", { displayName: props.stage.displayName })
          : t("stagesSection.addAStage")
      }
      description={
        props.stage
          ? t("stagesSection.aStagesApiIdCantChange")
          : t("stagesSection.addsAStageToTheEnvironment", {
              displayName: workspace().environment.displayName,
            })
      }
      open={open()}
      onOpenChange={(next) => {
        if (next) {
          form.reset(initial());
          form.setErrors({});
          setApiIdEdited(false);
          setError(null);
        }
        setOpen(next);
      }}
      onSubmit={() => void form.submit()}
      submitLabel={props.stage ? t("stagesSection.saveStage") : t("stagesSection.addStage")}
      submitting={form.isSubmitting()}
    >
      <TextField
        label={t("common.name")}
        placeholder="QA"
        value={form.values().displayName}
        error={form.errors().displayName}
        onValueChange={(value) => {
          form.setValue("displayName", value);
          if (!props.stage && !apiIdEdited()) {
            form.setValue(
              "apiId",
              value
                .trim()
                .toUpperCase()
                .replace(/[^A-Z0-9]+/g, "_")
                .replace(/^[^A-Z]+|_+$/g, "")
                .slice(0, 32),
            );
          }
        }}
      />
      <TextField
        label={t("common.apiId")}
        description={t("stagesSection.howTheApisNameTheStage")}
        placeholder="QA"
        disabled={props.stage !== undefined}
        value={form.values().apiId}
        error={apiIdError()}
        onValueChange={(value) => {
          setApiIdEdited(true);
          form.setValue("apiId", value);
        }}
      />
      <fieldset class="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
        <legend class="mb-2 p-0 text-[0.8125rem] font-medium">{t("common.color")}</legend>
        <div class="flex flex-wrap items-center gap-2">
          <For each={PALETTE}>
            {(swatch) => (
              <button
                type="button"
                aria-label={swatch.name}
                title={swatch.name}
                aria-pressed={form.values().color.toLowerCase() === swatch.color ? "true" : "false"}
                class="flex size-7 items-center justify-center rounded-full border border-line bg-surface transition-shadow hover:shadow-sm aria-pressed:border-transparent aria-pressed:ring-2 aria-pressed:ring-brand aria-pressed:ring-offset-2 aria-pressed:ring-offset-surface"
                onClick={() => form.setValue("color", swatch.color)}
              >
                <StageDot color={swatch.color} class="size-4" />
              </button>
            )}
          </For>
        </div>
        <TextField
          label={t("stagesSection.hexColor")}
          placeholder="#d97706"
          value={form.values().color}
          error={form.errors().color}
          onValueChange={(value) => form.setValue("color", value)}
        />
      </fieldset>
      <FormError message={error()} />
    </FormDrawer>
  );
}
