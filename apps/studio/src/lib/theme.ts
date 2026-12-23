/**
 * The Studio's colour theme: light, dark, or following the system. The choice is remembered per
 * browser; `THEME_SCRIPT` runs in the document head so the first paint already has it.
 */

export type ThemeChoice = "light" | "dark" | "system";

export const THEME_KEY = "zelto:theme";

export const THEME_SCRIPT = `try{var t=localStorage.getItem("${THEME_KEY}")||"system";document.documentElement.dataset.theme=t==="dark"||(t==="system"&&matchMedia("(prefers-color-scheme: dark)").matches)?"dark":"light"}catch(e){}`;

// i18n-ignore: a media query
const SYSTEM_DARK = "(prefers-color-scheme: dark)";

export function storedTheme(): ThemeChoice {
  const stored = localStorage.getItem(THEME_KEY);
  return stored === "light" || stored === "dark" ? stored : "system";
}

function apply(choice: ThemeChoice) {
  const dark = choice === "dark" || (choice === "system" && matchMedia(SYSTEM_DARK).matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
}

export function setTheme(choice: ThemeChoice) {
  localStorage.setItem(THEME_KEY, choice);
  apply(choice);
}

/** Follows the system's theme while the choice is "system"; returns the cleanup. */
export function followSystemTheme(): () => void {
  const media = matchMedia(SYSTEM_DARK);
  const onChange = () => {
    if (storedTheme() === "system") apply("system");
  };
  media.addEventListener("change", onChange);
  return () => media.removeEventListener("change", onChange);
}
