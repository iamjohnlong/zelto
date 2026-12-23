import type { JSX } from "@solidjs/web";
import { useQuery } from "@tanstack/solid-query";
import { Link } from "@tanstack/solid-router";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@ui-sdk/solid/menu";
import { toast } from "@ui-sdk/solid/toast";
import { convexQuery, useConvexMutation } from "@zelto/convex-solid";
import type { ModelDef } from "@zelto/core";
import { EmptyState, Icon, RelativeTime, Skeleton } from "@zelto/ui";
import type { FunctionReturnType } from "convex/server";
import { createEffect, createSignal, For, Show } from "solid-js";
import { SummaryStatus } from "~/components/entries/EntryPicker";
import { createTreeDrag, type TreeDrag } from "~/components/schema/treeDrag";
import { t } from "~/i18n";
import { api, type Id } from "~/lib/convex";
import { toAppError } from "~/lib/errors";
import { useWorkspace } from "~/lib/workspace";
import { LAST } from "./HierarchyParts";

type TreeNode = FunctionReturnType<typeof api.hierarchy.children>[number];

/** The ids of a level's entries in order, by parent (`""` for the top level). */
type Levels = Map<string, Id<"entries">[]>;
/** What a drop needs to know about a shown entry. */
interface Placed {
  id: Id<"entries">;
  parentId: Id<"entries"> | null;
  /** Root first. */
  ancestorIds: Id<"entries">[];
}

const GRID = "grid grid-cols-[minmax(0,1fr)_minmax(0,14rem)_7.5rem_7rem_2rem] items-center gap-3";

/**
 * A hierarchical model's entries as a tree (MOD-16): levels load as they're opened, each entry
 * shows how many children it has, and dragging an entry onto another moves it under it (or
 * above or below it, among that entry's siblings). The structure isn't staged: moves show in
 * every stage at once.
 */
export function EntryTree(props: { model: ModelDef; locale: string; canEdit: boolean }) {
  const move = useConvexMutation(api.hierarchy.move);
  const [expanded, setExpanded] = createSignal<Record<string, boolean>>({});
  // Read when a drag ends, never rendered: plain maps the levels keep current.
  const levels: Levels = new Map();
  const placed = new Map<string, Placed>();

  const moveTo = (entryId: Id<"entries">, parentId: Id<"entries"> | null, index: number) => {
    if (parentId) setExpanded({ ...expanded(), [parentId]: true });
    void move({ entryId, parentId, index }).catch((error: unknown) =>
      toast(t("entryTree.couldntMoveTheEntry"), { description: toAppError(error).message }),
    );
  };

  const drag = createTreeDrag({
    canDrop: (source, target) =>
      source !== target && !(placed.get(target)?.ancestorIds.some((id) => id === source) ?? true),
    onDrop: (source, targetId, side) => {
      const target = placed.get(targetId);
      const sourceId = placed.get(source)?.id;
      if (!target || !sourceId) return;
      if (side === "inside") {
        moveTo(sourceId, target.id, LAST);
        return;
      }
      const siblings = (levels.get(target.parentId ?? "") ?? []).filter((id) => id !== sourceId);
      moveTo(sourceId, target.parentId, siblings.indexOf(target.id) + (side === "after" ? 1 : 0));
    },
  });

  return (
    <div class="overflow-x-auto">
      <div class="min-w-[44rem]">
        <div
          class={`${GRID} border-b border-line bg-canvas/50 px-4 py-2 text-xs font-medium text-muted`}
          aria-hidden="true"
        >
          <span class="ps-7">{t("common.title")}</span>
          <span>{t("common.path")}</span>
          <span>{t("common.status")}</span>
          <span>{t("common.updated")}</span>
          <span />
        </div>
        <TreeLevel
          model={props.model}
          locale={props.locale}
          canEdit={props.canEdit}
          parentId={null}
          ancestorIds={[]}
          expanded={expanded()}
          onToggle={(id) => setExpanded({ ...expanded(), [id]: !expanded()[id] })}
          drag={drag}
          levels={levels}
          placed={placed}
          moveTo={moveTo}
        />
      </div>
    </div>
  );
}

