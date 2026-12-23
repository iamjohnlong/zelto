import { v } from "convex/values";
import { components } from "./_generated/api";
import { getInstanceRole } from "./lib/access";
import { requireUserId } from "./lib/auth";
import { instanceAudit, requireInstanceAdmin } from "./lib/directory";
import { fail } from "./lib/errors";
import { mutation, query, unguardedQuery } from "./lib/functions";
import { signupPolicy as currentSignupPolicy, isFirstAccount, needsSetupCode } from "./lib/signups";
import { signupPolicyV } from "./lib/signupsSchema";

const instanceRoleV = v.union(v.literal("owner"), v.literal("admin"), v.literal("member"));

/** Joins the install after sign-in. The first user becomes the owner. Idempotent. */
export const ensureMember = mutation({
  args: {},
  returns: instanceRoleV,
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const existing = await ctx.db
      .query("instanceMembers")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique();
    if (existing?.deactivatedAt !== undefined) fail("FORBIDDEN", "This account is deactivated");
    if (existing) return existing.role;
    const anyMember = await ctx.db.query("instanceMembers").first();
    const role = anyMember ? "member" : "owner";
    await ctx.db.insert("instanceMembers", { userId, role });
    return role;
  },
});

/** The caller's username and instance role (null before `ensureMember` ran). */
export const me = query({
  args: {},
  returns: v.object({
    userId: v.string(),
    username: v.union(v.string(), v.null()),
    role: v.union(instanceRoleV, v.null()),
  }),
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const [username, role] = await Promise.all([
      ctx.runQuery(components.authUsername.public.getUsername, { userId }),
      getInstanceRole(ctx, userId),
    ]);
    return { userId, username, role };
  },
});

/**
 * What the sign-in page needs to know about sign-ups (docs/AUTH.md): the policy, whether the
 * next account is the install's first (which becomes owner), and whether that one needs the
 * setup code (`ZELTO_SETUP_TOKEN`).
 */
export const signupPolicy = unguardedQuery({
  args: {},
  returns: v.object({
    signups: signupPolicyV,
    firstAccount: v.boolean(),
    setupCode: v.boolean(),
  }),
  handler: async (ctx) => ({
    signups: await currentSignupPolicy(ctx),
    firstAccount: await isFirstAccount(ctx),
    setupCode: await needsSetupCode(ctx),
  }),
});

/** Sets who may create an account. Instance owners and admins; audited. */
export const setSignupPolicy = mutation({
  args: { signups: signupPolicyV },
  returns: v.null(),
  handler: async (ctx, { signups }) => {
    const { userId } = await requireInstanceAdmin(ctx, { allowAdmin: true });
    const existing = await ctx.db.query("instanceSettings").first();
    const previous = existing?.signups ?? "invite";
    if (previous === signups) return null;
    if (existing) await ctx.db.patch(existing._id, { signups, updatedBy: userId });
    else await ctx.db.insert("instanceSettings", { signups, updatedBy: userId });
    await instanceAudit(ctx, {
      actorId: userId,
      action: "signups.update",
      targetType: "signups",
      targetId: "signups",
      details: { signups, previous },
    });
    return null;
  },
});
