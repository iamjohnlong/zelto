import { useQuery } from "@tanstack/solid-query";
import {
  Drawer,
  DrawerBackdrop,
  DrawerClose,
  DrawerContent,
  DrawerTitle,
} from "@ui-sdk/solid/drawer";
import { Input } from "@ui-sdk/solid/input";
import { PasswordInput, PasswordInputControl } from "@ui-sdk/solid/password-input";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@ui-sdk/solid/tabs";
import { toast } from "@ui-sdk/solid/toast";
import { convexQuery, useConvexAction, useConvexMutation } from "@zelto/convex-solid";
import { movesOrigin, type RemoteRequest } from "@zelto/core";
import {
  Badge,
  Button,
  CheckboxControl,
  EmptyState,
  Icon,
  IconButton,
  NumberField,
  PasswordField,
  RelativeTime,
  SelectField,
  SwitchField,
  TextField,
} from "@zelto/ui";
import type { FunctionReturnType } from "convex/server";
import { createSignal, For, Loading, Show, snapshot } from "solid-js";
import {
  CodeField,
  issuesOf,
  PlaceholderList,
  type RemoteKind,
  RequestEditor,
  sdlTypeNames,
  starterRequest,
} from "~/components/remote/remoteUi";
import { IssueList } from "~/components/schema/schemaEdit";
import { t } from "~/i18n";
import { Trans } from "~/i18n/Trans";
import { api, type Id } from "~/lib/convex";
import { toAppError } from "~/lib/errors";
import { CopyButton, FormGroup, Mono, RowsSkeleton } from "./parts";

type Details = FunctionReturnType<typeof api.remoteSources.get>;
type Settings = Details["settings"];
type ExternalType = Settings["externalTypes"][number];
type RootField = Settings["rootFields"][number];
type Patch = (patch: Partial<Settings>) => void;

const TAB_CLASS =
  "-mb-px inline-flex shrink-0 items-center gap-1.5 border-0 border-b-2 border-transparent bg-transparent px-0.5 pb-2.5 text-[0.8125rem] font-medium whitespace-nowrap text-muted transition-colors hover:text-ink aria-selected:border-brand aria-selected:text-ink";

// GraphQL scalar names. i18n-ignore
const ARG_TYPES = ["String", "Int", "Float", "Boolean", "ID"] as const;

/** A source's settings in a wide sheet: connection, types, requests, a test bench and its log. */
export function RemoteSourceDrawer(props: { id: Id<"remoteSources"> | null; onClose: () => void }) {
  return (
    <Drawer side="end" open={props.id !== null} onOpenChange={(open) => !open && props.onClose()}>
      <DrawerBackdrop />
      <DrawerContent class="w-[min(52rem,95vw)] max-w-none gap-0 p-0">
        <Show when={props.id}>{(id) => <DrawerLoader id={id()} />}</Show>
      </DrawerContent>
    </Drawer>
  );
}

function DrawerLoader(props: { id: Id<"remoteSources"> }) {
  const details = useQuery(() => convexQuery(api.remoteSources.get, { id: props.id }));
  return (
    <Loading
      fallback={
        <div class="p-6">
          <RowsSkeleton rows={4} />
        </div>
      }
    >
      {/* The body copies the settings when it's created: resolve them first. */}
      <Show when={details.data}>{(loaded) => <DrawerBody details={loaded()} />}</Show>
    </Loading>
  );
}

