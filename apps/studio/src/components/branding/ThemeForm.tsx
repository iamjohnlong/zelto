import { useQuery } from "@tanstack/solid-query";
import { createConfirm } from "@ui-sdk/solid/alert-dialog";
import { toast } from "@ui-sdk/solid/toast";
import { convexQuery, useConvexMutation } from "@zelto/convex-solid";
import { accentTheme, HEX_COLOR } from "@zelto/core";
import { Button, Card, Icon, TextField } from "@zelto/ui";
import type { FunctionReturnType } from "convex/server";
import { createEffect, createSignal, Loading, onSettled, Show } from "solid-js";
import {
  type Confirmation,
  ConfirmDialog,
  FormError,
  RowsSkeleton,
  ViewOnlyBadge,
} from "~/components/settings/parts";
import { Monogram } from "~/components/shell/AppShell";
import { t } from "~/i18n";
import { DEFAULT_PRODUCT_NAME, previewTheme } from "~/lib/branding";
import { api, type Id } from "~/lib/convex";
import { fieldErrorsOf, toAppError } from "~/lib/errors";
import { store } from "~/lib/upload";

type ThemeSettings = FunctionReturnType<typeof api.branding.settings>;

/** The stored image, or one picked here and uploaded on save. */
type Image = { url: string } | { file: File; url: string } | null;

/** Zelto's own accent (packages/ui styles.css), shown when none is set. */
const DEFAULT_ACCENT = "#4f46e5";
const IMAGE_ACCEPT = "image/png,image/jpeg,image/webp,image/gif,image/svg+xml";

/**
 * Edits the install's Studio theme (no `projectId`) or a project's (docs/THEMING.md): product
 * name, accent colour, logo and favicon. Changes show live across the Studio while editing.
 */
export function ThemeForm(props: { projectId?: Id<"projects"> }) {
  const settings = useQuery(() =>
    convexQuery(api.branding.settings, props.projectId ? { projectId: props.projectId } : {}),
  );
  return (
    <Loading fallback={<RowsSkeleton rows={4} />}>
      {/* Resolved first: the editor's fields start from the stored values. */}
      <Show when={settings.data}>
        {(data) => <ThemeEditor projectId={props.projectId} initial={data()} />}
      </Show>
    </Loading>
  );
}

