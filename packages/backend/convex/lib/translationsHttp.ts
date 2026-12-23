import type { HttpRouter } from "convex/server";
import { v } from "convex/values";
import { internal } from "../_generated/api";
import { bodyOf, handler, type Run } from "./transferHttp";
import { translationFormatV, translationSelectionV } from "./translationSchema";

/**
 * The management API's translation file endpoints, for `zelto translations` (L10N-08,
 * docs/TRANSLATION-FILES.md). Each takes an API token as `Authorization: Bearer <token>`:
 * exporting needs content:read, previewing and importing content:read and content:update, all of
 * them a token that reads DRAFT.
 */
export function registerTranslationRoutes(http: HttpRouter): void {
  const route = (path: string, run: Run) =>
    http.route({
      path: `/management/v1/translations/${path}`,
      method: "POST",
      handler: handler(run),
    });

  route("export", async (ctx, token, request) => {
    const body = await bodyOf(
      request,
      v.object({
        selection: translationSelectionV,
        sourceLocale: v.string(),
        targetLocale: v.string(),
        format: translationFormatV,
        onlyMissing: v.optional(v.boolean()),
        useMemory: v.optional(v.boolean()),
      }),
      "{ selection, sourceLocale, targetLocale, format, onlyMissing?, useMemory? }",
    );
    return await ctx.runMutation(internal.translations.tokenExport, { token, ...body });
  });
  route("preview", async (ctx, token, request) => {
    const body = await bodyOf(request, v.object({ content: v.string() }), "{ content }");
    return await ctx.runQuery(internal.translations.tokenPreview, { token, ...body });
  });
  route("import", async (ctx, token, request) => {
    const body = await bodyOf(
      request,
      v.object({
        content: v.string(),
        applyOutdated: v.optional(v.boolean()),
        unitIds: v.optional(v.array(v.string())),
      }),
      "{ content, applyOutdated?, unitIds? }",
    );
    return await ctx.runMutation(internal.translations.tokenImport, { token, ...body });
  });
}
