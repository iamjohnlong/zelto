import { generateText, jsonSchema, Output } from "ai";
import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { type ActionCtx, action, internalQuery } from "./_generated/server";
import { requirePermission } from "./lib/access";
import { aiModel, meteredModel, modelFor } from "./lib/ai";
import { MAX_TAGS, normalizeTag } from "./lib/assetLibrary";
import { type AssetFileRef, assetFileRefV, fileRefOf, readFile } from "./lib/assetStorage";
import { brandInstructionsFor } from "./lib/brandKit";
import { fail } from "./lib/errors";

/**
 * AI for the asset library (AST-06, docs/ASSETS.md): tags and a focal point suggested from
 * looking at an image. Nothing is saved: the Studio shows the suggestion for review. Alt text
 * lives in convex/assist.ts.
 */

/** Images the model can look at: the formats it reads, up to 5 MB. */
const VISION_TYPES: Partial<Record<string, true>> = {
  "image/jpeg": true,
  "image/png": true,
  "image/gif": true,
  "image/webp": true,
};
const MAX_VISION_BYTES = 5 * 1024 * 1024;
/** Tags suggested per image. */
const SUGGESTED_TAGS = 8;
/** Existing tags shown to the model, so it reuses the library's words. */
const VOCABULARY = 100;

/** What `imageFor` returns; spelled out, since this file's actions call it. */
interface ImageTarget {
  projectId: Id<"projects">;
  environmentId: Id<"environments">;
  file: AssetFileRef;
  mimeType: string;
  size: number;
  tags: string[];
  vocabulary: string[];
  brand: string;
}

/** An image to look at, when the caller may change assets, with the library's common tags. */
export const imageFor = internalQuery({
  args: { assetId: v.id("assets") },
  returns: v.union(
    v.null(),
    v.object({
      projectId: v.id("projects"),
      environmentId: v.id("environments"),
      file: assetFileRefV,
      mimeType: v.string(),
      size: v.number(),
      tags: v.array(v.string()),
      vocabulary: v.array(v.string()),
      brand: v.string(),
    }),
  ),
  handler: async (ctx, { assetId }) => {
    const asset = await ctx.db.get(assetId);
    if (!asset) return null;
    await requirePermission(ctx, asset.projectId, "content:update");
    const environment = await ctx.db.get(asset.environmentId);
    const links = await ctx.db
      .query("assetTagLinks")
      .withIndex("by_env_tag", (q) => q.eq("environmentId", asset.environmentId))
      .take(2000);
    const counts = new Map<string, number>();
    for (const link of links) counts.set(link.tag, (counts.get(link.tag) ?? 0) + 1);
    return {
      projectId: asset.projectId,
      environmentId: asset.environmentId,
      file: fileRefOf(asset),
      mimeType: asset.mimeType,
      size: asset.size,
      tags: asset.tags ?? [],
      vocabulary: [...counts]
        .sort((a, b) => b[1] - a[1])
        .slice(0, VOCABULARY)
        .map(([tag]) => tag),
      brand: environment ? await brandInstructionsFor(ctx, environment, undefined) : "",
    };
  },
});

/** The image's bytes, when the model can look at it. */
async function imageBytes(
  ctx: ActionCtx,
  target: ImageTarget | null,
): Promise<{ target: ImageTarget; image: Uint8Array }> {
  if (!target) fail("NOT_FOUND", "Asset not found");
  if (!VISION_TYPES[target.mimeType] || target.size > MAX_VISION_BYTES) {
    fail("VALIDATION_FAILED", "Suggestions work for JPEG, PNG, GIF and WebP images up to 5 MB");
  }
  const image = await readFile(ctx, target.file);
  if (!image) fail("NOT_FOUND", "The file is gone");
  return { target, image };
}

const TAGS_OUTPUT = Output.object({
  schema: jsonSchema<{ tags: string[] }>({
    type: "object",
    properties: { tags: { type: "array", items: { type: "string" } } },
    required: ["tags"],
    additionalProperties: false,
  }),
});

/** Tags for an image: what it shows, preferring the library's existing tags. */
export const suggestTags = action({
  args: { assetId: v.id("assets") },
  returns: v.array(v.string()),
  handler: async (ctx, { assetId }): Promise<string[]> => {
    const found: ImageTarget | null = await ctx.runQuery(internal.assetAi.imageFor, { assetId });
    const { target, image } = await imageBytes(ctx, found);
    const use = { projectId: target.projectId, environmentId: target.environmentId };
    const { output } = await meteredModel(ctx, { ...use, feature: "assetTags" }, async () =>
      generateText({
        model: aiModel(await modelFor(ctx, use.projectId, "assist")),
        output: TAGS_OUTPUT,
        messages: [
          {
            role: "user",
            content: [
              { type: "image", image, mediaType: target.mimeType },
              {
                type: "text",
                text: [
                  `Suggest up to ${SUGGESTED_TAGS} short tags (one to three words, lower case) for this image in a CMS asset library: subjects, setting, style and use. Put them in \`tags\`.`,
                  target.vocabulary.length > 0
                    ? `Prefer these existing tags where they fit: ${target.vocabulary.join(", ")}.`
                    : "",
                  target.tags.length > 0
                    ? `It already has: ${target.tags.join(", ")}. Don't repeat them.`
                    : "",
                  target.brand,
                ]
                  .filter(Boolean)
                  .join("\n\n"),
              },
            ],
          },
        ],
      }),
    );
    const tags: string[] = [];
    for (const raw of output.tags) {
      const tag = raw.trim().replace(/\s+/g, " ").toLowerCase().replace(/,/g, "").slice(0, 48);
      if (tag && !tags.includes(tag) && !target.tags.includes(tag)) tags.push(normalizeTag(tag));
    }
    return tags.slice(0, Math.min(SUGGESTED_TAGS, MAX_TAGS));
  },
});

const POINT_OUTPUT = Output.object({
  schema: jsonSchema<{ x: number; y: number }>({
    type: "object",
    properties: { x: { type: "number" }, y: { type: "number" } },
    required: ["x", "y"],
    additionalProperties: false,
  }),
});

/** Where crops of an image should center: the main subject, from 0,0 (top left) to 1,1. */
export const suggestFocalPoint = action({
  args: { assetId: v.id("assets") },
  returns: v.object({ x: v.number(), y: v.number() }),
  handler: async (ctx, { assetId }): Promise<{ x: number; y: number }> => {
    const found: ImageTarget | null = await ctx.runQuery(internal.assetAi.imageFor, { assetId });
    const { target, image } = await imageBytes(ctx, found);
    const use = { projectId: target.projectId, environmentId: target.environmentId };
    const { output } = await meteredModel(ctx, { ...use, feature: "focalPoint" }, async () =>
      generateText({
        model: aiModel(await modelFor(ctx, use.projectId, "assist")),
        output: POINT_OUTPUT,
        messages: [
          {
            role: "user",
            content: [
              { type: "image", image, mediaType: target.mimeType },
              {
                type: "text",
                text: "Where is this image's main subject? Give its center as `x` and `y`, each from 0 to 1, where 0,0 is the top left corner and 1,1 the bottom right. Crops of the image will center there.",
              },
            ],
          },
        ],
      }),
    );
    const clamp = (value: number) =>
      Number.isFinite(value) ? Math.round(Math.min(1, Math.max(0, value)) * 1000) / 1000 : 0.5;
    return { x: clamp(output.x), y: clamp(output.y) };
  },
});