function ThemeEditor(props: { projectId: Id<"projects"> | undefined; initial: ThemeSettings }) {
  const generateUploadUrl = useConvexMutation(api.branding.generateUploadUrl);
  const update = useConvexMutation(api.branding.update);
  const confirm = createConfirm<Confirmation>();
  const [name, setName] = createSignal(props.initial.productName ?? "");
  const [accent, setAccent] = createSignal(props.initial.accentColor ?? "");
  const [logo, setLogo] = createSignal<Image>(props.initial.logo);
  const [favicon, setFavicon] = createSignal<Image>(props.initial.favicon);
  const [saved, setSaved] = createSignal({
    name: props.initial.productName ?? "",
    accent: props.initial.accentColor ?? "",
    logo: props.initial.logo?.url ?? null,
    favicon: props.initial.favicon?.url ?? null,
  });
  const [errors, setErrors] = createSignal<Record<string, string>>({});
  const [error, setError] = createSignal<string | null>(null);
  const [saving, setSaving] = createSignal(false);
  const inherited = () => props.initial.inherited;
  const canEdit = () => props.initial.canEdit;
  const scope = () =>
    props.projectId ? t("themeForm.thisProject") : t("themeForm.theWholeInstall");

  const validAccent = () => (HEX_COLOR.test(accent()) ? accent().toLowerCase() : null);
  const effectiveAccent = () => validAccent() ?? inherited().accentColor ?? DEFAULT_ACCENT;
  const contrast = () => accentTheme(effectiveAccent());
  const dirty = () => {
    const before = saved();
    return (
      name().trim() !== before.name ||
      accent().trim().toLowerCase() !== before.accent ||
      (logo()?.url ?? null) !== before.logo ||
      (favicon()?.url ?? null) !== before.favicon
    );
  };

  // Live preview: unsaved changes apply to the whole Studio until saved or left.
  createEffect(
    () =>
      dirty()
        ? {
            productName: name().trim() || inherited().productName,
            accentColor: validAccent() ?? inherited().accentColor,
            logoUrl: logo()?.url ?? inherited().logoUrl,
            faviconUrl: favicon()?.url ?? inherited().faviconUrl,
          }
        : null,
    (preview) => {
      previewTheme(preview);
    },
  );
  onSettled(() => () => previewTheme(null));

  const pick =
    (set: (image: Image) => void) => (event: Event & { currentTarget: HTMLInputElement }) => {
      const file = event.currentTarget.files?.[0];
      event.currentTarget.value = "";
      if (file) set({ file, url: URL.createObjectURL(file) });
    };

  /** The image's storage id: the stored one's, or a new upload's when it was picked here. */
  const storageIdOf = async (image: Image, stored: ThemeSettings["logo"]) => {
    if (!image) return null;
    if (!("file" in image)) return stored?.storageId ?? null;
    const uploadUrl = await generateUploadUrl(
      props.projectId ? { projectId: props.projectId } : {},
    );
    return await store(uploadUrl, image.file);
  };

  const save = async (reset: boolean) => {
    setSaving(true);
    setErrors({});
    setError(null);
    try {
      const values = reset
        ? { productName: null, accentColor: null, logoStorageId: null, faviconStorageId: null }
        : {
            productName: name().trim() || null,
            accentColor: accent().trim() || null,
            logoStorageId: await storageIdOf(logo(), props.initial.logo),
            faviconStorageId: await storageIdOf(favicon(), props.initial.favicon),
          };
      const result = await update({
        ...(props.projectId ? { projectId: props.projectId } : {}),
        ...values,
      });
      // Invalid values come back as a result, with this save's uploads already deleted; picked
      // files stay picked, so the next save uploads them again.
      if (result) {
        setErrors({ [result.error.field]: result.error.message });
        return;
      }
      if (reset) {
        setName("");
        setAccent("");
        setLogo(null);
        setFavicon(null);
      }
      setSaved({
        name: reset ? "" : name().trim(),
        accent: reset ? "" : accent().trim().toLowerCase(),
        logo: reset ? null : (logo()?.url ?? null),
        favicon: reset ? null : (favicon()?.url ?? null),
      });
      toast(reset ? t("themeForm.themeResetToTheDefaults") : t("themeForm.themeSaved"));
    } catch (cause) {
      const appError = toAppError(cause);
      const fieldErrors = fieldErrorsOf(appError);
      setErrors(fieldErrors);
      setError(Object.keys(fieldErrors).length > 0 ? null : appError.message);
    } finally {
      setSaving(false);
    }
  };

  const onReset = async () => {
    const confirmed = await confirm({
      title: t("themeForm.resetTheTheme"),
      description: props.projectId
        ? t("themeForm.theProjectGoesBackToThe")
        : t("themeForm.theStudioGoesBackToZeltos"),
      action: t("themeForm.resetTheme"),
    });
    if (confirmed) await save(true);
  };

  return (
    <Card
      title={t("common.theme")}
      description={t("themeForm.theProductNameLogoAndAccent", { scope: scope() })}
      actions={
        <Show when={!canEdit()}>
          <ViewOnlyBadge
            permission={props.projectId ? "settings:write" : t("themeForm.instanceAdmin")}
          />
        </Show>
      }
    >
      <div class="grid gap-8 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <fieldset disabled={!canEdit()} class="m-0 flex min-w-0 flex-col gap-5 border-0 p-0">
          <TextField
            label={t("themeForm.productName")}
            description={t("themeForm.replacesZeltoInTheSidebarOn")}
            placeholder={inherited().productName ?? DEFAULT_PRODUCT_NAME}
            value={name()}
            error={errors().productName}
            onValueChange={setName}
          />
          <div class="flex flex-col gap-1.5">
            <div class="flex items-end gap-2">
              <input
                type="color"
                aria-label={t("themeForm.pickTheAccentColour")}
                class="h-9 w-11 shrink-0 cursor-pointer rounded-md border border-line bg-surface p-1"
                value={effectiveAccent()}
                onInput={(event) => setAccent(event.currentTarget.value)}
              />
              <div class="min-w-0 flex-1">
                <TextField
                  label={t("themeForm.accentColour")}
                  placeholder={inherited().accentColor ?? DEFAULT_ACCENT}
                  value={accent()}
                  error={errors().accentColor}
                  onValueChange={setAccent}
                />
              </div>
              <Show when={accent()}>
                <Button variant="ghost" size="sm" class="mb-1" onClick={() => setAccent("")}>
                  {t("common.clear")}
                </Button>
              </Show>
            </div>
            <p class="m-0 text-xs text-muted">
              {t("themeForm.buttonsLinksFocusRingsAndHighlights")}
            </p>
          </div>
          <ImageField
            label={t("themeForm.logo")}
            description={t("themeForm.squareWorksBestShownAt32")}
            image={logo()}
            inheritedUrl={inherited().logoUrl}
            error={errors().logo}
            onPick={pick(setLogo)}
            onRemove={() => setLogo(null)}
          />
          <ImageField
            label={t("themeForm.favicon")}
            description={t("themeForm.theBrowserTabIconA32")}
            image={favicon()}
            inheritedUrl={inherited().faviconUrl}
            error={errors().favicon}
            accept={`${IMAGE_ACCEPT},image/x-icon,image/vnd.microsoft.icon`}
            onPick={pick(setFavicon)}
            onRemove={() => setFavicon(null)}
          />
          <FormError message={error()} />
          <Show when={canEdit()}>
            <div class="flex flex-wrap items-center gap-2 border-t border-line pt-4">
              <Button
                variant="solid"
                disabled={!dirty() || saving()}
                onClick={() => void save(false)}
              >
                {saving() ? t("common.saving") : t("themeForm.saveTheme")}
              </Button>
              <Button
                variant="ghost"
                disabled={saving()}
                data-agent-confirm
                onClick={() => void onReset()}
              >
                {t("themeForm.resetToDefaults")}
              </Button>
              <Show when={dirty()}>
                <span class="text-xs text-muted">{t("themeForm.previewingUnsavedChanges")}</span>
              </Show>
            </div>
          </Show>
        </fieldset>
        <aside aria-label={t("themeForm.themePreview")} class="flex flex-col gap-3">
          <p class="m-0 text-xs font-medium text-muted">{t("common.preview")}</p>
          <div class="flex items-center gap-2.5 rounded-lg border border-line bg-canvas px-3 py-2.5">
            <Show
              when={logo()?.url ?? inherited().logoUrl}
              fallback={
                <Monogram text={name().trim() || inherited().productName || DEFAULT_PRODUCT_NAME} />
              }
            >
              {(url) => (
                <img src={url()} alt="" class="size-8 shrink-0 rounded-lg object-contain" />
              )}
            </Show>
            <span class="flex min-w-0 flex-col leading-tight">
              <span class="truncate text-sm font-semibold">
                {name().trim() || inherited().productName || DEFAULT_PRODUCT_NAME}
              </span>
              <span class="truncate text-xs text-muted">{t("common.studio")}</span>
            </span>
          </div>
          <div class="grid grid-cols-2 gap-2">
            <Swatch
              label={t("themeForm.light")}
              surface="#ffffff"
              text="#18181b"
              accent={contrast().light.primary}
              onAccent={contrast().light.primaryForeground}
              ratio={contrast().contrast.light}
              adjusted={contrast().adjusted.light}
            />
            <Swatch
              label={t("themeForm.dark")}
              surface="#141416"
              text="#f4f4f5"
              accent={contrast().dark.primary}
              onAccent={contrast().dark.primaryForeground}
              ratio={contrast().contrast.dark}
              adjusted={contrast().adjusted.dark}
            />
          </div>
          <p class="m-0 text-xs text-muted">{t("themeForm.contrastOfTheAccentOnThe")}</p>
        </aside>
      </div>
      <ConfirmDialog controller={confirm.controller} />
    </Card>
  );
}

