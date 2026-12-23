import { useQuery } from "@tanstack/solid-query";
import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  createConfirm,
} from "@ui-sdk/solid/alert-dialog";
import {
  Drawer,
  DrawerBackdrop,
  DrawerClose,
  DrawerContent,
  DrawerTitle,
} from "@ui-sdk/solid/drawer";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@ui-sdk/solid/menu";
import { toast } from "@ui-sdk/solid/toast";
import { convexQuery, useConvexAction, useConvexMutation } from "@zelto/convex-solid";
import {
  Badge,
  Button,
  Icon,
  RelativeTime,
  SelectField,
  Skeleton,
  TextAreaField,
  TextField,
} from "@zelto/ui";
import { createSignal, For, Loading, Show } from "solid-js";
import { SpinnerIcon } from "~/components/Spinner";
import { useAiErrorToast } from "~/components/usage/AiLimitNotice";
import { locale, t } from "~/i18n";
import { api, type Id } from "~/lib/convex";
import { toAppError } from "~/lib/errors";
import { useReplacer } from "~/lib/upload";
import { useWorkspace } from "~/lib/workspace";
import { ASSET_KIND_INFO, AssetThumb, type AssetView, formatBytes } from "./AssetThumb";
import { AssetUsage } from "./AssetUsage";
import { folderPaths, useFolders } from "./FolderTree";
import { PhotoMetadata } from "./PhotoMetadata";
import { TagEditor } from "./Tags";

const CLOSE_CLASS =
  "flex size-8 shrink-0 items-center justify-center rounded-md text-muted transition-colors hover:bg-canvas hover:text-ink";

/** Who may fetch the file, as the visibility select offers it. */
const VISIBILITY_OPTIONS: { value: AssetView["visibility"]; label: string }[] = [
  {
    value: "public",
    get label() {
      return t("common.public");
    },
  },
  {
    value: "private",
    get label() {
      return t("common.private");
    },
  },
  {
    value: "draft",
    get label() {
      return t("assetDetail.privateUntilPublished");
    },
  },
];
const VISIBILITY_HELP: Record<AssetView["visibility"], string> = {
  get public() {
    return t("assetDetail.anyoneWithItsUrlCanOpen");
  },
  get private() {
    return t("assetDetail.onlySignedLinksThatExpireAre");
  },
  get draft() {
    return t("assetDetail.privateWhileOnlyDraftsUseIt");
  },
};

/** An asset's details in a sheet from the right: preview, focal point, texts, organisation and use. */
export function AssetDetail(props: {
  assetId: Id<"assets"> | null;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Drawer
      side="end"
      open={props.assetId !== null}
      onOpenChange={(open) => props.onOpenChange(open)}
    >
      <DrawerBackdrop class="bg-black/30" />
      <DrawerContent class="w-[min(40rem,95vw)] max-w-none gap-0 p-0">
        <Show when={props.assetId}>
          {(assetId) => (
            <AssetDetailBody assetId={assetId()} onClose={() => props.onOpenChange(false)} />
          )}
        </Show>
      </DrawerContent>
    </Drawer>
  );
}

