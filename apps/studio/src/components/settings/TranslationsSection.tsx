import { useQuery } from "@tanstack/solid-query";
import { createConfirm } from "@ui-sdk/solid/alert-dialog";
import { MenuItem, MenuItemIcon } from "@ui-sdk/solid/menu";
import { toast } from "@ui-sdk/solid/toast";
import { convexQuery, useConvexMutation } from "@zelto/convex-solid";
import { Badge, Button, Card, Icon, RelativeTime, TextField } from "@zelto/ui";
import { createSignal, For, Show } from "solid-js";
import {
  TranslationExportDialog,
  TranslationImportDialog,
} from "~/components/translations/TranslationFiles";
import { t } from "~/i18n";
import { Trans } from "~/i18n/Trans";
import { api } from "~/lib/convex";
import { toAppError } from "~/lib/errors";
import { useWorkspace } from "~/lib/workspace";
import {
  type Confirmation,
  ConfirmDialog,
  CopyButton,
  DetailRow,
  FormError,
  Mono,
  REVEAL_ON_HOVER,
  RowMenu,
  RowsSkeleton,
  SettingsSection,
} from "./parts";

/**
 * Settings → Translations (L10N-08, docs/TRANSLATION-FILES.md): exporting and importing
 * translation files for vendors, the project's translation memory, and the connectors
 * translate-from-locale can use (DeepL, Google Translate, webhook connectors).
 */
export function TranslationsSection() {
  const workspace = useWorkspace();
  const [exporting, setExporting] = createSignal(false);
  const [importing, setImporting] = createSignal(false);
  return (
    <SettingsSection
      id="translations"
      title={t("common.translations")}
      description={t("translationsSection.sendTextsToTranslationVendorsAs")}
      actions={
        <>
          <Show when={workspace().permissions.includes("content:update")}>
            <Button onClick={() => setImporting(true)}>
              <Icon name="upload" class="size-3.5" />
              {t("translationsSection.importTranslations")}
            </Button>
          </Show>
          <Button variant="solid" onClick={() => setExporting(true)}>
            <Icon name="arrowDown" class="size-3.5" />
            {t("translationsSection.exportForTranslation")}
          </Button>
        </>
      }
    >
      <MemoryCard />
      <ConnectorsCard />
      <TranslationExportDialog open={exporting()} onOpenChange={setExporting} />
      <TranslationImportDialog open={importing()} onOpenChange={setImporting} />
    </SettingsSection>
  );
}

