import { useQuery } from "@tanstack/solid-query";
import { Link, useNavigate } from "@tanstack/solid-router";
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
  createDialogController,
  Dialog,
  DialogBackdrop,
  DialogClose,
  DialogContent,
  type DialogController,
  DialogDescription,
  DialogTitle,
} from "@ui-sdk/solid/dialog";
import { Input } from "@ui-sdk/solid/input";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@ui-sdk/solid/menu";
import { toast } from "@ui-sdk/solid/toast";
import { convexQuery, useConvexMutation } from "@zelto/convex-solid";
import { newId, type TaxonomyDef, toFieldApiId, toModelApiId } from "@zelto/core";
import { Badge, Button, Card, EmptyState, Icon, IconButton, Skeleton, TextField } from "@zelto/ui";
import { createSignal, For, Show } from "solid-js";
import { KIND_META } from "~/components/schema/labels";
import { IssueList, useSchemaEdit } from "~/components/schema/schemaEdit";
import { CopyValue, FormSection, SchemaDrawer } from "~/components/schema/schemaUi";
import { createTreeDrag } from "~/components/schema/treeDrag";
import { t } from "~/i18n";
import { Trans } from "~/i18n/Trans";
import { api } from "~/lib/convex";
import { toAppError } from "~/lib/errors";
import { createForm } from "~/lib/form";
import { useWorkspace } from "~/lib/workspace";
import { type Term, type TermNode, type TermTree, useTermTree } from "./terms";

/**
 * Taxonomies in the schema screen (MOD-07, docs/TAXONOMIES.md): the definition changes through
 * changesets like enumerations; its terms are data, edited live in the tree below.
 */
