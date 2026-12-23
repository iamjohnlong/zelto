import type { JSX } from "@solidjs/web";
import { useQuery, useQueryClient } from "@tanstack/solid-query";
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
  Menu,
  MenuContent,
  MenuItem,
  MenuItemIcon,
  MenuSeparator,
  MenuShortcut,
  MenuTrigger,
} from "@ui-sdk/solid/menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@ui-sdk/solid/select";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/solid/tabs";
import { toast } from "@ui-sdk/solid/toast";
import { convexQuery, useConvexMutation } from "@zelto/convex-solid";
import {
  type FieldDef,
  hasLocalizedInner,
  innerValueKey,
  isDeepEqual,
  localizedInnerValues,
  type ModelDef,
  mapLocalizedInner,
  validateEntryData,
} from "@zelto/core";
import { Badge, Button, Icon, IconButton, Skeleton, StatusBadge } from "@zelto/ui";
import type { FunctionReturnType } from "convex/server";
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Loading,
  onCleanup,
  onSettled,
  Show,
  untrack,
} from "solid-js";
import { EntryRunAgentDialog } from "~/components/agents/RunAgentDialog";
import { openRunAgent } from "~/components/agents/shared";
import { createEntryApps, EntryAppMenuItems, EntryAppsContext } from "~/components/apps/EntryApps";
import {
  BrandKitFeed,
  createEntryBrand,
  EntryBrandContext,
  FieldBrandIssues,
} from "~/components/brand/EntryBrand";
import { CopilotEditMark } from "~/components/copilot/EditMark";
import { createFreezeGuard } from "~/components/freeze/Freeze";
import { HierarchyCrumbs } from "~/components/hierarchy/HierarchyParts";
import {
  blockPath,
  createEditorHandle,
  focusedPath,
  type VisualEditingLink,
} from "~/components/preview/visualEditing";
import {
  EntryPublishingDialogs,
  useUnpublishableStages,
} from "~/components/publishing/EntryPublishing";
import { openEntryPublishing } from "~/components/publishing/shared";
import { SpinnerIcon } from "~/components/Spinner";
import { StageMenuItems, usePublishableStages } from "~/components/stages/EntryStages";
import { CustomStageBadges } from "~/components/stages/stageParts";
import { SuggestTags } from "~/components/taxonomies/TaxonomyField";
import {
  EntryTranslationFileDialogs,
  EntryTranslationFileItems,
} from "~/components/translations/TranslationFiles";
import { toastMovedToTrash } from "~/components/trash/trashToast";
import { createEntryWorkflow } from "~/components/workflows/EntryWorkflow";
import { t } from "~/i18n";
import { Trans } from "~/i18n/Trans";
import { api, type Id } from "~/lib/convex";
import { type AppError, fieldErrorsOf, toAppError } from "~/lib/errors";
import { createForm } from "~/lib/form";
import { entryStatus } from "~/lib/status";
import { useWorkspace } from "~/lib/workspace";
import { ASSISTED_TYPES, AssistMenu } from "./AssistMenu";
import { createAgentEdits } from "./agentEdits";
import { BlockLocaleContext, createBlockLocales } from "./blockLocales";
import { type CopyMode, CopyToLocalesDialog } from "./CopyToLocales";
import { createConditionalField, formConditionStates } from "./conditions";
import { LockedFields, useContentAccess } from "./contentAccess";
import { type EntryCopyDialog, EntryCopyDialogs, EntryCopyMenuItems } from "./EntryCopyActions";
import { EntrySidebarSkeleton } from "./EntrySidebar";
import {
  countErrors,
  ErrorCount,
  type FieldPanel,
  FieldSection,
  fieldPanels,
  panelFields,
} from "./FieldGroups";
import { FieldInput } from "./FieldInput";
import { type FormValues, toData, toFormValue, toFormValues } from "./formValues";
import { CompareCell } from "./LocaleCompare";
import { LocalePublishDialog, LocaleStatusFeed, type LocaleStatusRow } from "./LocalePublishing";
import { CoEditingContext, createLiveEditing, DraftFeed, RemoteEditBadge } from "./liveEditing";
import { isTranslatable } from "./locales";
import { FieldPresence, PresenceAvatars, usePresence } from "./Presence";
import { PublishIssues, recordPublishFailure } from "./PublishIssues";
import { restoredValues } from "./restoredValues";
import { TranslationReview } from "./TranslationReview";
import { openVariant, VariantEditor, VariantSwitcher } from "./Variants";

export type EntryView = NonNullable<FunctionReturnType<typeof api.entries.get>>;

/** The entry's title field value, or "Untitled". */
export function entryTitle(model: ModelDef, data: Record<string, unknown> | undefined): string {
  const titleField = model.fields.find((field) => field.id === model.titleFieldId);
  const title = titleField ? data?.[titleField.apiId] : undefined;
  return typeof title === "string" && title ? title : t("common.untitled");
}

/** Loads an entry's draft in `locale`, then renders `children` with it. */
export function EntryLoader(props: {
  entryId: Id<"entries">;
  locale: string;
  /** The page shows the side column, so its skeleton does too; a sheet has none. */
  withAside?: boolean;
  /**
   * `locale` is the locale this editor instance is for. Use it, not `entry.locale`: the query's
   * store updates `entry` in place when another locale's data arrives, just before the editor
   * is replaced, and an editor reading it then would save its pending edits into that locale.
   */
  children: (entry: EntryView, locale: string) => JSX.Element;
}) {
  const draft = useQuery(() =>
    convexQuery(api.entries.get, { entryId: props.entryId, stage: "DRAFT", locale: props.locale }),
  );
  return (
    <Loading fallback={<EntryEditorSkeleton aside={props.withAside} />}>
      <Show
        when={draft.data}
        fallback={<p class="p-6 text-sm text-muted">{t("entryEditor.thisEntryDoesntExist")}</p>}
      >
        {(entry) => (
          // Keyed by the loaded entry and its locale, so the form starts over once the data for
          // another entry or locale has arrived (keying by the URL would remount while it loads).
          <For each={[`${entry().id}:${entry().locale}`]}>
            {() =>
              props.children(
                entry(),
                untrack(() => entry().locale),
              )
            }
          </For>
        )}
      </Show>
    </Loading>
  );
}

/**
 * The editor while its entry loads, laid out like `EntryEditor`: the bar with the title and
 * actions, the locale picker and fields, and the side column when `aside` is set.
 */
export function EntryEditorSkeleton(props: { aside?: boolean }) {
  return (
    <div class="@container/editor flex min-w-0 flex-1 flex-col" role="status">
      <span class="sr-only">{t("common.loading")}</span>
      <div class="flex h-14 shrink-0 items-center gap-3 border-b border-line px-5 sm:px-8">
        <div class="flex min-w-0 flex-1 items-center gap-2.5">
          <Skeleton class="h-4 w-48 max-w-full" />
          <Skeleton class="h-5 w-14 shrink-0 rounded-full" />
        </div>
        <div class="flex shrink-0 items-center gap-1.5">
          <Skeleton class="hidden size-8 @2xl/editor:block" />
          <Skeleton class="h-8 w-8 @2xl/editor:w-24" />
          <Skeleton class="h-8 w-24" />
          <Skeleton class="size-8" />
        </div>
      </div>
      <div class="flex flex-col items-start gap-8 px-5 pt-7 pb-16 sm:px-8 @4xl/editor:flex-row @4xl/editor:justify-center">
        <div class="flex w-full max-w-[45rem] min-w-0 flex-1 flex-col gap-6">
          <Skeleton class="h-8 w-40" />
          <For each={["w-12", "w-20", "w-10", "w-16", "w-24"]}>
            {(label) => (
              <div class="flex flex-col gap-2">
                <Skeleton class={`h-4 ${label}`} />
                <Skeleton class="h-8 w-full" />
              </div>
            )}
          </For>
        </div>
        <Show when={props.aside}>
          <EntrySidebarSkeleton />
        </Show>
      </div>
    </div>
  );
}

/**
 * A new entry's editor, kept once its first save creates the entry (`entryId`, null before):
 * the entry then loads into the same editor, so focus, typing and inline errors survive the
 * move to its URL. `children` gets the loaded entry, null until then. `locale` is the one the
 * editor was opened for; the caller opens the entry afresh (`EntryLoader`) in another locale.
 */
export function NewEntryLoader(props: {
  entryId: Id<"entries"> | null;
  locale: string;
  children: (entry: () => EntryView | null) => JSX.Element;
}) {
  const draft = useQuery(() =>
    convexQuery(
      api.entries.get,
      props.entryId ? { entryId: props.entryId, stage: "DRAFT", locale: props.locale } : "skip",
    ),
  );
  return props.children(() => (draft.isSuccess ? draft.data : null));
}

/** How long editing must pause before the draft saves itself. */
const AUTOSAVE_DELAY_MS = 1500;

