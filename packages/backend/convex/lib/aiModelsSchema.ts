import { defineTable } from "convex/server";
import { v } from "convex/values";

/** The language models people pick from (convex/aiModels.ts, lib/aiProviders.ts). */

const modelInfoV = v.object({
  id: v.string(),
  name: v.string(),
  family: v.string(),
  version: v.string(),
  createdAt: v.optional(v.number()),
});

export const aiModelTables = {
  /** Each configured provider's models, fetched from it daily and on Refresh. */
  aiModelCatalog: defineTable({
    provider: v.string(),
    models: v.array(modelInfoV),
    fetchedAt: v.number(),
    /** Why the last fetch failed; the models are then the last ones fetched. */
    error: v.optional(v.string()),
  }).index("by_provider", ["provider"]),

  /**
   * A project's models (Settings → AI), as model refs (`anthropic:claude-sonnet-5-5`): the
   * Copilot's default, quick tasks' (Assist, translation, alt text, agents), and the models
   * members may pick for a conversation (absent: any configured model).
   */
  aiModelSettings: defineTable({
    projectId: v.id("projects"),
    copilot: v.optional(v.string()),
    assist: v.optional(v.string()),
    allowed: v.optional(v.array(v.string())),
    updatedBy: v.string(),
  }).index("by_project", ["projectId"]),
};