function AssetDetailBody(props: { assetId: Id<"assets">; onClose: () => void }) {
  const workspace = useWorkspace();
  const asset = useQuery(() => convexQuery(api.assets.get, { assetId: props.assetId }));
  const [locale, setLocale] = createSignal(workspace().environment.defaultLocale);

  return (
    <div class="flex h-full min-h-0 flex-col">
      <Loading
        fallback={
          // Laid out like the form: its header (with a working close button), the preview, its
          // caption and the file's details.
          <div role="status" class="flex h-full min-h-0 flex-col">
            <span class="sr-only">{t("assetDetail.loadingTheAsset")}</span>
            <div class="flex items-center gap-3 border-b border-line px-5 py-3.5">
              <Skeleton class="size-9 shrink-0 rounded-lg" />
              <div class="flex min-w-0 flex-1 flex-col gap-1">
                <Skeleton class="my-[3px] h-4 w-56 max-w-full" />
                <Skeleton class="my-0.5 h-3 w-24" />
              </div>
              <Skeleton class="size-8" />
              <DrawerClose aria-label={t("common.close")} class={CLOSE_CLASS}>
                <Icon name="x" />
              </DrawerClose>
            </div>
            <div class="flex flex-col gap-6 px-5 py-5">
              <div class="flex flex-col gap-2">
                <Skeleton class="aspect-[16/9] w-full rounded-xl" />
                <div class="flex h-7 items-center">
                  <Skeleton class="h-3 w-56 max-w-full" />
                </div>
              </div>
              <div class="grid grid-cols-2 overflow-hidden rounded-xl border border-line sm:grid-cols-3">
                <For each={[0, 1, 2, 3, 4, 5]}>
                  {() => (
                    <div class="flex flex-col gap-0.5 px-3.5 py-2.5">
                      <Skeleton class="my-0.5 h-3 w-12" />
                      <Skeleton class="my-[3px] h-3.5 w-20" />
                    </div>
                  )}
                </For>
              </div>
            </div>
          </div>
        }
      >
        <Show
          when={asset.data}
          fallback={
            <div class="flex items-center justify-between gap-3 border-b border-line px-6 py-4">
              <DrawerTitle class="text-base font-semibold">
                {t("assetDetail.assetNotFound")}
              </DrawerTitle>
              <DrawerClose aria-label={t("common.close")} class={CLOSE_CLASS}>
                <Icon name="x" />
              </DrawerClose>
            </div>
          }
        >
          {(current) => (
            // Keyed by asset, locale and file name, so the text fields start from the stored
            // values (a replaced file brings its own name).
            <For each={[`${current()._id}:${locale()}:${current().fileName}`]}>
              {() => (
                <AssetForm
                  asset={current()}
                  locale={locale()}
                  onLocaleChange={setLocale}
                  onDeleted={props.onClose}
                />
              )}
            </For>
          )}
        </Show>
      </Loading>
    </div>
  );
}

