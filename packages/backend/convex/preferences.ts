import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import { requireUserId } from "./lib/auth";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { copilotLayoutValidator } from "./lib/preferencesSchema";

/**
 * A user's own Studio preferences, kept with the user so they follow them to another browser
 * (docs/STUDIO-I18N.md). `language` is the interface language; null follows the browser.
 * `copilotLayout` is where the Copilot shows; null is the Studio's default.
 */

const LANGUAGE_PATTERN = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

export const get = query({
  args: {},
  returns: v.object({
    language: v.union(v.string(), v.null()),
    copilotLayout: v.union(copilotLayoutValidator, v.null()),
  }),
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const user = await ctx.db.get(userId as Id<"users">);
    return { language: user?.language ?? null, copilotLayout: user?.copilotLayout ?? null };
  },
});

export const setCopilotLayout = mutation({
  args: { layout: copilotLayoutValidator },
  returns: v.null(),
  handler: async (ctx, { layout }) => {
    const userId = await requireUserId(ctx);
    await ctx.db.patch(userId as Id<"users">, { copilotLayout: layout });
    return null;
  },
});

export const setLanguage = mutation({
  args: { language: v.union(v.string(), v.null()) },
  returns: v.null(),
  handler: async (ctx, { language }) => {
    const userId = await requireUserId(ctx);
    if (language !== null && !LANGUAGE_PATTERN.test(language)) {
      fail("VALIDATION_FAILED", "That isn't a language code", { field: "language" });
    }
    await ctx.db.patch(userId as Id<"users">, { language: language ?? undefined });
    return null;
  },
});