const SAVE_STATE_LABELS = {
  get saved() {
    return t("common.saved");
  },
  get pending() {
    return t("common.unsavedChanges");
  },
  get saving() {
    return t("common.saving");
  },
  get failed() {
    return t("entryEditor.notSavedCheckTheHighlightedFields");
  },
} as const;

/**
 * Explains autosave once: shown the first time this person edits, until they dismiss it
 * (remembered per user on this device).
 */
function AutosaveHint() {
  const me = useQuery(() => convexQuery(api.instance.me, {}));
  const storageKey = () => `zelto:autosaveHintDismissed:${me.data.userId}`;
  const [dismissed, setDismissed] = createSignal(false);
  return (
    <Show when={!dismissed() && localStorage.getItem(storageKey()) === null}>
      <span
        role="note"
        class="flex shrink-0 items-center gap-1 rounded-md bg-brand-soft py-0.5 ps-2 pe-0.5 text-xs text-brand"
      >
        {t("entryEditor.autosaveHint")}
        <IconButton
          icon="x"
          variant="ghost"
          size="sm"
          label={t("common.dismiss")}
          onClick={() => {
            localStorage.setItem(storageKey(), "1");
            setDismissed(true);
          }}
        />
      </span>
    </Show>
  );
}

/** Where the sticky bar sits, and how far below it the rich text toolbars stick. */
const LAYOUTS = {
  page: { bar: "top-12", stickyTop: "6.5rem" },
  sheet: { bar: "top-0", stickyTop: "3.5rem" },
};

/** A tab of the field groups' tab bar: an underline in the brand colour when selected. */
const FIELD_TAB_CLASS =
  "-mb-px inline-flex shrink-0 items-center gap-1.5 border-0 border-b-2 border-transparent bg-transparent px-0.5 pb-2.5 text-[0.8125rem] font-medium whitespace-nowrap text-muted transition-colors hover:text-ink aria-selected:border-brand aria-selected:text-ink";

/**
 * The form for one entry in one locale under a sticky bar: the live title, status and autosave
 * state, then Publish (all locales, or chosen ones) and a menu with Save draft, Unpublish, Copy
 * ID and Delete. In a locale other than the default, fields can be copied or AI-translated from
 * the default locale, and the page can show another locale's values beside the fields. A new
 * entry (`entry` null) is created on its first save. The page and the nested editor of a
 * reference both use it; they decide what happens after creating or deleting, and when the
 * locale changes.
 */
