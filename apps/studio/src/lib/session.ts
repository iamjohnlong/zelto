import { LANGUAGE_KEY } from "~/i18n/languages";
import { THEME_KEY } from "./theme";

/**
 * What the Studio keeps in the browser for the person signed in: preview, app and playground
 * tokens, playground drafts and history, recent entries, unfinished uploads. It goes when their
 * session ends or someone else signs in; the theme and the language stay.
 */

const PREFIX = "zelto:";
const KEPT: ReadonlySet<string> = new Set([THEME_KEY, LANGUAGE_KEY]);
/** Whose data a storage holds: the user's id. */
const OWNER_KEY = "zelto:owner";

/** Removes what `storage` keeps for a person. */
function clearPerson(storage: Storage) {
  const keys = Array.from({ length: storage.length }, (_, index) => storage.key(index));
  for (const key of keys) {
    if (key?.startsWith(PREFIX) && !KEPT.has(key)) storage.removeItem(key);
  }
}

/** Forgets the person whose session ended. Load a page afterwards, so what's in memory goes too. */
export function forgetPerson(): void {
  clearPerson(sessionStorage);
  clearPerson(localStorage);
}

/**
 * Notes that `userId` is signed in, first forgetting anyone else this browser or tab still holds
 * data of (their session ended while the Studio was closed). Returns whether it did; load the
 * page again then.
 */
export function rememberPerson(userId: string): boolean {
  let forgot = false;
  for (const storage of [sessionStorage, localStorage]) {
    const owner = storage.getItem(OWNER_KEY);
    if (owner !== null && owner !== userId) {
      clearPerson(storage);
      forgot = true;
    }
    storage.setItem(OWNER_KEY, userId);
  }
  return forgot;
}