export function TaxonomyDetail(props: { taxonomy: TaxonomyDef }) {
  const workspace = useWorkspace();
  const edit = useSchemaEdit();
  const canEdit = () => workspace().permissions.includes("schema:write");
  const tree = useTermTree(() => props.taxonomy.id);
  const termCount = () => Object.keys(tree()?.byId ?? {}).length;
  const usedBy = () =>
    workspace().snapshot.models.flatMap((model) =>
      model.fields
        .filter(
          (field) => field.type === "taxonomy" && field.config?.taxonomyId === props.taxonomy.id,
        )
        .map((field) => ({ model, field })),
    );

  const remove = () => {
    const snapshot = workspace().snapshot;
    const taxonomies = (snapshot.taxonomies ?? []).filter((t) => t.id !== props.taxonomy.id);
    const { taxonomies: _, ...rest } = snapshot;
    void edit(
      t("taxonomyPanel.deleteTaxonomy", { apiId: props.taxonomy.apiId }),
      taxonomies.length > 0 ? { ...rest, taxonomies } : rest,
      t("taxonomyPanel.deleted", { displayName: props.taxonomy.displayName }),
    );
  };

  return (
    <div class="flex flex-col gap-6">
      <header class="flex flex-wrap items-start justify-between gap-x-6 gap-y-4">
        <div class="flex min-w-0 items-start gap-3.5">
          <span class="mt-0.5 flex size-10 shrink-0 items-center justify-center rounded-xl border border-line bg-canvas text-muted shadow-xs">
            <Icon name="tag" class="size-5" />
          </span>
          <div class="flex min-w-0 flex-col gap-1.5">
            <div class="flex flex-wrap items-center gap-2">
              <h1 class="truncate text-[1.375rem] leading-8 font-semibold tracking-tight">
                {props.taxonomy.displayName}
              </h1>
              <Badge tone="warning">{t("common.taxonomy")}</Badge>
            </div>
            <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
              <span class="flex items-center gap-1.5">
                <Trans
                  message="taxonomyPanel.apiId"
                  values={{
                    copyValue: <CopyValue value={props.taxonomy.apiId} label={t("common.apiId")} />,
                  }}
                />
              </span>
              <Show when={tree()}>
                <span>{t("taxonomyPanel.terms", { termCount: termCount() })}</span>
              </Show>
            </div>
            <Show when={props.taxonomy.description}>
              <p class="max-w-2xl text-sm text-muted">{props.taxonomy.description}</p>
            </Show>
          </div>
        </div>
        <Show when={canEdit()}>
          <div class="flex shrink-0 items-center gap-2">
            <Menu>
              <MenuTrigger
                aria-label={t("taxonomyPanel.taxonomyActions")}
                title={t("taxonomyPanel.taxonomyActions")}
              >
                <Icon name="ellipsis" />
              </MenuTrigger>
              <MenuContent align="end" class="min-w-56">
                <MenuItem
                  destructive
                  disabled={usedBy().length > 0}
                  data-agent-confirm={t("taxonomyPanel.deletesThisTaxonomyAndAllOf")}
                  onSelect={remove}
                >
                  <Icon name="trash" />
                  <span class="flex flex-col">
                    {t("taxonomyPanel.deleteTaxonomy2")}
                    <Show when={usedBy().length > 0}>
                      <span class="text-xs text-muted">
                        {t("taxonomyPanel.removeTheFieldsThatUseIt")}
                      </span>
                    </Show>
                  </span>
                </MenuItem>
              </MenuContent>
            </Menu>
            <TaxonomyDrawer taxonomy={props.taxonomy} />
          </div>
        </Show>
      </header>
      <TermEditor taxonomy={props.taxonomy} tree={tree()} canEdit={canEdit()} />
      <Card title={t("common.usedBy")} flush>
        <Show
          when={usedBy().length > 0}
          fallback={
            <p class="px-5 py-4 text-[0.8125rem] text-muted">
              {t("taxonomyPanel.noFieldsUseThisTaxonomyYet")}
            </p>
          }
        >
          <ul aria-label={t("taxonomyPanel.fieldsUsingThisTaxonomy")} class="divide-y divide-line">
            <For each={usedBy()}>
              {(use) => (
                <li>
                  <Link
                    to="/projects/$slug/schema"
                    params={{ slug: workspace().project.slug }}
                    search={(prev) => ({
                      ...prev,
                      model: use.model.id,
                      enum: undefined,
                      taxonomy: undefined,
                      view: undefined,
                    })}
                    class="flex items-center gap-3 px-5 py-2.5 text-sm transition-colors hover:bg-canvas/70"
                  >
                    <Icon name={KIND_META[use.model.kind].icon} class="size-4 text-muted" />
                    <span class="font-medium">{use.model.displayName}</span>
                    <span class="text-muted">›</span>
                    <span>{use.field.displayName}</span>
                    <Show when={use.field.list}>
                      <Badge>{t("common.list")}</Badge>
                    </Show>
                    <span class="ms-auto font-mono text-xs text-muted">
                      {use.model.apiId}.{use.field.apiId}
                    </span>
                  </Link>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </Card>
    </div>
  );
}

/** A taxonomy's number of terms, muted, for the schema list. */
export function TermCount(props: { taxonomyId: string }) {
  const tree = useTermTree(() => props.taxonomyId);
  return (
    <span class="text-xs text-muted tabular-nums">
      {tree() ? Object.keys(tree()?.byId ?? {}).length : ""}
    </span>
  );
}

/** A row of the term editor: a term (`node`), or the input that adds one under `parentId`. */
interface EditorRow {
  key: string;
  node?: TermNode;
  parentId: string | null;
  depth: number;
}

const INLINE_INPUT_CLASS =
  "h-7 min-w-0 flex-1 rounded-md border border-brand bg-surface px-2 text-[0.8125rem] shadow-xs outline-none ring-3 ring-brand/20";

/** Focuses (and selects) an input once it's in the page. */
const focusOnMount = (element: HTMLInputElement) =>
  requestAnimationFrame(() => {
    element.focus();
    element.select();
  });

/**
 * The term tree: add terms at the top or under a term, rename them in place (the API ID
 * follows the name until it's set by hand), drag them to reorder or move under another term
 * (or use the menu's moves), edit translations, and delete them when nothing uses them.
 */
function TermEditor(props: {
  taxonomy: TaxonomyDef;
  tree: TermTree | undefined;
  canEdit: boolean;
}) {
  const workspace = useWorkspace();
  const createTerm = useConvexMutation(api.taxonomies.createTerm);
  const updateTerm = useConvexMutation(api.taxonomies.updateTerm);
  const moveTerm = useConvexMutation(api.taxonomies.moveTerm);
  const deleteTerm = useConvexMutation(api.taxonomies.deleteTerm);
  const [query, setQuery] = createSignal("");
  const [collapsed, setCollapsed] = createSignal<Record<string, boolean>>({});
  const [renaming, setRenaming] = createSignal<string | null>(null);
  /** The term a new term is being added under (null: the top level); undefined when not adding. */
  const [adding, setAdding] = createSignal<string | null | undefined>(undefined);
  const termDialog = createDialogController<Term>();
  const confirmDelete = createConfirm<Term>();
  const environmentId = () => workspace().environment._id;

  const run = async (failure: string, call: () => Promise<unknown>) => {
    try {
      await call();
    } catch (error) {
      toast(failure, { description: toAppError(error).message });
    }
  };

  const needle = () => query().trim().toLowerCase();
  const rows = (): EditorRow[] => {
    const tree = props.tree;
    if (!tree) return [];
    const search = needle();
    const matches = (node: TermNode) =>
      node.term.name.toLowerCase().includes(search) ||
      node.term.apiId.toLowerCase().includes(search) ||
      Object.values(node.term.names ?? {}).some((name) => name.toLowerCase().includes(search));
    const shows = (node: TermNode): boolean =>
      !search || matches(node) || node.children.some((child) => shows(child));
    const out: EditorRow[] = [];
    const walk = (nodes: TermNode[]) => {
      for (const node of nodes) {
        if (!shows(node)) continue;
        out.push({ key: node.term.id, node, parentId: node.term.parentId, depth: node.depth });
        if (search || !collapsed()[node.term.id]) walk(node.children);
        if (adding() === node.term.id) {
          out.push({ key: `add:${node.term.id}`, parentId: node.term.id, depth: node.depth + 1 });
        }
      }
    };
    walk(tree.roots);
    if (adding() === null) out.push({ key: "add:", parentId: null, depth: 0 });
    return out;
  };

  const siblingsOf = (tree: TermTree, parentId: string | null) =>
    parentId === null ? tree.roots : (tree.byId[parentId]?.children ?? []);
  const place = (termId: string, parentId: string | null, index: number) => {
    if (parentId !== null) setCollapsed({ ...collapsed(), [parentId]: false });
    void run(t("taxonomyPanel.couldntMoveTheTerm"), () =>
      moveTerm({ environmentId: environmentId(), termId, parentId, index }),
    );
  };

  const drag = createTreeDrag({
    canDrop: (source, target) =>
      source !== target && !(props.tree?.byId[target]?.ancestorIds.includes(source) ?? true),
    onDrop: (source, targetId, side) => {
      const tree = props.tree;
      const target = tree?.byId[targetId];
      if (!tree || !target) return;
      if (side === "inside") {
        place(source, targetId, target.children.filter((c) => c.term.id !== source).length);
        return;
      }
      const siblings = siblingsOf(tree, target.term.parentId).filter((n) => n.term.id !== source);
      place(source, target.term.parentId, siblings.indexOf(target) + (side === "after" ? 1 : 0));
    },
  });

  const startAdding = (parentId: string | null) => {
    if (parentId !== null) setCollapsed({ ...collapsed(), [parentId]: false });
    setQuery("");
    setAdding(parentId);
  };

  /** Adds a term named `name`; its API ID comes from the name, numbered when taken. */
  const add = async (parentId: string | null, name: string) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const taken = Object.values(props.tree?.byId ?? {}).map((node) => node.term.apiId);
    const base = toFieldApiId(trimmed) || "term";
    let apiId = base;
    for (let n = 2; taken.includes(apiId); n++) apiId = `${base}${n}`;
    await run(t("taxonomyPanel.couldntAddTheTerm"), () =>
      createTerm({
        environmentId: environmentId(),
        taxonomyId: props.taxonomy.id,
        parentId,
        name: trimmed,
        apiId,
      }),
    );
  };

  const rename = (term: Term, name: string) => {
    setRenaming(null);
    const trimmed = name.trim();
    if (!trimmed || trimmed === term.name) return;
    // The API ID follows the name while it still matches it.
    const follows = term.apiId === toFieldApiId(term.name);
    void run(t("taxonomyPanel.couldntRenameTheTerm"), () =>
      updateTerm({
        environmentId: environmentId(),
        termId: term.id,
        name: trimmed,
        ...(follows && toFieldApiId(trimmed) ? { apiId: toFieldApiId(trimmed) } : {}),
      }),
    );
  };

  const remove = async (term: Term) => {
    if (!(await confirmDelete(term))) return;
    await run(t("taxonomyPanel.couldntDeleteTheTerm"), () =>
      deleteTerm({ environmentId: environmentId(), termId: term.id }),
    );
  };

  const termRow = (node: () => TermNode, depth: () => number) => {
    let row: HTMLLIElement | undefined;
    const tree = () => props.tree;
    const siblings = () => {
      const current = tree();
      return current ? siblingsOf(current, node().term.parentId) : [];
    };
    const index = () => siblings().findIndex((n) => n.term.id === node().term.id);
    const isCollapsed = () => !needle() && collapsed()[node().term.id] === true;
    const translations = () => Object.keys(node().term.names ?? {}).length;
    return (
      <li
        ref={(element) => {
          row = element;
        }}
        class={`group/row relative flex h-9 items-center gap-1.5 pe-3 transition-colors hover:bg-canvas/70 ${drag.rowClass(node().term.id)}`}
        style={{ "padding-left": `${0.75 + depth() * 1.375}rem` }}
        {...(props.canEdit ? drag.row(node().term.id) : {})}
      >
        <Show when={props.canEdit}>
          <span
            aria-hidden="true"
            title={t("taxonomyPanel.dragToReorderOrOntoA")}
            class="flex h-7 w-4 shrink-0 cursor-grab items-center justify-center text-zinc-300 opacity-0 transition-opacity group-hover/row:opacity-100 active:cursor-grabbing dark:text-zinc-600"
            {...drag.handle(node().term.id, () => row)}
          >
            <Icon name="gripVertical" class="size-3.5" />
          </span>
        </Show>
        <Show
          when={node().children.length > 0}
          fallback={
            <span class="flex size-6 shrink-0 items-center justify-center">
              <span class="size-1 rounded-full bg-zinc-300 dark:bg-zinc-600" />
            </span>
          }
        >
          <button
            type="button"
            class="flex size-6 shrink-0 items-center justify-center rounded text-muted hover:bg-zinc-200/60 hover:text-ink dark:hover:bg-white/10"
            aria-label={`${isCollapsed() ? t("common.expand") : t("taxonomyPanel.collapse")} ${node().term.name}`}
            aria-expanded={isCollapsed() ? "false" : "true"}
            onClick={() => setCollapsed({ ...collapsed(), [node().term.id]: !isCollapsed() })}
          >
            <Icon
              name="chevronRight"
              class={`size-3.5 transition-transform ${isCollapsed() ? "" : "rotate-90"}`}
            />
          </button>
        </Show>
        <Show
          when={renaming() === node().term.id}
          fallback={
            <>
              <Show
                when={props.canEdit}
                fallback={
                  <span class="min-w-0 truncate text-sm font-medium">{node().term.name}</span>
                }
              >
                <button
                  type="button"
                  class="min-w-0 truncate rounded px-1 text-start text-sm font-medium hover:bg-zinc-200/60 dark:hover:bg-white/10"
                  title={t("taxonomyPanel.rename")}
                  aria-label={t("taxonomyPanel.rename2", { name: node().term.name })}
                  onClick={() => setRenaming(node().term.id)}
                >
                  {node().term.name}
                </button>
              </Show>
              <span class="truncate font-mono text-xs text-muted">{node().term.apiId}</span>
              <Show when={translations() > 0}>
                <span
                  class="inline-flex shrink-0 items-center gap-1 text-xs text-muted"
                  title={Object.entries(node().term.names ?? {})
                    .map(([code, name]) => `${code}: ${name}`)
                    .join("\n")}
                >
                  <Icon name="globe" class="size-3" />
                  {translations()}
                </span>
              </Show>
            </>
          }
        >
          {(() => {
            let cancelled = false;
            return (
              <input
                ref={focusOnMount}
                aria-label={t("taxonomyPanel.nameOf", { name: node().term.name })}
                class={INLINE_INPUT_CLASS}
                value={node().term.name}
                onKeyDown={(event) => {
                  if (event.key === "Enter") event.currentTarget.blur();
                  if (event.key === "Escape") {
                    cancelled = true;
                    setRenaming(null);
                  }
                }}
                onBlur={(event) => {
                  if (!cancelled) rename(node().term, event.currentTarget.value);
                }}
              />
            );
          })()}
        </Show>
        <span class="ms-auto flex shrink-0 items-center gap-1">
          <Show when={node().children.length > 0}>
            <span
              class="me-1 text-xs text-muted tabular-nums"
              title={t("taxonomyPanel.termsDirectlyBelow")}
            >
              {node().children.length}
            </span>
          </Show>
          <Show when={props.canEdit}>
            <span class="flex items-center gap-0.5 opacity-0 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100">
              <IconButton
                icon="plus"
                variant="ghost"
                size="sm"
                label={t("taxonomyPanel.addATermUnder", { name: node().term.name })}
                onClick={() => startAdding(node().term.id)}
              />
              <Menu>
                <MenuTrigger
                  data-variant="ghost"
                  data-size="sm"
                  data-icon-only=""
                  aria-label={t("taxonomyPanel.actionsFor", { name: node().term.name })}
                  title={t("taxonomyPanel.termActions")}
                >
                  <Icon name="ellipsis" class="size-3.5" />
                </MenuTrigger>
                <MenuContent align="end" class="min-w-52">
                  <MenuItem onSelect={() => setRenaming(node().term.id)}>
                    <Icon name="pencil" />
                    {t("taxonomyPanel.rename")}
                  </MenuItem>
                  <MenuItem onSelect={() => void termDialog.open({ payload: node().term })}>
                    <Icon name="globe" />
                    {t("taxonomyPanel.apiIdAndTranslations")}
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem
                    disabled={index() <= 0}
                    onSelect={() => place(node().term.id, node().term.parentId, index() - 1)}
                  >
                    <Icon name="arrowUp" />
                    {t("common.moveUp")}
                  </MenuItem>
                  <MenuItem
                    disabled={index() >= siblings().length - 1}
                    onSelect={() => place(node().term.id, node().term.parentId, index() + 1)}
                  >
                    <Icon name="arrowDown" />
                    {t("common.moveDown")}
                  </MenuItem>
                  <MenuItem
                    disabled={index() <= 0}
                    onSelect={() => {
                      const previous = siblings()[index() - 1];
                      if (previous)
                        place(node().term.id, previous.term.id, previous.children.length);
                    }}
                  >
                    <Icon name="arrowRight" />
                    {t("taxonomyPanel.moveUnderTheTermAbove")}
                  </MenuItem>
                  <MenuItem
                    disabled={node().term.parentId === null}
                    onSelect={() => {
                      const current = tree();
                      const parentId = node().term.parentId;
                      const parent = parentId ? current?.byId[parentId] : undefined;
                      if (!current || !parent) return;
                      const outer = siblingsOf(current, parent.term.parentId);
                      place(node().term.id, parent.term.parentId, outer.indexOf(parent) + 1);
                    }}
                  >
                    <Icon name="arrowLeft" />
                    {t("taxonomyPanel.moveOutALevel")}
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem
                    destructive
                    data-agent-confirm={t("taxonomyPanel.deletesThisTermAndEveryTerm")}
                    onSelect={() => void remove(node().term)}
                  >
                    <Icon name="trash" />
                    {t("taxonomyPanel.deleteTerm")}
                  </MenuItem>
                </MenuContent>
              </Menu>
            </span>
          </Show>
        </span>
      </li>
    );
  };

  const addRow = (parentId: string | null, depth: number) => {
    let cancelled = false;
    const parentName = () => (parentId ? props.tree?.byId[parentId]?.term.name : undefined);
    return (
      <li
        class="flex h-9 items-center gap-1.5 pe-3"
        style={{ "padding-left": `${0.75 + depth * 1.375}rem` }}
      >
        <span class="flex size-6 shrink-0 items-center justify-center text-brand">
          <Icon name="plus" class="size-3.5" />
        </span>
        <input
          ref={focusOnMount}
          aria-label={
            parentName()
              ? t("taxonomyPanel.newTermUnder", { parentName: parentName() })
              : t("taxonomyPanel.newTerm")
          }
          placeholder={
            parentName()
              ? t("taxonomyPanel.newTermUnder2", { parentName: parentName() })
              : t("taxonomyPanel.newTerm2")
          }
          class={INLINE_INPUT_CLASS}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              const input = event.currentTarget;
              void add(parentId, input.value);
              input.value = "";
            }
            if (event.key === "Escape") {
              cancelled = true;
              setAdding(undefined);
            }
          }}
          onBlur={(event) => {
            if (cancelled) return;
            const value = event.currentTarget.value;
            if (value.trim()) void add(parentId, value);
            setAdding(undefined);
          }}
        />
        <span class="hidden shrink-0 text-xs text-muted sm:inline">
          {t("taxonomyPanel.enterAddsEscCloses")}
        </span>
      </li>
    );
  };

  return (
    <Card
      title={t("common.terms")}
      description={
        props.canEdit
          ? t("taxonomyPanel.dragATermToReorderIt")
          : t("taxonomyPanel.theTreeEditorsTagEntriesWith")
      }
      actions={
        <>
          <div class="relative">
            <Icon
              name="search"
              class="pointer-events-none absolute top-1/2 start-2.5 size-3.5 -translate-y-1/2 text-muted"
            />
            <Input
              type="search"
              aria-label={t("taxonomyPanel.searchTerms")}
              placeholder={t("taxonomyPanel.searchTerms")}
              class="h-8 w-44 ps-8 text-[0.8125rem]"
              value={query()}
              onValueChange={setQuery}
            />
          </div>
          <Show when={props.canEdit}>
            <Button size="sm" onClick={() => startAdding(null)}>
              <Icon name="plus" class="size-3.5" />
              {t("taxonomyPanel.addTerm")}
            </Button>
          </Show>
        </>
      }
      flush
    >
      <Show
        when={props.tree}
        fallback={
          <div class="flex flex-col gap-2 p-4">
            <Skeleton class="h-7" />
            <Skeleton class="h-7 w-3/4" />
            <Skeleton class="h-7 w-1/2" />
          </div>
        }
      >
        <Show
          when={rows().length > 0}
          fallback={
            <Show
              when={needle()}
              fallback={
                <EmptyState
                  icon="gitBranch"
                  title={t("taxonomyPanel.noTermsYet")}
                  description={t("taxonomyPanel.termsAreWhatEditorsTagEntries")}
                  action={
                    props.canEdit ? (
                      <Button size="sm" onClick={() => startAdding(null)}>
                        <Icon name="plus" class="size-3.5" />
                        {t("taxonomyPanel.addTheFirstTerm")}
                      </Button>
                    ) : undefined
                  }
                />
              }
            >
              <p class="px-5 py-6 text-center text-[0.8125rem] text-muted">
                {t("taxonomyPanel.noTermsMatch", { query: query().trim() })}
              </p>
            </Show>
          }
        >
          <ul
            aria-label={t("taxonomyPanel.terms2", { displayName: props.taxonomy.displayName })}
            class="m-0 list-none py-1.5 ps-0"
          >
            <For each={rows()} keyed={(row) => row.key}>
              {(row) => (
                <Show when={row().node} fallback={addRow(row().parentId, row().depth)}>
                  {(node) => termRow(node, () => row().depth)}
                </Show>
              )}
            </For>
          </ul>
        </Show>
      </Show>
      <TermDialog controller={termDialog} tree={props.tree} />
      <AlertDialog controller={confirmDelete.controller}>
        <AlertDialogBackdrop />
        <AlertDialogContent<Term>>
          {(state) => (
            <Show when={state.payload} keyed>
              {(term) => <DeleteTermBody term={term} />}
            </Show>
          )}
        </AlertDialogContent>
      </AlertDialog>
    </Card>
  );
}