function MemoryCard() {
  const workspace = useWorkspace();
  const environmentId = () => workspace().environment._id;
  const stats = useQuery(() =>
    convexQuery(api.translations.memoryStats, { environmentId: environmentId() }),
  );
  const recent = useQuery(() =>
    convexQuery(api.translations.memory, {
      environmentId: environmentId(),
      paginationOpts: { numItems: 20, cursor: null },
    }),
  );
  const clear = useConvexMutation(api.translations.clearMemory);
  const removeRow = useConvexMutation(api.translations.deleteMemoryRow);
  const confirm = createConfirm<Confirmation>();
  const canWrite = () => workspace().permissions.includes("settings:write");
  const languageOf = (code: string) =>
    workspace().environment.locales.find((locale) => locale.code === code)?.displayName ?? code;

  const onClear = async (pair?: { sourceLocale: string; targetLocale: string }) => {
    const confirmed = await confirm({
      title: pair
        ? t("translationsSection.clear", {
            language: languageOf(pair.sourceLocale),
            language2: languageOf(pair.targetLocale),
          })
        : t("translationsSection.clearTheTranslationMemory"),
      description: t("translationsSection.rememberedTranslationsAreDeletedExportsAnd"),
      action: t("translationsSection.clearMemory"),
    });
    if (!confirmed) return;
    try {
      let deleted = 0;
      for (;;) {
        const result = await clear({ environmentId: environmentId(), ...(pair ?? {}) });
        deleted += result.deleted;
        if (result.done) break;
      }
      toast(t("translationsSection.clearedRemembered", { deleted }));
    } catch (error) {
      toast(t("translationsSection.couldntClearTheMemory"), {
        description: toAppError(error).message,
      });
    }
  };

  return (
    <Card
      title={t("translationsSection.translationMemory")}
      description={t("translationsSection.approvedSegmentPairsFromImportedFiles")}
      flush
      actions={
        <Show when={canWrite() && (stats.data?.pairs.length ?? 0) > 0}>
          <Button size="sm" variant="ghost" onClick={() => void onClear()}>
            {t("translationsSection.clearAll")}
          </Button>
        </Show>
      }
    >
      <Show when={stats.data} fallback={<RowsSkeleton rows={2} />}>
        {(data) => (
          <Show
            when={data().pairs.length > 0}
            fallback={
              <p class="m-0 px-5 py-4 text-[0.8125rem] text-muted">
                {t("translationsSection.nothingRememberedYetImportingATranslated")}
              </p>
            }
          >
            <dl class="m-0 divide-y divide-line">
              <For each={data().pairs}>
                {(pair) => (
                  <div class="group/row">
                    <DetailRow
                      label={`${languageOf(pair.sourceLocale)} → ${languageOf(pair.targetLocale)}`}
                    >
                      <span class="tabular-nums">
                        {t("translationsSection.segments", {
                          count: pair.count,
                          value: data().truncated ? "+" : "",
                        })}
                      </span>
                      <Show when={canWrite()}>
                        <span class={`ms-auto ${REVEAL_ON_HOVER}`}>
                          <RowMenu
                            label={t("translationsSection.actionsFor", {
                              sourceLocale: pair.sourceLocale,
                              targetLocale: pair.targetLocale,
                            })}
                          >
                            <MenuItem
                              class="text-red-600 dark:text-red-400"
                              data-agent-confirm={t(
                                "translationsSection.deletesTheRememberedTranslationsOfThis",
                              )}
                              onSelect={() => void onClear(pair)}
                            >
                              <MenuItemIcon>
                                <Icon name="trash" />
                              </MenuItemIcon>
                              {t("common.clear")}
                            </MenuItem>
                          </RowMenu>
                        </span>
                      </Show>
                    </DetailRow>
                  </div>
                )}
              </For>
            </dl>
            <Show when={(recent.data?.page.length ?? 0) > 0}>
              <div class="border-t border-line px-5 pt-3 pb-1 text-xs font-medium text-muted">
                {t("translationsSection.recentlyRemembered")}
              </div>
              <ul
                class="m-0 flex list-none flex-col divide-y divide-line p-0"
                aria-label={t("translationsSection.recentlyRemembered")}
              >
                <For each={recent.data?.page ?? []}>
                  {(row) => (
                    <li class="group/row grid grid-cols-1 items-start gap-x-4 gap-y-1 px-5 py-2.5 text-[0.8125rem] sm:grid-cols-[1fr_1fr_auto]">
                      <span class="min-w-0 break-words" title={row.sourceLocale}>
                        <SegmentText text={row.source} />
                      </span>
                      <span class="min-w-0 break-words text-ink" title={row.targetLocale}>
                        <SegmentText text={row.target} />
                      </span>
                      <span class="flex items-center gap-2 text-xs text-muted">
                        <Badge>
                          {row.origin === "import"
                            ? t("translationsSection.imported")
                            : t("translationsSection.accepted")}
                        </Badge>
                        <RelativeTime time={row.updatedAt} />
                        <Show when={canWrite()}>
                          <span class={REVEAL_ON_HOVER}>
                            <RowMenu label={t("translationsSection.rememberedTranslationActions")}>
                              <MenuItem
                                class="text-red-600 dark:text-red-400"
                                data-agent-confirm={t(
                                  "translationsSection.deletesThisRememberedTranslation",
                                )}
                                onSelect={() =>
                                  void removeRow({ rowId: row._id }).catch((error: unknown) =>
                                    toast(t("common.couldntDeleteIt"), {
                                      description: toAppError(error).message,
                                    }),
                                  )
                                }
                              >
                                <MenuItemIcon>
                                  <Icon name="trash" />
                                </MenuItemIcon>
                                {t("translationsSection.forget")}
                              </MenuItem>
                            </RowMenu>
                          </span>
                        </Show>
                      </span>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          </Show>
        )}
      </Show>
      <ConfirmDialog controller={confirm.controller} />
    </Card>
  );
}

/** A remembered segment, its inline codes (`{1}`…`{/1}`, `{2/}`) muted so the text reads. */
function SegmentText(props: { text: string }) {
  return (
    <For each={props.text.split(/(\{\/?[A-Za-z0-9_-]+\/?\})/)}>
      {(part) => (
        <Show when={/^\{\/?[A-Za-z0-9_-]+\/?\}$/.test(part)} fallback={part}>
          <span class="font-mono text-[11px] text-muted/70">{part}</span>
        </Show>
      )}
    </For>
  );
}

function ConnectorsCard() {
  const workspace = useWorkspace();
  const providers = useQuery(() =>
    convexQuery(api.translations.providers, { environmentId: workspace().environment._id }),
  );
  const create = useConvexMutation(api.translations.createConnector);
  const remove = useConvexMutation(api.translations.deleteConnector);
  const confirm = createConfirm<Confirmation>();
  const canWrite = () => workspace().permissions.includes("settings:write");
  const [name, setName] = createSignal("");
  const [url, setUrl] = createSignal("");
  const [problem, setProblem] = createSignal<string | null>(null);
  const [busy, setBusy] = createSignal(false);

  const add = async () => {
    setBusy(true);
    setProblem(null);
    try {
      await create({ environmentId: workspace().environment._id, name: name(), url: url() });
      toast(t("translationsSection.connectorAdded"), { description: name() });
      setName("");
      setUrl("");
    } catch (error) {
      setProblem(toAppError(error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card
      title={t("translationsSection.connectors")}
      description={t("translationsSection.machineTranslationAndTranslationMemory")}
      flush
    >
      <Show when={providers.data} fallback={<RowsSkeleton rows={2} />}>
        {(data) => (
          <>
            <dl class="m-0 divide-y divide-line">
              <DetailRow label="DeepL">
                <Show
                  when={data().deepl}
                  fallback={
                    <span class="text-[0.8125rem] text-muted">
                      <Trans
                        message="translationsSection.setDeeplApiKeyOnThe"
                        tags={{ mono: (children) => <Mono>{children}</Mono> }}
                      />
                    </span>
                  }
                >
                  <Badge tone="success">{t("translationsSection.configured")}</Badge>
                </Show>
              </DetailRow>
              <DetailRow label={t("translationsSection.googleTranslate")}>
                <Show
                  when={data().google}
                  fallback={
                    <span class="text-[0.8125rem] text-muted">
                      <Trans
                        message="translationsSection.setGoogleTranslateApiKeyOn"
                        tags={{ mono: (children) => <Mono>{children}</Mono> }}
                      />
                    </span>
                  }
                >
                  <Badge tone="success">{t("translationsSection.configured")}</Badge>
                </Show>
              </DetailRow>
              <For each={data().connectors}>
                {(connector) => (
                  <div class="group/row">
                    <DetailRow label={connector.name}>
                      <Mono class="min-w-0 truncate" title={connector.url}>
                        {connector.url}
                      </Mono>
                      <Show when={connector.secret}>
                        {(secret) => (
                          <CopyButton
                            value={secret()}
                            label={t("translationsSection.copySSigningSecret", {
                              name: connector.name,
                            })}
                            copied={t("translationsSection.signingSecretCopied")}
                          />
                        )}
                      </Show>
                      <Show when={canWrite()}>
                        <span class={`ms-auto ${REVEAL_ON_HOVER}`}>
                          <RowMenu
                            label={t("translationsSection.actionsFor2", { name: connector.name })}
                          >
                            <MenuItem
                              class="text-red-600 dark:text-red-400"
                              data-agent-confirm={t(
                                "translationsSection.deletesThisTranslationConnector",
                              )}
                              onSelect={async () => {
                                const confirmed = await confirm({
                                  title: t("translationsSection.delete", { name: connector.name }),
                                  description: t(
                                    "translationsSection.translateFromLocaleNoLongerOffers",
                                  ),
                                  action: t("translationsSection.deleteConnector"),
                                });
                                if (!confirmed) return;
                                await remove({ connectorId: connector._id }).catch(
                                  (error: unknown) =>
                                    toast(t("common.couldntDeleteIt"), {
                                      description: toAppError(error).message,
                                    }),
                                );
                              }}
                            >
                              <MenuItemIcon>
                                <Icon name="trash" />
                              </MenuItemIcon>
                              {t("common.delete")}
                            </MenuItem>
                          </RowMenu>
                        </span>
                      </Show>
                    </DetailRow>
                  </div>
                )}
              </For>
            </dl>
            <Show when={canWrite()}>
              <form
                class="flex flex-col gap-3 border-t border-line px-5 py-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  void add();
                }}
              >
                <span class="text-[0.8125rem] font-medium">
                  {t("translationsSection.addAWebhookConnector")}
                </span>
                <p class="m-0 text-xs text-muted">
                  {t("translationsSection.zeltoPostsTheSegmentsToTranslate")}
                </p>
                <div class="grid gap-3 sm:grid-cols-[12rem_1fr_auto] sm:items-end">
                  <TextField label={t("common.name")} value={name()} onValueChange={setName} />
                  <TextField
                    label="URL"
                    type="url"
                    placeholder="https://tms.example.com/zelto"
                    value={url()}
                    onValueChange={setUrl}
                  />
                  <Button type="submit" disabled={busy() || !name().trim() || !url().trim()}>
                    {t("translationsSection.addConnector")}
                  </Button>
                </div>
                <FormError message={problem()} />
              </form>
            </Show>
          </>
        )}
      </Show>
      <ConfirmDialog controller={confirm.controller} />
    </Card>
  );
}
