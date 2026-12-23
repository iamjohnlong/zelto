/** Which Studios the overlay on a page works with (`studioOrigins`, docs/VISUAL-EDITING.md). */
import { type SourceRef } from "./stega.js";
/** The origin of a Studio's URL, which may have a path (`https://example.com/cms`). */
export declare const originOf: (studio: string) => string;
/** `studioOrigins` as origins; throws for one that isn't a URL. */
export declare const studioOriginSet: (studioOrigins: readonly string[]) => ReadonlySet<string>;
/** The first source in `text`; with `allowed`, the first one of an allowed Studio. */
export declare const sourceIn: (text: string, allowed: ReadonlySet<string> | null) => SourceRef | null;