function DrawerBody(props: { details: Details }) {
  const update = useConvexMutation(api.remoteSources.update);
  // The form edits a copy; the saved settings stay live for the test bench and the log.
  const [draft, setDraft] = createSignal<Settings>(
    structuredClone(snapshot(props.details.settings)),
  );
  const [tab, setTab] = createSignal("connection");
  const [issues, setIssues] = createSignal<string[]>([]);
  const [saving, setSaving] = createSignal(false);
  /** Secrets typed again because the source moved to another origin, by name. */
  const [secrets, setSecrets] = createSignal<Record<string, string>>({});
  const moved = () => {
    const saved = props.details.settings;
    return movesOrigin([saved.url, saved.auth?.tokenUrl], [draft().url, draft().auth?.tokenUrl]);
  };
  const set: Patch = (patch) => setDraft({ ...draft(), ...patch });
  // Saved settings come back with their keys in the server's order: compare them sorted.
  const sortedKeys = (_key: string, value: unknown) =>
    typeof value === "object" && value !== null && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
      : value;
  const dirty = () =>
    JSON.stringify(draft(), sortedKeys) !== JSON.stringify(props.details.settings, sortedKeys);
  const kind = (): RemoteKind => draft().kind;

  const save = async () => {
    setSaving(true);
    setIssues([]);
    try {
      const typed = Object.entries(secrets()).filter(([, value]) => value !== "");
      await update({
        id: props.details._id,
        settings: snapshot(draft()),
        ...(moved() ? { secrets: Object.fromEntries(typed) } : {}),
      });
      setSecrets({});
      toast(t("remoteSourceDrawer.remoteSourceSaved"), { description: draft().name });
    } catch (error) {
      setIssues(issuesOf(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form
      class="flex h-full min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <header class="flex items-start gap-3 px-6 pt-5 pb-4">
        <span class="flex size-9 shrink-0 items-center justify-center rounded-lg border border-line bg-brand-soft text-brand">
          <Icon name={kind() === "graphql" ? "braces" : "database"} class="size-[18px]" />
        </span>
        <div class="flex min-w-0 flex-1 flex-col gap-1">
          <div class="flex flex-wrap items-center gap-2">
            <DrawerTitle class="truncate text-[0.9375rem] font-semibold">
              {props.details.settings.name}
            </DrawerTitle>
            <Badge>{kind() === "graphql" ? "GraphQL" : "REST"}</Badge>
            <Show when={props.details.preset}>
              {(preset) => (
                <Badge tone="info">{t("remoteSourceDrawer.preset", { preset: preset() })}</Badge>
              )}
            </Show>
            <Show when={props.details.allowPrivate}>
              <Badge tone="warning">{t("remoteSourceDrawer.privateAddressesAllowed")}</Badge>
            </Show>
          </div>
          <p class="m-0 flex min-w-0 items-center gap-1.5 text-xs text-muted">
            {/* The id schema-as-code fields name (`remoteSource`). */}
            <span class="font-mono" title={t("remoteSourceDrawer.sourceId")}>
              {props.details.sourceId}
            </span>
            <CopyButton
              value={props.details.sourceId}
              label={t("remoteSourceDrawer.copyTheSourceId")}
              copied={t("remoteSourceDrawer.sourceIdCopied")}
            />
            <span aria-hidden="true">·</span>
            <span class="truncate">
              <Show
                when={props.details.usedBy.length > 0}
                fallback={t("remoteSourceDrawer.noFieldsReadThisSourceYet")}
              >
                {t("remoteSourceDrawer.readBy", { usedBy: props.details.usedBy.join(", ") })}
              </Show>
            </span>
          </p>
        </div>
      </header>
      <Tabs<string>
        value={tab()}
        onValueChange={(value) => value && setTab(value)}
        class="flex min-h-0 flex-1 flex-col"
      >
        <TabsList
          aria-label={t("remoteSourceDrawer.sourceSettings")}
          class="flex shrink-0 gap-5 overflow-x-auto border-b border-line px-6"
        >
          <TabsTab value="connection" class={TAB_CLASS}>
            {t("remoteSourceDrawer.connection")}
          </TabsTab>
          <TabsTab value="types" class={TAB_CLASS}>
            {t("remoteSourceDrawer.types")}
          </TabsTab>
          <TabsTab value="requests" class={TAB_CLASS}>
            {t("remoteSourceDrawer.pickerQueryFields")}
          </TabsTab>
          <TabsTab value="test" class={TAB_CLASS}>
            {t("remoteSourceDrawer.testRequest")}
          </TabsTab>
          <TabsTab value="debug" class={TAB_CLASS}>
            {t("remoteSourceDrawer.debugLog")}
            <Show when={props.details.settings.debug}>
              <span class="size-1.5 rounded-full bg-amber-500" aria-hidden="true" />
            </Show>
          </TabsTab>
        </TabsList>
        <div class="min-h-0 flex-1 overflow-y-auto px-6 py-5">
          <TabsPanel value="connection" class="flex flex-col gap-6">
            <ConnectionTab
              details={props.details}
              draft={draft()}
              set={set}
              moved={moved()}
              secrets={secrets()}
              onSecret={(name, value) => setSecrets({ ...secrets(), [name]: value })}
            />
          </TabsPanel>
          <TabsPanel value="types" class="flex flex-col gap-6">
            <TypesTab details={props.details} draft={draft()} set={set} />
          </TabsPanel>
          <TabsPanel value="requests" class="flex flex-col gap-6">
            <RequestsTab draft={draft()} set={set} />
          </TabsPanel>
          <TabsPanel value="test" class="flex flex-col gap-5">
            <TestTab details={props.details} dirty={dirty()} />
          </TabsPanel>
          <TabsPanel value="debug" class="flex flex-col gap-5">
            <DebugTab details={props.details} onDebug={(debug) => set({ debug })} />
          </TabsPanel>
        </div>
      </Tabs>
      <Show when={issues().length > 0}>
        <div class="border-t border-line px-6 pt-3">
          <IssueList issues={issues()} />
        </div>
      </Show>
      <footer class="flex items-center justify-end gap-2 border-t border-line bg-canvas/50 px-6 py-3.5">
        <Show when={dirty()}>
          <span class="me-auto flex items-center gap-1.5 text-xs text-muted">
            <Trans
              message="remoteSourceDrawer.unsavedChanges"
              values={{
                span: <span class="size-1.5 rounded-full bg-amber-500" aria-hidden="true" />,
              }}
            />
          </span>
        </Show>
        <DrawerClose>{t("common.close")}</DrawerClose>
        <Button type="submit" variant="solid" disabled={saving() || !dirty()}>
          {t("remoteSourceDrawer.saveSource")}
        </Button>
      </footer>
    </form>
  );
}

interface SecretsAgain {
  /** The URL or token URL moved to another origin: stored secrets have to be typed again. */
  moved: boolean;
  /** What's typed, by secret name; sent with Save. */
  secrets: Record<string, string>;
  onSecret: (name: string, value: string) => void;
}

/** URL, prefix and timeout; headers and secrets; OAuth; caching and limits. */
function ConnectionTab(props: { details: Details; draft: Settings; set: Patch } & SecretsAgain) {
  const clearCache = useConvexMutation(api.remoteSources.clearCache);
  const headers = () => props.draft.headers;
  const setHeader = (index: number, patch: Partial<{ name: string; value: string }>) =>
    props.set({
      headers: headers().map((header, i) => (i === index ? { ...header, ...patch } : header)),
    });
  const secretOptions = () =>
    props.details.secrets.map((secret) => ({ value: secret.name, label: secret.name }));

  return (
    <>
      <FormGroup title={t("common.source")}>
        <div class="grid grid-cols-2 gap-3">
          <TextField
            label={t("common.name")}
            value={props.draft.name}
            onValueChange={(name) => props.set({ name })}
          />
          <TextField
            label={t("remoteSourceDrawer.typePrefix")}
            description={t("remoteSourceDrawer.itsTypesAreNamedProductIn", {
              typePrefix: props.draft.typePrefix,
            })}
            value={props.draft.typePrefix}
            onValueChange={(typePrefix) => props.set({ typePrefix })}
          />
        </div>
        <TextField
          label={
            props.draft.kind === "graphql" ? t("common.endpoint") : t("remoteSourceDrawer.baseUrl")
          }
          type="url"
          description={
            props.draft.kind === "graphql"
              ? t("remoteSourceDrawer.queriesArePostedHere")
              : t("remoteSourceDrawer.requestPathsAreAppendedToIt")
          }
          value={props.draft.url}
          onValueChange={(url) => props.set({ url })}
        />
        <div class="grid grid-cols-2 gap-3">
          <NumberField
            label={t("remoteSourceDrawer.timeoutMs")}
            description={t("remoteSourceDrawer.text500MsTo30S")}
            value={props.draft.timeoutMs}
            onValueChange={(value) => props.set({ timeoutMs: value ?? 8000 })}
          />
        </div>
      </FormGroup>
      <FormGroup
        title={t("common.headers")}
        description={t("remoteSourceDrawer.sentWithEveryRequestAValue")}
      >
        <Show when={headers().length > 0}>
          <ul class="m-0 flex list-none flex-col gap-2 p-0" aria-label={t("common.headers")}>
            <For each={headers()}>
              {(header, index) => (
                <li class="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] items-center gap-2">
                  <Input
                    aria-label={t("remoteSourceDrawer.headerName", { value: index() + 1 })}
                    placeholder="Authorization"
                    class="font-mono text-[0.8125rem]"
                    value={header.name}
                    onValueChange={(name) => setHeader(index(), { name })}
                  />
                  <Input
                    aria-label={t("remoteSourceDrawer.headerValue", { value: index() + 1 })}
                    placeholder={t("remoteSourceDrawer.bearer")}
                    class="font-mono text-[0.8125rem]"
                    value={header.value}
                    onValueChange={(value) => setHeader(index(), { value })}
                  />
                  <IconButton
                    icon="x"
                    variant="ghost"
                    size="sm"
                    label={t("remoteSourceDrawer.removeHeader", {
                      name: header.name || index() + 1,
                    })}
                    onClick={() =>
                      props.set({ headers: headers().filter((_, i) => i !== index()) })
                    }
                  />
                </li>
              )}
            </For>
          </ul>
        </Show>
        <div>
          <Button
            size="sm"
            variant="outline"
            onClick={() => props.set({ headers: [...headers(), { name: "", value: "" }] })}
          >
            <Icon name="plus" class="size-3.5" />
            {t("remoteSourceDrawer.addHeader")}
          </Button>
        </div>
      </FormGroup>
      <SecretsGroup
        details={props.details}
        moved={props.moved}
        secrets={props.secrets}
        onSecret={props.onSecret}
      />
      <FormGroup
        title={t("remoteSourceDrawer.oauthClientCredentials")}
        description={t("remoteSourceDrawer.fetchABearerTokenBeforeRequests")}
      >
        <SwitchField
          label={t("remoteSourceDrawer.useClientCredentials")}
          checked={props.draft.auth !== undefined}
          onCheckedChange={(checked) => {
            const { auth: _auth, ...rest } = props.draft;
            props.set(
              checked
                ? {
                    auth: {
                      kind: "clientCredentials",
                      tokenUrl: "",
                      clientId: "",
                      clientSecret: props.details.secrets[0]?.name ?? "clientSecret",
                    },
                  }
                : rest,
            );
          }}
        />
        <Show when={props.draft.auth}>
          {(auth) => (
            <div class="grid grid-cols-2 gap-3">
              <TextField
                label={t("remoteSourceDrawer.tokenUrl")}
                type="url"
                value={auth().tokenUrl}
                onValueChange={(tokenUrl) => props.set({ auth: { ...auth(), tokenUrl } })}
              />
              <TextField
                label={t("remoteSourceDrawer.clientId")}
                value={auth().clientId}
                onValueChange={(clientId) => props.set({ auth: { ...auth(), clientId } })}
              />
              <SelectField
                label={t("remoteSourceDrawer.clientSecret")}
                description={t("remoteSourceDrawer.aSecretOfThisSource")}
                placeholder={t("remoteSourceDrawer.setASecretFirst")}
                options={secretOptions()}
                value={auth().clientSecret}
                onValueChange={(clientSecret) =>
                  props.set({ auth: { ...auth(), clientSecret: clientSecret ?? "" } })
                }
              />
              <TextField
                label={t("remoteSourceDrawer.scope")}
                value={auth().scope ?? ""}
                onValueChange={(scope) => {
                  const { scope: _scope, ...rest } = auth();
                  props.set({ auth: scope ? { ...rest, scope } : rest });
                }}
              />
            </div>
          )}
        </Show>
      </FormGroup>
      <FormGroup
        title={t("remoteSourceDrawer.cachingAndLimits")}
        description={t("remoteSourceDrawer.responsesAreReusedWhileFreshAnd")}
      >
        <div class="grid grid-cols-3 gap-3">
          <NumberField
            label={t("remoteSourceDrawer.cacheTtlS")}
            description={t("remoteSourceDrawer.text0TurnsCachingOff")}
            value={props.draft.cacheTtlSeconds}
            onValueChange={(value) => props.set({ cacheTtlSeconds: value ?? 0 })}
          />
          <NumberField
            label={t("remoteSourceDrawer.staleIfErrorS")}
            description={t("remoteSourceDrawer.atMost7Days")}
            value={props.draft.staleIfErrorSeconds}
            onValueChange={(value) => props.set({ staleIfErrorSeconds: value ?? 0 })}
          />
          <NumberField
            label={t("remoteSourceDrawer.rateLimitPerMin")}
            description={t("remoteSourceDrawer.text0TurnsItOff")}
            value={props.draft.rateLimitPerMinute}
            onValueChange={(value) => props.set({ rateLimitPerMinute: value ?? 0 })}
          />
        </div>
        <div>
          <Button
            size="sm"
            variant="outline"
            onClick={() =>
              void clearCache({ id: props.details._id })
                .then((count) =>
                  toast(t("remoteSourceDrawer.cacheCleared"), {
                    description: t("remoteSourceDrawer.cachedRemoved", { count }),
                  }),
                )
                .catch((error) =>
                  toast(t("remoteSourceDrawer.couldntClearTheCache"), {
                    description: toAppError(error).message,
                  }),
                )
            }
          >
            <Icon name="history" class="size-3.5" />
            {t("remoteSourceDrawer.clearCache")}
          </Button>
        </div>
      </FormGroup>
    </>
  );
}

/**
 * Write-only secrets: names and hints, set and removed at once (not with Save). Once the source
 * moves to another origin, a field for each asks for its value, which goes with Save.
 */
function SecretsGroup(props: { details: Details } & SecretsAgain) {
  const setSecret = useConvexMutation(api.remoteSources.setSecret);
  const removeSecret = useConvexMutation(api.remoteSources.removeSecret);
  const [name, setName] = createSignal("");
  const [value, setValue] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  let valueInput: HTMLInputElement | undefined;

  const store = async () => {
    setBusy(true);
    try {
      await setSecret({ id: props.details._id, name: name().trim(), value: value() });
      toast(t("remoteSourceDrawer.secretSaved"), {
        description: t("remoteSourceDrawer.readItWith", { name: name().trim() }),
      });
      setName("");
      setValue("");
    } catch (error) {
      toast(t("remoteSourceDrawer.couldntSaveTheSecret"), {
        description: toAppError(error).message,
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <FormGroup
      title={t("remoteSourceDrawer.secrets")}
      description={t("remoteSourceDrawer.writeOnlyValuesSealedOnThe")}
    >
      <Show when={!props.details.canSealSecrets}>
        <p class="m-0 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-500/30 dark:bg-amber-500/10 dark:text-amber-300">
          {t("remoteSourceDrawer.setZeltoEncryptionKeyOnThe")}
        </p>
      </Show>
      <Show when={props.details.secrets.length > 0}>
        <ul
          class="m-0 flex list-none flex-col divide-y divide-line overflow-hidden rounded-lg border border-line p-0"
          aria-label={t("remoteSourceDrawer.secrets")}
        >
          <For each={props.details.secrets}>
            {(secret) => (
              <li class="flex items-center gap-3 px-3 py-2 text-sm">
                <Icon name="key" class="size-3.5 text-muted" />
                <Mono>{secret.name}</Mono>
                <Show when={!props.moved}>
                  <span class="font-mono text-xs text-muted">{secret.hint}</span>
                </Show>
                <span class="ms-auto flex items-center gap-0.5">
                  <CopyButton
                    value={`{{secrets.${secret.name}}}`}
                    label={t("remoteSourceDrawer.copyThePlaceholderOf", { name: secret.name })}
                    copied={t("remoteSourceDrawer.placeholderCopied")}
                  />
                  <Button
                    variant="ghost"
                    size="sm"
                    aria-label={t("remoteSourceDrawer.replaceSecret", { name: secret.name })}
                    onClick={() => {
                      setName(secret.name);
                      valueInput?.focus();
                    }}
                  >
                    {t("remoteSourceDrawer.replace")}
                  </Button>
                  <IconButton
                    icon="trash"
                    variant="ghost"
                    size="sm"
                    label={t("remoteSourceDrawer.removeSecret", { name: secret.name })}
                    onClick={() =>
                      void removeSecret({ id: props.details._id, name: secret.name })
                        .then(() =>
                          toast(t("remoteSourceDrawer.secretRemoved"), {
                            description: secret.name,
                          }),
                        )
                        .catch((error) =>
                          toast(t("remoteSourceDrawer.couldntRemoveTheSecret"), {
                            description: toAppError(error).message,
                          }),
                        )
                    }
                  />
                </span>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <Show when={props.moved}>
        <For each={props.details.secrets.map((secret) => secret.name)}>
          {(name) => (
            <PasswordField
              label={name}
              description={t("common.enterItAgainForTheNew")}
              autocomplete="new-password"
              value={props.secrets[name] ?? ""}
              onValueChange={(value) => props.onSecret(name, value)}
            />
          )}
        </For>
      </Show>
      <div class="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] items-center gap-2">
        <Input
          aria-label={t("remoteSourceDrawer.secretName")}
          placeholder="apiKey"
          class="font-mono text-[0.8125rem]"
          value={name()}
          onValueChange={setName}
        />
        <PasswordInput value={value()} onValueChange={setValue} autoComplete="new-password">
          <PasswordInputControl
            aria-label={t("remoteSourceDrawer.secretValue")}
            placeholder={t("remoteSourceDrawer.valueWriteOnly")}
            ref={(element: HTMLInputElement) => {
              valueInput = element;
            }}
          />
        </PasswordInput>
        <Button
          size="sm"
          variant="outline"
          disabled={busy() || !name().trim() || !value() || !props.details.canSealSecrets}
          onClick={() => void store()}
        >
          {t("remoteSourceDrawer.setSecret")}
        </Button>
      </div>
    </FormGroup>
  );
}

/** The SDL editor, and for GraphQL sources an import from introspection. */
function TypesTab(props: { details: Details; draft: Settings; set: Patch }) {
  const introspect = useConvexAction(api.remoteSources.introspect);
  const [roots, setRoots] = createSignal("");
  const [depth, setDepth] = createSignal<number | null>(2);
  const [busy, setBusy] = createSignal(false);
  const [notice, setNotice] = createSignal<string | null>(null);
  const types = () => sdlTypeNames(props.draft.sdl);

  const runImport = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const result = await introspect({
        id: props.details._id,
        roots: roots()
          .split(/[\s,]+/)
          .filter(Boolean),
        depth: depth() ?? 2,
      });
      if (result.error) {
        setNotice(result.error);
        return;
      }
      props.set({ sdl: result.sdl });
      setNotice(
        result.missing.length > 0
          ? t("remoteSourceDrawer.importedNotFoundReviewTheSdl", {
              missing: result.missing.join(", "),
            })
          : t("remoteSourceDrawer.importedReviewTheSdlThenSave"),
      );
    } catch (error) {
      setNotice(toAppError(error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <CodeField
        label="SDL"
        language="graphql"
        size="lg"
        value={props.draft.sdl}
        onChange={(sdl) => props.set({ sdl })}
        description={t("remoteSourceDrawer.objectTypesEnumsAndScalarsDescribing")}
      />
      <div class="flex flex-wrap items-center gap-1.5 text-xs text-muted">
        <span>{t("remoteSourceDrawer.objectTypes")}</span>
        <Show when={types().length > 0} fallback={<span>{t("remoteSourceDrawer.noneYet")}</span>}>
          <For each={types()}>
            {(type) => (
              <code class="rounded bg-canvas px-1.5 py-px font-mono text-[11px] text-ink ring-1 ring-line ring-inset">
                {props.draft.typePrefix}
                {type}
              </code>
            )}
          </For>
        </Show>
      </div>
      <Show when={props.draft.kind === "graphql"}>
        <FormGroup
          title={t("remoteSourceDrawer.importFromIntrospection")}
          description={t("remoteSourceDrawer.asksTheSavedEndpointForIts")}
        >
          <div class="grid grid-cols-[minmax(0,1fr)_8rem_auto] items-end gap-3">
            <TextField
              label={t("remoteSourceDrawer.rootTypes")}
              placeholder={t("remoteSourceDrawer.productCollection")}
              value={roots()}
              onValueChange={setRoots}
            />
            <NumberField
              label={t("remoteSourceDrawer.depth")}
              value={depth()}
              onValueChange={setDepth}
            />
            <Button
              variant="outline"
              disabled={busy() || !roots().trim()}
              onClick={() => void runImport()}
            >
              {busy() ? t("remoteSourceDrawer.importing") : t("remoteSourceDrawer.importTypes")}
            </Button>
          </div>
          <Show when={notice()}>
            <p role="status" class="m-0 text-xs text-muted">
              {notice()}
            </p>
          </Show>
        </FormGroup>
      </Show>
    </>
  );
}

/** External types (the reference picker's search and lookup) and top-level Query fields. */
function RequestsTab(props: { draft: Settings; set: Patch }) {
  const types = () => sdlTypeNames(props.draft.sdl);
  const typeOptions = () => types().map((type) => ({ value: type, label: type }));
  const setExternal = (index: number, next: ExternalType) =>
    props.set({
      externalTypes: props.draft.externalTypes.map((item, i) => (i === index ? next : item)),
    });
  const setRoot = (index: number, next: RootField) =>
    props.set({
      rootFields: props.draft.rootFields.map((item, i) => (i === index ? next : item)),
    });

  return (
    <>
      <FormGroup
        title={t("remoteSourceDrawer.externalTypes")}
        description={t("remoteSourceDrawer.typesEditorsCanPickRecordsOf")}
      >
        <For each={props.draft.externalTypes}>
          {(external, index) => (
            <section
              class="flex flex-col gap-4 rounded-lg border border-line bg-surface p-4 shadow-xs"
              aria-label={t("remoteSourceDrawer.externalType", {
                type: external.type || index() + 1,
              })}
            >
              <div class="flex items-end gap-3">
                <div class="flex-1">
                  <SelectField
                    label={t("common.type")}
                    options={typeOptions()}
                    value={external.type || null}
                    onValueChange={(type) =>
                      setExternal(index(), { ...external, type: type ?? "" })
                    }
                  />
                </div>
                <IconButton
                  icon="trash"
                  variant="ghost"
                  label={t("remoteSourceDrawer.removeExternalType", { type: external.type })}
                  onClick={() =>
                    props.set({
                      externalTypes: props.draft.externalTypes.filter((_, i) => i !== index()),
                    })
                  }
                />
              </div>
              <div class="grid grid-cols-3 gap-3">
                <TextField
                  label={t("remoteSourceDrawer.idPath", { type: external.type })}
                  value={external.idPath}
                  onValueChange={(idPath) => setExternal(index(), { ...external, idPath })}
                />
                <TextField
                  label={t("remoteSourceDrawer.titlePath", { type: external.type })}
                  value={external.titlePath}
                  onValueChange={(titlePath) => setExternal(index(), { ...external, titlePath })}
                />
                <TextField
                  label={t("remoteSourceDrawer.imagePath", { type: external.type })}
                  placeholder={t("remoteSourceDrawer.optional")}
                  value={external.imagePath ?? ""}
                  onValueChange={(imagePath) => {
                    const { imagePath: _old, ...rest } = external;
                    setExternal(index(), imagePath ? { ...rest, imagePath } : rest);
                  }}
                />
              </div>
              <div class="flex flex-col gap-5">
                <div class="flex flex-col gap-2">
                  <h4 class="m-0 text-xs font-medium text-muted uppercase">{t("common.search")}</h4>
                  <RequestEditor
                    kind={props.draft.kind}
                    label={t("remoteSourceDrawer.search", { type: external.type })}
                    value={external.search}
                    onChange={(search) => setExternal(index(), { ...external, search })}
                    hint={
                      <Trans
                        message="remoteSourceDrawer.returnsAListPlaceholders"
                        values={{
                          placeholderList: (
                            <PlaceholderList placeholders={["{{query}}", "{{locale}}"]} />
                          ),
                        }}
                      />
                    }
                  />
                </div>
                <div class="flex flex-col gap-2 border-t border-line pt-4">
                  <h4 class="m-0 text-xs font-medium text-muted uppercase">
                    {t("remoteSourceDrawer.lookup")}
                  </h4>
                  <RequestEditor
                    kind={props.draft.kind}
                    label={t("remoteSourceDrawer.lookup2", { type: external.type })}
                    value={external.lookup}
                    onChange={(lookup) => setExternal(index(), { ...external, lookup })}
                    hint={
                      <Trans
                        message="remoteSourceDrawer.returnsOneRecordPlaceholders"
                        values={{
                          placeholderList: (
                            <PlaceholderList placeholders={["{{id}}", "{{locale}}"]} />
                          ),
                        }}
                      />
                    }
                  />
                </div>
              </div>
            </section>
          )}
        </For>
        <div>
          <Button
            size="sm"
            variant="outline"
            disabled={types().length === 0}
            onClick={() =>
              props.set({
                externalTypes: [
                  ...props.draft.externalTypes,
                  {
                    type: types()[0] ?? "",
                    search: starterRequest(props.draft.kind, "/search?q={{query}}", ""),
                    lookup: starterRequest(props.draft.kind, "/items/{{id}}", ""),
                    idPath: "id",
                    titlePath: "title",
                  },
                ],
              })
            }
          >
            <Icon name="plus" class="size-3.5" />
            {t("remoteSourceDrawer.addExternalType")}
          </Button>
        </div>
      </FormGroup>
      <FormGroup
        title={t("remoteSourceDrawer.topLevelQueryFields")}
        description={t("remoteSourceDrawer.queryFieldsThatPassARequest")}
      >
        <For each={props.draft.rootFields}>
          {(root, index) => (
            <section
              class="flex flex-col gap-4 rounded-lg border border-line bg-surface p-4 shadow-xs"
              aria-label={t("remoteSourceDrawer.queryField", { name: root.name || index() + 1 })}
            >
              <div class="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] items-end gap-3">
                <TextField
                  label={t("remoteSourceDrawer.fieldName")}
                  placeholder="products"
                  value={root.name}
                  onValueChange={(name) => setRoot(index(), { ...root, name })}
                />
                <SelectField
                  label={t("remoteSourceDrawer.returns", { name: root.name || t("common.field") })}
                  options={typeOptions()}
                  value={root.returnType || null}
                  onValueChange={(returnType) =>
                    setRoot(index(), { ...root, returnType: returnType ?? "" })
                  }
                />
                <IconButton
                  icon="trash"
                  variant="ghost"
                  label={t("remoteSourceDrawer.removeQueryField", { name: root.name })}
                  onClick={() =>
                    props.set({
                      rootFields: props.draft.rootFields.filter((_, i) => i !== index()),
                    })
                  }
                />
              </div>
              <div class="grid grid-cols-2 gap-3">
                <TextField
                  label={t("remoteSourceDrawer.description", {
                    name: root.name || t("common.field"),
                  })}
                  placeholder={t("remoteSourceDrawer.optional")}
                  value={root.description ?? ""}
                  onValueChange={(description) => {
                    const { description: _old, ...rest } = root;
                    setRoot(index(), description ? { ...rest, description } : rest);
                  }}
                />
                <div class="flex items-end pb-1.5">
                  <SwitchField
                    label={t("remoteSourceDrawer.returnsAList")}
                    checked={root.list}
                    onCheckedChange={(list) => setRoot(index(), { ...root, list })}
                  />
                </div>
              </div>
              <div class="flex flex-col gap-2">
                <h4 class="m-0 text-xs font-medium text-muted uppercase">
                  {t("remoteSourceDrawer.arguments")}
                </h4>
                <For each={root.args}>
                  {(arg, argIndex) => {
                    const setArg = (patch: Partial<RootField["args"][number]>) =>
                      setRoot(index(), {
                        ...root,
                        args: root.args.map((item, i) =>
                          i === argIndex() ? { ...item, ...patch } : item,
                        ),
                      });
                    return (
                      <div class="grid grid-cols-[minmax(0,1fr)_8rem_auto_auto] items-center gap-2">
                        <Input
                          aria-label={t("remoteSourceDrawer.argumentName", {
                            name: root.name,
                            value: argIndex() + 1,
                          })}
                          placeholder="first"
                          class="font-mono text-[0.8125rem]"
                          value={arg.name}
                          onValueChange={(name) => setArg({ name })}
                        />
                        <select
                          aria-label={t("remoteSourceDrawer.argumentType", {
                            name: root.name,
                            value: argIndex() + 1,
                          })}
                          class="h-8 rounded-md border border-line bg-surface px-2 text-[0.8125rem]"
                          value={arg.type}
                          onChange={(event) => {
                            const type = ARG_TYPES.find((t) => t === event.currentTarget.value);
                            if (type) setArg({ type });
                          }}
                        >
                          <For each={ARG_TYPES}>
                            {(type) => <option value={type}>{type}</option>}
                          </For>
                        </select>
                        <span class="flex items-center gap-1.5 text-xs text-muted">
                          <Trans
                            message="remoteSourceDrawer.required"
                            values={{
                              checkboxControl: (
                                <CheckboxControl
                                  label={t("remoteSourceDrawer.argumentRequired", {
                                    name: root.name,
                                    name2: arg.name || argIndex() + 1,
                                  })}
                                  checked={arg.required}
                                  onCheckedChange={(required) => setArg({ required })}
                                />
                              ),
                            }}
                          />
                        </span>
                        <IconButton
                          icon="x"
                          variant="ghost"
                          size="sm"
                          label={t("remoteSourceDrawer.removeArgument", {
                            name: arg.name || argIndex() + 1,
                          })}
                          onClick={() =>
                            setRoot(index(), {
                              ...root,
                              args: root.args.filter((_, i) => i !== argIndex()),
                            })
                          }
                        />
                      </div>
                    );
                  }}
                </For>
                <div>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() =>
                      setRoot(index(), {
                        ...root,
                        args: [...root.args, { name: "", type: "String", required: false }],
                      })
                    }
                  >
                    <Icon name="plus" class="size-3.5" />
                    {t("remoteSourceDrawer.addArgument")}
                  </Button>
                </div>
              </div>
              <RequestEditor
                kind={props.draft.kind}
                label={root.name || t("common.field")}
                value={root.request}
                onChange={(request) => setRoot(index(), { ...root, request })}
                hint={
                  <Trans
                    message="remoteSourceDrawer.placeholders"
                    values={{
                      placeholderList: (
                        <PlaceholderList
                          placeholders={[
                            ...root.args.map((arg) => `{{args.${arg.name}}}`),
                            "{{locale}}",
                          ]}
                        />
                      ),
                    }}
                  />
                }
              />
            </section>
          )}
        </For>
        <div>
          <Button
            size="sm"
            variant="outline"
            disabled={types().length === 0}
            onClick={() =>
              props.set({
                rootFields: [
                  ...props.draft.rootFields,
                  {
                    name: "",
                    args: [],
                    returnType: types()[0] ?? "",
                    list: true,
                    request: starterRequest(props.draft.kind, "/", ""),
                  },
                ],
              })
            }
          >
            <Icon name="plus" class="size-3.5" />
            {t("remoteSourceDrawer.addQueryField")}
          </Button>
        </div>
      </FormGroup>
    </>
  );
}

/** "Test request": renders a request with sample variables against the saved settings. */
function TestTab(props: { details: Details; dirty: boolean }) {
  const test = useConvexAction(api.remoteSources.testRequest);
  const first = props.details.settings.externalTypes[0];
  const [request, setRequest] = createSignal<RemoteRequest>(
    first?.search ?? starterRequest(props.details.settings.kind, "/", "{ __typename }"),
  );
  const [vars, setVars] = createSignal(
    '{\n  "query": "",\n  "id": "",\n  "doc": {},\n  "args": {}\n}',
  );
  const [busy, setBusy] = createSignal(false);
  const [result, setResult] = createSignal<FunctionReturnType<
    typeof api.remoteSources.testRequest
  > | null>(null);

  const send = async () => {
    setBusy(true);
    try {
      setResult(await test({ id: props.details._id, request: request(), vars: vars() }));
    } catch (error) {
      setResult({
        outcome: { ok: false, code: toAppError(error).code, message: toAppError(error).message },
        durationMs: 0,
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <p class="m-0 text-[0.8125rem] text-muted">
        <Trans
          message="remoteSourceDrawer.sendsOneRequestWithTheSaved"
          tags={{ strong: (children) => <strong class="font-medium text-ink">{children}</strong> }}
        />
        <Show when={props.dirty}>{t("remoteSourceDrawer.saveYourChangesFirstToTest")}</Show>
      </p>
      <div class="grid gap-5 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <RequestEditor
          kind={props.details.settings.kind}
          label={t("remoteSourceDrawer.test")}
          value={request()}
          onChange={setRequest}
        />
        <CodeField
          label={t("remoteSourceDrawer.sampleVariables")}
          language="json"
          value={vars()}
          onChange={setVars}
          description={t("remoteSourceDrawer.valuesForAnd")}
        />
      </div>
      <div class="flex items-center gap-3">
        <Button variant="outline" disabled={busy()} onClick={() => void send()}>
          <Icon name="send" class="size-3.5" />
          {busy() ? t("remoteSourceDrawer.sending") : t("remoteSourceDrawer.sendRequest")}
        </Button>
        <Show when={result()}>
          {(current) => (
            <span role="status" class="flex flex-wrap items-center gap-2 text-xs text-muted">
              <Badge tone={current().outcome.ok ? "success" : "danger"}>
                {current().outcome.ok ? "OK" : (current().outcome.code ?? t("common.error"))}
              </Badge>
              <span>{t("remoteSourceDrawer.ms", { durationMs: current().durationMs })}</span>
              <Show when={current().outcome.cache}>{(cache) => <span>· {cache()}</span>}</Show>
            </span>
          )}
        </Show>
      </div>
      <Show when={result()}>
        {(current) => (
          <Show
            when={current().outcome.ok}
            fallback={
              <p class="m-0 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300">
                {current().outcome.message}
              </p>
            }
          >
            <CodeField
              label={t("common.response")}
              language="json"
              size="lg"
              readOnly
              value={current().outcome.data ?? "null"}
            />
          </Show>
        )}
      </Show>
    </>
  );
}

const OUTCOME_TONES: Record<string, "success" | "info" | "warning" | "danger"> = {
  ok: "success",
  cached: "info",
  stale: "warning",
  error: "danger",
  rateLimited: "warning",
};

/** Debug logging (saved at once) and the newest 50 calls, secrets redacted. */
function DebugTab(props: { details: Details; onDebug: (debug: boolean) => void }) {
  const update = useConvexMutation(api.remoteSources.update);
  const clearLogs = useConvexMutation(api.remoteSources.clearDebugLogs);
  const logs = useQuery(() => convexQuery(api.remoteSources.debugLogs, { id: props.details._id }));

  return (
    <>
      <div class="rounded-lg border border-line px-3.5 py-3">
        <SwitchField
          label={t("remoteSourceDrawer.debugLogging")}
          description={t("remoteSourceDrawer.logEachRequestAndResponseWith")}
          checked={props.details.settings.debug}
          onCheckedChange={(debug) => {
            props.onDebug(debug);
            void update({
              id: props.details._id,
              settings: { ...snapshot(props.details.settings), debug },
            }).catch((error) =>
              toast(t("remoteSourceDrawer.couldntChangeDebugLogging"), {
                description: issuesOf(error)[0],
              }),
            );
          }}
        />
      </div>
      <Loading fallback={<RowsSkeleton />}>
        <Show
          when={logs.data.length > 0}
          fallback={
            <EmptyState
              icon="terminal"
              title={t("remoteSourceDrawer.noCallsLogged")}
              description={
                props.details.settings.debug
                  ? t("remoteSourceDrawer.callsThisSourceMakesShowUp")
                  : t("remoteSourceDrawer.turnOnDebugLoggingThenMake")
              }
            />
          }
        >
          <div class="flex items-center justify-between">
            <span class="text-xs text-muted">{t("remoteSourceDrawer.newestFirstAtMost50")}</span>
            <Button
              size="sm"
              variant="ghost"
              onClick={() => void clearLogs({ id: props.details._id })}
            >
              {t("remoteSourceDrawer.clearLog")}
            </Button>
          </div>
          <ul
            class="m-0 flex list-none flex-col gap-2 p-0"
            aria-label={t("remoteSourceDrawer.debugLog")}
          >
            <For each={logs.data}>
              {(log) => (
                <li class="overflow-clip rounded-lg border border-line bg-surface">
                  <details class="group/log">
                    <summary class="flex cursor-pointer list-none items-center gap-3 px-3 py-2.5 text-sm hover:bg-canvas/70">
                      <Icon
                        name="chevronRight"
                        class="size-3.5 shrink-0 text-muted transition-transform group-open/log:rotate-90"
                      />
                      <Badge tone={OUTCOME_TONES[log.outcome] ?? "neutral"}>{log.outcome}</Badge>
                      <span class="font-mono text-xs">{log.method}</span>
                      <span
                        class="min-w-0 flex-1 truncate font-mono text-xs text-muted"
                        title={log.url}
                      >
                        {log.url}
                      </span>
                      <span class="shrink-0 text-xs text-muted">
                        {t("remoteSourceDrawer.ms2", {
                          origin: log.origin,
                          value: log.status !== undefined ? ` · ${log.status}` : "",
                          durationMs: log.durationMs,
                        })}
                      </span>
                      <RelativeTime time={log._creationTime} class="shrink-0 text-xs text-muted" />
                    </summary>
                    <div class="flex flex-col gap-3 border-t border-line px-3 py-3 text-xs">
                      <Show when={log.url === undefined}>
                        <p class="m-0 text-muted">{t("remoteSourceDrawer.contentHidden")}</p>
                      </Show>
                      <Show when={log.error}>
                        <p class="m-0 text-red-600 dark:text-red-400">{log.error}</p>
                      </Show>
                      <Show when={log.requestHeaders?.length}>
                        <div>
                          <p class="m-0 mb-1.5 font-medium">
                            {t("remoteSourceDrawer.requestHeaders")}
                          </p>
                          <pre class="m-0 overflow-auto rounded-md border border-line bg-canvas p-2.5 font-mono">
                            {log.requestHeaders?.map((h) => `${h.name}: ${h.value}`).join("\n")}
                          </pre>
                        </div>
                      </Show>
                      <Show when={log.requestBody}>
                        <div>
                          <p class="m-0 mb-1.5 font-medium">
                            {t("remoteSourceDrawer.requestBody")}
                          </p>
                          <pre class="m-0 max-h-48 overflow-auto rounded-md border border-line bg-canvas p-2.5 font-mono break-all whitespace-pre-wrap">
                            {log.requestBody}
                          </pre>
                        </div>
                      </Show>
                      <Show when={log.responseBody}>
                        <div>
                          <p class="m-0 mb-1.5 font-medium">
                            {t("remoteSourceDrawer.responseFirst8Kb")}
                          </p>
                          <pre class="m-0 max-h-64 overflow-auto rounded-md border border-line bg-canvas p-2.5 font-mono break-all whitespace-pre-wrap">
                            {log.responseBody}
                          </pre>
                        </div>
                      </Show>
                    </div>
                  </details>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </Loading>
    </>
  );
}