function AssetForm(props: {
  asset: AssetView;
  locale: string;
  onLocaleChange: (locale: string) => void;
  onDeleted: () => void;
}) {
  const workspace = useWorkspace();
  const folders = useFolders();
  const update = useConvexMutation(api.assets.update);
  const remove = useConvexMutation(api.assets.remove);
  const createSignedUrl = useConvexMutation(api.assets.createSignedUrl);
  const replace = useReplacer();
  const confirmDelete = createConfirm();
  const [fileName, setFileName] = createSignal(props.asset.fileName);
  const [alt, setAlt] = createSignal(props.asset.alt[props.locale] ?? "");
  // A suggestion only fills the field; saving is still the person's call.
  const suggestAlt = useConvexAction(api.assist.altText);
  const suggestTags = useConvexAction(api.assetAi.suggestTags);
  // AI budgets (components/usage): refusals say when they reset.
  const aiError = useAiErrorToast();
  const suggestFocalPoint = useConvexAction(api.assetAi.suggestFocalPoint);
  const [suggesting, setSuggesting] = createSignal<"alt" | "tags" | "focal" | null>(null);
  const [tagSuggestions, setTagSuggestions] = createSignal<string[]>([]);
  const [replacing, setReplacing] = createSignal(false);
  const [title, setTitle] = createSignal(props.asset.title[props.locale] ?? "");
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const canEdit = () => workspace().permissions.includes("content:update");
  // What the file and its visibility may change to depends on where it's live (docs/ASSETS.md).
  const changeable = () => (canEdit() ? { assetId: props.asset._id } : "skip");
  const replaceable = useQuery(() => convexQuery(api.assets.canReplace, changeable()));
  const canReplace = () => canEdit() && replaceable.isSuccess && replaceable.data;
  const visibilities = useQuery(() => convexQuery(api.assets.allowedVisibilities, changeable()));
  const visibilityOptions = () => {
    const allowed = visibilities.isSuccess ? visibilities.data : [];
    return VISIBILITY_OPTIONS.filter(
      ({ value }) => value === props.asset.visibility || allowed.includes(value),
    );
  };
  const isPrivate = () => props.asset.publicUrl === null;
  const canLook = () =>
    canEdit() &&
    ["image/jpeg", "image/png", "image/gif", "image/webp"].includes(props.asset.mimeType);
  const formId = () => `asset-form-${props.asset._id}`;
  let fileInput: HTMLInputElement | undefined;

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await update({
        assetId: props.asset._id,
        fileName: fileName(),
        locale: props.locale,
        alt: alt(),
        title: title(),
      });
      toast(t("assetDetail.assetSaved"));
    } catch (cause) {
      setError(toAppError(cause).message);
    } finally {
      setSaving(false);
    }
  };

  /** Saves one organisation change at once, reporting failures. */
  const change = (patch: {
    tags?: string[];
    folderId?: Id<"assetFolders"> | null;
    visibility?: AssetView["visibility"];
  }) =>
    void update({ assetId: props.asset._id, ...patch }).catch((cause) =>
      toast(t("assetDetail.couldntSaveThat"), { description: toAppError(cause).message }),
    );

  const setFocalPoint = (event: MouseEvent & { currentTarget: HTMLElement }) => {
    if (!canEdit()) return;
    const box = event.currentTarget.getBoundingClientRect();
    const clamp = (value: number) => Math.min(1, Math.max(0, Math.round(value * 1000) / 1000));
    void update({
      assetId: props.asset._id,
      focalPoint: {
        x: clamp((event.clientX - box.left) / box.width),
        y: clamp((event.clientY - box.top) / box.height),
      },
    }).catch((cause) =>
      toast(t("assetDetail.couldntSetTheFocalPoint"), { description: toAppError(cause).message }),
    );
  };

  const onDelete = async () => {
    if (!(await confirmDelete())) return;
    const { _id: assetId, fileName } = props.asset;
    // Close first: once the asset is gone, this sheet has nothing left to show.
    props.onDeleted();
    try {
      await remove({ assetId });
      toast(t("common.assetDeleted"), { description: fileName });
    } catch (cause) {
      toast(t("assetDetail.couldntDeleteTheAsset"), { description: toAppError(cause).message });
    }
  };

  /** Copies the stable URL, or for a private asset a fresh signed link. */
  const copyUrl = async () => {
    try {
      if (props.asset.publicUrl) {
        await navigator.clipboard.writeText(props.asset.publicUrl);
        toast(t("common.urlCopied"));
        return;
      }
      const { url, expiresAt } = await createSignedUrl({ assetId: props.asset._id });
      await navigator.clipboard.writeText(url);
      toast(t("assetDetail.signedLinkCopied"), {
        description: t("assetDetail.itStopsWorking", {
          date: new Date(expiresAt).toLocaleTimeString(locale(), {
            hour: "2-digit",
            minute: "2-digit",
          }),
        }),
      });
    } catch (cause) {
      toast(t("assetDetail.couldntCopyTheUrl"), { description: toAppError(cause).message });
    }
  };

  const onReplace = async (file: File | undefined) => {
    if (!file) return;
    setReplacing(true);
    try {
      await replace(workspace().environment._id, props.asset._id, file);
      toast(t("assetDetail.fileReplaced"), {
        description: t("assetDetail.sameAssetSameUrlCachesRefresh"),
      });
    } catch (cause) {
      toast(t("assetDetail.couldntReplaceTheFile"), { description: toAppError(cause).message });
    } finally {
      setReplacing(false);
    }
  };

  const suggest = async (kind: "alt" | "tags" | "focal") => {
    setSuggesting(kind);
    try {
      if (kind === "alt") {
        setAlt(await suggestAlt({ assetId: props.asset._id, locale: props.locale }));
      } else if (kind === "tags") {
        const tags = await suggestTags({ assetId: props.asset._id });
        setTagSuggestions(tags);
        if (tags.length === 0) toast(t("assetDetail.noNewTagsToSuggest"));
      } else {
        const point = await suggestFocalPoint({ assetId: props.asset._id });
        await update({ assetId: props.asset._id, focalPoint: point });
        toast(t("assetDetail.focalPointSet"), {
          description: t("assetDetail.clickTheImageToMoveIt"),
        });
      }
    } catch (cause) {
      aiError(t("assetDetail.couldntGetASuggestion"), cause);
    } finally {
      setSuggesting(null);
    }
  };

  const SuggestButton = (buttonProps: { kind: "alt" | "tags" | "focal"; label: string }) => (
    <Button
      variant="ghost"
      size="sm"
      class="-ms-2.5"
      disabled={suggesting() !== null}
      onClick={() => void suggest(buttonProps.kind)}
    >
      <Show
        when={suggesting() === buttonProps.kind}
        fallback={<Icon name="sparkles" class="text-brand" />}
      >
        <SpinnerIcon class="size-3.5" />
      </Show>
      {suggesting() === buttonProps.kind ? t("assetDetail.lookingAtTheImage") : buttonProps.label}
    </Button>
  );

  return (
    <>
      <input
        ref={(element) => {
          fileInput = element;
        }}
        type="file"
        accept={props.asset.kind === "image" ? "image/*" : undefined}
        class="sr-only"
        tabindex={-1}
        aria-hidden="true"
        onChange={(event) => {
          void onReplace(event.currentTarget.files?.[0]);
          event.currentTarget.value = "";
        }}
      />
      <header class="flex items-center gap-3 border-b border-line px-5 py-3.5">
        <AssetThumb asset={props.asset} class="size-9 shrink-0 rounded-lg ring-1 ring-line" />
        <div class="flex min-w-0 flex-1 flex-col">
          <DrawerTitle class="truncate text-[0.9375rem] font-semibold">
            {props.asset.fileName}
          </DrawerTitle>
          <span class="flex items-center gap-1.5 truncate text-xs text-muted">
            {ASSET_KIND_INFO[props.asset.kind].label} · {formatBytes(props.asset.size)}
            <Show when={isPrivate()}>
              <Badge tone="warning">
                {props.asset.visibility === "draft"
                  ? t("assetDetail.privateUntilPublished")
                  : t("common.private")}
              </Badge>
            </Show>
          </span>
        </div>
        <Menu
          onAction={(value) => {
            if (value === "copy") void copyUrl();
            if (value === "replace") fileInput?.click();
            if (value === "delete") void onDelete();
          }}
        >
          <MenuTrigger
            data-icon-only=""
            data-size="sm"
            aria-label={t("common.moreActions")}
            title={t("common.moreActions")}
          >
            <Icon name="ellipsis" />
          </MenuTrigger>
          <MenuContent align="end" class="min-w-48">
            <Show when={props.asset.url}>
              {(url) => (
                <MenuItem
                  render={(attributes) => (
                    <a {...attributes} href={url()} target="_blank" rel="noopener" />
                  )}
                >
                  <Icon name="externalLink" />
                  {t("assetDetail.openFile")}
                </MenuItem>
              )}
            </Show>
            <MenuItem value="copy">
              <Icon name="copy" />
              {isPrivate() ? t("assetDetail.copySignedLink") : t("assetDetail.copyUrl")}
            </MenuItem>
            <Show when={canReplace()}>
              <MenuItem value="replace">
                <Icon name="upload" />
                {t("assetDetail.replaceFile")}
              </MenuItem>
            </Show>
            <Show when={workspace().permissions.includes("content:delete")}>
              <MenuSeparator />
              <MenuItem
                value="delete"
                data-agent-confirm={t("assetDetail.deletesThisFileFromTheLibrary")}
                class="text-red-600 dark:text-red-400"
              >
                <Icon name="trash" />
                {t("assetDetail.deleteAsset")}
              </MenuItem>
            </Show>
          </MenuContent>
        </Menu>
        <DrawerClose aria-label={t("common.close")} class={CLOSE_CLASS}>
          <Icon name="x" />
        </DrawerClose>
      </header>
      <div class="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto px-5 py-5">
        <Show
          when={props.asset.kind === "image" && props.asset.url}
          fallback={<AssetThumb asset={props.asset} class="h-48 w-full shrink-0 rounded-xl" />}
        >
          {(url) => (
            <figure class="m-0 flex flex-col gap-2">
              <div class="relative flex justify-center rounded-xl border border-line bg-canvas bg-[conic-gradient(rgb(0_0_0/0.04)_25%,transparent_0_50%,rgb(0_0_0/0.04)_0_75%,transparent_0)] bg-[size:16px_16px] p-4 dark:bg-[conic-gradient(rgb(255_255_255/0.04)_25%,transparent_0_50%,rgb(255_255_255/0.04)_0_75%,transparent_0)]">
                {/* Clicking the picture sets the focal point that cropped versions center on. */}
                <button
                  type="button"
                  aria-label={t("assetDetail.setTheFocalPointWhereYou")}
                  disabled={!canEdit()}
                  onClick={setFocalPoint}
                  class="relative block w-fit max-w-full cursor-crosshair overflow-hidden rounded-lg p-0 shadow-sm disabled:cursor-default"
                  style={{ "background-color": props.asset.dominantColor }}
                >
                  <img
                    src={url()}
                    alt={props.asset.alt[props.locale] ?? ""}
                    class="block max-h-80 max-w-full"
                  />
                  <Show when={props.asset.focalPoint}>
                    {(point) => (
                      <span
                        aria-hidden="true"
                        class={`pointer-events-none absolute size-6 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 shadow-[0_0_0_1px_rgb(0_0_0/0.25),0_2px_6px_rgb(0_0_0/0.3)] ${
                          props.asset.focalPointAuto
                            ? "border-dashed border-white bg-white/25"
                            : "border-white bg-indigo-500/50"
                        }`}
                        style={{ left: `${point().x * 100}%`, top: `${point().y * 100}%` }}
                      />
                    )}
                  </Show>
                </button>
                <Show when={replacing()}>
                  <div class="absolute inset-0 flex items-center justify-center gap-2 rounded-xl bg-surface/80 text-[0.8125rem] font-medium">
                    <SpinnerIcon class="size-4" />
                    {t("assetDetail.replacingTheFile")}
                  </div>
                </Show>
              </div>
              <figcaption class="flex min-h-7 flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-muted">
                <span class="flex items-center gap-1.5">
                  <Icon name="mapPin" class="size-3.5" />
                  {props.asset.focalPoint
                    ? props.asset.focalPointAuto
                      ? t("assetDetail.suggestedFocalPointFromWhereThe")
                      : t("assetDetail.focalPointCropsCenterHere", {
                          value: Math.round(props.asset.focalPoint.x * 100),
                          value2: Math.round(props.asset.focalPoint.y * 100),
                        })
                    : canEdit()
                      ? t("assetDetail.clickTheImageToSetA")
                      : t("assetDetail.noFocalPointCropsCenterOn")}
                </span>
                <span class="flex items-center gap-1">
                  <Show when={canLook()}>
                    <SuggestButton kind="focal" label={t("assetDetail.suggestFocalPoint")} />
                  </Show>
                  <Show when={props.asset.focalPoint && canEdit()}>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void update({ assetId: props.asset._id, focalPoint: null })}
                    >
                      {t("common.clear")}
                    </Button>
                  </Show>
                </span>
              </figcaption>
            </figure>
          )}
        </Show>
        <div class="shrink-0 overflow-hidden rounded-xl border border-line bg-surface">
          <dl class="m-0 -me-px -mb-px grid grid-cols-2 sm:grid-cols-3">
            <For
              each={[
                [t("common.type"), props.asset.mimeType],
                [t("assetDetail.size"), formatBytes(props.asset.size)],
                ...(props.asset.width && props.asset.height
                  ? [[t("assetDetail.dimensions"), `${props.asset.width} × ${props.asset.height}`]]
                  : []),
                // Where the file is kept (AST-01, docs/ASSETS.md).
                [t("assetDetail.storage"), props.asset.storage === "r2" ? "R2" : "Convex"],
              ]}
            >
              {([term, value]) => (
                <div class="flex min-w-0 flex-col gap-0.5 border-e border-b border-line px-3.5 py-2.5">
                  <dt class="text-xs text-muted">{term}</dt>
                  <dd class="m-0 truncate text-[0.8125rem] font-medium" title={value}>
                    {value}
                  </dd>
                </div>
              )}
            </For>
            <Show when={props.asset.dominantColor}>
              {(color) => (
                <div class="flex min-w-0 flex-col gap-0.5 border-e border-b border-line px-3.5 py-2.5">
                  <dt class="text-xs text-muted">{t("common.color")}</dt>
                  <dd class="m-0 flex items-center gap-2 text-[0.8125rem] font-medium">
                    <span
                      class="size-3 rounded-full ring-1 ring-black/10 dark:ring-white/15"
                      style={{ "background-color": color() }}
                    />
                    <span class="font-mono text-xs">{color()}</span>
                  </dd>
                </div>
              )}
            </Show>
            <div class="flex min-w-0 flex-col gap-0.5 border-e border-b border-line px-3.5 py-2.5">
              <dt class="text-xs text-muted">{t("common.uploaded")}</dt>
              <dd class="m-0 text-[0.8125rem] font-medium">
                <RelativeTime time={props.asset._creationTime} />
              </dd>
            </div>
            <Show when={props.asset.previousFiles[0]}>
              {(previous) => (
                <div class="flex min-w-0 flex-col gap-0.5 border-e border-b border-line px-3.5 py-2.5">
                  <dt class="text-xs text-muted">
                    {t("assetDetail.replaced", { count: props.asset.previousFiles.length })}
                  </dt>
                  <dd class="m-0 truncate text-[0.8125rem] font-medium" title={previous().fileName}>
                    <RelativeTime time={previous().replacedAt} />
                  </dd>
                </div>
              )}
            </Show>
          </dl>
        </div>
        {/* Camera, lens, exposure, place and transform limits (components/assets/PhotoMetadata.tsx). */}
        <PhotoMetadata asset={props.asset} />
        <section aria-labelledby="asset-organise" class="flex flex-col gap-4">
          <h3 id="asset-organise" class="m-0 text-[0.8125rem] font-semibold">
            {t("assetDetail.organise")}
          </h3>
          <div class="grid gap-4 sm:grid-cols-2">
            <SelectField
              label={t("common.folder")}
              options={[
                { value: "root", label: t("common.unfiled") },
                ...folderPaths(folders.data ?? []).map((folder) => ({
                  value: folder.id,
                  label: folder.path,
                })),
              ]}
              value={props.asset.folderId ?? "root"}
              onValueChange={(value) =>
                value &&
                change({ folderId: value === "root" ? null : (value as Id<"assetFolders">) })
              }
              disabled={!canEdit()}
            />
            <div data-agent-confirm={t("assetDetail.changesWhoCanOpenThisFile")}>
              <SelectField
                label={t("assetDetail.visibility")}
                options={visibilityOptions()}
                value={props.asset.visibility}
                onValueChange={(value) =>
                  value && change({ visibility: value as AssetView["visibility"] })
                }
                description={VISIBILITY_HELP[props.asset.visibility]}
                disabled={visibilityOptions().length < 2}
              />
            </div>
          </div>
          <div class="flex flex-col gap-1.5">
            <TagEditor
              value={props.asset.tags}
              onChange={(tags) => change({ tags })}
              disabled={!canEdit()}
            />
            <Show when={tagSuggestions().length > 0}>
              <div class="flex flex-wrap items-center gap-1.5 rounded-lg bg-brand-soft/60 px-2.5 py-2">
                <span class="me-1 text-xs text-muted">{t("assetDetail.suggested")}</span>
                <For each={tagSuggestions()}>
                  {(tag) => (
                    <button
                      type="button"
                      class="inline-flex h-6 items-center gap-1 rounded-md bg-surface px-2 text-xs font-medium ring-1 ring-line ring-inset hover:ring-brand/40"
                      onClick={() => {
                        change({ tags: [...props.asset.tags, tag] });
                        setTagSuggestions((list) => list.filter((other) => other !== tag));
                      }}
                    >
                      <Icon name="plus" class="size-3" />
                      {tag}
                    </button>
                  )}
                </For>
                <Button
                  size="sm"
                  variant="ghost"
                  class="ms-auto"
                  onClick={() => {
                    change({ tags: [...props.asset.tags, ...tagSuggestions()] });
                    setTagSuggestions([]);
                  }}
                >
                  {t("assetDetail.addAll")}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setTagSuggestions([])}>
                  {t("common.dismiss")}
                </Button>
              </div>
            </Show>
            <Show when={canLook() && tagSuggestions().length === 0}>
              <div>
                <SuggestButton kind="tags" label={t("common.suggestTags")} />
              </div>
            </Show>
          </div>
        </section>
        <AssetUsage assetId={props.asset._id} />
        <form
          id={formId()}
          class="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <div class="flex items-center justify-between gap-3">
            <h3 class="m-0 text-[0.8125rem] font-semibold">{t("common.details")}</h3>
            <Show when={!canEdit()}>
              <Badge>{t("assetDetail.readOnly")}</Badge>
            </Show>
          </div>
          <TextField
            label={t("assetDetail.fileName")}
            value={fileName()}
            onValueChange={setFileName}
            disabled={!canEdit()}
          />
          <Show when={workspace().environment.locales.length > 1}>
            <div class="w-56">
              <SelectField
                label={t("common.locale")}
                description={t("assetDetail.altTextAndTitleArePer")}
                options={workspace().environment.locales.map((l) => ({
                  value: l.code,
                  label: l.displayName,
                }))}
                value={props.locale}
                onValueChange={(value) => value && props.onLocaleChange(value)}
              />
            </div>
          </Show>
          <div class="flex flex-col gap-1.5">
            <TextAreaField
              label={t("common.altText")}
              description={t("assetDetail.describesTheImageForPeopleWho")}
              rows={2}
              value={alt()}
              onValueChange={setAlt}
              disabled={!canEdit()}
            />
            <Show when={canEdit() && props.asset.mimeType.startsWith("image/")}>
              <div>
                <SuggestButton kind="alt" label={t("assetDetail.suggestAltText")} />
              </div>
            </Show>
          </div>
          <TextField
            label={t("common.title")}
            value={title()}
            onValueChange={setTitle}
            disabled={!canEdit()}
          />
        </form>
      </div>
      <footer class="flex flex-wrap items-center gap-2 border-t border-line bg-surface px-5 py-3">
        <Button size="sm" onClick={() => void copyUrl()}>
          <Icon name={isPrivate() ? "key" : "copy"} />
          {isPrivate() ? t("assetDetail.copySignedLink") : t("assetDetail.copyUrl")}
        </Button>
        <Show when={canReplace()}>
          <Button size="sm" disabled={replacing()} onClick={() => fileInput?.click()}>
            <Icon name="upload" />
            {t("assetDetail.replaceFile2")}
          </Button>
        </Show>
        <Show when={error()}>
          <p
            role="alert"
            class="m-0 min-w-0 flex-1 truncate text-xs text-red-600 dark:text-red-400"
          >
            {error()}
          </p>
        </Show>
        <Show when={canEdit()}>
          <Button type="submit" form={formId()} variant="solid" disabled={saving()} class="ms-auto">
            {t("common.save")}
          </Button>
        </Show>
      </footer>
      <AlertDialog controller={confirmDelete.controller}>
        <AlertDialogBackdrop />
        <AlertDialogContent>
          <div class="flex flex-col gap-4">
            <AlertDialogTitle class="text-lg font-semibold">
              {t("assetDetail.deleteThisAsset")}
            </AlertDialogTitle>
            <AlertDialogDescription class="text-sm text-muted">
              {t("assetDetail.theFileIsRemovedEntriesThat")}
            </AlertDialogDescription>
            <div class="flex justify-end gap-2">
              <AlertDialogClose>{t("common.cancel")}</AlertDialogClose>
              <AlertDialogClose data-variant="destructive" value="confirm">
                {t("assetDetail.deleteAsset")}
              </AlertDialogClose>
            </div>
          </div>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
