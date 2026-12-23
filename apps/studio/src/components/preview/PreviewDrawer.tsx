import { useQuery } from "@tanstack/solid-query";
import { Link } from "@tanstack/solid-router";
import {
  Drawer,
  DrawerBackdrop,
  DrawerClose,
  DrawerContent,
  DrawerHandle,
  DrawerTitle,
  DrawerTrigger,
} from "@ui-sdk/solid/drawer";
import {
  Menu,
  MenuContent,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuTrigger,
} from "@ui-sdk/solid/menu";
import {
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
} from "@ui-sdk/solid/segmented-control";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@ui-sdk/solid/select";
import { toast } from "@ui-sdk/solid/toast";
import { convexQuery, useConvexMutation } from "@zelto/convex-solid";
import { type ModelDef, resolvePreviewUrl } from "@zelto/core";
import { Button, EmptyState, Icon, IconButton, Skeleton } from "@zelto/ui";
import { createEffect, createSignal, For, Loading, onCleanup, onSettled, Show } from "solid-js";
import { locale, t } from "~/i18n";
import { Trans } from "~/i18n/Trans";
import { api } from "~/lib/convex";
import { toAppError } from "~/lib/errors";
import { createPreviewToken } from "~/lib/preview";
import { useWorkspace } from "~/lib/workspace";
import {
  createPreviewBridge,
  editingContext,
  type FocusRequest,
  type VisualEditingLink,
} from "./visualEditing";

type Device = "desktop" | "tablet" | "mobile";
const DEVICE_WIDTHS: Record<Device, string> = { desktop: "100%", tablet: "768px", mobile: "390px" };

/** The frame's outline at the device's width while the preview starts: a page in placeholders. */
function FrameSkeleton(props: { width: string; label?: string }) {
  return (
    <div
      role="status"
      style={{ width: props.width }}
      class="flex h-full max-w-full flex-col gap-4 rounded-lg border border-line bg-surface p-6 shadow-sm"
    >
      <span class="sr-only">{props.label ?? t("common.loading")}</span>
      <Skeleton class="h-5 w-1/3" />
      <Skeleton class="h-40 w-full rounded-lg" />
      <Skeleton class="h-3.5 w-11/12" />
      <Skeleton class="h-3.5 w-4/5" />
      <Skeleton class="h-3.5 w-2/3" />
    </div>
  );
}

const SHARE_DURATIONS = [
  {
    value: "1",
    get label() {
      return t("previewDrawer.for1Hour");
    },
  },
  {
    value: "24",
    get label() {
      return t("previewDrawer.for1Day");
    },
  },
  {
    value: "168",
    get label() {
      return t("previewDrawer.for7Days");
    },
  },
];

/**
 * Where the preview rests: half the screen, with the editor above it still usable (edit, save,
 * watch the preview change), or nearly the whole screen.
 */
const SNAP_POINTS = [0.5, 1];

interface PreviewProps {
  model: ModelDef;
  entry: { id: string; data: Record<string, unknown> };
  locale: string;
  title: string;
  /** Visual editing: the editor the preview's clicks focus (components/preview/visualEditing.ts). */
  visual: VisualEditingLink;
  /** Opens a field of another entry, or of this one in another locale, clicked in the preview. */
  onOpenEntry: (target: FocusRequest) => void;
}

/**
 * The entry as the frontend shows it, in a sheet that slides up from the bottom: the model's
 * preview URL with a preview token, framed as a desktop, tablet or phone. The frontend reads
 * drafts through a live subscription, so a saved draft appears without reloading the frame.
 * The trigger is the editor's Preview button; `open` is the page's `preview` search parameter.
 */
