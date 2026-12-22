/**
 * What the rendered articles do in the browser (their HTML comes from render.ts at build time):
 * copy buttons, a diagram's source view, focusing a diagram's shape and its connections, the
 * entrance as a diagram scrolls into view, and the full-screen view with zoom and pan.
 */

const COPIED_FOR = 1600;

function flashCopied(button: HTMLElement) {
  const label = button.querySelector("span");
  const before = label?.textContent;
  button.classList.add("is-copied");
  if (label) label.textContent = "Copied";
  window.setTimeout(() => {
    button.classList.remove("is-copied");
    if (label && before) label.textContent = before;
  }, COPIED_FOR);
}

async function copy(button: HTMLElement, text: string) {
  try {
    await navigator.clipboard.writeText(text);
    flashCopied(button);
  } catch {
    // Clipboard access refused (an insecure origin, or a denied permission): nothing to show.
  }
}

/** `e:A>B` (an edge), `m:A>B#2` (a message) → its two ends. */
function ends(ast: string): [string, string] | undefined {
  const body = ast.slice(2).replace(/#\d+$/, "");
  const at = body.indexOf(">");
  return at < 0 ? undefined : [body.slice(0, at), body.slice(at + 1)];
}

/** Highlights a shape, the edges or messages touching it and the shapes at their other ends. */
function focusShape(svg: SVGSVGElement, shape: Element) {
  const name = shape.getAttribute("data-ast")?.slice(2);
  if (!name) return;
  const names = new Set([name]);
  const edgeIds = new Set<string>();
  for (const link of svg.querySelectorAll('[data-ast^="e:"], [data-ast^="m:"]')) {
    const pair = ends(link.getAttribute("data-ast") ?? "");
    if (!pair?.includes(name)) continue;
    link.classList.add("is-related");
    names.add(pair[0]).add(pair[1]);
    const id = link.getAttribute("data-id");
    if (id) edgeIds.add(id);
  }
  for (const other of svg.querySelectorAll('[data-ast^="n:"], [data-ast^="p:"]')) {
    if (names.has(other.getAttribute("data-ast")?.slice(2) ?? ""))
      other.classList.add("is-related");
  }
  for (const label of svg.querySelectorAll(".edgeLabel[data-id]")) {
    if (edgeIds.has(label.getAttribute("data-id") ?? "")) label.classList.add("is-related");
  }
  shape.classList.add("is-focus");
  svg.classList.add("is-focusing");
}

function clearFocus(svg: SVGSVGElement) {
  svg.classList.remove("is-focusing");
  for (const element of svg.querySelectorAll(".is-related, .is-focus")) {
    element.classList.remove("is-related", "is-focus");
  }
}

const shapeOf = (target: EventTarget | null) =>
  target instanceof Element
    ? target.closest(
        '.diagram-canvas [data-ast^="n:"], .diagram-canvas [data-ast^="p:"], .diagram-stage [data-ast^="n:"], .diagram-stage [data-ast^="p:"]',
      )
    : null;

/** The full-screen view: the diagram at its natural size, with zoom (wheel, pinch, keys) and pan. */
function openFullScreen(figure: HTMLElement) {
  const original = figure.querySelector<SVGSVGElement>(".diagram-canvas svg");
  if (!original) return;
  const [, , width = 800, height = 600] = (original.getAttribute("viewBox") ?? "")
    .split(/\s+/)
    .map(Number);
  const svg = original.cloneNode(true) as SVGSVGElement;
  svg.removeAttribute("width");
  svg.style.maxWidth = "none";
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));

  const dialog = document.createElement("dialog");
  dialog.className = "diagram-dialog";
  dialog.setAttribute(
    "aria-label",
    `${figure.querySelector(".diagram-kind")?.textContent ?? "Diagram"}, full screen`,
  );
  dialog.innerHTML = `
    <div class="diagram-dialog-bar">
      <span class="diagram-kind"><span class="diagram-dot"></span>${figure.querySelector(".diagram-kind")?.textContent ?? "Diagram"}</span>
      <span class="diagram-hint">Scroll or pinch to zoom · drag to move</span>
      <span class="diagram-zoom">
        <button type="button" data-zoom="out" aria-label="Zoom out">−</button>
        <button type="button" data-zoom="fit" class="diagram-zoom-level" aria-label="Fit to screen">100%</button>
        <button type="button" data-zoom="in" aria-label="Zoom in">+</button>
      </span>
      <button type="button" class="diagram-close" aria-label="Close">✕</button>
    </div>
    <div class="diagram-stage" tabindex="-1"><div class="diagram-world"></div></div>`;
  const stage = dialog.querySelector<HTMLElement>(".diagram-stage");
  const world = dialog.querySelector<HTMLElement>(".diagram-world");
  const level = dialog.querySelector<HTMLElement>(".diagram-zoom-level");
  if (!stage || !world || !level) return;
  world.append(svg);
  document.body.append(dialog);
  dialog.showModal();
  // Keys zoom from the start, and no toolbar button shows a focus ring until someone tabs to it.
  stage.focus();
  svg.classList.add("is-revealed");

  let scale = 1;
  let x = 0;
  let y = 0;
  const apply = () => {
    world.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
    level.textContent = `${Math.round(scale * 100)}%`;
  };
  const fit = () => {
    const box = stage.getBoundingClientRect();
    scale = Math.min(box.width / width, box.height / height, 2) * 0.92;
    x = (box.width - width * scale) / 2;
    y = (box.height - height * scale) / 2;
    apply();
  };
  /** Zooms by `factor`, keeping the stage point (px, py) still. */
  const zoom = (factor: number, px: number, py: number) => {
    const next = Math.min(6, Math.max(0.15, scale * factor));
    x = px - ((px - x) * next) / scale;
    y = py - ((py - y) * next) / scale;
    scale = next;
    apply();
  };
  const center = () => {
    const box = stage.getBoundingClientRect();
    return [box.width / 2, box.height / 2] as const;
  };
  fit();

  stage.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      const box = stage.getBoundingClientRect();
      // Pinch arrives as a wheel event with ctrlKey; both zoom.
      zoom(
        Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.0025)),
        event.clientX - box.left,
        event.clientY - box.top,
      );
    },
    { passive: false },
  );
  let drag: { id: number; x: number; y: number } | undefined;
  stage.addEventListener("pointerdown", (event) => {
    drag = { id: event.pointerId, x: event.clientX - x, y: event.clientY - y };
    stage.setPointerCapture(event.pointerId);
    stage.classList.add("is-dragging");
  });
  stage.addEventListener("pointermove", (event) => {
    if (drag?.id !== event.pointerId) return;
    x = event.clientX - drag.x;
    y = event.clientY - drag.y;
    apply();
  });
  const endDrag = () => {
    drag = undefined;
    stage.classList.remove("is-dragging");
  };
  stage.addEventListener("pointerup", endDrag);
  stage.addEventListener("pointercancel", endDrag);

  dialog.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const action = target?.closest<HTMLElement>("[data-zoom]")?.dataset.zoom;
    if (action === "in") zoom(1.25, ...center());
    else if (action === "out") zoom(0.8, ...center());
    else if (action === "fit") fit();
    else if (target?.closest(".diagram-close") || target === dialog) dialog.close();
  });
  dialog.addEventListener("keydown", (event) => {
    if (event.key === "+" || event.key === "=") zoom(1.25, ...center());
    else if (event.key === "-") zoom(0.8, ...center());
    else if (event.key === "0") fit();
  });
  dialog.addEventListener("close", () => dialog.remove());
}