export function EntryEditor(props: {
  model: ModelDef;
  entry: EntryView | null;
  locale: string;
  /** A page below the app header (the default), or a sheet of its own. */
  layout?: keyof typeof LAYOUTS;
  /** Shown before the title, e.g. the model in a sheet. */
  breadcrumb?: JSX.Element;
  /** Extra actions in the bar before Publish, e.g. the star and the preview. */
  actions?: JSX.Element;
  /** Beside the fields, e.g. the entry's details, comments and history. */
  aside?: JSX.Element;
  /** At the end of the bar, e.g. a sheet's close button. */
  end?: JSX.Element;
  /** Shown in each field's label row, e.g. its comments. */
  fieldAddon?: (field: FieldDef) => JSX.Element;
  /**
   * Called once a new entry's first save has created it. The editor works on as the entry's
   * own: a caller showing the entry keeps it mounted (`NewEntryLoader`).
   */
  onCreated: (entryId: Id<"entries">) => void | Promise<void>;
  onDeleted: () => void | Promise<void>;
  onLocaleChange: (locale: string) => void;
  /** The locale shown beside the fields for reference, when comparing. */
  compareLocale?: string | undefined;
  /** Turns comparing on (with a locale) or off; without it the editor doesn't offer comparing. */
  onCompareChange?: (locale: string | undefined) => void;
  /** Visual editing: the preview focuses fields here and hears which has focus (components/preview). */
  visualEditing?: VisualEditingLink;
}) {
  const workspace = useWorkspace();
  // Content permissions: hidden and read-only fields, and what the rules allow (contentAccess.ts).
  const access = useContentAccess(
    () => props.model,
    () => props.entry?.id ?? null,
    () => props.locale,
  );
  const can = (permission: string) => workspace().permissions.some((held) => held === permission);
  // Content freeze: banners, frozen controls disabled, and overrides for exempt roles.
  const freeze = createFreezeGuard(() => props.model.id);
  // A new entry is created on its first save; an existing one is updated.
  const mayEdit = () =>
    can(props.entry || createdId() ? "content:update" : "content:create") && access.canUpdate();
  const canSave = () => mayEdit() && !freeze.locked("edit") && !workflow.locked();
  /** Fields that can't be edited: a workflow step locks them, the rules deny editing this
   * locale, or the field is read-only for the member (contentAccess.ts). */
  const fieldLocked = (apiId: string) =>
    workflow.locked() || !access.canUpdate() || access.field(apiId) === "readOnly";
  const create = freeze.guard(useConvexMutation(api.entries.create));
  const update = freeze.guard(useConvexMutation(api.entries.update));
  const publish = freeze.guard(useConvexMutation(api.entries.publish));
  const copyToLocales = useConvexMutation(api.localization.copyToLocales);
  const unpublish = freeze.guard(useConvexMutation(api.entries.unpublish));
  const remove = freeze.guard(useConvexMutation(api.entries.remove));
  const restoreTrashed = useConvexMutation(api.trash.restore);
  const confirmDelete = createConfirm();
  const [busy, setBusy] = createSignal(false);
  // A new entry is created on its first save, which reports it through `onCreated` at once: the
  // caller keeps this editor when it then shows the entry (`NewEntryLoader`), so focus, typing
  // and inline errors stay.
  const [createdId, setCreatedId] = createSignal<Id<"entries"> | null>(null);
  // Publish problems of a new entry, before it has an id (PublishIssues).
  const unsavedKey = crypto.randomUUID();
  const layout = () => LAYOUTS[props.layout ?? "page"];
  const queryClient = useQueryClient();
  const locales = () => workspace().environment.locales;
  const defaultLocale = () => workspace().environment.defaultLocale;
  const languageOf = (code: string) =>
    locales().find((locale) => locale.code === code)?.displayName ?? code;
  // Copying and translating start from the default locale's draft, so they're for the others.
  const fromDefault = () => Boolean(savedId()) && canSave() && props.locale !== defaultLocale();
  // Copying out to the other locales is done from the default locale's draft.
  const toOthers = () =>
    Boolean(savedId()) && canSave() && props.locale === defaultLocale() && locales().length > 1;
  const [localeRows, setLocaleRows] = createSignal<LocaleStatusRow[]>([]);
  /** The localized fields this locale has values of its own for; undefined until loaded. */
  const translatedHere = () => localeRows().find((row) => row.locale === props.locale)?.translated;
  // Localized fields changed here since the last save: this locale's own from now on.
  const [edited, setEdited] = createSignal<Record<string, true>>({});
  /** Whether `field` shows a fallback locale's value, this locale having none of its own. */
  const isInherited = (field: FieldDef) => {
    const own = translatedHere();
    const shown = props.entry?.data[field.apiId];
    return (
      field.localized &&
      !edited()[field.apiId] &&
      own !== undefined &&
      !own.includes(field.apiId) &&
      shown !== undefined &&
      shown !== null &&
      shown !== "" &&
      !(Array.isArray(shown) && shown.length === 0)
    );
  };
  /** A localized field (or a shared one with localized inner fields): it can be copied. */
  // Copying a field reads and writes it, so not one the role limits (contentAccess.ts).
  const copiable = (field: FieldDef) =>
    access.field(field.apiId) === undefined &&
    (field.localized || hasLocalizedInner(workspace().snapshot, field));
  const [localeMode, setLocaleMode] = createSignal<"publish" | "unpublish">("publish");
  const [localeOpen, setLocaleOpen] = createSignal(false);
  const [translateFields, setTranslateFields] = createSignal<string[]>([]);
  const [translateOpen, setTranslateOpen] = createSignal(false);
  const [copyFields, setCopyFields] = createSignal<FieldDef[]>([]);
  const [copyMode, setCopyMode] = createSignal<CopyMode>("fill");
  const [copyOpen, setCopyOpen] = createSignal(false);
  // Duplicate / Copy to / Save as template (EntryCopyActions.tsx).
  const [copyDialog, setCopyDialog] = createSignal<EntryCopyDialog | null>(null);
  // The other column of side-by-side editing: the chosen locale, or another one while the
  // chosen one is being edited.
  const compareLocale = () => {
    const chosen = props.compareLocale;
    if (!chosen) return undefined;
    return chosen !== props.locale && locales().some((locale) => locale.code === chosen)
      ? chosen
      : locales().find((locale) => locale.code !== props.locale)?.code;
  };

  const form = createForm<FormValues>({
    defaultValues: toFormValues(props.model, workspace().snapshot, props.entry?.data ?? {}),
    onSubmit: async () => {
      if (!(await save())) return;
      toast(t("entryEditor.draftSaved"));
    },
  });
  // Brand kit: the form's text checked live against the kit (components/brand).
  const brand = createEntryBrand({
    model: () => props.model,
    values: () => form.values(),
    locale: () => props.locale,
    setValue: (apiId, value) => form.setValue(apiId, value),
    // Only the locale's own text is checked, not what it shows through a fallback.
    inheritedField: (apiId) => {
      const field = props.model.fields.find((candidate) => candidate.apiId === apiId);
      return field ? isInherited(field) : false;
    },
    inheritedInner: (itemId, apiId, value) => blockLocales.context.inherited(itemId, apiId, value),
  });
  // Conditional fields: which fields show and which are required, live as values change; hidden
  // fields keep their values (components/entries/conditions.ts).
  const conditionStates = createMemo(() => formConditionStates(props.model, form.values()));
  /** Whether a field shows: content permissions don't hide it, and neither do its conditions. */
  const shows = (field: FieldDef) =>
    access.field(field.apiId) !== "hidden" && conditionStates()[field.apiId]?.visible !== false;

  const isPublished = () => props.entry?.documentInStages.includes("PUBLISHED") ?? false;
  // Scheduling an unpublish: from the stages the entry is in or is scheduled to be published to.
  const unpublishFrom = useUnpublishableStages(
    () => props.entry?.id ?? createdId(),
    () => props.entry?.documentInStages ?? [],
  );
  // Stages: where this person may publish. Until that's known, assume Published (the usual case).
  const publishStages = access.publishable(usePublishableStages());
  const canPublishLive = () => publishStages()?.some((s) => s.apiId === "PUBLISHED") ?? true;
  /** The Publish button's stage when it can't be Published: the first stage allowed. */
  const buttonStage = () => (canPublishLive() ? undefined : publishStages()?.[0]);
  /** Custom stages for the Publish menu, without the button's own. */
  const menuStages = () =>
    (publishStages() ?? []).filter(
      (stage) => stage.apiId !== "PUBLISHED" && stage.apiId !== buttonStage()?.apiId,
    );
  // Publish's split menu: choosing locales (for Published), or publishing to a custom stage.
  const publishMenu = () =>
    Boolean(savedId()) && ((locales().length > 1 && canPublishLive()) || menuStages().length > 0);
  // Content freeze: why the split menu, or deleting, is frozen for the caller (lib/freezes.ts).
  const publishMenuFrozen = () =>
    (!(locales().length > 1 && canPublishLive()) ||
      Boolean(freeze.locked("publish", "PUBLISHED"))) &&
    menuStages().every((stage) => freeze.locked("publish", stage.apiId))
      ? (freeze.reason("publish", "PUBLISHED") ??
        freeze.reason("publish", menuStages()[0]?.apiId ?? "PUBLISHED"))
      : undefined;
  const deleteFrozen = () =>
    freeze.reason("edit") ??
    props.entry?.documentInStages
      .filter((stage) => stage !== "DRAFT")
      .map((stage) => freeze.reason("unpublish", stage))
      .find(Boolean);

  /** Shows a failed save on its fields; a toast too, unless it was an autosave. */
  const reportError = (error: unknown, quiet = false) => {
    const appError = toAppError(error);
    // Publish problems in other locales stay off this locale's fields (PublishIssues lists them).
    const fieldErrors = fieldErrorsOf(appError, props.locale);
    form.setErrors(fieldErrors);
    if (quiet) return;
    toast(
      appError.code === "VALIDATION_FAILED" || appError.code === "UNIQUE_VIOLATION"
        ? t("entryEditor.fixTheHighlightedFields")
        : appError.code === "CONTENT_FROZEN"
          ? t("entryEditor.contentIsFrozen")
          : appError.code === "WORKFLOW_LOCKED" || appError.code === "WORKFLOW_REQUIRED"
            ? t("entryEditor.theWorkflowDoesntAllowThis")
            : t("common.somethingWentWrong"),
      { description: appError.message },
    );
  };

  /**
   * Publishing a draft that didn't save (`draft` holds why): adds what publishing would also
   * refuse in the form's values (required fields, validations), so every problem shows at once,
   * as for a saved draft (PUB-08). Unique values and reference rules are checked once it saves.
   */
  const reportUnsavedPublish = (draft: AppError) => {
    const snapshot = workspace().snapshot;
    const known = fieldErrorsOf(draft);
    const result = toData(props.model, snapshot, form.values());
    const checked =
      "data" in result
        ? validateEntryData(props.model, snapshot, result.data, { mode: "publish" })
        : null;
    const listed =
      typeof draft.details === "object" &&
      draft.details !== null &&
      "errors" in draft.details &&
      Array.isArray(draft.details.errors)
        ? draft.details.errors
        : [];
    const more = (checked && !checked.ok ? checked.errors : []).filter((issue) => {
      const field = props.model.fields.find((candidate) => candidate.apiId === issue.path);
      // The server makes an empty slug from its source field or template as the draft saves.
      const generated =
        issue.code === "required" &&
        field?.type === "slug" &&
        Boolean(field.config?.slugSourceFieldId || field.config?.slugTemplate);
      return !generated && !(issue.path in known);
    });
    // Problems with this locale's values are listed under it, as the server lists them.
    const errors = [...listed, ...more].map((issue: unknown) => {
      const path = typeof issue === "object" && issue !== null && "path" in issue ? issue.path : "";
      const top = typeof path === "string" ? path.split(/[.[]/)[0] : undefined;
      const localized = props.model.fields.some((field) => field.apiId === top && field.localized);
      return localized && typeof issue === "object" ? { ...issue, locale: props.locale } : issue;
    });
    const error: AppError = { ...draft, code: "VALIDATION_FAILED", details: { errors } };
    recordPublishFailure(savedId() ?? unsavedKey, error);
    form.setErrors(fieldErrorsOf(error, props.locale));
    toast(t("entryEditor.fixTheHighlightedFields"));
  };

  // What the server holds for this locale, as of the last load or save. Updates send only the
  // fields that differ, so a localized value shown through a fallback locale isn't copied into
  // this locale on save.
  const loaded = toData(
    props.model,
    workspace().snapshot,
    toFormValues(props.model, workspace().snapshot, props.entry?.data ?? {}),
  );
  let savedData: Record<string, unknown> = "data" in loaded ? loaded.data : {};
  // Live editing (liveEditing.tsx, docs/COLLABORATION.md): saves send only the fields changed
  // here, others' saved changes come into fields this person isn't in, and top-level rich text
  // is co-edited through sync documents.
  const live = createLiveEditing({
    model: () => props.model,
    snapshot: () => workspace().snapshot,
    entryId: () => savedId(),
    locale: () => props.locale,
    values: () => form.values(),
    setValue: (apiId, value) => form.setValue(apiId, value),
    saved: () => savedData,
    setSaved: (data) => {
      savedData = data;
    },
    canEdit: () => canSave(),
    onError: (error) => reportError(error, true),
  });
  // AI-10: which fields the page agent changed (agentEdits.ts); `formElement` is set below.
  const agentEdits = createAgentEdits(() => formElement);

  // Shared blocks' localized inner fields (blockLocales.ts): inherited values, own ones, and
  // saving only this locale's own.
  const blockLocales = createBlockLocales({
    model: () => props.model,
    snapshot: () => workspace().snapshot,
    locale: () => props.locale,
    defaultLocale,
    locales,
    entryId: () => savedId(),
    canEdit: () => canSave(),
    serverOwn: () =>
      localeRows()
        .find((row) => row.locale === props.locale)
        ?.translatedInner.flatMap((field) => field.keys),
    queryClient,
  });
  // Once the saved draft has a field's value, it shows as this locale's own by itself.
  createEffect(
    () => translatedHere(),
    (own) => {
      const kept = Object.keys(edited()).filter((apiId) => !own?.includes(apiId));
      if (kept.length !== Object.keys(edited()).length) {
        setEdited(Object.fromEntries(kept.map((apiId) => [apiId, true])));
      }
    },
  );
  /** A localized field changed here to `value`: it's this locale's own unless emptied. */
  const markEdited = (field: FieldDef, value: unknown) => {
    if (!field.localized) return;
    const emptied = value === null || value === "" || (Array.isArray(value) && value.length === 0);
    if (emptied === !edited()[field.apiId]) return;
    setEdited(
      emptied
        ? Object.fromEntries(
            Object.keys(edited()).flatMap((apiId) =>
              apiId === field.apiId ? [] : [[apiId, true]],
            ),
          )
        : { ...edited(), [field.apiId]: true },
    );
  };

  /** Whether the form holds something the server doesn't: changed or invalid values. */
  const isDirty = () => {
    const result = toData(props.model, workspace().snapshot, form.values());
    return "errors" in result || Object.keys(live.patch(result.data)).length > 0;
  };

  const [saveState, setSaveState] = createSignal<"saved" | "pending" | "saving" | "failed">(
    "saved",
  );
  // Whether this person has edited here, which shows the one-time autosave hint.
  const [editedHere, setEditedHere] = createSignal(false);
  // The draft matches the published version for this locale: nothing new to publish.
  const upToDate = () => {
    const entry = props.entry;
    if (!entry) return false;
    return entryStatus(entry) === "published" && saveState() === "saved" && !buttonStage();
  };

  /**
   * Saves the draft; returns the entry id, or null when the save failed. `publishing`: a publish
   * follows, so a draft that can't be saved reports what publishing would refuse too.
   */
  const save = async (quiet = false, publishing = false): Promise<Id<"entries"> | null> => {
    const result = toData(props.model, workspace().snapshot, form.values());
    if ("errors" in result) {
      if (publishing) {
        reportUnsavedPublish({
          code: "VALIDATION_FAILED",
          message: t("entryEditor.fixTheHighlightedFields"),
          details: {
            errors: Object.entries(result.errors).map(([path, message]) => ({ path, message })),
          },
        });
      } else {
        form.setErrors(result.errors);
      }
      return null;
    }
    form.setErrors({});
    try {
      const existingId = props.entry?.id ?? createdId();
      if (existingId) {
        // Co-edited rich text is written into the draft first.
        await live.flush();
        const changed = live.patch(result.data);
        if (Object.keys(changed).length > 0) {
          // Inherited inner values of shared blocks aren't sent: they'd become overrides.
          const own = await blockLocales.ownData(changed);
          // What this editor last saw of each block field sent, as the locale's own view, so
          // the server merges it with a concurrent save (liveEditing.tsx). A localized block
          // field this locale has no value of its own for shows a fallback: it replaces.
          const translated = translatedHere();
          const bases = await blockLocales.ownBases(
            Object.fromEntries(
              Object.entries(live.bases(changed)).filter(([apiId]) => {
                const field = props.model.fields.find((candidate) => candidate.apiId === apiId);
                return !field?.localized || translated?.includes(apiId);
              }),
            ),
          );
          // AI-10: fields the page agent set are saved as its changes, to undo (agentEdits.ts).
          const agentFields = agentEdits.of(Object.keys(own));
          await live.save(changed, () =>
            update({
              entryId: existingId,
              locale: props.locale,
              data: own,
              ...(Object.keys(bases).length > 0 ? { bases } : {}),
              ...(agentFields.length > 0 ? { agentFields } : {}),
            }),
          );
          agentEdits.saved(agentFields);
        }
        if (!isDirty()) setSaveState("saved");
        return existingId;
      }
      const entryId = await create({
        environmentId: workspace().environment._id,
        modelApiId: props.model.apiId,
        locale: props.locale,
        data: result.data,
      });
      setCreatedId(entryId);
      savedData = result.data;
      await props.onCreated(entryId);
      return entryId;
    } catch (error) {
      const appError = toAppError(error);
      if (publishing && appError.code === "VALIDATION_FAILED") reportUnsavedPublish(appError);
      else reportError(error, quiet);
      return null;
    }
  };

  // Autosave: a saved entry's draft is saved once editing pauses, and when the editor closes.
  // A new entry waits for its first explicit save, so typing doesn't create entries.
  const savedId = () => props.entry?.id ?? createdId();
  /** Variants (Variants.tsx): the variant shown in place of the entry's fields, if any. */
  const shownVariant = () => {
    const entryId = savedId();
    return props.model.variants && entryId ? openVariant(entryId) : null;
  };
  const setFocusField = usePresence(savedId);
  // Review workflows: the step pill, moves in place of Publish, and locked steps.
  const workflow = createEntryWorkflow(
    () => props.model.id,
    savedId,
    () => props.locale,
  );
  const autosaving = () => Boolean(props.entry || createdId()) && canSave();
  // Apps (components/apps, docs/APPS.md): field, sidebar and action frames read the form and set
  // fields through it, so their edits autosave like typing does.
  const entryApps = createEntryApps({
    model: () => props.model,
    entryId: () => savedId(),
    locale: () => props.locale,
    values: () => form.values(),
    setValue: (apiId, value) => form.setValue(apiId, value),
    locked: (apiId) => !canSave() || fieldLocked(apiId),
  });
  const autosave = async () => {
    if (busy()) return;
    if (!isDirty()) {
      setSaveState("saved");
      return;
    }
    setSaveState("saving");
    if (!(await save(true))) setSaveState("failed");
  };
  createEffect(
    () => (autosaving() ? form.values() : null),
    (values) => {
      if (!values || !isDirty()) return;
      setSaveState("pending");
      setEditedHere(true);
      const timer = window.setTimeout(() => void autosave(), AUTOSAVE_DELAY_MS);
      return () => window.clearTimeout(timer);
    },
  );
  onCleanup(() => {
    if (autosaving() && isDirty()) void save(true);
  });

  // Values restored from an earlier version (VersionCompare.tsx) were saved by the server; show
  // them, and count them as saved. Only restores made while this editor is open apply.
  const openedAt = Date.now();
  createEffect(
    () => restoredValues(),
    (restored) => {
      if (!restored || restored.at < openedAt) return;
      if (restored.entryId !== savedId() || restored.locale !== props.locale) return;
      const values = toFormValues(props.model, workspace().snapshot, restored.data);
      for (const apiId of Object.keys(restored.data)) {
        // Co-edited rich text reloads from the draft by itself (components/richtext).
        if (!live.isCoEdited(apiId)) form.setValue(apiId, values[apiId]);
      }
      savedData = { ...savedData, ...restored.data };
    },
  );

  /**
   * Puts `data` (API values by field apiId) in the form. Each is saved even when it equals the
   * value shown through a fallback locale, since it becomes this locale's own.
   */
  const applyValues = (data: Record<string, unknown>) => {
    const values = toFormValues(props.model, workspace().snapshot, data);
    for (const apiId of Object.keys(data)) {
      const field = props.model.fields.find((candidate) => candidate.apiId === apiId);
      if (field) markEdited(field, data[apiId]);
      form.setValue(apiId, values[apiId]);
    }
    savedData = Object.fromEntries(Object.entries(savedData).filter(([key]) => !(key in data)));
    if (autosaving()) void autosave();
  };

  /** The default locale's draft, fresh from the server. */
  const defaultDraft = async () => {
    const entryId = savedId();
    if (!entryId) return null;
    return await queryClient.query({
      ...convexQuery(api.entries.get, { entryId, stage: "DRAFT", locale: defaultLocale() }),
      staleTime: 0,
    });
  };

  /**
   * Puts `values` (API data by `innerValueKey`) into the localized inner fields of a shared
   * component field's blocks, as this locale's own; `fill` only where the locale has none.
   * Returns how many values changed.
   */
  const applyInner = (field: FieldDef, values: Record<string, unknown>, fill: boolean) => {
    const snapshot = workspace().snapshot;
    const keys: string[] = [];
    const next = mapLocalizedInner(
      snapshot,
      field,
      form.values()[field.apiId],
      (itemId, inner, current) => {
        const key = innerValueKey(itemId, inner.apiId);
        const value = values[key];
        if (value === undefined || value === null || value === "") return current;
        const own =
          current !== null &&
          current !== undefined &&
          current !== "" &&
          !blockLocales.context.inherited(itemId, inner.apiId, current);
        if (fill && own) return current;
        const shown = toFormValue(inner, snapshot, value);
        if (isDeepEqual(shown, current) && own) return current;
        keys.push(key);
        return shown;
      },
    );
    if (keys.length === 0) return 0;
    blockLocales.ownKeys(keys);
    form.setValue(field.apiId, next);
    if (autosaving()) void autosave();
    return keys.length;
  };

  const copyFromDefault = async (field: FieldDef) => {
    const source = await defaultDraft();
    if (field.localized) {
      applyValues({ [field.apiId]: source?.data[field.apiId] ?? null });
    } else {
      // Shared blocks: each localized inner value, block by block (by item id).
      applyInner(
        field,
        localizedInnerValues(workspace().snapshot, field, source?.data[field.apiId]),
        false,
      );
    }
    toast(
      t("entryEditor.copiedFrom", {
        displayName: field.displayName,
        language: languageOf(defaultLocale()),
      }),
    );
  };

  /** Copies the default locale's values into the localized fields this locale has none for. */
  const fillFromDefault = async () => {
    const own = translatedHere();
    if (!own) return;
    const source = await defaultDraft();
    const current = toData(props.model, workspace().snapshot, form.values());
    const data = Object.fromEntries(
      props.model.fields.flatMap((field) => {
        const value = source?.data[field.apiId];
        // Fields typed into since the last save keep what was typed.
        const untouched =
          "data" in current && isDeepEqual(current.data[field.apiId], savedData[field.apiId]);
        const filled =
          value !== undefined &&
          value !== null &&
          value !== "" &&
          !(Array.isArray(value) && value.length === 0);
        return field.localized && !own.includes(field.apiId) && untouched && filled
          ? [[field.apiId, value]]
          : [];
      }),
    );
    // Shared blocks: their localized inner values the locale has none of its own for.
    const innerCount = props.model.fields
      .filter((field) => hasLocalizedInner(workspace().snapshot, field))
      .reduce(
        (sum, field) =>
          sum +
          applyInner(
            field,
            localizedInnerValues(workspace().snapshot, field, source?.data[field.apiId]),
            true,
          ),
        0,
      );
    const count = Object.keys(data).length + innerCount;
    if (count === 0) {
      toast(t("entryEditor.everyFieldHasAValue", { language: languageOf(props.locale) }));
      return;
    }
    if (Object.keys(data).length > 0) applyValues(data);
    toast(t("entryEditor.filledFrom", { count, language: languageOf(defaultLocale()) }));
  };

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    try {
      await action();
    } finally {
      setBusy(false);
    }
  };

  /** Saves the draft, then publishes it: every locale, or only `chosen`; to `toStage` if given. */
  const onPublish = (chosen?: string[], toStage?: string) =>
    run(async () => {
      const entryId = await save(false, true);
      if (!entryId) return;
      try {
        await publish({
          entryId,
          ...(chosen ? { locales: chosen } : {}),
          ...(toStage ? { toStage } : {}),
        });
        const stage = workspace().environment.stages.find((s) => s.apiId === toStage);
        toast(
          stage
            ? t("entryEditor.publishedTo", { displayName: stage.displayName })
            : chosen
              ? t("entryEditor.published", { chosen: chosen.map(languageOf).join(", ") })
              : t("common.published"),
        );
        recordPublishFailure(entryId, null);
      } catch (error) {
        // Every problem that blocked it, in every locale (PUB-08).
        recordPublishFailure(entryId, toAppError(error));
        reportError(error);
      }
    });

  /** Takes the entry out of PUBLISHED: entirely, or only `chosen`. */
  const onUnpublish = (chosen?: string[]) =>
    run(async () => {
      const entry = props.entry;
      if (!entry) return;
      try {
        await unpublish({ entryId: entry.id, ...(chosen ? { locales: chosen } : {}) });
        toast(
          chosen
            ? t("entryEditor.unpublished", { chosen: chosen.map(languageOf).join(", ") })
            : t("entryEditor.unpublished2"),
        );
      } catch (error) {
        reportError(error);
      }
    });

  const openLocaleDialog = (mode: "publish" | "unpublish") => {
    setLocaleMode(mode);
    setLocaleOpen(true);
  };
  const openTranslation = (apiIds: string[]) => {
    setTranslateFields(apiIds);
    setTranslateOpen(true);
  };
  const openCopy = (fields: FieldDef[], mode: CopyMode) => {
    setCopyFields(fields);
    setCopyMode(mode);
    setCopyOpen(true);
  };

  /** Saves the draft, then copies `copyFields` from it into `targets`. */
  const onCopyToLocales = (mode: CopyMode, targets: string[]) =>
    run(async () => {
      const entryId = await save();
      if (!entryId) return;
      try {
        const written = await copyToLocales({
          entryId,
          fieldApiIds: copyFields().map((field) => field.apiId),
          mode,
          locales: targets,
        });
        const changed = written.filter((row) => row.fields.length > 0);
        toast(
          changed.length > 0
            ? t("entryEditor.copiedTo", {
                changed: changed.map((row) => languageOf(row.locale)).join(", "),
              })
            : t("entryEditor.nothingToCopyTheOtherLocales"),
        );
      } catch (error) {
        reportError(error);
      }
    });

  const onDelete = () =>
    run(async () => {
      const entryId = props.entry?.id ?? createdId();
      if (!entryId || !(await confirmDelete())) return;
      try {
        await remove({ entryId });
        // Deleting moves the entry to the trash; the toast offers Undo (components/trash).
        toastMovedToTrash(
          [entryId],
          restoreTrashed,
          workspace().permissions.includes("content:publish"),
        );
        await props.onDeleted();
      } catch (error) {
        reportError(error);
      }
    });

  // The title as it's typed; a new entry is "New entry" until it has one.
  const title = () => {
    const typed = entryTitle(props.model, form.values());
    return typed === "Untitled" && !savedId() ? t("common.newEntry") : typed;
  };

  // Tabs and sections from the model's field groups; a single panel when it has no tabs.
  const fieldLayout = createMemo(() => fieldPanels(props.model));
  const [activeTab, setActiveTab] = createSignal("content");
  // The selected tab, or the first when the selected one is gone (e.g. its group was removed).
  const shownTab = () => {
    const panels = fieldLayout().panels;
    return panels.some((panel) => panel.value === activeTab())
      ? activeTab()
      : (panels[0]?.value ?? "content");
  };
  // When errors appear and the open tab has none, show the first tab that does: publishing
  // with a missing required field in another tab lands on it.
  createEffect(
    () => form.errors(),
    (errors) => {
      const { tabs, panels } = fieldLayout();
      if (!tabs) return;
      const open = panels.find((panel) => panel.value === shownTab());
      if (open && countErrors(errors, panelFields(open)) > 0) return;
      const failing = panels.find((panel) => countErrors(errors, panelFields(panel)) > 0);
      if (failing) setActiveTab(failing.value);
    },
  );
  // Visual editing: the preview focuses fields and changes block lists (components/preview).
  let formElement: HTMLFormElement | undefined;
  onSettled(() =>
    props.visualEditing?.attach(
      createEditorHandle({
        form: () => formElement,
        model: () => props.model,
        snapshot: () => workspace().snapshot,
        entryId: () => savedId(),
        values: () => form.values(),
        setValue: (apiId, value) => form.setValue(apiId, value),
        showField: (apiId) => {
          const panel = fieldLayout().panels.find((candidate) =>
            panelFields(candidate).some((field) => field.apiId === apiId),
          );
          if (panel) setActiveTab(panel.value);
        },
        canEdit: () => canSave() && !busy(),
      }),
    ),
  );

  /**
   * One field: its input with presence, copy, translate and AI actions, and the compare cell.
   * `shown` is the field as conditions make it (required or not; conditions.ts).
   */
  const renderField = (field: FieldDef, shown: () => FieldDef) => (
    // Beside each field while comparing: its value in the other locale.
    <div
      class={
        compareLocale() ? "grid items-start gap-x-8 gap-y-2 @4xl/editor:grid-cols-2" : "contents"
      }
    >
      {/* Focus inside a field is shared with the others who have the entry open; hover
                and focus reveal its actions. */}
      {/* Review workflows: a locked step disables the field's controls. */}
      {/* Content permissions: a read-only field, or a locale the rules don't let the member
                edit, disables the field's controls too. */}
      <fieldset
        disabled={fieldLocked(field.apiId)}
        class="group/field m-0 min-w-0 border-0 p-0"
        data-field={field.apiId}
        onFocusIn={(event) => {
          setFocusField(field.apiId);
          const path = focusedPath(event.target, field.apiId);
          live.focus(field.apiId, path);
          // The preview names blocks by item id (content source maps).
          props.visualEditing?.fieldFocused(blockPath(form.values(), path, "id"));
        }}
        onFocusOut={(event) => {
          const next = event.relatedTarget;
          if (!(next instanceof Node && event.currentTarget.contains(next))) {
            setFocusField(null);
            live.focus(null);
          }
        }}
      >
        <FieldInput
          field={shown()}
          path={field.apiId}
          value={form.values()[field.apiId]}
          onValueChange={(next) => {
            markEdited(field, next);
            form.setValue(field.apiId, next);
          }}
          errors={form.errors()}
          locale={props.locale}
          inherited={isInherited(field)}
          entry={props.entry ? { id: props.entry.id, updatedAt: props.entry.updatedAt } : null}
          addon={
            <>
              <Show when={savedId()}>
                {(entryId) => (
                  <>
                    <FieldPresence entryId={entryId()} field={field.apiId} />
                    {/* Live editing: someone else just changed this field (liveEditing.tsx). */}
                    <RemoteEditBadge entryId={entryId()} mark={live.marks()[field.apiId]} />
                    {/* The Copilot just changed it, with Undo and Keep (copilot/EditMark.tsx). */}
                    <CopilotEditMark
                      entryId={entryId()}
                      locale={props.locale}
                      field={field.apiId}
                    />
                  </>
                )}
              </Show>
              <Show when={fromDefault() && copiable(field)}>
                <IconButton
                  icon="copy"
                  variant="ghost"
                  size="sm"
                  label={t("entryEditor.copyFrom", {
                    displayName: field.displayName,
                    language: languageOf(defaultLocale()),
                  })}
                  class="opacity-0 transition-opacity group-focus-within/field:opacity-100 group-hover/field:opacity-100 focus-visible:opacity-100"
                  disabled={busy()}
                  onClick={() => void copyFromDefault(field)}
                />
              </Show>
              <Show when={toOthers() && copiable(field)}>
                <IconButton
                  icon="layers"
                  variant="ghost"
                  size="sm"
                  label={t("entryEditor.copyToAllLocales", { displayName: field.displayName })}
                  class="opacity-0 transition-opacity group-focus-within/field:opacity-100 group-hover/field:opacity-100 focus-visible:opacity-100"
                  disabled={busy()}
                  onClick={() => openCopy([field], "overwrite")}
                />
              </Show>
              <Show
                when={
                  (ASSISTED_TYPES[field.type] ||
                    (fromDefault() && isTranslatable(field, workspace().snapshot))) &&
                  canSave()
                }
              >
                <AssistMenu
                  model={props.model}
                  field={field}
                  value={form.values()[field.apiId]}
                  values={() => form.values()}
                  locale={props.locale}
                  onUse={(value) => form.setValue(field.apiId, value)}
                  translateFrom={languageOf(defaultLocale())}
                  onTranslate={
                    fromDefault() && isTranslatable(field, workspace().snapshot)
                      ? () => openTranslation([field.apiId])
                      : undefined
                  }
                />
              </Show>
              {/* Taxonomies: AI tag suggestions (components/taxonomies/TaxonomyField.tsx). */}
              <Show when={field.type === "taxonomy" && canSave()}>
                <SuggestTags
                  model={props.model}
                  field={field}
                  value={form.values()[field.apiId]}
                  values={() => form.values()}
                  locale={props.locale}
                  onValueChange={(value) => form.setValue(field.apiId, value)}
                />
              </Show>
              {props.fieldAddon?.(field)}
            </>
          }
        />
        <FieldBrandIssues field={field} />
      </fieldset>
      <Show when={compareLocale()}>
        {(code) => (
          <Show when={savedId()}>
            {(entryId) => <CompareCell entryId={entryId()} field={field} locale={code()} />}
          </Show>
        )}
      </Show>
    </div>
  );

  /** A panel's fields, then its sections. */
  const renderPanel = (panel: FieldPanel) => (
    <EntryAppsContext value={entryApps}>
      <EntryBrandContext value={brand}>
        <LockedFields value={fieldLocked}>
          {/* Co-editing: top-level rich text syncs through its document (liveEditing.tsx). */}
          <CoEditingContext value={live.context}>
            {/* Shared blocks' localized inner fields (blockLocales.ts). */}
            <BlockLocaleContext value={blockLocales.context}>
              {/* Content permissions and conditions: hidden fields aren't shown at all. */}
              <For each={panel.fields.filter(shows)}>
                {(field) => renderField(field, createConditionalField(field, conditionStates))}
              </For>
              <For each={panel.sections}>
                {(section) => (
                  <Show when={section.fields.some(shows)}>
                    <FieldSection
                      group={section.group}
                      errors={countErrors(form.errors(), section.fields)}
                    >
                      <For each={section.fields.filter(shows)}>
                        {(field) =>
                          renderField(field, createConditionalField(field, conditionStates))
                        }
                      </For>
                    </FieldSection>
                  </Show>
                )}
              </For>
            </BlockLocaleContext>
          </CoEditingContext>
        </LockedFields>
      </EntryBrandContext>
    </EntryAppsContext>
  );

  return (
    // The editor's own width (not the window's) decides whether the sidebar fits beside the
    // form, so it reflows the same in the page, next to the app sidebar and in a sheet.
    <div
      class="@container/editor flex min-w-0 flex-1 flex-col"
      style={{ "--editor-sticky-top": layout().stickyTop }}
    >
      <div
        class={`sticky z-10 flex h-14 shrink-0 items-center gap-3 border-b border-line bg-surface/85 px-5 backdrop-blur-md sm:px-8 ${layout().bar}`}
      >
        <div class="flex min-w-0 flex-1 items-center gap-2.5">
          {props.breadcrumb}
          <div class="flex min-w-0 flex-col">
            <h1
              class="min-w-0 truncate text-[0.9375rem] font-semibold tracking-tight"
              title={title()}
            >
              {title()}
            </h1>
            {/* Hierarchies: where the entry sits in its tree (components/hierarchy). */}
            <Show when={props.model.hierarchical ? savedId() : null}>
              {(entryId) => (
                <HierarchyCrumbs entryId={entryId()} model={props.model} locale={props.locale} />
              )}
            </Show>
          </div>
          <Show when={savedId()}>
            {/* On a phone the title needs the room; the status is in the Details panel too. */}
            <span class="hidden shrink-0 @md/editor:flex">
              <StatusBadge
                status={props.entry ? entryStatus(props.entry) : "draft"}
                title={
                  props.entry && entryStatus(props.entry) === "changed"
                    ? t("entryEditor.publishedWithNewerDraftChanges")
                    : undefined
                }
              />
            </span>
            {/* Stages: the custom stages the entry is in. */}
            <span class="hidden items-center gap-1 @2xl/editor:flex">
              <CustomStageBadges stages={props.entry?.documentInStages ?? []} />
            </span>
          </Show>
          {/* Review workflows: the entry's step (the first step for a new entry). */}
          <Show when={workflow.applies()}>
            <span class="hidden @2xl/editor:flex">
              <workflow.Pill />
            </span>
          </Show>
          <Show when={autosaving()}>
            {/* A failed save always shows; "Saving…"/"Saved" only where the bar has room. */}
            <span
              role="status"
              class={`shrink-0 items-center gap-1 text-xs ${
                saveState() === "failed"
                  ? "flex text-red-600 dark:text-red-400"
                  : "hidden text-muted @2xl/editor:flex"
              }`}
            >
              <Show when={saveState() === "saving"}>
                <SpinnerIcon class="size-3" />
              </Show>
              <Show when={saveState() === "saved"}>
                <Icon name="check" class="size-3" />
              </Show>
              {SAVE_STATE_LABELS[saveState()]}
            </span>
          </Show>
          <Show when={editedHere()}>
            <Loading fallback={null}>
              <AutosaveHint />
            </Loading>
          </Show>
          <Show when={!canSave()}>
            <Badge>{t("common.readOnly")}</Badge>
            {/* Content permissions: why the rules keep this locale read-only. */}
            <Show when={!access.canUpdate()}>
              <span class="hidden truncate text-xs text-muted @3xl/editor:inline">
                {t("entryEditor.youCantEditContentOfThis", { language: languageOf(props.locale) })}
              </span>
            </Show>
          </Show>
        </div>
        <div class="flex shrink-0 items-center gap-1.5">
          <Show when={savedId()}>
            {(entryId) => (
              <span class="me-1 hidden @2xl/editor:flex">
                <PresenceAvatars
                  entryId={entryId()}
                  fieldName={(apiId) =>
                    props.model.fields.find((field) => field.apiId === apiId)?.displayName ?? apiId
                  }
                />
              </span>
            )}
          </Show>
          <Show when={Boolean(props.onCompareChange) && savedId() && locales().length > 1}>
            <IconButton
              icon="columns"
              variant="ghost"
              label={t("entryEditor.compareLocale")}
              aria-pressed={props.compareLocale ? "true" : "false"}
              class={`@max-xl/editor:hidden ${props.compareLocale ? "bg-brand-soft text-brand" : ""}`}
              onClick={() =>
                props.onCompareChange?.(
                  props.compareLocale
                    ? undefined
                    : props.locale === defaultLocale()
                      ? locales().find((locale) => locale.code !== props.locale)?.code
                      : defaultLocale(),
                )
              }
            />
          </Show>
          {props.actions}
          {/* A new entry doesn't autosave: its first save is explicit. */}
          <Show when={!savedId() && canSave()}>
            <Button disabled={busy()} onClick={() => void run(() => form.submit())}>
              {t("entryEditor.saveDraft")}
            </Button>
          </Show>
          {/* Publishing saves the draft first; with several locales, some can be chosen. */}
          <Show
            when={
              mayEdit() &&
              can("content:publish") &&
              (canPublishLive() || buttonStage()) &&
              !workflow.applies()
            }
          >
            <div
              class="flex items-center"
              title={
                freeze.reason("publish", buttonStage()?.apiId ?? "PUBLISHED") ??
                (upToDate() ? t("entryEditor.nothingNewToPublish") : undefined)
              }
            >
              <Button
                variant="solid"
                class={publishMenu() ? "rounded-e-none" : ""}
                disabled={
                  busy() ||
                  upToDate() ||
                  Boolean(freeze.locked("publish", buttonStage()?.apiId ?? "PUBLISHED"))
                }
                onClick={() => void onPublish(undefined, buttonStage()?.apiId)}
              >
                {buttonStage()
                  ? t("entryEditor.publishTo", { displayName: buttonStage()?.displayName })
                  : upToDate()
                    ? t("common.published")
                    : t("common.publish")}
              </Button>
              <Show when={publishMenu()}>
                <Menu>
                  <MenuTrigger
                    data-variant="solid"
                    data-icon-only=""
                    aria-label={t("entryEditor.publishOptions")}
                    title={publishMenuFrozen() ?? t("entryEditor.publishOptions")}
                    disabled={busy() || Boolean(publishMenuFrozen())}
                    class="w-7 rounded-s-none border-s border-s-white/25"
                  >
                    <Icon name="chevronDown" />
                  </MenuTrigger>
                  <MenuContent align="end" class="min-w-56">
                    <Show when={locales().length > 1 && canPublishLive()}>
                      <MenuItem
                        disabled={Boolean(freeze.locked("publish", "PUBLISHED"))}
                        title={freeze.reason("publish", "PUBLISHED")}
                        onSelect={() => void onPublish()}
                      >
                        <MenuItemIcon>
                          <Icon name="send" />
                        </MenuItemIcon>
                        {t("entryEditor.publishAllLocales")}
                      </MenuItem>
                      <MenuItem
                        disabled={Boolean(freeze.locked("publish", "PUBLISHED"))}
                        title={freeze.reason("publish", "PUBLISHED")}
                        onSelect={() => openLocaleDialog("publish")}
                      >
                        <MenuItemIcon>
                          <Icon name="globe" />
                        </MenuItemIcon>
                        {t("entryEditor.publishSelectedLocales")}
                      </MenuItem>
                    </Show>
                    {/* Stages: one item per custom stage the person may publish to. */}
                    <StageMenuItems
                      stages={menuStages().filter(
                        (stage) => !freeze.locked("publish", stage.apiId),
                      )}
                      verb={t("common.publishTo")}
                      separator={locales().length > 1 && canPublishLive()}
                      disabled={busy()}
                      onSelect={(stage) => void onPublish(undefined, stage)}
                    />
                    {/* Content freeze: stages publishing to is frozen for, listed but disabled. */}
                    <StageMenuItems
                      stages={menuStages().filter((stage) => freeze.locked("publish", stage.apiId))}
                      verb={t("common.publishTo")}
                      separator={
                        locales().length > 1 &&
                        canPublishLive() &&
                        menuStages().every((stage) => freeze.locked("publish", stage.apiId))
                      }
                      disabled
                      onSelect={() => {}}
                    />
                  </MenuContent>
                </Menu>
              </Show>
            </div>
          </Show>
          {/* Review workflows: under a workflow, entries move through steps instead. */}
          <Show when={workflow.applies() && savedId()}>
            <workflow.Actions
              busy={busy()}
              run={run}
              save={() => save()}
              onError={(error) => reportError(error)}
              onPublish={() => void onPublish()}
              dirty={isDirty()}
            />
          </Show>
          <Show when={savedId()}>
            {(entryId) => (
              <Menu>
                <MenuTrigger
                  data-variant="ghost"
                  data-icon-only=""
                  aria-label={t("entryEditor.moreEntryActions")}
                  title={t("common.moreActions")}
                >
                  <Icon name="ellipsis" />
                </MenuTrigger>
                <MenuContent align="end" class="min-w-48">
                  <Show when={canSave()}>
                    <MenuItem disabled={busy()} onSelect={() => void run(() => form.submit())}>
                      <MenuItemIcon>
                        <Icon name="check" />
                      </MenuItemIcon>
                      <Trans
                        message="entryEditor.saveDraftS"
                        tags={{
                          menushortcut: (children) => <MenuShortcut>{children}</MenuShortcut>,
                        }}
                      />
                    </MenuItem>
                  </Show>
                  <Show
                    when={
                      isPublished() &&
                      can("content:publish") &&
                      canPublishLive() &&
                      access.canUnpublish("PUBLISHED")
                    }
                  >
                    <MenuItem
                      disabled={busy() || Boolean(freeze.locked("unpublish", "PUBLISHED"))}
                      title={freeze.reason("unpublish", "PUBLISHED")}
                      onSelect={() => void onUnpublish()}
                    >
                      <MenuItemIcon>
                        <Icon name="eye" />
                      </MenuItemIcon>
                      {t("entryEditor.unpublishAllLocales", { count: locales().length })}
                    </MenuItem>
                    <Show when={locales().length > 1}>
                      <MenuItem
                        disabled={busy() || Boolean(freeze.locked("unpublish", "PUBLISHED"))}
                        onSelect={() => openLocaleDialog("unpublish")}
                      >
                        <MenuItemIcon>
                          <Icon name="globe" />
                        </MenuItemIcon>
                        {t("entryEditor.unpublishSelectedLocales")}
                      </MenuItem>
                    </Show>
                  </Show>
                  {/* Scheduling and releases (components/publishing). */}
                  <Show when={can("content:publish") && workflow.mayPublish()}>
                    <MenuSeparator />
                    <MenuItem
                      onSelect={() =>
                        openEntryPublishing({
                          entryId: entryId(),
                          kind: "schedule",
                          action: "publish",
                        })
                      }
                    >
                      <MenuItemIcon>
                        <Icon name="clock" />
                      </MenuItemIcon>
                      {t("entryEditor.schedulePublish")}
                    </MenuItem>
                    <Show when={unpublishFrom().length > 0}>
                      <MenuItem
                        onSelect={() =>
                          openEntryPublishing({
                            entryId: entryId(),
                            kind: "schedule",
                            action: "unpublish",
                          })
                        }
                      >
                        <MenuItemIcon>
                          <Icon name="clock" />
                        </MenuItemIcon>
                        {t("entryEditor.scheduleUnpublish")}
                      </MenuItem>
                    </Show>
                    <MenuItem
                      onSelect={() => openEntryPublishing({ entryId: entryId(), kind: "release" })}
                    >
                      <MenuItemIcon>
                        <Icon name="layers" />
                      </MenuItemIcon>
                      {t("entryEditor.addToRelease")}
                    </MenuItem>
                  </Show>
                  <Show when={fromDefault()}>
                    <MenuSeparator />
                    <MenuItem
                      disabled={
                        busy() ||
                        !props.model.fields.some((field) =>
                          isTranslatable(field, workspace().snapshot),
                        )
                      }
                      onSelect={() =>
                        openTranslation(
                          props.model.fields
                            .filter((field) => isTranslatable(field, workspace().snapshot))
                            .map((field) => field.apiId),
                        )
                      }
                    >
                      <MenuItemIcon>
                        <Icon name="sparkles" />
                      </MenuItemIcon>
                      {t("entryEditor.translateEntry")}
                    </MenuItem>
                    <MenuItem disabled={busy()} onSelect={() => void fillFromDefault()}>
                      <MenuItemIcon>
                        <Icon name="copy" />
                      </MenuItemIcon>
                      {t("entryEditor.fillEmptyFieldsFrom", {
                        language: languageOf(defaultLocale()),
                      })}
                    </MenuItem>
                    <MenuSeparator />
                  </Show>
                  <Show when={toOthers() && props.model.fields.some(copiable)}>
                    <MenuSeparator />
                    <MenuItem
                      disabled={busy()}
                      onSelect={() => openCopy(props.model.fields.filter(copiable), "fill")}
                    >
                      <MenuItemIcon>
                        <Icon name="globe" />
                      </MenuItemIcon>
                      {t("entryEditor.copyAllFieldsToEveryLocale")}
                    </MenuItem>
                    <MenuSeparator />
                  </Show>
                  <EntryCopyMenuItems
                    entryId={entryId()}
                    model={props.model}
                    disabled={busy()}
                    onOpenDialog={setCopyDialog}
                  />
                  {/* Translation files for vendors (components/translations). */}
                  <EntryTranslationFileItems entryId={entryId()} />
                  {/* Content agents: suggestions for this entry (components/agents). */}
                  <Show when={can("content:update")}>
                    <MenuItem
                      onSelect={() =>
                        openRunAgent({ modelApiId: props.model.apiId, entryIds: [entryId()] })
                      }
                    >
                      <MenuItemIcon>
                        <Icon name="sparkles" />
                      </MenuItemIcon>
                      {t("entryEditor.runAgent")}
                    </MenuItem>
                  </Show>
                  <MenuItem
                    onSelect={() =>
                      void navigator.clipboard
                        .writeText(entryId())
                        .then(() =>
                          toast(t("entryEditor.entryIdCopied"), { description: entryId() }),
                        )
                    }
                  >
                    <MenuItemIcon>
                      <Icon name="copy" />
                    </MenuItemIcon>
                    {t("entryEditor.copyId")}
                  </MenuItem>
                  {/* Apps' entry actions, each opening the app in a dialog (components/apps). */}
                  <EntryAppMenuItems bridge={entryApps} />
                  <Show when={can("content:delete") && access.canDelete()}>
                    <MenuSeparator />
                    <MenuItem
                      class="text-red-600 dark:text-red-400"
                      disabled={busy() || Boolean(deleteFrozen())}
                      title={deleteFrozen()}
                      data-agent-confirm={t("entryEditor.movesThisEntryWithItsPublished")}
                      onSelect={() => void onDelete()}
                    >
                      <MenuItemIcon>
                        <Icon name="trash" />
                      </MenuItemIcon>
                      {t("entryEditor.deleteEntry")}
                    </MenuItem>
                  </Show>
                </MenuContent>
              </Menu>
            )}
          </Show>
          {props.end}
          <Show when={savedId()}>
            {(entryId) => (
              <>
                <EntryPublishingDialogs entryId={entryId()} unpublishFrom={unpublishFrom()} />
                {/* Content agents (components/agents). */}
                <EntryRunAgentDialog entryId={entryId()} />
                <EntryTranslationFileDialogs
                  entryId={entryId()}
                  modelApiId={props.model.apiId}
                  locale={props.locale}
                />
              </>
            )}
          </Show>
        </div>
      </div>
      <div class="flex flex-col items-start gap-8 px-5 pt-7 pb-16 sm:px-8 @4xl/editor:flex-row @4xl/editor:justify-center">
        <form
          ref={(el) => {
            formElement = el;
          }}
          class={`flex w-full min-w-0 flex-1 flex-col gap-6 ${compareLocale() ? "max-w-[88rem]" : "max-w-[45rem]"}`}
          aria-label={t("entryEditor.entry", { displayName: props.model.displayName })}
          onSubmit={(event) => {
            event.preventDefault();
            void run(() => form.submit());
          }}
          onKeyDown={(event) => {
            // ⌘S / Ctrl+S saves the draft, as the menu's shortcut says.
            if (event.key !== "s" || !(event.metaKey || event.ctrlKey)) return;
            event.preventDefault();
            if (canSave() && !busy()) void run(() => form.submit());
          }}
        >
          <freeze.View />
          <workflow.Banner />
          <PublishIssues
            id={savedId() ?? unsavedKey}
            locale={props.locale}
            languageOf={languageOf}
            onLocaleChange={(locale) => props.onLocaleChange(locale)}
            setErrors={(errors) => form.setErrors(errors)}
          />
          <Show when={workspace().environment.locales.length > 1}>
            <div class="flex flex-wrap items-center gap-x-3 gap-y-1.5">
              <Select<string>
                value={props.locale}
                onValueChange={(locale) => {
                  if (locale) props.onLocaleChange(locale as string);
                }}
                itemToLabel={(code) =>
                  workspace().environment.locales.find((locale) => locale.code === code)
                    ?.displayName ?? String(code)
                }
              >
                <SelectTrigger
                  aria-label={t("common.locale")}
                  class="h-8 w-auto min-w-40 justify-start gap-2 text-[0.8125rem]"
                >
                  <Icon name="globe" class="size-3.5 text-muted" />
                  <SelectValue />
                  <Icon name="chevronsUpDown" class="ms-auto size-3.5 text-muted" />
                </SelectTrigger>
                <SelectContent>
                  <For each={workspace().environment.locales}>
                    {(locale) => (
                      <SelectItem value={locale.code}>
                        {locale.displayName}
                        <Show
                          when={props.entry && !props.entry.localizations.includes(locale.code)}
                        >
                          <span class="ms-2 text-xs text-muted">{t("common.notTranslated")}</span>
                        </Show>
                      </SelectItem>
                    )}
                  </For>
                </SelectContent>
              </Select>
              <Show when={compareLocale()}>
                {(code) => (
                  <Select<string>
                    value={code()}
                    onValueChange={(locale) => {
                      if (locale) props.onCompareChange?.(locale as string);
                    }}
                    itemToLabel={(value) => languageOf(String(value))}
                  >
                    <SelectTrigger
                      aria-label={t("entryEditor.compareWith")}
                      class="h-8 w-auto min-w-40 justify-start gap-2 text-[0.8125rem]"
                    >
                      <Icon name="columns" class="size-3.5 text-muted" />
                      <SelectValue />
                      <Icon name="chevronsUpDown" class="ms-auto size-3.5 text-muted" />
                    </SelectTrigger>
                    <SelectContent>
                      <For each={locales().filter((locale) => locale.code !== props.locale)}>
                        {(locale) => (
                          <SelectItem value={locale.code}>{locale.displayName}</SelectItem>
                        )}
                      </For>
                    </SelectContent>
                  </Select>
                )}
              </Show>
              <Show when={props.model.fields.some((field) => field.localized)}>
                <span class="flex items-center gap-1 text-xs text-muted">
                  <Trans
                    message="entryEditor.fieldsMarkedHoldAValuePer"
                    values={{
                      icon: <Icon name="globe" class="size-3" label={t("entryEditor.localized")} />,
                    }}
                  />
                </span>
              </Show>
            </div>
          </Show>
          {/* Variants (Variants.tsx, docs/VARIANTS.md): the entry, or one of its variants. */}
          <Show when={props.model.variants ? savedId() : null}>
            {(entryId) => (
              <>
                <VariantSwitcher entryId={entryId()} model={props.model} locale={props.locale} />
                <Show when={shownVariant()}>
                  {(variantId) => (
                    <VariantEditor
                      entryId={entryId()}
                      variantId={variantId()}
                      model={props.model}
                      locale={props.locale}
                      baseValues={() => form.values()}
                      onLocaleChange={(locale) => props.onLocaleChange(locale)}
                    />
                  )}
                </Show>
              </>
            )}
          </Show>
          <Show when={!shownVariant()}>
            <Show
              when={props.model.fields.length > 0}
              fallback={
                <p class="rounded-lg border border-dashed border-zinc-300 p-8 text-center text-sm text-muted dark:border-zinc-700">
                  {t("entryEditor.thisModelHasNoFieldsYet")}
                </p>
              }
            >
              <Show
                when={fieldLayout().tabs}
                fallback={renderPanel(fieldLayout().panels[0] as FieldPanel)}
              >
                <Tabs<string>
                  value={shownTab()}
                  onValueChange={(value) => value && setActiveTab(value)}
                  class="flex flex-col"
                >
                  <TabsList
                    aria-label={t("entryEditor.fieldGroups")}
                    class="flex gap-5 overflow-x-auto border-b border-line"
                  >
                    <For each={fieldLayout().panels}>
                      {(panel) => (
                        <TabsTab value={panel.value} class={FIELD_TAB_CLASS}>
                          {panel.label}
                          <ErrorCount count={countErrors(form.errors(), panelFields(panel))} />
                        </TabsTab>
                      )}
                    </For>
                  </TabsList>
                  <For each={fieldLayout().panels}>
                    {(panel) => (
                      <TabsPanel value={panel.value} keepMounted class="flex flex-col gap-6 pt-6">
                        <Show when={panel.description}>
                          <p class="-mt-2 text-[0.8125rem] text-muted">{panel.description}</p>
                        </Show>
                        {renderPanel(panel)}
                      </TabsPanel>
                    )}
                  </For>
                </Tabs>
              </Show>
            </Show>
          </Show>
        </form>
        <Show when={!compareLocale()}>
          <EntryAppsContext value={entryApps}>
            <EntryBrandContext value={brand}>{props.aside}</EntryBrandContext>
          </EntryAppsContext>
        </Show>
      </div>
      <Show when={savedId()}>
        {(entryId) => (
          <>
            <Loading fallback={null}>
              <LocaleStatusFeed entryId={entryId()} onChange={setLocaleRows} />
            </Loading>
            {/* Live editing: others' saved changes come into the form (liveEditing.tsx). */}
            <DraftFeed entryId={entryId()} locale={props.locale} onChange={live.merge} />
            <LocalePublishDialog
              entryId={entryId()}
              mode={localeMode()}
              locale={props.locale}
              open={localeOpen()}
              onOpenChange={setLocaleOpen}
              onConfirm={(chosen) =>
                localeMode() === "publish" ? onPublish(chosen) : onUnpublish(chosen)
              }
            />
            <TranslationReview
              entryId={entryId()}
              model={props.model}
              sourceLocale={defaultLocale()}
              targetLocale={props.locale}
              fieldApiIds={translateFields()}
              open={translateOpen()}
              onOpenChange={setTranslateOpen}
              onApply={(values, inner) => {
                if (Object.keys(values).length > 0) applyValues(values);
                // Shared blocks: the translated inner values, block by block.
                for (const [apiId, byKey] of Object.entries(inner)) {
                  const field = props.model.fields.find((candidate) => candidate.apiId === apiId);
                  if (field) applyInner(field, byKey, false);
                }
              }}
            />
            <CopyToLocalesDialog
              entryId={entryId()}
              fields={copyFields()}
              mode={copyMode()}
              open={copyOpen()}
              onOpenChange={setCopyOpen}
              onConfirm={onCopyToLocales}
            />
            <EntryCopyDialogs
              entryId={entryId()}
              model={props.model}
              locale={props.locale}
              title={title()}
              dialog={copyDialog()}
              onClose={() => setCopyDialog(null)}
            />
          </>
        )}
      </Show>
      <Loading fallback={null}>
        <BrandKitFeed brand={brand} />
      </Loading>
      <AlertDialog controller={confirmDelete.controller}>
        <AlertDialogBackdrop />
        <AlertDialogContent>
          <div class="flex flex-col gap-4">
            <AlertDialogTitle class="text-base font-semibold">
              {t("entryEditor.deleteThisEntry")}
            </AlertDialogTitle>
            <AlertDialogDescription class="text-sm text-muted">
              {t("entryEditor.andEveryLocaleMoveToThe", { title: title() })}
            </AlertDialogDescription>
            <div class="flex justify-end gap-2">
              <AlertDialogClose>{t("common.cancel")}</AlertDialogClose>
              <AlertDialogClose data-variant="destructive" value="confirm">
                {t("entryEditor.deleteEntry")}
              </AlertDialogClose>
            </div>
          </div>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
