import {
  Dialog,
  DialogBackdrop,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/solid/dialog";
import type { DialogSize } from "@zelto/app-sdk/protocol";
import { IconButton } from "@zelto/ui";
import { For, Show } from "solid-js";
import { AssetPicker } from "~/components/assets/AssetField";
import { EntryPicker } from "~/components/entries/EntryPicker";
import { t } from "~/i18n";
import { useWorkspace } from "~/lib/workspace";
import { AppFrame } from "./AppFrame";
import { AppIcon } from "./AppIcon";
import {
  assetPick,
  closeAppDialog,
  dialogs,
  entryPick,
  settleAssetPick,
  settleEntryPick,
} from "./overlays";

const DIALOG_WIDTH: Record<DialogSize, string> = {
  small: "max-w-md",
  medium: "max-w-2xl",
  large: "max-w-5xl",
};

/**
 * Dialogs and pickers apps open (components/apps/overlays.ts), above whatever page the app is
 * on. Mounted once in the project layout.
 */
export function AppOverlays() {
  const workspace = useWorkspace();
  return (
    <>
      <For each={dialogs()} keyed={(dialog) => dialog.key}>
        {(dialog) => (
          <Dialog
            open
            onOpenChange={(open) => {
              if (!open) closeAppDialog(dialog().key, null);
            }}
          >
            <DialogBackdrop />
            <DialogContent
              class={`flex max-h-[90dvh] w-full flex-col gap-3 overflow-hidden ${DIALOG_WIDTH[dialog().size]}`}
            >
              <div class="flex items-center gap-3">
                <AppIcon manifest={dialog().app.manifest} />
                <div class="flex min-w-0 flex-1 flex-col gap-0.5">
                  <DialogTitle class="truncate text-base font-semibold">
                    {dialog().title}
                  </DialogTitle>
                  {/* Always the app's own name, since an app writes its dialogs' titles. */}
                  <DialogDescription class="truncate text-xs text-muted">
                    {t("appOverlays.fromTheApp", { name: dialog().app.manifest.name })}
                  </DialogDescription>
                </div>
                <IconButton
                  icon="x"
                  variant="ghost"
                  size="sm"
                  label={t("common.close")}
                  onClick={() => closeAppDialog(dialog().key, null)}
                />
              </div>
              <div class="min-h-0 overflow-y-auto">
                <AppFrame
                  app={dialog().app}
                  location={dialog().location}
                  path={dialog().path}
                  title={dialog().title}
                  locale={dialog().locale}
                  context={() => ({
                    ...dialog().context,
                    dialog: { params: dialog().params },
                  })}
                  handlers={{
                    ...dialog().handlers,
                    "dialog.close": ({ result }) => {
                      closeAppDialog(dialog().key, result ?? null);
                      return null;
                    },
                  }}
                />
              </div>
            </DialogContent>
          </Dialog>
        )}
      </For>
      <Show when={entryPick()}>
        {(request) => (
          <EntryPicker
            open
            onOpenChange={(open) => {
              if (!open) settleEntryPick([]);
            }}
            title={request().title}
            modelIds={request().modelIds}
            locale={workspace().environment.defaultLocale}
            multiple={request().multiple}
            excludeIds={[]}
            onPick={(entryIds) => settleEntryPick(entryIds)}
          />
        )}
      </Show>
      <Show when={assetPick()}>
        {(request) => (
          <AssetPicker
            open
            onOpenChange={(open) => {
              if (!open) settleAssetPick([]);
            }}
            title={request().title}
            allowedMimeTypes={request().mimeTypes}
            multiple={request().multiple}
            onPick={(assetIds) => settleAssetPick(assetIds)}
          />
        )}
      </Show>
    </>
  );
}
