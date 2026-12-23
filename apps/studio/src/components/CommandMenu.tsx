import { useQuery } from "@tanstack/solid-query";
import { useNavigate } from "@tanstack/solid-router";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandItemIcon,
  CommandList,
} from "@ui-sdk/solid/command";
import {
  Dialog,
  DialogBackdrop,
  DialogContent,
  DialogShortcut,
  DialogTitle,
  DialogTrigger,
} from "@ui-sdk/solid/dialog";
import { convexQuery, useConvexAction } from "@zelto/convex-solid";
import { Button, Icon, type IconName, Kbd } from "@zelto/ui";
import { createEffect, createMemo, createSignal, For, Loading, Show } from "solid-js";
import { t } from "~/i18n";
import { Trans } from "~/i18n/Trans";
import { api, type Id } from "~/lib/convex";
import { toAppError } from "~/lib/errors";
import { recentEntries } from "~/lib/recent";
import { useWorkspace } from "~/lib/workspace";
import { SpinnerIcon } from "./Spinner";

const SEARCH_DELAY_MS = 200;

/** Where a command goes: a Studio page, or an entry. */
type Target =
  | { page: "schema" | "playground" | "assets" | "settings" }
  | { page: "list" | "new"; modelApiId: string }
  | { page: "entry"; modelApiId: string; entryId: string };

type CommandGroupKey = "content" | "create" | "pages";

const COMMAND_GROUPS: { key: CommandGroupKey; label: string }[] = [
  {
    key: "content",
    get label() {
      return t("common.content");
    },
  },
  {
    key: "create",
    get label() {
      return t("common.create");
    },
  },
  {
    key: "pages",
    get label() {
      return t("commandMenu.goTo");
    },
  },
];

interface PageCommand {
  value: string;
  group: CommandGroupKey;
  label: string;
  icon: IconName;
  keywords: string[];
  target: Target;
}

/**
 * The command menu (mod+K): jump to a page, a model's entries, a new entry, or any entry by
 * title or text; starred and recently opened entries show before typing.
 */
export function CommandMenu() {
  const [open, setOpen] = createSignal(false);
  return (
    <Dialog open={open()} onOpenChange={setOpen}>
      <DialogTrigger
        shortcut="mod+k"
        class="flex h-8 w-8 items-center justify-center gap-2 rounded-lg border-transparent bg-transparent px-0 text-[0.8125rem] font-normal text-muted shadow-none @2xl/header:w-56 @2xl/header:justify-start @2xl/header:border-line @2xl/header:bg-canvas/60 @2xl/header:px-2.5 @2xl/header:shadow-xs"
      >
        <Icon name="search" class="size-4 shrink-0" />
        <span class="sr-only flex-1 text-start @2xl/header:not-sr-only">
          {t("commandMenu.search")}
        </span>
        <DialogShortcut class="hidden h-5 min-w-5 items-center justify-center rounded border border-line bg-surface px-1 font-sans text-[11px] font-medium text-muted @2xl/header:inline-flex" />
      </DialogTrigger>
      <DialogBackdrop class="bg-zinc-950/25 backdrop-blur-[2px] dark:bg-black/50" />
      <DialogContent class="mt-[12vh] mb-auto w-[min(40rem,calc(100%-2rem))] max-w-none gap-0 overflow-hidden p-0 shadow-2xl ring-1 ring-black/5 dark:ring-white/5">
        <DialogTitle class="sr-only">{t("commandMenu.commandMenu")}</DialogTitle>
        {/* Created when the menu opens, so each opening starts from an empty search. */}
        <Show when={open()}>
          <CommandBody onDone={() => setOpen(false)} />
        </Show>
      </DialogContent>
    </Dialog>
  );
}