/** Document-wide listeners for every article the app shows. Returns their removal. */
export function installEnhancements(): () => void {
  const onClick = (event: MouseEvent) => {
    const target = event.target instanceof Element ? event.target : null;
    const button = target?.closest<HTMLElement>(
      ".code-copy, .diagram-copy, .diagram-source-toggle, .diagram-expand",
    );
    if (!button) return;
    if (button.classList.contains("code-copy")) {
      const code = button.closest(".code-block")?.querySelector("pre code");
      if (code) void copy(button, code.textContent ?? "");
      return;
    }
    const figure = button.closest<HTMLElement>(".diagram");
    if (!figure) return;
    if (button.classList.contains("diagram-copy")) {
      void copy(button, figure.querySelector(".diagram-source code")?.textContent ?? "");
    } else if (button.classList.contains("diagram-source-toggle")) {
      const showing = button.getAttribute("aria-pressed") === "true";
      button.setAttribute("aria-pressed", showing ? "false" : "true");
      figure.classList.toggle("is-source", !showing);
      figure.querySelector<HTMLElement>(".diagram-source")?.toggleAttribute("hidden", showing);
    } else {
      openFullScreen(figure);
    }
  };
  const onOver = (event: PointerEvent) => {
    const shape = shapeOf(event.target);
    const svg = shape?.closest("svg");
    if (!shape || !svg || shape.classList.contains("is-focus")) return;
    clearFocus(svg);
    focusShape(svg, shape);
  };
  const onOut = (event: PointerEvent) => {
    const shape = shapeOf(event.target);
    if (!shape || shape.contains(event.relatedTarget as Node | null)) return;
    const svg = shape.closest("svg");
    if (svg) clearFocus(svg);
  };
  document.addEventListener("click", onClick);
  document.addEventListener("pointerover", onOver);
  document.addEventListener("pointerout", onOut);
  return () => {
    document.removeEventListener("click", onClick);
    document.removeEventListener("pointerover", onOver);
    document.removeEventListener("pointerout", onOut);
  };
}

/**
 * Plays each diagram's entrance the first time it scrolls into view. Diagrams are visible without
 * this (no JS, reduced motion): only diagrams it is watching wait hidden.
 */
export function revealDiagrams(root: Element): () => void {
  const diagrams = root.querySelectorAll<SVGSVGElement>(".diagram-canvas svg");
  if (diagrams.length === 0 || matchMedia("(prefers-reduced-motion: reduce)").matches) {
    for (const svg of diagrams) svg.classList.add("is-revealed");
    return () => {};
  }
  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.replace("is-waiting", "is-revealed");
        observer.unobserve(entry.target);
      }
    },
    { threshold: 0.25 },
  );
  for (const svg of diagrams) {
    svg.classList.add("is-waiting");
    observer.observe(svg);
  }
  return () => observer.disconnect();
}
