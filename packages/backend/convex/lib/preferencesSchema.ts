import { v } from "convex/values";

/**
 * Where the Studio shows the Copilot, a user preference (convex/preferences.ts): a docked
 * sidebar, a floating panel, an ask bar inline in the page, a command bar, or writing mode.
 */
export const copilotLayoutValidator = v.union(
  v.literal("docked"),
  v.literal("floating"),
  v.literal("inline"),
  v.literal("command"),
  v.literal("writing"),
);