function CommandBody(props: { onDone: () => void }) {
  const workspace = useWorkspace();
  const navigate = useNavigate();
  const can = (permission: string) => workspace().permissions.some((held) => held === permission);
  const [text, setText] = createSignal("");
  const [query, setQuery] = createSignal("");
  // Entry results arrive after typing pauses; the best one takes the highlight, so Enter opens it,
  // unless a page or action matches the text: then that comes first and keeps the highlight.
  const [highlighted, setHighlighted] = createSignal<string | null>(null);
  createEffect(text, (value) => {
    const timer = window.setTimeout(() => setQuery(value.trim()), SEARCH_DELAY_MS);
    return () => window.clearTimeout(timer);
  });
  const semanticStatus = useQuery(() =>
    convexQuery(api.semantic.status, { environmentId: workspace().environment._id }),
  );
  const semanticAvailable = () => semanticStatus.isSuccess && semanticStatus.data.enabled;
  const [semantic, setSemantic] = createSignal(false);

  const models = () => workspace().snapshot.models.filter((model) => model.kind !== "component");
  const pages = createMemo((): PageCommand[] => [
    ...models().map(
      (model): PageCommand => ({
        value: `list:${model.apiId}`,
        group: "content",
        label: model.displayName,
        icon: "fileText",
        keywords: [model.apiId, model.pluralApiId, "content", "entries"],
        target: { page: "list", modelApiId: model.apiId },
      }),
    ),
    // A singleton has one entry, opened from its list.
    ...(can("content:create")
      ? models()
          .filter((model) => model.kind === "model")
          .map(
            (model): PageCommand => ({
              value: `new:${model.apiId}`,
              group: "create",
              label: t("commandMenu.new", { displayName: model.displayName }),
              icon: "plus",
              keywords: ["create", "add", model.apiId],
              target: { page: "new", modelApiId: model.apiId },
            }),
          )
      : []),
    {
      value: "go:schema",
      group: "pages",
      label: t("common.schema"),
      icon: "database",
      keywords: ["models", "fields"],
      target: { page: "schema" },
    },
    {
      value: "go:assets",
      group: "pages",
      label: t("common.assets"),
      icon: "image",
      keywords: ["media", "files", "images"],
      target: { page: "assets" },
    },
    {
      value: "go:playground",
      group: "pages",
      label: t("common.apiPlayground"),
      icon: "terminal",
      keywords: ["graphql", "query"],
      target: { page: "playground" },
    },
    {
      value: "go:settings",
      group: "pages",
      label: t("common.settings"),
      icon: "settings",
      keywords: ["members", "roles", "tokens", "locales", "webhooks"],
      target: { page: "settings" },
    },
  ]);
  const matching = () => {
    const needle = text().trim().toLowerCase();
    return needle
      ? pages().filter((command) =>
          [command.label, ...command.keywords].some((word) => word.toLowerCase().includes(needle)),
        )
      : pages();
  };
  const firstCommand = () =>
    COMMAND_GROUPS.flatMap((group) =>
      matching().filter((command) => command.group === group.key),
    )[0];
  createEffect(
    () => (text().trim() ? firstCommand()?.value : undefined),
    (value) => {
      if (value) setHighlighted(value);
    },
  );
  const showEntry = (value: string) => {
    if (!firstCommand()) setHighlighted(value);
  };
  const commandGroups = () => (
    <For each={COMMAND_GROUPS}>
      {(group) => (
        <Show when={matching().some((command) => command.group === group.key)}>
          <CommandGroup>
            <CommandGroupLabel class={GROUP_LABEL}>{group.label}</CommandGroupLabel>
            <For each={matching().filter((command) => command.group === group.key)}>
              {(command) => (
                <CommandItem value={command.value} class={ITEM}>
                  <CommandItemIcon class={ITEM_ICON}>
                    <Icon name={command.icon} class="size-3.5" />
                  </CommandItemIcon>
                  <span class="min-w-0 flex-1 truncate">{command.label}</span>
                  <Icon name="arrowRight" class={ITEM_HINT} />
                </CommandItem>
              )}
            </For>
          </CommandGroup>
        </Show>
      )}
    </For>
  );

  const go = (target: Target) => {
    const slug = workspace().project.slug;
    const env = workspace().environment.apiId;
    props.onDone();
    switch (target.page) {
      case "list":
        return navigate({
          to: "/projects/$slug/content/$modelApiId",
          params: { slug, modelApiId: target.modelApiId },
          search: { env },
        });
      case "new":
      case "entry":
        return navigate({
          to: "/projects/$slug/content/$modelApiId/$entryId",
          params: {
            slug,
            modelApiId: target.modelApiId,
            entryId: "entryId" in target ? target.entryId : "new",
          },
          search: { env },
        });
      default:
        return navigate({
          to: `/projects/$slug/${target.page}`,
          params: { slug },
          search: { env },
        });
    }
  };
  // Commands are found by value when they run, wherever their group rendered them.
  const targets = new Map<string, Target>();
  const remember = (value: string, target: Target) => {
    targets.set(value, target);
    return value;
  };

  return (
    <Command
      class="flex w-full flex-col"
      filter={false}
      value={highlighted()}
      onValueChange={setHighlighted}
      onQueryChange={(value) => setText(value)}
      onAction={(value) => {
        const target = targets.get(value) ?? pages().find((c) => c.value === value)?.target;
        if (target) void go(target);
      }}
    >
      <div class="flex items-center gap-3 border-b border-line px-4">
        <Icon name="search" class="size-[18px] text-muted" />
        <CommandInput
          data-agent-confirm={
            semantic() ? t("commandMenu.theTextIsSentToTheEmbeddingProvider") : undefined
          }
          aria-label={t("commandMenu.searchTheProject")}
          placeholder={t("commandMenu.searchEntriesOrJumpToA")}
          class="h-14 flex-1 bg-transparent text-[0.9375rem] outline-none placeholder:text-muted"
        />
        {/* Semantic search (docs/SEMANTIC-SEARCH.md): by meaning instead of words, when it's on. */}
        <Show when={semanticAvailable()}>
          <Button
            variant="ghost"
            size="sm"
            class="gap-1.5 text-[0.8125rem] aria-pressed:bg-brand-soft aria-pressed:text-brand"
            aria-pressed={semantic() ? "true" : "false"}
            data-agent-confirm={
              semantic() ? undefined : t("commandMenu.theTextIsSentToTheEmbeddingProvider")
            }
            title={t("commandMenu.searchByMeaningInsteadOfWords")}
            onClick={() => setSemantic(!semantic())}
          >
            <Icon name="sparkles" class="size-3.5" />
            {t("commandMenu.semantic")}
          </Button>
        </Show>
        <Kbd>{t("commandMenu.esc")}</Kbd>
      </div>
      <CommandList class="max-h-[min(26rem,55vh)] scroll-py-2 overflow-y-auto p-2">
        <Show
          when={query()}
          fallback={
            <>
              <Loading>
                <SavedEntries remember={remember} />
              </Loading>
              {commandGroups()}
            </>
          }
        >
          {(current) => (
            <>
              {commandGroups()}
              <Loading
                fallback={
                  <p class="flex items-center gap-2 px-2.5 py-2 text-xs text-muted" role="status">
                    <SpinnerIcon class="size-3.5" />
                    {t("commandMenu.searchingEntries")}
                  </p>
                }
              >
                <Show
                  when={semantic()}
                  fallback={
                    <FoundEntries text={current()} remember={remember} onResults={showEntry} />
                  }
                >
                  <SemanticEntries text={current()} remember={remember} onResults={showEntry} />
                </Show>
              </Loading>
            </>
          )}
        </Show>
      </CommandList>
      <CommandEmpty class="flex flex-col items-center gap-2 px-6 pt-10 pb-12 text-center empty:hidden">
        <span class="mb-1 flex size-10 items-center justify-center rounded-xl border border-line bg-canvas text-muted shadow-xs">
          <Icon name="search" class="size-[18px]" />
        </span>
        <p class="text-sm font-medium">{t("commandMenu.noResultsFor", { text: text().trim() })}</p>
        <p class="text-[0.8125rem] text-muted">{t("commandMenu.tryAnEntryTitleAModel")}</p>
      </CommandEmpty>
      <div class="flex h-10 shrink-0 items-center gap-4 border-t border-line bg-canvas/50 px-4 text-xs text-muted">
        <span class="flex items-center gap-1.5">
          <Trans
            message="commandMenu.toNavigate"
            tags={{
              kbd: (children) => <Kbd>{children}</Kbd>,
              kbd2: (children) => <Kbd>{children}</Kbd>,
            }}
          />
        </span>
        <span class="flex items-center gap-1.5">
          <Trans message="commandMenu.toOpen" tags={{ kbd: (children) => <Kbd>{children}</Kbd> }} />
        </span>
        <span class="ms-auto flex items-center gap-1.5">
          <Trans
            message="commandMenu.escToClose"
            tags={{ kbd: (children) => <Kbd>{children}</Kbd> }}
          />
        </span>
      </div>
    </Command>
  );
}

