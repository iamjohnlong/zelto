import { v } from "convex/values";
import { components } from "./_generated/api";
import type { DataModel } from "./_generated/dataModel";
import {
  assertCanCoEdit,
  assertReachedVersion,
  loadDocTarget,
  prosemirrorSync,
  writeBack,
} from "./lib/coEditing";
import { mutation, secureMutationCtx, secureQueryCtx } from "./lib/functions";

/**
 * The ProseMirror Sync API the Studio's rich text editor syncs through (docs/COLLABORATION.md):
 * reading a document takes `content:read` on its entry and field, sending steps or snapshots
 * `content:update` plus the content rules, trash, freezes and workflow locks. Each snapshot is
 * written back into the entry's draft (lib/coEditing.ts `writeBack`).
 *
 * The component builds these functions itself, so its callbacks put row-level security on
 * their ctx (lib/functions.ts) like the `query`/`mutation` builders do. `submitSteps` is
 * our own, because it also checks the version the steps start from.
 */
export const { getSnapshot, submitSnapshot, latestVersion, getSteps } =
  prosemirrorSync.syncApi<DataModel>({
    checkRead: async (ctx, id) => {
      await loadDocTarget({ ...ctx, ...secureQueryCtx(ctx) }, id, "read");
    },
    checkWrite: async (ctx, id) => {
      const secured = { ...ctx, ...secureMutationCtx(ctx) };
      await assertCanCoEdit(secured, await loadDocTarget(secured, id, "edit"));
    },
    onSnapshot: async (ctx, id, content, version) => {
      const secured = { ...ctx, ...secureMutationCtx(ctx) };
      await writeBack(secured, await loadDocTarget(secured, id, "edit"), content, version);
    },
    // Only the first and the newest snapshot are kept; steps replay from the newest.
    pruneSnapshots: true,
  });

const clientIdV = v.union(v.string(), v.number());

/** Adds an editor's steps on top of `version`, or returns the ones it has to rebase on first. */
export const submitSteps = mutation({
  args: {
    id: v.string(),
    version: v.number(),
    clientId: clientIdV,
    steps: v.array(v.string()),
  },
  returns: v.union(
    v.object({
      status: v.literal("needs-rebase"),
      clientIds: v.array(clientIdV),
      steps: v.array(v.string()),
    }),
    v.object({ status: v.literal("synced") }),
  ),
  handler: async (ctx, args) => {
    await assertCanCoEdit(ctx, await loadDocTarget(ctx, args.id, "edit"));
    await assertReachedVersion(ctx, args.id, args.version);
    return await ctx.runMutation(components.prosemirrorSync.lib.submitSteps, args);
  },
});
