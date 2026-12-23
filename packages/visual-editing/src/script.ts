/**
 * The script-tag build: `window.ZeltoVisualEditing` holds the package's API, and the overlay
 * starts once the page has loaded unless the tag says `data-manual`. `data-studio-origin` lists
 * the Studio origins (comma-separated) allowed to drive it and to be linked to; without it the
 * overlay works in the Studio's preview frame only, and shows no edit links.
 *
 *   <script src="zelto-visual-editing.js" data-studio-origin="https://studio.example.com"></script>
 */
import { enableVisualEditing } from "./overlay";
import { clean, decodeSources, split } from "./stega";

const api = { enableVisualEditing, clean, split, decodeSources };
Object.assign(window, { ZeltoVisualEditing: api });

const script = document.currentScript;
if (script && !script.hasAttribute("data-manual")) {
  const origins = script
    .getAttribute("data-studio-origin")
    ?.split(",")
    .map((origin) => origin.trim())
    .filter(Boolean);
  const start = () => enableVisualEditing(origins?.length ? { studioOrigins: origins } : {});
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
}
