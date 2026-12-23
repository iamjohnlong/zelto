import { useQuery } from "@tanstack/solid-query";
import { Link } from "@tanstack/solid-router";
import { createConfirm } from "@ui-sdk/solid/alert-dialog";
import { Input } from "@ui-sdk/solid/input";
import { MenuItem, MenuItemIcon, MenuSeparator } from "@ui-sdk/solid/menu";
import { toast } from "@ui-sdk/solid/toast";
import { convexQuery, useConvexMutation } from "@zelto/convex-solid";
import { isDeepEqual } from "@zelto/core";
import {
  Badge,
  Button,
  Card,
  FormDrawer,
  Icon,
  IconButton,
  MultiSelectField,
  TextAreaField,
  TextField,
  tableClasses,
} from "@zelto/ui";
import type { FunctionReturnType } from "convex/server";
import { createSignal, For, Loading, Show } from "solid-js";
import { textDirection } from "~/components/entries/locales";
import { t } from "~/i18n";
import { Trans } from "~/i18n/Trans";
import { api } from "~/lib/convex";
import { toAppError } from "~/lib/errors";
import { createForm } from "~/lib/form";
import { useWorkspace, type Workspace } from "~/lib/workspace";
import {
  type Confirmation,
  ConfirmDialog,
  FormError,
  Mono,
  REVEAL_ON_HOVER,
  RowMenu,
  RowsSkeleton,
  SettingsSection,
  ViewOnlyBadge,
} from "./parts";

type Locale = Workspace["environment"]["locales"][number];

/** Saves the environment's locales; resolves to an error message, or null on success. */
type SaveLocales = (
  locales: Locale[],
  defaultLocale: string,
  success: string,
) => Promise<string | null>;

