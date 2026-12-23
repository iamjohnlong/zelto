import {
  type BlockOp,
  type EditingContext,
  type FieldTarget,
  labelKey,
  type PreviewMessage,
  parseStudioMessage,
  previewEnvelope,
} from "./protocol";
import { clean, hasStega, type SourceRef, sourceHref } from "./stega";
import { originOf, sourceIn, studioOriginSet } from "./studioOrigins";

export interface VisualEditingOptions {
  /**
   * Your Studio's address, or several: `["https://studio.example.com"]`. Only they may drive the
   * overlay from the parent window, content naming any other Studio is ignored, and edit links
   * open nowhere else. Without it the overlay works in the Studio's preview frame only, with the
   * parent window when its origin is one the page's stega names, and shows no edit links: a page
   * can't tell on its own which Studio is yours.
   */
  studioOrigins?: string[];
  /**
   * Outside the Studio, the hover label links to the field in the Studio. Default true; needs
   * `studioOrigins`.
   */
  editLinks?: boolean;
  /** Strip stega from copied text. Default true. */
  cleanCopy?: boolean;
}

export interface VisualEditing {
  /** Scans the page again now (it also rescans by itself as the page changes). */
  refresh(): void;
  /** Removes the overlay and every listener. */
  disable(): void;
  /** Whether a Studio is driving the overlay (the page is in its preview frame). */
  connected(): boolean;
}

/** An element showing one field. */
interface Target {
  el: HTMLElement;
  ref: SourceRef | AttributeRef;
}

/** A field marked with `data-zelto-*` attributes; the Studio and project come from the page. */
type AttributeRef = Omit<SourceRef, "studio" | "project" | "environment"> &
  Partial<Pick<SourceRef, "studio" | "project" | "environment">>;

/** A block of a list, marked `data-zelto-block="<field>[<index>]"`. */
interface Block {
  el: HTMLElement;
  entry: string | null;
  field: string;
  index: number;
  /** The block's component apiId, from `data-zelto-block-type`. */
  type: string | null;
}

const BLOCK_PATTERN = /^([A-Za-z][A-Za-z0-9_]*)\[(\d{1,4})\]$/;
const HOST_TAG = "zelto-visual-editing";

const STYLES = `
:host { all: initial; }
.layer { position: fixed; inset: 0; pointer-events: none; z-index: 2147483646; font: 500 12px/1.4 ui-sans-serif, system-ui, sans-serif; }
.box { position: fixed; border: 2px solid #6366f1; border-radius: 4px; box-sizing: border-box; transition: opacity .12s; }
.box.hover { background: rgb(99 102 241 / .06); }
.box.focus { border-color: #4f46e5; box-shadow: 0 0 0 4px rgb(99 102 241 / .28); background: rgb(99 102 241 / .08); }
.block { border-style: dashed; border-color: rgb(99 102 241 / .7); }
.label { position: fixed; display: flex; align-items: center; gap: 6px; padding: 3px 8px; border-radius: 6px; background: #4f46e5; color: #fff; white-space: nowrap; pointer-events: auto; box-shadow: 0 2px 8px rgb(0 0 0 / .18); }
.label a { color: #fff; text-decoration: underline; text-underline-offset: 2px; }
.label .hint { opacity: .8; font-weight: 400; }
.tools { position: fixed; display: flex; gap: 2px; padding: 3px; border-radius: 8px; background: #18181b; box-shadow: 0 4px 16px rgb(0 0 0 / .25); pointer-events: auto; }
.tools button, .menu button { all: unset; box-sizing: border-box; cursor: pointer; color: #fafafa; border-radius: 5px; font: 500 12px/1 ui-sans-serif, system-ui, sans-serif; }
.tools button { display: inline-flex; align-items: center; justify-content: center; min-width: 26px; height: 26px; padding: 0 6px; }
.tools button:hover, .tools button:focus-visible, .menu button:hover, .menu button:focus-visible { background: #3f3f46; }
.tools button:disabled { opacity: .35; cursor: default; background: none; }
.tools .name { color: #a1a1aa; padding: 0 6px 0 4px; display: inline-flex; align-items: center; white-space: nowrap; }
.menu { position: fixed; min-width: 180px; padding: 4px; border-radius: 8px; background: #18181b; box-shadow: 0 8px 24px rgb(0 0 0 / .3); pointer-events: auto; display: flex; flex-direction: column; gap: 1px; }
.menu .group { color: #a1a1aa; padding: 6px 8px 2px; font: 600 11px/1.2 ui-sans-serif, system-ui, sans-serif; }
.menu button { padding: 7px 8px; }
[hidden] { display: none !important; }
`;