/** The delete confirmation: what the term (and the terms below it) is used by. */
function DeleteTermBody(props: { term: Term }) {
  const workspace = useWorkspace();
  const usage = useQuery(() =>
    convexQuery(api.taxonomies.usage, {
      environmentId: workspace().environment._id,
      termId: props.term.id,
    }),
  );
  const loaded = () => (usage.isSuccess ? usage.data : undefined);
  const tagged = () => loaded()?.entries ?? 0;
  const blocked = () => {
    const current = loaded();
    return !current || tagged() > 0 || current.fields.length > 0;
  };
  return (
    <div class="flex flex-col gap-4">
      <AlertDialogTitle class="text-lg font-semibold">
        {t("taxonomyPanel.delete", { name: props.term.name })}
      </AlertDialogTitle>
      <AlertDialogDescription class="flex flex-col gap-2 text-sm text-muted">
        <Show when={loaded()} fallback={<span>{t("taxonomyPanel.checkingWhatUsesIt")}</span>}>
          {(current) => (
            <>
              <span>
                {t("taxonomyPanel.thisDeletesItAndTheBelow", {
                  count: current().terms,
                  value: current().terms - 1,
                  value2: current().terms === 2 ? "term" : "terms",
                })}
              </span>
              <Show when={current().entries === null}>
                <span>{t("taxonomyPanel.itCantBeDeletedWhileTagged")}</span>
              </Show>
              <Show when={tagged() > 0}>
                <span class="text-red-600 dark:text-red-400">
                  {t("taxonomyPanel.taggedWithItOrATerm", {
                    value: tagged() >= 100 ? t("taxonomyPanel.text100OrMore") : tagged(),
                    count: tagged(),
                  })}
                </span>
              </Show>
              <Show when={current().fields.length > 0}>
                <span class="text-red-600 dark:text-red-400">
                  {t("taxonomyPanel.onlyTakeTermsBelowItChange", {
                    fields: current().fields.join(", "),
                  })}
                </span>
              </Show>
            </>
          )}
        </Show>
      </AlertDialogDescription>
      <div class="flex justify-end gap-2">
        <AlertDialogClose>{t("common.cancel")}</AlertDialogClose>
        <AlertDialogClose data-variant="destructive" value="confirm" disabled={blocked()}>
          {t("taxonomyPanel.deleteTerm")}
        </AlertDialogClose>
      </div>
    </div>
  );
}

