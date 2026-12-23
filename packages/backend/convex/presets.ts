import { toApi, toStored, validateEntryData, withoutItemIds } from "@zelto/core";
import { v } from "convex/values";
import type { Id } from "./_generated/dataModel";
import type { QueryCtx } from "./_generated/server";
import { requirePermission } from "./lib/access";
import { studioFileUrl } from "./lib/assetUrls";
import { audit } from "./lib/audit";
import { fail, failValidation } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { loadSnapshot } from "./lib/snapshot";

/**
 * Component presets: ready-made blocks (a component's data under a name, with an optional
 * picture) that editors choose when adding a block. Anyone who can create content can save
 * and delete them.
 */

const MAX_PRESET_LENGTH = 100_000;

const presetV = v.object({
  _id: v.id("componentPresets"),
  _creationTime: v.number(),
  /** The component's apiId. */
  component: v.string(),
  name: v.string(),
  description: v.optional(v.string()),
  imageUrl: v.union(v.string(), v.null()),
  /** The block's data, keyed by apiId. */
  data: v.record(v.string(), v.any()),
});

async function environmentOf(ctx: QueryCtx, environmentId: Id<"environments">) {
  const environment = await ctx.db.get(environmentId);
  if (!environment) fail("NOT_FOUND", "Environment not found");
  return environment;
}

/** The environment's presets, for components that still exist, by component then name. */
export const list = query({
  args: { environmentId: v.id("environments") },
  returns: v.array(presetV),
  handler: async (ctx, { environmentId }) => {
    const environment = await environmentOf(ctx, environmentId);
    await requirePermission(ctx, environment.projectId, "content:read");
    const snapshot = await loadSnapshot(ctx, environmentId);
    const rows = await ctx.db
      .query("componentPresets")
      .withIndex("by_env_component", (q) => q.eq("environmentId", environmentId))
      .take(500);
    const presets = await Promise.all(
      rows.map(async (row) => {
        const component = snapshot.models.find((model) => model.id === row.componentId);
        if (!component) return null;
        const asset = row.imageAssetId ? await ctx.db.get(row.imageAssetId) : null;
        return {
          _id: row._id,
          _creationTime: row._creationTime,
          component: component.apiId,
          name: row.name,
          ...(row.description ? { description: row.description } : {}),
          // An image still being checked for a location isn't shown (docs/ASSETS.md).
          imageUrl: asset ? await studioFileUrl(ctx, asset) : null,
          // Blocks made from a preset get item ids of their own (docs/LOCALIZATION.md).
          data: withoutItemIds(snapshot, component, toApi(component, snapshot, row.data)),
        };
      }),
    );
    return presets
      .filter((preset) => preset !== null)
      .sort((a, b) => a.component.localeCompare(b.component) || a.name.localeCompare(b.name));
  },
});

export const create = mutation({
  args: {
    environmentId: v.id("environments"),
    component: v.string(),
    name: v.string(),
    description: v.optional(v.string()),
    imageAssetId: v.optional(v.string()),
    data: v.record(v.string(), v.any()),
  },
  returns: v.id("componentPresets"),
  handler: async (ctx, args) => {
    const environment = await environmentOf(ctx, args.environmentId);
    const { userId } = await requirePermission(ctx, environment.projectId, "content:create");
    const snapshot = await loadSnapshot(ctx, environment._id);
    const component = snapshot.models.find(
      (model) => model.kind === "component" && model.apiId === args.component,
    );
    if (!component) fail("NOT_FOUND", `Component "${args.component}" doesn't exist`);
    const name = args.name.trim();
    if (!name || name.length > 100) {
      fail("VALIDATION_FAILED", "Give the preset a name (up to 100 characters)", { field: "name" });
    }
    const description = args.description?.trim();
    if (description && description.length > 500) {
      fail("VALIDATION_FAILED", "Keep the description under 500 characters", {
        field: "description",
      });
    }
    const imageAssetId = args.imageAssetId ? ctx.db.normalizeId("assets", args.imageAssetId) : null;
    if (args.imageAssetId) {
      const asset = imageAssetId ? await ctx.db.get(imageAssetId) : null;
      if (!asset || asset.environmentId !== environment._id || asset.kind !== "image") {
        fail("VALIDATION_FAILED", "Choose an image from this environment", {
          field: "imageAssetId",
        });
      }
    }
    const result = validateEntryData(component, snapshot, args.data, { mode: "draft" });
    if (!result.ok) failValidation(result.errors);
    const data = toStored(component, snapshot, withoutItemIds(snapshot, component, args.data));
    if (JSON.stringify(data).length > MAX_PRESET_LENGTH) {
      fail("VALIDATION_FAILED", "The block is too large to save as a preset");
    }
    const presetId = await ctx.db.insert("componentPresets", {
      projectId: environment.projectId,
      environmentId: environment._id,
      componentId: component.id,
      name,
      ...(description ? { description } : {}),
      ...(imageAssetId ? { imageAssetId } : {}),
      data,
      createdBy: userId,
    });
    await audit(ctx, {
      projectId: environment.projectId,
      environmentId: environment._id,
      actorId: userId,
      action: "preset.create",
      targetType: "componentPreset",
      targetId: presetId,
      details: { component: component.apiId, name },
    });
    return presetId;
  },
});

export const remove = mutation({
  args: { presetId: v.id("componentPresets") },
  returns: v.null(),
  handler: async (ctx, { presetId }) => {
    const preset = await ctx.db.get(presetId);
    if (!preset) fail("NOT_FOUND", "Preset not found");
    const { userId } = await requirePermission(ctx, preset.projectId, "content:create");
    await ctx.db.delete(presetId);
    await audit(ctx, {
      projectId: preset.projectId,
      environmentId: preset.environmentId,
      actorId: userId,
      action: "preset.delete",
      targetType: "componentPreset",
      targetId: presetId,
      details: { name: preset.name },
    });
    return null;
  },
});
