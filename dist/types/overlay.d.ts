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
export declare function enableVisualEditing(options?: VisualEditingOptions): VisualEditing;