const GROUP_LABEL = "px-2.5 pt-3 pb-1.5 text-[11px] font-medium tracking-wide text-muted uppercase";
const ITEM =
  "group/item flex h-10 cursor-pointer items-center gap-3 rounded-lg px-2.5 text-sm text-ink data-[highlighted]:bg-zinc-100 dark:data-[highlighted]:bg-white/[0.07]";
const ITEM_ICON =
  "flex size-6 shrink-0 items-center justify-center rounded-md border border-line bg-surface text-muted shadow-xs group-data-[highlighted]/item:text-ink";
const ITEM_HINT =
  "size-3.5 shrink-0 text-muted opacity-0 transition-opacity group-data-[highlighted]/item:opacity-100";

type Remember = (value: string, target: Target) => string;

interface Summary {
  id: Id<"entries">;
  modelApiId: string;
  title: string | null;
}

function EntryItems(props: {
  label: string;
  icon: IconName;
  entries: Summary[];
  remember: Remember;
  prefix: string;
}) {
  const workspace = useWorkspace();
  const modelName = (apiId: string) =>
    workspace().snapshot.models.find((model) => model.apiId === apiId)?.displayName ?? apiId;
  return (
    <Show when={props.entries.length > 0}>
      <CommandGroup>
        <CommandGroupLabel class={GROUP_LABEL}>{props.label}</CommandGroupLabel>
        <For each={props.entries}>
          {(entry) => (
            <CommandItem
              value={props.remember(`${props.prefix}:${entry.id}`, {
                page: "entry",
                modelApiId: entry.modelApiId,
                entryId: entry.id,
              })}
              label={entry.title ?? t("common.untitled")}
              class={ITEM}
            >
              <CommandItemIcon class={ITEM_ICON}>
                <Icon name={props.icon} class="size-3.5" />
              </CommandItemIcon>
              <span class={`min-w-0 flex-1 truncate ${entry.title ? "" : "text-muted italic"}`}>
                {entry.title ?? t("common.untitled")}
              </span>
              <span class="shrink-0 rounded-md bg-zinc-100 px-1.5 text-[11px] leading-5 text-muted dark:bg-white/5">
                {modelName(entry.modelApiId)}
              </span>
              <Icon name="arrowRight" class={ITEM_HINT} />
            </CommandItem>
          )}
        </For>
      </CommandGroup>
    </Show>
  );
}

