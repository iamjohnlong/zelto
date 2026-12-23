/** Whether two addresses share an origin (scheme, host and port); no when either isn't a URL. */
export function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * Whether an address in `to` has an origin none in `from` has. A stored secret goes only to the
 * origins it was saved for, so an edit that moves its address has to give the secret again (the
 * backend refuses it otherwise, the Studio's forms ask for it). Absent addresses don't count.
 */
export function movesOrigin(
  from: readonly (string | null | undefined)[],
  to: readonly (string | null | undefined)[],
): boolean {
  return to.some(
    (next) => next && !from.some((previous) => previous && sameOrigin(previous, next)),
  );
}