function TreeLevel(props: {
  model: ModelDef;
  locale: string;
  canEdit: boolean;
  parentId: Id<"entries"> | null;
  ancestorIds: Id<"entries">[];
  expanded: Record<string, boolean>;
  onToggle: (id: Id<"entries">) => void;
  drag: TreeDrag;
  levels: Levels;
  placed: Map<string, Placed>;
  moveTo: (entryId: Id<"entries">, parentId: Id<"entries"> | null, index: number) => void;
}) {
  const workspace = useWorkspace();
  const nodes = useQuery(() =>
    convexQuery(api.hierarchy.children, {
      environmentId: workspace().environment._id,
      modelApiId: props.model.apiId,
      parentId: props.parentId,
      locale: props.locale,
    }),
  );
  const loaded = () => (nodes.isSuccess ? nodes.data : undefined);
  createEffect(loaded, (current) => {
    if (!current) return;
    props.levels.set(
      props.parentId ?? "",
      current.map((node) => node.id),
    );
    for (const node of current) {
      props.placed.set(node.id, {
        id: node.id,
        parentId: props.parentId,
        ancestorIds: props.ancestorIds,
      });
    }
  });
  const depth = () => props.ancestorIds.length;

  const row = (node: () => TreeNode, index: () => number): JSX.Element => {
    let element: HTMLDivElement | undefined;
    const open = () => props.expanded[node().id] === true;
    const siblings = () => loaded() ?? [];
    return (
      <li class="m-0 p-0">
        <div
          ref={(el) => {
            element = el;
          }}
          class={`group/row relative ${GRID} border-b border-line px-4 py-1.5 text-sm transition-colors hover:bg-canvas/60 ${props.drag.rowClass(node().id)}`}
          {...(props.canEdit ? props.drag.row(node().id) : {})}
        >
          <span
            class="flex min-w-0 items-center gap-1"
            style={{ "padding-left": `${depth() * 1.5}rem` }}
          >
            <Show when={props.canEdit}>
              <span
                aria-hidden="true"
                title={t("entryTree.dragOntoAnEntryToMove")}
                class="flex h-7 w-4 shrink-0 cursor-grab items-center justify-center text-zinc-300 opacity-0 transition-opacity group-hover/row:opacity-100 active:cursor-grabbing dark:text-zinc-600"
                {...props.drag.handle(node().id, () => element)}
              >
                <Icon name="gripVertical" class="size-3.5" />
              </span>
            </Show>
            <Show
              when={node().hasChildren}
              fallback={<span class="size-6 shrink-0" aria-hidden="true" />}
            >
              <button
                type="button"
                class="flex size-6 shrink-0 items-center justify-center rounded text-muted hover:bg-zinc-200/60 hover:text-ink dark:hover:bg-white/10"
                aria-label={`${open() ? t("entryTree.collapse") : t("common.expand")} ${node().title ?? t("common.untitled")}`}
                aria-expanded={open() ? "true" : "false"}
                onClick={() => props.onToggle(node().id)}
              >
                <Icon
                  name="chevronRight"
                  class={`size-3.5 transition-transform ${open() ? "rotate-90" : ""}`}
                />
              </button>
            </Show>
            <Icon
              name={node().hasChildren ? "layers" : "fileText"}
              class="size-3.5 shrink-0 text-muted"
            />
            <Link
              to="/projects/$slug/content/$modelApiId/$entryId"
              params={{
                slug: workspace().project.slug,
                modelApiId: props.model.apiId,
                entryId: node().id,
              }}
              search={{ env: workspace().environment.apiId, locale: props.locale }}
              class="min-w-0 truncate font-medium hover:underline"
            >
              {node().title ?? t("common.untitled")}
            </Link>
            <Show when={node().childCount}>
              <span
                class="ms-1 shrink-0 rounded-full bg-zinc-100 px-1.5 text-[11px] font-medium text-muted tabular-nums dark:bg-white/8"
                title={t("entryTree.children", { childCount: node().childCount })}
              >
                {node().childCount}
              </span>
            </Show>
          </span>
          <span class="min-w-0 truncate font-mono text-xs text-muted" title={node().path ?? ""}>
            {node().path ?? "—"}
          </span>
          <span>
            <SummaryStatus entry={node()} />
          </span>
          <RelativeTime
            time={node().updatedAt}
            class="text-[0.8125rem] whitespace-nowrap text-muted"
          />
          <Show when={props.canEdit} fallback={<span />}>
            <Menu>
              <MenuTrigger
                data-variant="ghost"
                data-size="sm"
                data-icon-only=""
                class="opacity-0 transition-opacity group-focus-within/row:opacity-100 group-hover/row:opacity-100 data-[open]:opacity-100"
                aria-label={t("entryTree.move", { title: node().title ?? t("common.untitled") })}
                title={t("entryTree.move2")}
              >
                <Icon name="ellipsis" class="size-3.5" />
              </MenuTrigger>
              <MenuContent align="end" class="min-w-52">
                <MenuItem
                  disabled={index() === 0}
                  onSelect={() => props.moveTo(node().id, props.parentId, index() - 1)}
                >
                  <Icon name="arrowUp" />
                  {t("common.moveUp")}
                </MenuItem>
                <MenuItem
                  disabled={index() >= siblings().length - 1}
                  onSelect={() => props.moveTo(node().id, props.parentId, index() + 1)}
                >
                  <Icon name="arrowDown" />
                  {t("common.moveDown")}
                </MenuItem>
                <MenuItem
                  disabled={index() === 0}
                  onSelect={() => {
                    const previous = siblings()[index() - 1];
                    if (previous) props.moveTo(node().id, previous.id, LAST);
                  }}
                >
                  <Icon name="arrowRight" />
                  {t("entryTree.moveUnderTheEntryAbove")}
                </MenuItem>
                <MenuItem
                  disabled={props.parentId === null}
                  onSelect={() => props.moveTo(node().id, null, LAST)}
                >
                  <Icon name="arrowLeft" />
                  {t("entryTree.moveToTheTopLevel")}
                </MenuItem>
              </MenuContent>
            </Menu>
          </Show>
        </div>
        <Show when={open() && node().hasChildren}>
          <TreeLevel
            {...props}
            parentId={node().id}
            ancestorIds={[...props.ancestorIds, node().id]}
          />
        </Show>
      </li>
    );
  };

  return (
    <Show
      when={loaded()}
      fallback={
        <div
          class="flex flex-col gap-2 px-4 py-3"
          style={{ "padding-left": `${1 + depth() * 1.5}rem` }}
        >
          <Skeleton class="h-6 w-1/2" />
          <Show when={props.parentId === null}>
            <Skeleton class="h-6 w-2/3" />
            <Skeleton class="h-6 w-1/3" />
          </Show>
        </div>
      }
    >
      {(current) => (
        <Show
          when={current().length > 0 || props.parentId !== null}
          fallback={
            <EmptyState
              icon="layers"
              title={t("entryTree.noEntriesYet", { displayName: props.model.displayName })}
              description={t("entryTree.entriesYouCreateShowUpHere")}
            />
          }
        >
          <ul
            class="m-0 list-none p-0"
            aria-label={
              props.parentId === null
                ? t("entryTree.tree", { displayName: props.model.displayName })
                : t("entryTree.children2")
            }
          >
            <For each={current()} keyed={(node) => node.id}>
              {(node, index) => row(node, index)}
            </For>
          </ul>
        </Show>
      )}
    </Show>
  );
}