/** Starred entries, then recently opened ones, while the search is empty. */
function SavedEntries(props: { remember: Remember }) {
  const workspace = useWorkspace();
  const favorites = useQuery(() =>
    convexQuery(api.favorites.list, { environmentId: workspace().environment._id }),
  );
  // The summaries query needs the starred ids, so it's created once they've loaded.
  return (
    <Show when={favorites.data}>
      {(starred) => <SavedEntryList starred={starred()} remember={props.remember} />}
    </Show>
  );
}

function SavedEntryList(props: { starred: readonly Id<"entries">[]; remember: Remember }) {
  const workspace = useWorkspace();
  const recent = recentEntries(workspace().environment._id).filter(
    (id) => !props.starred.includes(id),
  );
  const summaries = useQuery(() =>
    convexQuery(api.entries.summaries, {
      environmentId: workspace().environment._id,
      entryIds: [...props.starred, ...recent],
      locale: workspace().environment.defaultLocale,
    }),
  );
  const pick = (ids: readonly Id<"entries">[]) => {
    const byId = new Map(
      summaries.data.filter((summary) => summary !== null).map((summary) => [summary.id, summary]),
    );
    return ids
      .map((id) => byId.get(id as Id<"entries">))
      .filter((summary) => summary !== undefined);
  };
  return (
    <>
      <EntryItems
        label={t("commandMenu.starred")}
        icon="star"
        prefix="starred"
        entries={pick(props.starred)}
        remember={props.remember}
      />
      <EntryItems
        label={t("commandMenu.recent")}
        icon="clock"
        prefix="recent"
        entries={pick(recent)}
        remember={props.remember}
      />
    </>
  );
}

/** Entries whose title or searchable text matches, across every model. */
function FoundEntries(props: {
  text: string;
  remember: Remember;
  /** Called with the best result's command value when results arrive. */
  onResults: (value: string) => void;
}) {
  const workspace = useWorkspace();
  const results = useQuery(() =>
    convexQuery(api.entries.pick, {
      environmentId: workspace().environment._id,
      modelIds: workspace()
        .snapshot.models.filter((model) => model.kind !== "component")
        .map((model) => model.id),
      locale: workspace().environment.defaultLocale,
      text: props.text,
    }),
  );
  createEffect(
    () => results.data[0]?.id,
    (first) => {
      if (first) props.onResults(`found:${first}`);
    },
  );
  return (
    <EntryItems
      label={t("common.entries")}
      icon="fileText"
      prefix="found"
      entries={results.data}
      remember={props.remember}
    />
  );
}

/**
 * Semantic mode (docs/SEMANTIC-SEARCH.md): drafts closest in meaning to the text, across every
 * indexed model. Runs as an action, so its results are cached per text rather than live.
 */
function SemanticEntries(props: {
  text: string;
  remember: Remember;
  onResults: (value: string) => void;
}) {
  const workspace = useWorkspace();
  const search = useConvexAction(api.semantic.search);
  const results = useQuery(() => ({
    queryKey: ["semanticSearch", workspace().environment._id, props.text],
    queryFn: () =>
      search({
        environmentId: workspace().environment._id,
        text: props.text,
        locale: workspace().environment.defaultLocale,
      }),
    staleTime: 60_000,
  }));
  createEffect(
    () => (results.isSuccess ? results.data[0]?.id : undefined),
    (first) => {
      if (first) props.onResults(`semantic:${first}`);
    },
  );
  return (
    <Show
      when={!results.isError}
      fallback={
        <p class="px-2.5 py-2 text-xs text-muted" role="status">
          {t("commandMenu.semanticSearchFailed", { message: toAppError(results.error).message })}
        </p>
      }
    >
      <EntryItems
        label={t("commandMenu.closestInMeaning")}
        icon="sparkles"
        prefix="semantic"
        entries={results.data ?? []}
        remember={props.remember}
      />
    </Show>
  );
}
