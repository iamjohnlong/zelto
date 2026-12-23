import { toast } from "@ui-sdk/solid/toast";
import { t } from "~/i18n";
import type { Id } from "~/lib/convex";
import { toAppError } from "~/lib/errors";

/**
 * The toast after deleting entries: they're in the trash, and Undo restores them, published ones
 * published again when `published` (the member may publish). `restore` is `api.trash.restore` as
 * a mutation.
 */
export function toastMovedToTrash(
  entryIds: readonly Id<"entries">[],
  restore: (args: { entryId: Id<"entries">; published: boolean }) => Promise<unknown>,
  published: boolean,
): void {
  if (entryIds.length === 0) return;
  toast(t("trashToast.entriesMovedToTheTrash", { count: entryIds.length }), {
    description: t("trashToast.restoreFromTheTrashLaterOr"),
    action: {
      label: t("common.undo"),
      onAction: async () => {
        try {
          for (const entryId of entryIds) await restore({ entryId, published });
          toast(t("trashToast.entriesRestored", { count: entryIds.length }));
        } catch (error) {
          toast(t("trashToast.couldntRestore"), { description: toAppError(error).message });
        }
      },
    },
  });
}