export function PreviewDrawer(
  props: PreviewProps & { open: boolean; onOpenChange: (open: boolean) => void },
) {
  // The sheet measures the page when it opens. Opened during the page's first render (a URL
  // with `preview=true`), it measured a page not laid out yet and stayed a header-high strip;
  // so it opens once the editor around it has settled in the document.
  const [mounted, setMounted] = createSignal(false);
  onSettled(() => {
    setMounted(true);
  });
  return (
    <Drawer
      side="bottom"
      open={props.open && mounted()}
      onOpenChange={(open) => props.onOpenChange(open)}
      snapPoints={SNAP_POINTS}
      modalAbove={SNAP_POINTS[0]}
    >
      {/* Icon only while the entry editor's bar is narrow. */}
      <DrawerTrigger
        aria-label={t("common.preview")}
        title={t("common.preview")}
        class="@max-2xl/editor:px-2"
      >
        <Icon name="eye" />
        <span class="@max-2xl/editor:hidden">{t("common.preview")}</span>
      </DrawerTrigger>
      <DrawerBackdrop class="bg-black/30" />
      {/* --drawer-progress is registered with `inherits: false`, so the sheet copies it into a
          variable its children can read. */}
      <DrawerContent class="h-[calc(100dvh-4rem)] max-h-none max-w-none gap-0 overflow-hidden rounded-t-2xl p-0 [--sheet-shown:var(--drawer-progress)]">
        {/* Sized to the part of the sheet on screen, so the frame never runs below the fold. */}
        <div class="flex h-[calc(var(--sheet-shown,1)*100%)] min-h-0 flex-col">
          <DrawerHandle
            aria-label={t("previewDrawer.resizePreview")}
            class="mx-auto mt-2 h-1 w-10 shrink-0 cursor-grab rounded-full border-0 bg-zinc-300 p-0 hover:bg-zinc-400 dark:bg-zinc-700 dark:hover:bg-zinc-600"
          />
          {/* Its own boundary: the sheet opens at once, and its URLs and token load inside. */}
          <Loading fallback={<PreviewPanelSkeleton />}>
            <PreviewPanel {...props} />
          </Loading>
        </div>
      </DrawerContent>
    </Drawer>
  );
}

/** The sheet's body while its preview URLs load: the header's title and controls, then the frame. */
function PreviewPanelSkeleton() {
  return (
    <>
      <div class="flex flex-wrap items-center gap-2 border-b border-line px-4 pt-1.5 pb-3">
        <DrawerTitle class="me-2 flex min-w-0 items-center gap-2 text-sm font-semibold">
          <Icon name="eye" class="size-4 shrink-0 text-muted" />
          {t("common.preview")}
        </DrawerTitle>
        <div class="ms-auto flex items-center gap-2">
          <Skeleton class="h-8 w-52" />
          <Skeleton class="hidden h-8 w-72 sm:block" />
          <DrawerClose
            render={(closeProps) => (
              <IconButton
                {...closeProps}
                icon="x"
                variant="ghost"
                size="sm"
                label={t("common.close")}
              />
            )}
          />
        </div>
      </div>
      <div class="flex min-h-0 flex-1 justify-center overflow-auto bg-canvas p-4">
        <FrameSkeleton width="100%" />
      </div>
    </>
  );
}

