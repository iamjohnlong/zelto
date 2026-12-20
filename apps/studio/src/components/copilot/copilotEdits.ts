import { toast } from "@ui-sdk/solid/toast";
import { useConvexMutation } from "@zelto/convex-solid";
import { createSignal } from "solid-js";
import { announceRestored } from "~/components/entries/restoredValues";
import { t } from "~/i18n";
import { api, type Id } from "~/lib/convex";
import { toAppError } from "~/lib/errors";

/**
 * The Copilot's edits of drafts while the Studio is open, so the entry's editor can mark the
 * fields it changed (EditMark.tsx) and its card and the marks agree on what's undone.
 */
export interface CopilotEdit {
  changeId: string;
  entryId: string;
  locale: string;
  /** The fields it changed, by apiId; Keep takes one off. */
  fields: string[];
}

const [edits, setEdits] = createSignal<CopilotEdit[]>([]);
const [undone, setUndone] = createSignal<Record<string, true>>({});

export function markCopilotEdit(edit: CopilotEdit) {
  setEdits((list) => [...list.filter((other) => other.changeId !== edit.changeId), edit]);
}

/** The newest Copilot edit of a field in an entry's locale that's still marked. */
export function copilotEditOf(entryId: string, locale: string, field: string) {
  return edits().findLast(
    (edit) => edit.entryId === entryId && edit.locale === locale && edit.fields.includes(field),
  );
}

/** Keep: the field stays as the Copilot left it, without the mark. */
export function keepCopilotEdit(changeId: string, field: string) {
  setEdits((list) =>
    list.flatMap((edit) => {
      if (edit.changeId !== changeId) return [edit];
      const fields = edit.fields.filter((other) => other !== field);
      return fields.length > 0 ? [{ ...edit, fields }] : [];
    }),
  );
}

export const isCopilotEditUndone = (changeId: string) => undone()[changeId] === true;

/** Undoes a Copilot edit through the normal write path, and puts the values back in an open editor. */
export function useUndoCopilotEdit() {
  const undo = useConvexMutation(api.agentChanges.undo);
  return async (changeId: string) => {
    try {
      const result = await undo({ changeId: changeId as Id<"draftHistory"> });
      announceRestored({
        entryId: result.entryId,
        locale: result.locale,
        data: result.restored,
        at: Date.now(),
      });
      setUndone((map) => ({ ...map, [changeId]: true }));
      setEdits((list) => list.filter((edit) => edit.changeId !== changeId));
      toast(
        t("agentChangeUndo.agentChangeUndone"),
        result.skipped.length > 0
          ? {
              description: t("agentChangeUndo.keptNewerEditsOf", {
                skipped: result.skipped.join(", "),
              }),
            }
          : undefined,
      );
    } catch (error) {
      toast(t("agentChangeUndo.couldntUndoTheChange"), { description: toAppError(error).message });
    }
  };
}