/** The accent on one theme's surface: a button and a link, with their contrast. */
function Swatch(props: {
  label: string;
  surface: string;
  text: string;
  accent: string;
  onAccent: string;
  ratio: number;
  adjusted: boolean;
}) {
  return (
    <div
      class="flex flex-col gap-2 rounded-lg border border-line p-3"
      style={{ background: props.surface, color: props.text }}
    >
      <span class="text-[0.6875rem] font-medium opacity-70">{props.label}</span>
      <span
        class="inline-flex h-7 items-center justify-center rounded-md px-2.5 text-xs font-medium"
        style={{ background: props.accent, color: props.onAccent }}
      >
        {t("common.publish")}
      </span>
      <span class="text-xs font-medium underline" style={{ color: props.accent }}>
        {t("themeForm.aLink")}
      </span>
      <span class="font-mono text-[0.6875rem] opacity-70">
        {props.accent} · {props.ratio.toFixed(1)}:1{props.adjusted ? t("themeForm.adjusted") : ""}
      </span>
    </div>
  );
}

/** An image setting: its preview, a picker and a remove button. */
function ImageField(props: {
  label: string;
  description: string;
  image: Image;
  inheritedUrl: string | null;
  error: string | undefined;
  accept?: string;
  onPick: (event: Event & { currentTarget: HTMLInputElement }) => void;
  onRemove: () => void;
}) {
  let input: HTMLInputElement | undefined;
  return (
    <div class="flex flex-col gap-1.5">
      <span class="text-sm font-medium">{props.label}</span>
      <div class="flex items-center gap-3">
        <span class="flex size-12 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-line bg-canvas">
          <Show
            when={props.image?.url ?? props.inheritedUrl}
            fallback={<Icon name="image" class="size-5 text-muted" />}
          >
            {(url) => <img src={url()} alt="" class="size-full object-contain" />}
          </Show>
        </span>
        <input
          ref={(element) => {
            input = element;
          }}
          type="file"
          accept={props.accept ?? IMAGE_ACCEPT}
          class="sr-only"
          aria-label={t("themeForm.uploadA", { label: props.label.toLowerCase() })}
          onChange={(event) => props.onPick(event)}
        />
        <Button size="sm" onClick={() => input?.click()}>
          <Icon name="upload" class="size-3.5" />
          {props.image ? t("themeForm.replace") : t("themeForm.upload")}
        </Button>
        <Show when={props.image}>
          <Button
            size="sm"
            variant="ghost"
            aria-label={t("themeForm.removeThe", { label: props.label.toLowerCase() })}
            onClick={() => props.onRemove()}
          >
            {t("common.remove")}
          </Button>
        </Show>
        <Show when={!props.image && props.inheritedUrl}>
          <span class="text-xs text-muted">{t("themeForm.fromTheInstall")}</span>
        </Show>
      </div>
      <p class="m-0 text-xs text-muted">{props.description}</p>
      <Show when={props.error}>
        <p role="alert" class="m-0 text-xs text-red-600 dark:text-red-400">
          {props.error}
        </p>
      </Show>
    </div>
  );
}