/** The sheet's body; created when the sheet opens, which is when a preview token is fetched. */
function PreviewPanel(props: PreviewProps) {
  const workspace = useWorkspace();
  const urls = useQuery(() =>
    convexQuery(api.previews.listUrls, { environmentId: workspace().environment._id }),
  );
  const shareLink = useConvexMutation(api.previews.shareLink);
  const token = createPreviewToken();
  const [selectedId, setSelectedId] = createSignal<string | null>(null);
  const [device, setDevice] = createSignal<Device>("desktop");
  const [frameKey, setFrameKey] = createSignal(0);

  const modelUrls = () => urls.data.filter((url) => url.modelId === props.model.id);
  const selected = () => modelUrls().find((url) => url._id === selectedId()) ?? modelUrls()[0];
  const urlFor = (template: string, previewToken: string) =>
    resolvePreviewUrl(template, {
      ...props.entry.data,
      id: props.entry.id,
      locale: props.locale,
      stage: "DRAFT",
      token: previewToken,
      model: props.model.apiId,
      environment: workspace().environment.apiId,
    });
  // Visual editing: the frame's overlay focuses fields here, and highlights the focused one.
  const [frame, setFrame] = createSignal<HTMLIFrameElement>();
  const bridge = createPreviewBridge({
    frame,
    origin: () => {
      const src = frame()?.src;
      return src ? new URL(src).origin : null;
    },
    context: () => editingContext(props.model, workspace().snapshot, props.entry.id, props.locale),
    onFocus: (target) => {
      if (target.entry === props.entry.id && target.locale === props.locale) {
        props.visual.focusWhenReady(target.path);
      } else {
        props.onOpenEntry(target);
      }
    },
    onBlock: (op) => props.visual.handle()?.applyBlockOp(op),
  });
  onCleanup(bridge.dispose);
  createEffect(
    () => props.visual.focused(),
    (focused) => {
      if (focused) bridge.highlight({ entry: props.entry.id, path: focused.path });
    },
  );

  const share = async (hours: number) => {
    const template = selected()?.template;
    if (!template) return;
    try {
      const link = await shareLink({
        environmentId: workspace().environment._id,
        name: `${props.title} (${props.model.displayName})`,
        expiresInHours: hours,
      });
      await navigator.clipboard.writeText(urlFor(template, link.token));
      toast(t("previewDrawer.previewLinkCopied"), {
        description: t("previewDrawer.anyoneWithTheLinkCanSee", {
          date: new Date(link.expiresAt).toLocaleString(locale()),
        }),
      });
    } catch (error) {
      toast(t("previewDrawer.couldntCreateTheLink"), { description: toAppError(error).message });
    }
  };

  return (
    <>
      <div class="flex flex-wrap items-center gap-2 border-b border-line px-4 pt-1.5 pb-3">
        <DrawerTitle class="me-2 flex min-w-0 items-center gap-2 text-sm font-semibold">
          <Icon name="eye" class="size-4 text-muted" />
          <Trans
            message="previewDrawer.preview"
            values={{ title: props.title }}
            tags={{
              span: (children) => <span class="truncate font-normal text-muted">{children}</span>,
            }}
          />
        </DrawerTitle>
        <Show when={bridge.connected()}>
          <span
            class="inline-flex items-center gap-1.5 rounded-md bg-brand-soft px-2 py-0.5 text-xs font-medium text-brand"
            title={t("previewDrawer.clickTextInThePreviewTo")}
          >
            <Icon name="pencil" class="size-3" />
            {t("previewDrawer.clickToEdit")}
          </span>
        </Show>
        <Loading>
          <Show when={modelUrls().length > 1}>
            <Select<string>
              value={selected()?._id ?? null}
              onValueChange={(value) => setSelectedId(value)}
              itemToLabel={(id) => modelUrls().find((u) => u._id === id)?.name ?? id}
            >
              <SelectTrigger aria-label={t("previewDrawer.previewUrl")} class="h-8 min-w-36">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <For each={modelUrls()}>
                  {(option) => <SelectItem value={option._id}>{option.name}</SelectItem>}
                </For>
              </SelectContent>
            </Select>
          </Show>
        </Loading>
        <div class="ms-auto flex items-center gap-1.5">
          {/* On phones the frame is phone-sized anyway: no device switch, icon-only links. */}
          <SegmentedControl<Device>
            aria-label={t("previewDrawer.device")}
            value={device()}
            onValueChange={(value) => value && setDevice(value)}
            class="max-sm:hidden"
          >
            <SegmentedControlIndicator />
            <SegmentedControlItem value="desktop">
              {t("previewDrawer.desktop")}
            </SegmentedControlItem>
            <SegmentedControlItem value="tablet">{t("previewDrawer.tablet")}</SegmentedControlItem>
            <SegmentedControlItem value="mobile">{t("previewDrawer.mobile")}</SegmentedControlItem>
          </SegmentedControl>
          <Show when={selected() && token()}>
            <span aria-hidden="true" class="mx-1 h-5 w-px bg-line max-sm:hidden" />
            <Button variant="ghost" size="sm" onClick={() => setFrameKey(frameKey() + 1)}>
              {t("previewDrawer.reload")}
            </Button>
            <a
              href={urlFor(selected()?.template ?? "", token() ?? "")}
              target="_blank"
              rel="noopener"
              aria-label={t("previewDrawer.openInNewTab")}
              title={t("previewDrawer.openInNewTab")}
              class="inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium whitespace-nowrap text-muted transition-colors hover:bg-canvas hover:text-ink max-sm:px-2"
            >
              <Icon name="externalLink" class="size-3.5" />
              <span class="max-sm:hidden">{t("previewDrawer.openInNewTab")}</span>
            </a>
            <Show when={workspace().permissions.includes("content:update")}>
              <Menu onAction={(value) => share(Number(value))}>
                <MenuTrigger data-size="sm">
                  <Icon name="link" class="size-3.5" />
                  {t("previewDrawer.share")}
                </MenuTrigger>
                <MenuContent align="end">
                  <MenuGroup>
                    <MenuGroupLabel>{t("previewDrawer.copyAPreviewLink")}</MenuGroupLabel>
                    <For each={SHARE_DURATIONS}>
                      {(duration) => <MenuItem value={duration.value}>{duration.label}</MenuItem>}
                    </For>
                  </MenuGroup>
                </MenuContent>
              </Menu>
            </Show>
          </Show>
          <DrawerClose
            render={(closeProps) => (
              <IconButton
                {...closeProps}
                icon="x"
                variant="ghost"
                size="sm"
                label={t("common.close")}
              />
            )}
          />
        </div>
      </div>
      {/* The frame keeps its own pointer drags; the handle and header move the sheet. */}
      <div
        data-drawer-no-drag
        class="flex min-h-0 flex-1 justify-center overflow-auto bg-canvas p-4"
      >
        <Loading fallback={<FrameSkeleton width={DEVICE_WIDTHS[device()]} />}>
          <Show
            when={selected()}
            fallback={
              <div class="flex items-center justify-center">
                <EmptyState
                  icon="appWindow"
                  title={t("previewDrawer.noPreviewUrlYet")}
                  description={t("previewDrawer.addAPreviewUrlForTo", {
                    displayName: props.model.displayName,
                  })}
                  action={
                    <Show when={workspace().permissions.includes("settings:write")}>
                      <Link
                        to="/projects/$slug/settings"
                        params={{ slug: workspace().project.slug }}
                        search={{ env: workspace().environment.apiId }}
                        hash="previews"
                        class="link text-sm"
                      >
                        {t("previewDrawer.addOneInSettings")}
                      </Link>
                    </Show>
                  }
                />
              </div>
            }
          >
            {(url) => (
              <Show
                when={token()}
                fallback={
                  <FrameSkeleton
                    width={DEVICE_WIDTHS[device()]}
                    label={t("previewDrawer.startingPreview")}
                  />
                }
              >
                {(previewToken) => (
                  // Keyed by the reload counter: a new frame loads the page again.
                  <For each={[frameKey()]}>
                    {() => (
                      <iframe
                        ref={(el) => setFrame(el)}
                        title={t("previewDrawer.previewOf", { title: props.title })}
                        src={urlFor(url().template, previewToken())}
                        style={{ width: DEVICE_WIDTHS[device()] }}
                        class="h-full max-w-full rounded-lg border border-line bg-white shadow-sm transition-[width] duration-200"
                      />
                    )}
                  </For>
                )}
              </Show>
            )}
          </Show>
        </Loading>
      </div>
    </>
  );
}
