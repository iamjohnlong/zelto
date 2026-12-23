import {
  STEGA_ORIGIN,
  clean,
  decodeSources,
  encodeSource,
  hasStega,
  isStegaField,
  parseSourceHref,
  sourceHref,
  split
} from "./chunk-S7Q3TJUX.js";
import {
  PREVIEW_SOURCE,
  PROTOCOL_VERSION,
  STUDIO_SOURCE,
  isFieldPath,
  labelKey,
  parsePreviewMessage,
  parseStudioMessage,
  previewEnvelope,
  studioEnvelope
} from "./chunk-UQUXUTYD.js";

// src/studioOrigins.ts
var originOf = (studio) => new URL(studio).origin;
var studioOriginSet = (studioOrigins) => new Set(studioOrigins.map(originOf));
var sourceIn = (text, allowed) => decodeSources(text).find((ref) => allowed?.has(originOf(ref.studio)) ?? true) ?? null;

// src/overlay.ts
var BLOCK_PATTERN = /^([A-Za-z][A-Za-z0-9_]*)\[(\d{1,4})\]$/;
var HOST_TAG = "zelto-visual-editing";
var STYLES = `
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
var closestAttr = (el, name) => el.closest(`[${name}]`)?.getAttribute(name) ?? void 0;
function enableVisualEditing(options = {}) {
  const allowed = options.studioOrigins ? studioOriginSet(options.studioOrigins) : null;
  const editLinks = allowed !== null && (options.editLinks ?? true);
  const framed = window.parent !== window;
  const targets = /* @__PURE__ */ new WeakMap();
  const blocks = /* @__PURE__ */ new WeakMap();
  let blockList = [];
  let targetList = [];
  let pageRef = null;
  const trusted = new Set(allowed);
  const greeted = /* @__PURE__ */ new Set();
  let session = null;
  let studioOrigin = null;
  let context = null;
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
  const focusBoxes = /* @__PURE__ */ new Map();
  const clearHighlight = () => {
    for (const box of focusBoxes.keys()) box.remove();
    focusBoxes.clear();
  };
  const send = (message) => {
    if (studioOrigin) window.parent.postMessage(previewEnvelope(message), studioOrigin);
  };
  const attributeRef = (el) => {
    const path = el.getAttribute("data-zelto-field");
    const entry = closestAttr(el, "data-zelto-entry");
    const model = closestAttr(el, "data-zelto-model");
    if (!path || !entry || !model) return null;
    const locale = closestAttr(el, "data-zelto-locale") ?? pageRef?.locale ?? document.documentElement.lang;
    return { entry, model, path, locale };
  };
  const scan = () => {
    const nextTargets = [];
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
    const nextBlocks = [];
    for (const el of document.querySelectorAll("[data-zelto-block]")) {
      const match = BLOCK_PATTERN.exec(el.getAttribute("data-zelto-block") ?? "");
      if (!match || !(el instanceof HTMLElement)) continue;
      const [, field = "", index = "0"] = match;
      const entry = closestAttr(el, "data-zelto-entry") ?? nextTargets.find((target) => el.contains(target.el))?.ref.entry ?? null;
      const type = el.getAttribute("data-zelto-block-type");
      const block = { el, entry, field, index: Number(index), type };
      blocks.set(el, block);
      nextBlocks.push(block);
    }
    targetList = nextTargets;
    blockList = nextBlocks;
    if (pending && blockSignature(pending.entry, pending.field) !== pending.signature) {
      settle();
    } else if (hoveredBlock) {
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
  let hovered = null;
  let hoveredBlock = null;
  let menuOpen = false;
  let highlighted = null;
  const fieldName = (ref) => {
    if (context && ref.entry === context.entry) {
      const name = context.labels[labelKey(ref.path)];
      if (name) return name;
    }
    const last = labelKey(ref.path).split(".").pop() ?? ref.path;
    return last.charAt(0).toUpperCase() + last.slice(1).replace(/([a-z])([A-Z])/g, "$1 $2");
  };
  const fullRef = (ref) => {
    const studio = ref.studio ?? pageRef?.studio;
    const project = ref.project ?? pageRef?.project;
    const environment = ref.environment ?? pageRef?.environment;
    return studio && project && environment ? { ...ref, studio, project, environment } : null;
  };
  const placeBox = (box, el, pad = 3) => {
    const rect = el.getBoundingClientRect();
    box.style.left = `${rect.left - pad}px`;
    box.style.top = `${rect.top - pad}px`;
    box.style.width = `${rect.width + pad * 2}px`;
    box.style.height = `${rect.height + pad * 2}px`;
    return rect;
  };
  const renderLabel = (target) => {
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
      link.textContent = "Edit in Zelto \u2197";
      label.append(link);
    }
  };
  const editableBlock = (block) => block && context && block.entry === context.entry && context.blockFields[block.field] ? block : null;
  const button = (text, name, onClick2, disabled = false) => {
    const el = document.createElement("button");
    el.type = "button";
    el.textContent = text;
    el.title = name;
    el.setAttribute("aria-label", name);
    el.disabled = disabled;
    el.addEventListener("click", (event) => {
      event.stopPropagation();
      onClick2();
    });
    return el;
  };
  const blockSignature = (entry, field) => blockList.filter((block) => block.entry === entry && block.field === field).sort((a, b) => a.index - b.index).map((block) => `${block.type}:${clean(block.el.textContent ?? "").slice(0, 160)}`).join("\n");
  let pending = null;
  const settle = () => {
    if (pending) window.clearTimeout(pending.timer);
    pending = null;
    if (hoveredBlock) hoveredBlock = blocks.get(hoveredBlock.el) ?? null;
    if (hoveredBlock && editableBlock(hoveredBlock)) renderTools(hoveredBlock);
  };
  const sendBlock = (block, op) => {
    if (!session) return;
    send({ type: "block", session, op });
    closeMenu();
    pending = {
      entry: block.entry,
      field: block.field,
      signature: blockSignature(block.entry, block.field),
      // Saving takes a moment; if the page never changes (say the save failed), carry on.
      timer: window.setTimeout(settle, 1e4)
    };
    renderTools(block);
  };
  const closeMenu = () => {
    menuOpen = false;
    menu.hidden = true;
  };
  const openMenu = (block, anchor) => {
    const types = context?.blockFields[block.field] ?? [];
    menu.replaceChildren();
    for (const [where, index] of [
      ["Add before", block.index],
      ["Add after", block.index + 1]
    ]) {
      const group = document.createElement("div");
      group.className = "group";
      group.textContent = where;
      menu.append(group);
      for (const type of types) {
        const item = button(
          type.displayName,
          `${where}: ${type.displayName}`,
          () => sendBlock(block, {
            kind: "insert",
            entry: block.entry ?? "",
            field: block.field,
            index,
            component: type.apiId
          })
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
    menu.querySelector("button")?.focus();
  };
  const renderTools = (block) => {
    const count = blockList.filter(
      (other) => other.entry === block.entry && other.field === block.field
    ).length;
    const entry = block.entry ?? "";
    const busy = pending !== null && pending.entry === block.entry && pending.field === block.field;
    const typeName = context?.blockFields[block.field]?.find((type) => type.apiId === block.type)?.displayName ?? block.type ?? fieldName({ entry, model: context?.model ?? "", path: block.field, locale: "" });
    const position = `${typeName} block ${block.index + 1}`;
    const expected = block.type ? { type: block.type } : {};
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = `${typeName} \xB7 ${block.index + 1}/${count}${busy ? " \xB7 saving\u2026" : ""}`;
    tools.setAttribute("aria-label", `${position} of ${block.field}`);
    tools.setAttribute("aria-busy", busy ? "true" : "false");
    const add = button(
      "+",
      `Add a block near ${position}`,
      () => {
        if (menuOpen) closeMenu();
        else openMenu(block, add);
      },
      busy
    );
    add.setAttribute("aria-haspopup", "menu");
    tools.replaceChildren(
      name,
      button(
        "\u2191",
        `Move ${position} up`,
        () => sendBlock(block, {
          kind: "move",
          entry,
          field: block.field,
          from: block.index,
          to: block.index - 1,
          ...expected
        }),
        busy || block.index === 0
      ),
      button(
        "\u2193",
        `Move ${position} down`,
        () => sendBlock(block, {
          kind: "move",
          entry,
          field: block.field,
          from: block.index,
          to: block.index + 1,
          ...expected
        }),
        busy || block.index >= count - 1
      ),
      add,
      button(
        "\u2715",
        `Remove ${position}`,
        () => sendBlock(block, {
          kind: "remove",
          entry,
          field: block.field,
          index: block.index,
          ...expected
        }),
        busy
      )
    );
  };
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
  const onPointerOver = (event) => {
    if (event.composedPath().includes(host)) {
      window.clearTimeout(hideTimer);
      return;
    }
    let target = null;
    let block = null;
    for (let el = event.target instanceof Element ? event.target : null; el; el = el.parentElement) {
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
    if (!target && !block) hideTimer = window.setTimeout(apply, 250);
    else apply();
  };
  const onClick = (event) => {
    if (event.composedPath().includes(host)) return;
    if (menuOpen) closeMenu();
    if (!studioOrigin || !session || event.altKey) return;
    let target;
    for (let el = event.target instanceof Element ? event.target : null; el; el = el.parentElement) {
      target = targets.get(el);
      if (target) break;
    }
    if (!target) return;
    event.preventDefault();
    event.stopPropagation();
    const { entry, path, model, locale } = target.ref;
    send({ type: "focus", session, target: { entry, path, model, locale } });
  };
  const showHighlight = (target) => {
    clearHighlight();
    const matches = targetList.filter((candidate) => candidate.ref.entry === target.entry).filter(
      (candidate) => candidate.ref.path === target.path || candidate.ref.path.startsWith(`${target.path}.`)
    ).map((candidate) => candidate.el);
    const byId = target.path.endsWith("]") && target.path.includes("[id=");
    for (const block of blockList) {
      if (block.entry !== target.entry) continue;
      if (`${block.field}[${block.index}]` === target.path || byId && targetList.some(
        (candidate) => block.el.contains(candidate.el) && candidate.ref.path.startsWith(`${target.path}.`)
      )) {
        matches.push(block.el);
      }
    }
    const outer = matches.filter(
      (el) => !matches.some((other) => other !== el && other.contains(el))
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
  const onMessage = (event) => {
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
    const rect = first.getBoundingClientRect();
    if (rect.top >= 0 && rect.bottom <= window.innerHeight) return;
    window.scrollTo({
      top: window.scrollY + rect.top - Math.max(16, (window.innerHeight - rect.height) / 2),
      behavior: "smooth"
    });
  };
  const onCopy = (event) => {
    const text = document.getSelection()?.toString() ?? "";
    if (!event.clipboardData || !hasStega(text)) return;
    event.clipboardData.setData("text/plain", clean(text));
    event.preventDefault();
  };
  const onKeyDown = (event) => {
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
    attributeFilter: ["data-zelto-block", "data-zelto-block-type", "data-zelto-field"]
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
    }
  };
}
export {
  PREVIEW_SOURCE,
  PROTOCOL_VERSION,
  STEGA_ORIGIN,
  STUDIO_SOURCE,
  clean,
  decodeSources,
  enableVisualEditing,
  encodeSource,
  hasStega,
  isFieldPath,
  isStegaField,
  labelKey,
  parsePreviewMessage,
  parseSourceHref,
  parseStudioMessage,
  previewEnvelope,
  sourceHref,
  split,
  studioEnvelope
};
