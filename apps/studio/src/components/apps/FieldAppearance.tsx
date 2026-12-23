import { toast } from "@ui-sdk/solid/toast";
import { findLocation } from "@zelto/app-sdk/manifest";
import { useConvexMutation } from "@zelto/convex-solid";
import type { FieldDef, ModelDef } from "@zelto/core";
import { SelectField } from "@zelto/ui";
import { createSignal, Show } from "solid-js";
import { FormSection } from "~/components/schema/schemaUi";
import { t } from "~/i18n";
import { api } from "~/lib/convex";
import { toAppError } from "~/lib/errors";
import { useWorkspace } from "~/lib/workspace";
import { useEnvironmentApps } from "./apps";

const BUILT_IN = "builtin";

/**
 * A field's Appearance in the field drawer (docs/APPS.md): its built-in editor or an installed
 * app's field location that takes its type. Saved as soon as it's chosen; the schema itself
 * doesn't change. Shown only when an app could edit the field.
 */
export function FieldAppearance(props: { model: ModelDef; field: FieldDef }) {
  const workspace = useWorkspace();
  const apps = useEnvironmentApps();
  const assign = useConvexMutation(api.apps.assignField);
  const [saving, setSaving] = createSignal(false);
  const candidates = () =>
    apps().installations.filter((app) => {
      const location = findLocation(app.manifest, "field");
      return (
        location?.fieldTypes?.includes(props.field.type) && (!props.field.list || location.lists)
      );
    });
  const current = () =>
    apps().assignments.find(
      (assignment) =>
        assignment.modelId === props.model.id && assignment.fieldId === props.field.id,
    )?.installationId ?? null;
  const options = () => [
    { value: BUILT_IN, label: t("fieldAppearance.builtInEditor") },
    ...candidates().map((app) => ({ value: app._id, label: app.manifest.name })),
  ];

  return (
    <Show when={candidates().length > 0 || current()}>
      <FormSection
        title={t("common.appearance")}
        description={t("fieldAppearance.howEditorsFillInThisField")}
      >
        <div data-agent-confirm={t("fieldAppearance.changesHowEveryoneEditsThisField")}>
          <SelectField
            label={t("fieldAppearance.editor")}
            options={options()}
            value={current() ?? BUILT_IN}
            disabled={saving() || !workspace().permissions.includes("schema:write")}
            onValueChange={(value) => {
              const installation = candidates().find((app) => app._id === value);
              if ((installation?._id ?? null) === current()) return;
              setSaving(true);
              assign({
                environmentId: workspace().environment._id,
                modelId: props.model.id,
                fieldId: props.field.id,
                installationId: installation?._id ?? null,
              })
                .then(() =>
                  toast(
                    installation
                      ? t("fieldAppearance.isEditedWith", {
                          displayName: props.field.displayName,
                          name: installation.manifest.name,
                        })
                      : t("fieldAppearance.usesItsBuiltInEditor", {
                          displayName: props.field.displayName,
                        }),
                  ),
                )
                .catch((error: unknown) =>
                  toast(t("fieldAppearance.couldntChangeTheEditor"), {
                    description: toAppError(error).message,
                  }),
                )
                .finally(() => setSaving(false));
            }}
          />
        </div>
      </FormSection>
    </Show>
  );
}
