/** Whether two addresses share an origin (scheme, host and port); no when either isn't a URL. */
export declare function sameOrigin(a: string, b: string): boolean;
/**
 * Whether an address in `to` has an origin none in `from` has. A stored secret goes only to the
 * origins it was saved for, so an edit that moves its address has to give the secret again (the
 * backend refuses it otherwise, the Studio's forms ask for it). Absent addresses don't count.
 */
export declare function movesOrigin(from: readonly (string | null | undefined)[], to: readonly (string | null | undefined)[]): boolean;
