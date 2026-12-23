import { defineTable } from "convex/server";
import { v } from "convex/values";

/** Studio theming (EXT-07, docs/THEMING.md): see convex/branding.ts. */
export const brandingTables = {
  /**
   * The install's theme (no `projectId`) or a project's, which overrides it inside the project.
   * Every setting is optional: what isn't set falls back to the install's, then the default.
   */
  branding: defineTable({
    projectId: v.optional(v.id("projects")),
    /** Replaces "Zelto" in the sidebar, the sign-in page and page titles. */
    productName: v.optional(v.string()),
    /** `#rrggbb`; the light and dark accent tokens are derived from it (core studioTheme.ts). */
    accentColor: v.optional(v.string()),
    logoStorageId: v.optional(v.id("_storage")),
    faviconStorageId: v.optional(v.id("_storage")),
    updatedBy: v.string(),
  })
    .index("by_project", ["projectId"])
    /** Whether a theme uses a file (convex/assets.ts `isFileUsed`). */
    .index("by_logo", ["logoStorageId"])
    .index("by_favicon", ["faviconStorageId"]),
};
