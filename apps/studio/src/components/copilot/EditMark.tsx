import { Icon } from "@zelto/ui";
import { createSignal, Show } from "solid-js";
import { t } from "~/i18n";
import { useWorkspace } from "~/lib/workspace";
import { copilotEditOf, keepCopilotEdit, useUndoCopilotEdit } from "./copilotEdits";

/**
 * Beside a field in the entry's editor: the Copilot just changed it (copilotEdits.ts). Undo puts
 * back every field of that change; Keep takes the mark off this one.
 */
export function CopilotEditMark(props: { entryId: string; locale: string; field: string }) {
  const workspace = useWorkspace();
  const undo = useUndoCopilotEdit();
  const [busy, setBusy] = createSignal(false);
  const edit = () => copilotEditOf(props.entryId, props.locale, props.field);
  const canUndo = () => workspace().permissions.some((held) => held === "content:update");
  return (
    <Show when={edit()}>
      {(current) => (
        <span class="inline-flex items-center gap-0.5 rounded-md bg-brand-soft ps-1.5 text-[11px] text-brand">
          <Icon name="sparkles" class="size-3" />
          <span class="pe-1">{t("copilotEdits.changedThis")}</span>
          <Show when={canUndo()}>
            <button
              type="button"
              class="rounded px-1.5 py-0.5 font-medium transition-colors hover:bg-brand/10 disabled:opacity-50"
              disabled={busy()}
              onClick={async () => {
                setBusy(true);
                await undo(current().changeId);
                setBusy(false);
              }}
            >
              {t("common.undo")}
            </button>
          </Show>
          <button
            type="button"
            class="rounded px-1.5 py-0.5 font-medium transition-colors hover:bg-brand/10"
            onClick={() => keepCopilotEdit(current().changeId, props.field)}
          >
            {t("copilotEdits.keep")}
          </button>
        </span>
      )}
    </Show>
  );
}
