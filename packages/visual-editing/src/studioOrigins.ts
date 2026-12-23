/** Which Studios the overlay on a page works with (`studioOrigins`, docs/VISUAL-EDITING.md). */
import { decodeSources, type SourceRef } from "./stega";

/** The origin of a Studio's URL, which may have a path (`https://example.com/cms`). */
export const originOf = (studio: string): string => new URL(studio).origin;

/** `studioOrigins` as origins; throws for one that isn't a URL. */
export const studioOriginSet = (studioOrigins: readonly string[]): ReadonlySet<string> =>
  new Set(studioOrigins.map(originOf));

/** The first source in `text`; with `allowed`, the first one of an allowed Studio. */
export const sourceIn = (text: string, allowed: ReadonlySet<string> | null): SourceRef | null =>
  decodeSources(text).find((ref) => allowed?.has(originOf(ref.studio)) ?? true) ?? null;