/** The environment's locales: add, edit, remove, and pick the default. */
export function LocalesSection() {
  const workspace = useWorkspace();
  const updateLocales = useConvexMutation(api.environments.updateLocales);
  const confirm = createConfirm<Confirmation>();
  const environment = () => workspace().environment;
  const canEdit = () => workspace().permissions.includes("settings:write");
  const nameOf = (code: string) =>
    environment().locales.find((locale) => locale.code === code)?.displayName ?? code;

  const save: SaveLocales = async (locales, defaultLocale, success) => {
    try {
      await updateLocales({
        environmentId: environment()._id,
        defaultLocale,
        locales: locales.map(({ code, displayName, fallbacks }) => ({
          code,
          displayName,
          fallbacks,
        })),
      });
      toast(success);
      return null;
    } catch (error) {
      const { message } = toAppError(error);
      toast(t("localesSection.couldntUpdateTheLocales"), { description: message });
      return message;
    }
  };

  const remove = async (code: string) => {
    const confirmed = await confirm({
      title: t("localesSection.remove", { code }),
      description: t("localesSection.aLocaleThatStillHasContent"),
      action: t("localesSection.removeLocale"),
    });
    if (!confirmed) return;
    const locales = environment()
      .locales.filter((locale) => locale.code !== code)
      .map((locale) => ({ ...locale, fallbacks: locale.fallbacks.filter((f) => f !== code) }));
    await save(locales, environment().defaultLocale, t("localesSection.removed", { code }));
  };

  return (
    <SettingsSection
      id="locales"
      title={t("common.locales")}
      description={t("localesSection.localizedFieldsHoldAValuePer")}
      actions={
        <Show when={canEdit()} fallback={<ViewOnlyBadge permission="settings:write" />}>
          <LocaleDrawer save={save} />
        </Show>
      }
    >
      <Card flush>
        <div class={tableClasses.scroller}>
          <table class={tableClasses.table} aria-label={t("common.locales")}>
            <thead class={tableClasses.head}>
              <tr>
                <th class={tableClasses.headCell}>{t("common.locale")}</th>
                <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.sm}`}>
                  {t("localesSection.code")}
                </th>
                <th class={`${tableClasses.headCell} ${tableClasses.hideBelow.md}`}>
                  {t("localesSection.fallsBackTo")}
                </th>
                <th class={tableClasses.headCell}>
                  <span class="sr-only">{t("common.actions")}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              <For each={environment().locales}>
                {(locale) => {
                  const isDefault = () => locale.code === environment().defaultLocale;
                  return (
                    <tr class={tableClasses.row}>
                      <td class={tableClasses.cell}>
                        <div class="flex items-center gap-2.5">
                          <span class="flex size-7 shrink-0 items-center justify-center rounded-md border border-line bg-canvas text-muted">
                            <Icon name="globe" class="size-3.5" />
                          </span>
                          <span class="font-medium">{locale.displayName}</span>
                          <Show when={isDefault()}>
                            <Badge tone="info">{t("localesSection.default")}</Badge>
                          </Show>
                          <Show when={textDirection(locale.code)}>
                            <Badge>{t("localesSection.rightToLeft")}</Badge>
                          </Show>
                        </div>
                      </td>
                      <td class={`${tableClasses.cell} ${tableClasses.hideBelow.sm}`}>
                        <Mono>{locale.code}</Mono>
                      </td>
                      <td
                        class={`${tableClasses.cell} text-[0.8125rem] text-muted ${tableClasses.hideBelow.md}`}
                      >
                        <Show when={locale.fallbacks.length > 0} fallback="—">
                          <span class="inline-flex flex-wrap items-center gap-1">
                            <For each={locale.fallbacks}>
                              {(code, index) => (
                                <>
                                  <Show when={index() > 0}>
                                    <Icon name="arrowRight" class="size-3" />
                                  </Show>
                                  <span title={nameOf(code)}>{nameOf(code)}</span>
                                </>
                              )}
                            </For>
                          </span>
                        </Show>
                      </td>
                      <td class={`${tableClasses.cell} w-px`}>
                        <Show when={canEdit()}>
                          <div class="flex items-center justify-end gap-1">
                            <div class={REVEAL_ON_HOVER}>
                              <LocaleDrawer locale={locale} save={save} />
                            </div>
                            <Show when={!isDefault()}>
                              <RowMenu
                                label={t("localesSection.actionsForLocale", { code: locale.code })}
                              >
                                <MenuItem
                                  data-agent-confirm={t("localesSection.changesTheDefaultLocale")}
                                  onSelect={() =>
                                    void save(
                                      environment().locales,
                                      locale.code,
                                      t("localesSection.isTheDefaultLocale", {
                                        displayName: locale.displayName,
                                      }),
                                    )
                                  }
                                >
                                  <MenuItemIcon>
                                    <Icon name="star" class="size-4" />
                                  </MenuItemIcon>
                                  {t("localesSection.makeDefault")}
                                </MenuItem>
                                <MenuSeparator />
                                <MenuItem
                                  destructive
                                  aria-label={t("localesSection.removeLocale2", {
                                    code: locale.code,
                                  })}
                                  onSelect={() => void remove(locale.code)}
                                >
                                  <MenuItemIcon>
                                    <Icon name="trash" class="size-4" />
                                  </MenuItemIcon>
                                  {t("localesSection.removeLocale")}
                                </MenuItem>
                              </RowMenu>
                            </Show>
                          </div>
                        </Show>
                      </td>
                    </tr>
                  );
                }}
              </For>
            </tbody>
          </table>
        </div>
      </Card>
      <GlossaryCard />
      <ConfirmDialog controller={confirm.controller} />
    </SettingsSection>
  );
}

interface LocaleFormValues extends Record<string, unknown> {
  code: string;
  displayName: string;
  fallbacks: string[];
}

/** Adds a locale, or edits `locale` when given. A locale's code can't change. */
function LocaleDrawer(props: { locale?: Locale; save: SaveLocales }) {
  const workspace = useWorkspace();
  const [open, setOpen] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const environment = () => workspace().environment;

  const initialValues = (): LocaleFormValues => ({
    code: props.locale?.code ?? "",
    displayName: props.locale?.displayName ?? "",
    fallbacks: props.locale?.fallbacks ?? [environment().defaultLocale],
  });

  const form = createForm<LocaleFormValues>({
    defaultValues: initialValues(),
    onSubmit: async (values) => {
      const locale: Locale = {
        code: values.code.trim(),
        displayName: values.displayName.trim(),
        fallbacks: values.fallbacks,
      };
      // A nameless locale would show as a blank row and in every locale picker.
      const missing = {
        ...(locale.code ? {} : { code: t("common.required") }),
        ...(locale.displayName ? {} : { displayName: t("common.enterAName") }),
      };
      if (Object.keys(missing).length > 0) {
        form.setErrors(missing);
        return;
      }
      const locales = props.locale
        ? environment().locales.map((existing) =>
            existing.code === locale.code ? locale : existing,
          )
        : [...environment().locales, locale];
      const message = await props.save(
        locales,
        environment().defaultLocale,
        `${props.locale ? t("common.updated") : t("common.added")} ${locale.displayName}`,
      );
      setError(message);
      if (message === null) setOpen(false);
    },
  });

  return (
    <FormDrawer
      trigger={props.locale ? t("common.edit") : t("localesSection.addLocale")}
      triggerLabel={
        props.locale ? t("localesSection.editLocale", { code: props.locale.code }) : undefined
      }
      triggerVariant={props.locale ? "ghost" : "solid"}
      triggerSize={props.locale ? "sm" : "md"}
      title={
        props.locale
          ? t("localesSection.edit", { displayName: props.locale.displayName })
          : t("localesSection.addLocale")
      }
      description={
        props.locale
          ? t("localesSection.aLocalesCodeCantChangeIts")
          : t("localesSection.addsALocaleToTheEnvironment", {
              displayName: environment().displayName,
            })
      }
      open={open()}
      onOpenChange={(next) => {
        if (next) {
          form.reset(initialValues());
          setError(null);
        }
        setOpen(next);
      }}
      onSubmit={() => void form.submit()}
      submitLabel={props.locale ? t("localesSection.saveLocale") : t("localesSection.addLocale")}
      submitting={form.isSubmitting()}
    >
      <TextField
        label={t("localesSection.code")}
        description={t("localesSection.aLanguageTagLikeDePt")}
        placeholder="de"
        disabled={props.locale !== undefined}
        value={form.values().code}
        error={form.errors().code}
        onValueChange={(value) => form.setValue("code", value)}
      />
      <TextField
        label={t("common.name")}
        placeholder={t("localesSection.german")}
        value={form.values().displayName}
        error={form.errors().displayName}
        onValueChange={(value) => form.setValue("displayName", value)}
      />
      <MultiSelectField
        label={t("localesSection.fallbacks")}
        description={t("localesSection.usedInThisOrderWhenA")}
        placeholder={t("common.none")}
        options={environment()
          .locales.filter((locale) => locale.code !== form.values().code.trim())
          .map((locale) => ({
            value: locale.code,
            label: `${locale.displayName} (${locale.code})`,
          }))}
        value={form.values().fallbacks}
        onValueChange={(value) => form.setValue("fallbacks", value)}
      />
      <FormError message={error()} />
    </FormDrawer>
  );
}

type Glossary = FunctionReturnType<typeof api.localization.glossary>;

/** The environment's glossary, which AI translation follows along with the brand kit. */
function GlossaryCard() {
  const workspace = useWorkspace();
  const glossary = useQuery(() =>
    convexQuery(api.localization.glossary, { environmentId: workspace().environment._id }),
  );
  return (
    <Card
      id="glossary"
      title={t("localesSection.glossary")}
      description={
        <Trans
          message="localesSection.aiTranslationUsesEachTermsApproved"
          tags={{
            link: (children) => (
              <Link
                to="/projects/$slug/settings"
                params={{ slug: workspace().project.slug }}
                search={{ section: "brand-kit" }}
                class="link"
              >
                {children}
              </Link>
            ),
          }}
        />
      }
    >
      <Loading fallback={<RowsSkeleton rows={3} />}>
        <Show when={glossary.data}>{(saved) => <GlossaryForm saved={saved()} />}</Show>
      </Loading>
    </Card>
  );
}

interface TermRow {
  /** Tells rows apart while they're edited; not saved. */
  key: number;
  term: string;
  translations: Record<string, string>;
}

/** Edits the glossary; `saved` is what the server holds, so the form knows when it differs. */
function GlossaryForm(props: { saved: Glossary }) {
  const workspace = useWorkspace();
  const save = useConvexMutation(api.localization.saveGlossary);
  const canEdit = () => workspace().permissions.includes("settings:write");
  const environment = () => workspace().environment;
  let nextKey = 0;
  const [rows, setRows] = createSignal<TermRow[]>(
    props.saved.terms.map((term) => ({ key: nextKey++, ...term })),
  );
  const [keep, setKeep] = createSignal(props.saved.doNotTranslate.join("\n"));
  const [saving, setSaving] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  // Terms are written in the default locale and translated into the others.
  const targets = () =>
    environment().locales.filter((locale) => locale.code !== environment().defaultLocale);
  const sourceName = () =>
    environment().locales.find((locale) => locale.code === environment().defaultLocale)
      ?.displayName ?? environment().defaultLocale;

  /** The form as the server stores it: trimmed, without empty terms and translations. */
  const value = (): Glossary => ({
    terms: rows()
      .filter((row) => row.term.trim())
      .map((row) => ({
        term: row.term.trim(),
        translations: Object.fromEntries(
          targets().flatMap((locale) => {
            const text = row.translations[locale.code]?.trim();
            return text ? [[locale.code, text]] : [];
          }),
        ),
      })),
    doNotTranslate: keep()
      .split("\n")
      .map((term) => term.trim())
      .filter(Boolean),
  });
  const dirty = () => !isDeepEqual(value(), props.saved);
  const update = (key: number, patch: Partial<TermRow>) =>
    setRows(rows().map((row) => (row.key === key ? { ...row, ...patch } : row)));

  const submit = async () => {
    setSaving(true);
    setError(null);
    try {
      await save({ environmentId: environment()._id, glossary: value() });
      toast(t("localesSection.savedTheGlossary"));
    } catch (cause) {
      setError(toAppError(cause).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      class="flex flex-col gap-6"
      aria-label={t("localesSection.glossary")}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <fieldset class="m-0 flex min-w-0 flex-col gap-2 border-0 p-0">
        <legend class="mb-2 flex flex-col gap-0.5 p-0">
          <span class="text-[0.8125rem] font-medium">{t("common.terms")}</span>
          <span class="text-xs text-muted">
            {t("localesSection.writtenInWithTheTranslationTo", { sourceName: sourceName() })}
          </span>
        </legend>
        <div class={tableClasses.frame}>
          <table class={tableClasses.table} aria-label={t("localesSection.glossaryTerms")}>
            <thead class={tableClasses.head}>
              <tr>
                <th class={tableClasses.headCell}>{sourceName()}</th>
                <For each={targets()}>
                  {(locale) => <th class={tableClasses.headCell}>{locale.displayName}</th>}
                </For>
                <th class={`${tableClasses.headCell} w-px`}>
                  <span class="sr-only">{t("common.actions")}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              <For
                each={rows()}
                keyed={(row) => row.key}
                fallback={
                  <tr>
                    <td
                      colspan={targets().length + 2}
                      class={`${tableClasses.cell} text-center text-[0.8125rem] text-muted`}
                    >
                      {t("localesSection.noTermsYet")}
                    </td>
                  </tr>
                }
              >
                {(row) => (
                  <tr class={tableClasses.row}>
                    <td class={`${tableClasses.cell} py-1.5`}>
                      <Input
                        class="h-8 w-full text-[0.8125rem]"
                        aria-label={t("common.term")}
                        placeholder={t("common.term")}
                        disabled={!canEdit()}
                        value={row().term}
                        onValueChange={(term) => update(row().key, { term })}
                      />
                    </td>
                    <For each={targets()}>
                      {(locale) => (
                        <td class={`${tableClasses.cell} py-1.5`}>
                          <Input
                            class="h-8 w-full text-[0.8125rem]"
                            aria-label={t("localesSection.in", {
                              term: row().term || t("common.term"),
                              displayName: locale.displayName,
                            })}
                            dir={textDirection(locale.code)}
                            disabled={!canEdit()}
                            value={row().translations[locale.code] ?? ""}
                            onValueChange={(text) =>
                              update(row().key, {
                                translations: { ...row().translations, [locale.code]: text },
                              })
                            }
                          />
                        </td>
                      )}
                    </For>
                    <td class={`${tableClasses.cell} w-px py-1.5`}>
                      <Show when={canEdit()}>
                        <IconButton
                          icon="x"
                          variant="ghost"
                          size="sm"
                          label={t("localesSection.remove2", {
                            term: row().term || t("localesSection.term"),
                          })}
                          onClick={() => setRows(rows().filter((other) => other.key !== row().key))}
                        />
                      </Show>
                    </td>
                  </tr>
                )}
              </For>
            </tbody>
          </table>
        </div>
        <Show when={canEdit()}>
          <div>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setRows([...rows(), { key: nextKey++, term: "", translations: {} }])}
            >
              <Icon name="plus" />
              {t("localesSection.addTerm")}
            </Button>
          </div>
        </Show>
      </fieldset>
      <TextAreaField
        label={t("localesSection.keepAsWritten")}
        description={t("localesSection.productNamesAndOtherTermsThat")}
        rows={3}
        disabled={!canEdit()}
        value={keep()}
        onValueChange={setKeep}
      />
      <FormError message={error()} />
      <Show when={canEdit()}>
        <div class="flex items-center justify-end gap-3">
          <Show when={dirty()}>
            <span class="text-xs text-muted">{t("common.unsavedChanges")}</span>
          </Show>
          <Button type="submit" disabled={saving() || !dirty()}>
            {t("localesSection.saveGlossary")}
          </Button>
        </div>
      </Show>
    </form>
  );
}