const closestAttr = (el: Element, name: string) =>
  el.closest(`[${name}]`)?.getAttribute(name) ?? undefined;

/**
 * Turns on click-to-edit for a preview page: it finds the fields the page shows (stega in text,
 * `data-zelto-*` attributes on anything else) and outlines them on hover with their name.
 * - In the Studio's preview frame, a click focuses the field in the editor (hold Alt/Option to
 *   click through to the page), the editor's focused field is highlighted here, and blocks get
 *   controls to add, move and remove them.
 * - Anywhere else, the label links to the field in the Studio ("Edit in Zelto"), when
 *   `studioOrigins` says where that is.
 * Copied text loses its stega. Call it in the browser only, in preview mode only.
 */
export function enableVisualEditing(options: VisualEditingOptions = {}): VisualEditing {
  /** The only Studios this page works with, when it says which. */
  const allowed = options.studioOrigins ? studioOriginSet(options.studioOrigins) : null;
  const editLinks = allowed !== null && (options.editLinks ?? true);
  const framed = window.parent !== window;
  const targets = new WeakMap<Element, Target>();
  const blocks = new WeakMap<Element, Block>();
  let blockList: Block[] = [];
  let targetList: Target[] = [];
  /** A source found on the page, for attribute targets' Studio, project and environment. */
  let pageRef: SourceRef | null = null;
  /** Origins the parent window may have to drive the overlay. */
  const trusted = new Set(allowed);
  const greeted = new Set<string>();
  let session: string | null = null;
  let studioOrigin: string | null = null;
  let context: EditingContext | null = null;

  const host = document.createElement(HOST_TAG);
  const shadow = host.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = STYLES;
  const layer = document.createElement("div");
  layer.className = "layer";
  const hoverBox = document.createElement("div");
  hoverBox.className = "box hover";
  const label = document.createElement("div");
  label.className = "label";
  const blockBox = document.createElement("div");
  blockBox.className = "box block";
  const tools = document.createElement("div");
  tools.className = "tools";
  tools.setAttribute("role", "toolbar");
  const menu = document.createElement("div");
  menu.className = "menu";
  menu.setAttribute("role", "menu");
  for (const el of [hoverBox, label, blockBox, tools, menu]) el.hidden = true;
  layer.append(hoverBox, blockBox, label, tools, menu);
  shadow.append(style, layer);
  document.documentElement.append(host);
  /** The highlight boxes, each with the element it outlines. */
  const focusBoxes = new Map<HTMLElement, Element>();
  const clearHighlight = () => {
    for (const box of focusBoxes.keys()) box.remove();
    focusBoxes.clear();
  };

  const send = (message: PreviewMessage) => {
    if (studioOrigin) window.parent.postMessage(previewEnvelope(message), studioOrigin);
  };

  // --- Scanning ------------------------------------------------------------------------------

  const attributeRef = (el: Element): AttributeRef | null => {
    const path = el.getAttribute("data-zelto-field");
    const entry = closestAttr(el, "data-zelto-entry");
    const model = closestAttr(el, "data-zelto-model");
    if (!path || !entry || !model) return null;
    const locale =
      closestAttr(el, "data-zelto-locale") ?? pageRef?.locale ?? document.documentElement.lang;
    return { entry, model, path, locale };
  };

  const scan = () => {
    const nextTargets: Target[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.nodeValue ?? "";
      const el = node.parentElement;
      if (!el || !hasStega(text)) continue;
      const ref = sourceIn(text, allowed);
      if (!ref) continue;
      pageRef ??= ref;
      trusted.add(originOf(ref.studio));
      const target = { el, ref };
      targets.set(el, target);
      nextTargets.push(target);
    }
    for (const el of document.querySelectorAll("[data-zelto-field]")) {
      const ref = attributeRef(el);
      if (!ref || !(el instanceof HTMLElement)) continue;
      const target = { el, ref };
      targets.set(el, target);
      nextTargets.push(target);
    }
    const nextBlocks: Block[] = [];
    for (const el of document.querySelectorAll("[data-zelto-block]")) {
      const match = BLOCK_PATTERN.exec(el.getAttribute("data-zelto-block") ?? "");
      if (!match || !(el instanceof HTMLElement)) continue;
      const [, field = "", index = "0"] = match;
      // The entry: named on the block or an ancestor, or read from a field inside the block.
      const entry =
        closestAttr(el, "data-zelto-entry") ??
        nextTargets.find((target) => el.contains(target.el))?.ref.entry ??
        null;
      const type = el.getAttribute("data-zelto-block-type");
      const block = { el, entry, field, index: Number(index), type };
      blocks.set(el, block);
      nextBlocks.push(block);
    }
    targetList = nextTargets;
    blockList = nextBlocks;
    // A block operation waits until the list shows its result: a new order, or a timeout.
    if (pending && blockSignature(pending.entry, pending.field) !== pending.signature) {
      settle();
    } else if (hoveredBlock) {
      // The hovered block's element may now stand for another position.
      hoveredBlock = blocks.get(hoveredBlock.el) ?? null;
      if (hoveredBlock && editableBlock(hoveredBlock)) renderTools(hoveredBlock);
    }
    if (framed && !studioOrigin) {
      for (const origin of trusted) {
        if (greeted.has(origin)) continue;
        greeted.add(origin);
        window.parent.postMessage(previewEnvelope({ type: "ready", url: location.href }), origin);
      }
    }
    if (highlighted) showHighlight(highlighted);
  };

  let scanQueued = false;
  const queueScan = () => {
    if (scanQueued) return;
    scanQueued = true;
    requestAnimationFrame(() => {
      scanQueued = false;
      scan();
      place();
    });
  };
  const observer = new MutationObserver((records) => {
    if (records.every((record) => host.contains(record.target))) return;
    queueScan();
  });

  // --- Hover, labels and block controls ------------------------------------------------------

  let hovered: Target | null = null;
  let hoveredBlock: Block | null = null;
  let menuOpen = false;
  let highlighted: FieldTarget | null = null;

  const fieldName = (ref: AttributeRef) => {
    if (context && ref.entry === context.entry) {
      const name = context.labels[labelKey(ref.path)];
      if (name) return name;
    }
    const last = labelKey(ref.path).split(".").pop() ?? ref.path;
    return last.charAt(0).toUpperCase() + last.slice(1).replace(/([a-z])([A-Z])/g, "$1 $2");
  };

  const fullRef = (ref: AttributeRef): SourceRef | null => {
    const studio = ref.studio ?? pageRef?.studio;
    const project = ref.project ?? pageRef?.project;
    const environment = ref.environment ?? pageRef?.environment;
    return studio && project && environment ? { ...ref, studio, project, environment } : null;
  };

  const placeBox = (box: HTMLElement, el: Element, pad = 3) => {
    const rect = el.getBoundingClientRect();
    box.style.left = `${rect.left - pad}px`;
    box.style.top = `${rect.top - pad}px`;
    box.style.width = `${rect.width + pad * 2}px`;
    box.style.height = `${rect.height + pad * 2}px`;
    return rect;
  };

  const renderLabel = (target: Target) => {
    label.replaceChildren();
    const name = document.createElement("span");
    name.textContent = fieldName(target.ref);
    label.append(name);
    const ref = fullRef(target.ref);
    if (studioOrigin) {
      const hint = document.createElement("span");
      hint.className = "hint";
      hint.textContent = "Click to edit";
      label.append(hint);
    } else if (editLinks && ref) {
      const link = document.createElement("a");
      link.href = sourceHref(ref);
      link.target = "_blank";
      link.rel = "noopener";
      link.textContent = "Edit in Zelto ↗";
      label.append(link);
    }
  };

  /** Block controls, for the blocks of the entry the Studio is editing. */
  const editableBlock = (block: Block | null) =>
    block && context && block.entry === context.entry && context.blockFields[block.field]
      ? block
      : null;

  const button = (text: string, name: string, onClick: () => void, disabled = false) => {
    const el = document.createElement("button");
    el.type = "button";
    el.textContent = text;
    el.title = name;
    el.setAttribute("aria-label", name);
    el.disabled = disabled;
    el.addEventListener("click", (event) => {
      event.stopPropagation();
      onClick();
    });
    return el;
  };

  /** The list as rendered: each block's type and text, in order. */
  const blockSignature = (entry: string | null, field: string) =>
    blockList
      .filter((block) => block.entry === entry && block.field === field)
      .sort((a, b) => a.index - b.index)
      .map((block) => `${block.type}:${clean(block.el.textContent ?? "").slice(0, 160)}`)
      .join("\n");

  /** The block operation sent last, until the page shows it; the list's controls wait. */
  let pending: { entry: string | null; field: string; signature: string; timer: number } | null =
    null;
  const settle = () => {
    if (pending) window.clearTimeout(pending.timer);
    pending = null;
    if (hoveredBlock) hoveredBlock = blocks.get(hoveredBlock.el) ?? null;
    if (hoveredBlock && editableBlock(hoveredBlock)) renderTools(hoveredBlock);
  };

  const sendBlock = (block: Block, op: BlockOp) => {
    if (!session) return;
    send({ type: "block", session, op });
    closeMenu();
    pending = {
      entry: block.entry,
      field: block.field,
      signature: blockSignature(block.entry, block.field),
      // Saving takes a moment; if the page never changes (say the save failed), carry on.
      timer: window.setTimeout(settle, 10_000),
    };
    renderTools(block);
  };

  const closeMenu = () => {
    menuOpen = false;
    menu.hidden = true;
  };

  const openMenu = (block: Block, anchor: HTMLElement) => {
    const types = context?.blockFields[block.field] ?? [];
    menu.replaceChildren();
    for (const [where, index] of [
      ["Add before", block.index],
      ["Add after", block.index + 1],
    ] as const) {
      const group = document.createElement("div");
      group.className = "group";
      group.textContent = where;
      menu.append(group);
      for (const type of types) {
        const item = button(type.displayName, `${where}: ${type.displayName}`, () =>
          sendBlock(block, {
            kind: "insert",
            entry: block.entry ?? "",
            field: block.field,
            index,
            component: type.apiId,
          }),
        );
        item.setAttribute("role", "menuitem");
        menu.append(item);
      }
    }
    const rect = anchor.getBoundingClientRect();
    menu.hidden = false;
    menuOpen = true;
    menu.style.top = `${rect.bottom + 6}px`;
    menu.style.left = `${Math.max(8, rect.right - menu.offsetWidth)}px`;
    (menu.querySelector("button") as HTMLButtonElement | null)?.focus();
  };

  const renderTools = (block: Block) => {
    const count = blockList.filter(
      (other) => other.entry === block.entry && other.field === block.field,
    ).length;
    const entry = block.entry ?? "";
    const busy = pending !== null && pending.entry === block.entry && pending.field === block.field;
    const typeName =
      context?.blockFields[block.field]?.find((type) => type.apiId === block.type)?.displayName ??
      block.type ??
      fieldName({ entry, model: context?.model ?? "", path: block.field, locale: "" });
    const position = `${typeName} block ${block.index + 1}`;
    // Move and remove name the block's type, so the Studio can refuse a stale position.
    const expected = block.type ? { type: block.type } : {};
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = `${typeName} · ${block.index + 1}/${count}${busy ? " · saving…" : ""}`;
    tools.setAttribute("aria-label", `${position} of ${block.field}`);
    tools.setAttribute("aria-busy", busy ? "true" : "false");
    const add = button(
      "+",
      `Add a block near ${position}`,
      () => {
        if (menuOpen) closeMenu();
        else openMenu(block, add);
      },
      busy,
    );
    add.setAttribute("aria-haspopup", "menu");
    tools.replaceChildren(
      name,
      button(
        "↑",
        `Move ${position} up`,
        () =>
          sendBlock(block, {
            kind: "move",
            entry,
            field: block.field,
            from: block.index,
            to: block.index - 1,
            ...expected,
          }),
        busy || block.index === 0,
      ),
      button(
        "↓",
        `Move ${position} down`,
        () =>
          sendBlock(block, {
            kind: "move",
            entry,
            field: block.field,
            from: block.index,
            to: block.index + 1,
            ...expected,
          }),
        busy || block.index >= count - 1,
      ),
      add,
      button(
        "✕",
        `Remove ${position}`,
        () =>
          sendBlock(block, {
            kind: "remove",
            entry,
            field: block.field,
            index: block.index,
            ...expected,
          }),
        busy,
      ),
    );
  };

  /** Puts the hover box, label and block controls where their elements are now. */
  const place = () => {
    if (hovered?.el.isConnected) {
      const rect = placeBox(hoverBox, hovered.el);
      hoverBox.hidden = false;
      label.hidden = false;
      const top = rect.top - label.offsetHeight - 6;
      label.style.top = `${top < 4 ? rect.bottom + 6 : top}px`;
      label.style.left = `${Math.max(4, rect.left - 3)}px`;
    } else {
      hoverBox.hidden = true;
      label.hidden = true;
    }
    const block = editableBlock(hoveredBlock);
    if (block?.el.isConnected) {
      const rect = placeBox(blockBox, block.el, 0);
      blockBox.hidden = false;
      tools.hidden = false;
      tools.style.top = `${Math.max(4, rect.top + 8)}px`;
      tools.style.left = `${Math.max(4, rect.right - tools.offsetWidth - 8)}px`;
    } else {
      blockBox.hidden = true;
      tools.hidden = true;
      if (menuOpen) closeMenu();
    }
    for (const [box, el] of focusBoxes) {
      if (el.isConnected) placeBox(box, el, 4);
    }
  };

  let hideTimer = 0;
  const onPointerOver = (event: PointerEvent) => {
    if (event.composedPath().includes(host)) {
      window.clearTimeout(hideTimer);
      return;
    }
    let target: Target | null = null;
    let block: Block | null = null;
    for (
      let el = event.target instanceof Element ? event.target : null;
      el;
      el = el.parentElement
    ) {
      target ??= targets.get(el) ?? null;
      block ??= blocks.get(el) ?? null;
      if (target && block) break;
    }
    window.clearTimeout(hideTimer);
    const apply = () => {
      if (target !== hovered && target) renderLabel(target);
      if (block !== hoveredBlock && editableBlock(block) && block) renderTools(block);
      hovered = target;
      if (!menuOpen) hoveredBlock = block;
      place();
    };
    // Leaving everything waits a moment, so the pointer can reach the label or the controls.
    if (!target && !block) hideTimer = window.setTimeout(apply, 250);
    else apply();
  };

  // --- Clicks, highlights, copy ----------------------------------------------------------------

  const onClick = (event: MouseEvent) => {
    if (event.composedPath().includes(host)) return;
    if (menuOpen) closeMenu();
    if (!studioOrigin || !session || event.altKey) return;
    let target: Target | undefined;
    for (
      let el = event.target instanceof Element ? event.target : null;
      el;
      el = el.parentElement
    ) {
      target = targets.get(el);
      if (target) break;
    }
    if (!target) return;
    event.preventDefault();
    event.stopPropagation();
    const { entry, path, model, locale } = target.ref;
    send({ type: "focus", session, target: { entry, path, model, locale } });
  };

  const showHighlight = (target: FieldTarget) => {
    clearHighlight();
    const matches: Element[] = targetList
      .filter((candidate) => candidate.ref.entry === target.entry)
      .filter(
        (candidate) =>
          candidate.ref.path === target.path || candidate.ref.path.startsWith(`${target.path}.`),
      )
      .map((candidate) => candidate.el);
    // A block named by position, or by item id: the marked block holding fields under it.
    const byId = target.path.endsWith("]") && target.path.includes("[id=");
    for (const block of blockList) {
      if (block.entry !== target.entry) continue;
      if (
        `${block.field}[${block.index}]` === target.path ||
        (byId &&
          targetList.some(
            (candidate) =>
              block.el.contains(candidate.el) && candidate.ref.path.startsWith(`${target.path}.`),
          ))
      ) {
        matches.push(block.el);
      }
    }
    // An element inside another match is covered by it.
    const outer = matches.filter(
      (el) => !matches.some((other) => other !== el && other.contains(el)),
    );
    for (const el of outer) {
      const box = document.createElement("div");
      box.className = "box focus";
      placeBox(box, el, 4);
      layer.prepend(box);
      focusBoxes.set(box, el);
    }
    return outer[0];
  };

  const onMessage = (event: MessageEvent) => {
    if (event.source !== window.parent || !trusted.has(event.origin)) return;
    const message = parseStudioMessage(event.data);
    if (!message) return;
    if (message.type === "hello") {
      session = message.session;
      studioOrigin = event.origin;
      context = message.context;
      if (hovered) renderLabel(hovered);
      return;
    }
    if (message.session !== session || event.origin !== studioOrigin) return;
    highlighted = message.target;
    if (!message.target) {
      clearHighlight();
      return;
    }
    const first = showHighlight(message.target);
    if (!first) return;
    // Scrolls this window only: scrollIntoView would scroll the Studio around the frame too.
    const rect = first.getBoundingClientRect();
    if (rect.top >= 0 && rect.bottom <= window.innerHeight) return;
    window.scrollTo({
      top: window.scrollY + rect.top - Math.max(16, (window.innerHeight - rect.height) / 2),
      behavior: "smooth",
    });
  };

  const onCopy = (event: ClipboardEvent) => {
    const text = document.getSelection()?.toString() ?? "";
    if (!event.clipboardData || !hasStega(text)) return;
    event.clipboardData.setData("text/plain", clean(text));
    event.preventDefault();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape" && menuOpen) closeMenu();
  };

  let placeQueued = false;
  const queuePlace = () => {
    if (placeQueued) return;
    placeQueued = true;
    requestAnimationFrame(() => {
      placeQueued = false;
      place();
    });
  };

  document.addEventListener("pointerover", onPointerOver, true);
  document.addEventListener("click", onClick, true);
  document.addEventListener("keydown", onKeyDown, true);
  if (options.cleanCopy ?? true) document.addEventListener("copy", onCopy);
  window.addEventListener("message", onMessage);
  window.addEventListener("scroll", queuePlace, { capture: true, passive: true });
  window.addEventListener("resize", queuePlace, { passive: true });
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["data-zelto-block", "data-zelto-block-type", "data-zelto-field"],
  });
  scan();

  return {
    refresh: () => {
      scan();
      place();
    },
    connected: () => studioOrigin !== null,
    disable: () => {
      observer.disconnect();
      window.clearTimeout(hideTimer);
      document.removeEventListener("pointerover", onPointerOver, true);
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("copy", onCopy);
      window.removeEventListener("message", onMessage);
      window.removeEventListener("scroll", queuePlace, { capture: true });
      window.removeEventListener("resize", queuePlace);
      host.remove();
    },
  };
}
