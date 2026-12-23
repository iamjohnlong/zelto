import type { AppManifest } from "@zelto/app-sdk/manifest";
import { Icon } from "@zelto/ui";
import { Show } from "solid-js";

/** An app's icon from its manifest, or a generic tile. */
export function AppIcon(props: { manifest: Pick<AppManifest, "icon" | "name"> }) {
  return (
    <Show
      when={props.manifest.icon}
      fallback={
        <span class="flex size-8 shrink-0 items-center justify-center rounded-lg border border-line bg-brand-soft text-brand">
          <Icon name="appWindow" class="size-4" />
        </span>
      }
    >
      {(icon) => (
        <img
          src={icon()}
          alt=""
          referrerpolicy="no-referrer"
          class="size-8 shrink-0 rounded-lg border border-line bg-surface object-contain p-1"
        />
      )}
    </Show>
  );
}