/** Edits a term's name, API ID and its name in each of the environment's other locales. */
function TermDialog(props: { controller: DialogController<Term>; tree: TermTree | undefined }) {
  return (
    <Dialog controller={props.controller}>
      <DialogBackdrop />
      <DialogContent<Term> class="w-full max-w-md">
        {(state) => (
          <Show when={state.payload} keyed>
            {(term) => <TermForm term={term} onClose={() => props.controller.close()} />}
          </Show>
        )}
      </DialogContent>
    </Dialog>
  );
}

function TermForm(props: { term: Term; onClose: () => void }) {
  const workspace = useWorkspace();
  const updateTerm = useConvexMutation(api.taxonomies.updateTerm);
  const others = () =>
    workspace().environment.locales.filter(
      (locale) => locale.code !== workspace().environment.defaultLocale,
    );
  const [name, setName] = createSignal(props.term.name);
  const [apiId, setApiId] = createSignal(props.term.apiId);
  const [names, setNames] = createSignal<Record<string, string>>({ ...(props.term.names ?? {}) });
  const [error, setError] = createSignal<string | undefined>();
  const [saving, setSaving] = createSignal(false);
  const defaultLanguage = () =>
    workspace().environment.locales.find(
      (locale) => locale.code === workspace().environment.defaultLocale,
    )?.displayName ?? workspace().environment.defaultLocale;

  const save = async () => {
    setSaving(true);
    try {
      await updateTerm({
        environmentId: workspace().environment._id,
        termId: props.term.id,
        name: name(),
        ...(apiId() !== props.term.apiId ? { apiId: apiId() } : {}),
        // Every other locale, so a cleared name removes its translation.
        names: Object.fromEntries(
          others().map((locale) => [locale.code, names()[locale.code] ?? ""]),
        ),
      });
      toast(t("taxonomyPanel.termSaved"), { description: name() });
      props.onClose();
    } catch (cause) {
      setError(toAppError(cause).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div class="flex flex-col gap-4">
      <div class="flex flex-col gap-1">
        <DialogTitle class="text-lg font-semibold">
          {t("taxonomyPanel.edit", { name: props.term.name })}
        </DialogTitle>
        <DialogDescription class="text-sm text-muted">
          {t("taxonomyPanel.tagsPointAtTheTermItself")}
        </DialogDescription>
      </div>
      <div class="grid grid-cols-2 gap-3">
        <TextField
          label={t("taxonomyPanel.name", { defaultLanguage: defaultLanguage() })}
          value={name()}
          onValueChange={setName}
        />
        <TextField label={t("common.apiId")} value={apiId()} onValueChange={setApiId} />
      </div>
      <Show when={others().length > 0}>
        <fieldset class="m-0 flex flex-col gap-3 border-0 border-t border-line p-0 pt-4">
          <legend class="sr-only">{t("common.translations")}</legend>
          <p class="m-0 text-xs text-muted">{t("taxonomyPanel.translatedNamesShowInTheEditor")}</p>
          <For each={others()}>
            {(locale) => (
              <TextField
                label={locale.displayName}
                placeholder={name()}
                value={names()[locale.code] ?? ""}
                onValueChange={(value) => setNames({ ...names(), [locale.code]: value })}
              />
            )}
          </For>
        </fieldset>
      </Show>
      <Show when={error()}>
        <IssueList issues={[error() ?? ""]} />
      </Show>
      <div class="flex justify-end gap-2">
        <DialogClose>{t("common.cancel")}</DialogClose>
        <Button variant="solid" disabled={saving()} onClick={() => void save()}>
          {t("taxonomyPanel.saveTerm")}
        </Button>
      </div>
    </div>
  );
}

interface TaxonomyFormValues extends Record<string, unknown> {
  displayName: string;
  apiId: string;
  description: string;
}

/**
 * Creates a taxonomy, or edits `taxonomy` when given; the definition is schema, so this goes
 * through a changeset. `compact` makes the trigger the "+" of the Taxonomies group.
 */
export function TaxonomyDrawer(props: { taxonomy?: TaxonomyDef; compact?: boolean }) {
  const workspace = useWorkspace();
  const edit = useSchemaEdit();
  const navigate = useNavigate({ from: "/projects/$slug/schema" });
  const [open, setOpen] = createSignal(false);
  const [issues, setIssues] = createSignal<string[]>([]);
  const [apiIdEdited, setApiIdEdited] = createSignal(false);

  const initialValues = (): TaxonomyFormValues => ({
    displayName: props.taxonomy?.displayName ?? "",
    apiId: props.taxonomy?.apiId ?? "",
    description: props.taxonomy?.description ?? "",
  });

  const form = createForm<TaxonomyFormValues>({
    defaultValues: initialValues(),
    onSubmit: async (values) => {
      const description = values.description.trim();
      const taxonomy: TaxonomyDef = {
        id: props.taxonomy?.id ?? newId("tax"),
        apiId: values.apiId,
        displayName: values.displayName.trim(),
        ...(description ? { description } : {}),
      };
      const snapshot = workspace().snapshot;
      const current = snapshot.taxonomies ?? [];
      const taxonomies = props.taxonomy
        ? current.map((t) => (t.id === taxonomy.id ? taxonomy : t))
        : [...current, taxonomy];
      const result = await edit(
        t("taxonomyPanel.taxonomy", {
          value: props.taxonomy ? t("common.update") : t("common.create"),
          apiId: taxonomy.apiId,
        }),
        { ...snapshot, taxonomies },
        `${props.taxonomy ? t("common.updated") : t("common.created")} ${taxonomy.displayName}`,
      );
      if (result === null) return;
      setIssues(result);
      if (result.length > 0) return;
      setOpen(false);
      if (!props.taxonomy) {
        await navigate({
          search: (prev) => ({ ...prev, taxonomy: taxonomy.id, model: undefined, enum: undefined }),
        });
      }
    },
  });

  const onOpenChange = (next: boolean) => {
    if (next) {
      form.reset(initialValues());
      setIssues([]);
      setApiIdEdited(props.taxonomy !== undefined);
    }
    setOpen(next);
  };

  return (
    <SchemaDrawer
      trigger={
        props.compact ? (
          <Icon name="plus" />
        ) : props.taxonomy ? (
          t("taxonomyPanel.editTaxonomy")
        ) : (
          t("taxonomyPanel.addTaxonomy")
        )
      }
      triggerLabel={props.compact ? t("taxonomyPanel.addTaxonomy") : undefined}
      triggerVariant={props.compact ? "ghost" : "outline"}
      triggerSize={props.compact ? "sm" : undefined}
      triggerIconOnly={props.compact}
      title={
        props.taxonomy
          ? t("taxonomyPanel.edit2", { displayName: props.taxonomy.displayName })
          : t("taxonomyPanel.addTaxonomy")
      }
      description={t("taxonomyPanel.aTreeOfTermsEditorsTag")}
      icon={
        <span class="flex size-9 shrink-0 items-center justify-center rounded-lg border border-line bg-canvas text-muted">
          <Icon name="tag" class="size-[18px]" />
        </span>
      }
      open={open()}
      onOpenChange={onOpenChange}
      onSubmit={() => void form.submit()}
      submitLabel={
        props.taxonomy ? t("taxonomyPanel.saveTaxonomy") : t("taxonomyPanel.createTaxonomy")
      }
      submitting={form.isSubmitting()}
    >
      <FormSection
        title={t("common.basics")}
        description={t("taxonomyPanel.theApiIdNamesTheTaxonomy")}
      >
        <div class="grid grid-cols-2 gap-3">
          <TextField
            label={t("common.displayName")}
            value={form.values().displayName}
            onValueChange={(value) => {
              form.setValue("displayName", value);
              if (!apiIdEdited()) form.setValue("apiId", toModelApiId(value));
            }}
          />
          <TextField
            label={t("common.apiId")}
            value={form.values().apiId}
            onValueChange={(value) => {
              setApiIdEdited(true);
              form.setValue("apiId", value);
            }}
          />
        </div>
        <TextField
          label={t("common.description")}
          value={form.values().description}
          onValueChange={(value) => form.setValue("description", value)}
        />
      </FormSection>
      <Show when={!props.taxonomy}>
        <p class="m-0 text-xs text-muted">{t("taxonomyPanel.youAddItsTermsAfterCreating")}</p>
      </Show>
      <IssueList issues={issues()} />
    </SchemaDrawer>
  );
}
