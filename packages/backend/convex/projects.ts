import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { getInstanceRole, membershipKey, requirePermission } from "./lib/access";
import { deleteFilesIfUnused } from "./lib/assetStorage";
import { requireUserId } from "./lib/auth";
import { fail } from "./lib/errors";
import { mutation, query } from "./lib/functions";
import { createProjectShell, insertMainEnvironment } from "./lib/projectSetup";
import { applySavedTemplate, SAVED_TEMPLATE_PREFIX, savedTemplateOf } from "./lib/savedTemplates";
import { loadSnapshot } from "./lib/snapshot";
import { applyTemplate, requireTemplate } from "./lib/templates";
import { deleteExport } from "./lib/warehouse";

const projectV = v.object({
  _id: v.id("projects"),
  slug: v.string(),
  name: v.string(),
  description: v.optional(v.string()),
});

const toProject = (project: Doc<"projects">) => ({
  _id: project._id,
  slug: project.slug,
  name: project.name,
  description: project.description,
});

/** Projects the caller is a member of; instance owners and admins see all of them. */
export const list = query({
  args: {},
  returns: v.array(projectV),
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const role = await getInstanceRole(ctx, userId);
    if (role === "owner" || role === "admin") {
      return (await ctx.db.query("projects").take(500)).map(toProject);
    }
    const memberships = await ctx.db
      .query("projectMembers")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .take(500);
    const projects = await Promise.all(memberships.map((m) => ctx.db.get(m.projectId)));
    return projects.filter((p) => p !== null).map(toProject);
  },
});

export const getBySlug = query({
  args: { slug: v.string() },
  returns: v.object({ project: projectV, permissions: v.array(v.string()) }),
  handler: async (ctx, { slug }) => {
    const project = await ctx.db
      .query("projects")
      .withIndex("by_slug", (q) => q.eq("slug", slug))
      .unique();
    if (!project) fail("NOT_FOUND", "Project not found");
    const { permissions } = await requirePermission(ctx, project._id, "content:read");
    return { project: toProject(project), permissions: [...permissions] };
  },
});

/**
 * Everything the Studio's project layout needs in one subscription: the project, the caller's
 * permissions, one environment and its schema.
 */
export const workspace = query({
  args: { slug: v.string(), environmentApiId: v.string() },
  handler: async (ctx, { slug, environmentApiId }) => {
    const project = await ctx.db
      .query("projects")
      .withIndex("by_slug", (q) => q.eq("slug", slug))
      .unique();
    if (!project) fail("NOT_FOUND", "Project not found");
    const { userId, permissions } = await requirePermission(ctx, project._id, "content:read");
    const environment = await ctx.db
      .query("environments")
      .withIndex("by_project_apiId", (q) =>
        q.eq("projectId", project._id).eq("apiId", environmentApiId),
      )
      .unique();
    if (!environment) fail("NOT_FOUND", `Environment "${environmentApiId}" not found`);
    return {
      project: toProject(project),
      permissions: [...permissions],
      /** Changes when the caller joins again, gets another role or their role is limited. */
      membership: await membershipKey(ctx.db, project._id, userId),
      environment,
      snapshot: await loadSnapshot(ctx, environment._id),
    };
  },
});

/**
 * Creates a project with its system roles and `main` environment. With `template`, the
 * environment starts with that starter template's schema and, with `sampleContent`, its entries.
 * A template id `saved:<id>` names a template saved from a project (convex/savedTemplates.ts):
 * its locales, stages, schema, brand kit and workflows, and its sample entries in the background.
 */
export const create = mutation({
  args: {
    name: v.string(),
    slug: v.string(),
    template: v.optional(v.object({ id: v.string(), sampleContent: v.boolean() })),
  },
  returns: v.id("projects"),
  handler: async (ctx, { name, slug, template }) => {
    const userId = await requireUserId(ctx);
    const savedId = template?.id.startsWith(SAVED_TEMPLATE_PREFIX) ? template.id : undefined;
    const { projectId } = await createProjectShell(ctx, {
      userId,
      name,
      slug,
      ...(template ? { details: { template: template.id } } : {}),
    });
    // A bad template id fails after the checks above; the transaction then writes nothing.
    const saved = savedId ? await savedTemplateOf(ctx, savedId) : undefined;
    const starter = template && !savedId ? requireTemplate(template.id) : undefined;
    const environmentId = await insertMainEnvironment(ctx, projectId, saved?.settings);
    if (saved) {
      await applySavedTemplate(ctx, {
        environmentId,
        userId,
        template: saved,
        sampleContent: template?.sampleContent ?? false,
      });
    }
    if (starter) {
      await applyTemplate(ctx, {
        environmentId,
        userId,
        template: starter,
        sampleContent: template?.sampleContent ?? false,
      });
    }
    return projectId;
  },
});

/**
 * Deletes a project. The project, its members and roles go at once, so it disappears from every
 * listing; its environments' content and its audit log are purged in background batches.
 */
export const remove = mutation({
  args: { projectId: v.id("projects"), confirmSlug: v.string() },
  returns: v.null(),
  handler: async (ctx, { projectId, confirmSlug }) => {
    await requirePermission(ctx, projectId, "project:admin");
    const project = await ctx.db.get(projectId);
    if (!project) fail("NOT_FOUND", "Project not found");
    if (confirmSlug !== project.slug) {
      fail("VALIDATION_FAILED", `Type the project slug "${project.slug}" to confirm`);
    }
    const [members, roles, tokens, invitations, environments] = await Promise.all([
      ctx.db
        .query("projectMembers")
        .withIndex("by_project_user", (q) => q.eq("projectId", projectId))
        .take(1000),
      ctx.db
        .query("roles")
        .withIndex("by_project_key", (q) => q.eq("projectId", projectId))
        .take(500),
      ctx.db
        .query("apiTokens")
        .withIndex("by_project", (q) => q.eq("projectId", projectId))
        .take(1000),
      ctx.db
        .query("invitations")
        .withIndex("by_project", (q) => q.eq("projectId", projectId))
        .take(1000),
      ctx.db
        .query("environments")
        .withIndex("by_project_apiId", (q) => q.eq("projectId", projectId))
        .take(100),
    ]);
    for (const row of [...members, ...roles, ...tokens, ...invitations]) {
      await ctx.db.delete(row._id);
    }
    // Entry templates (convex/entryTemplates.ts) belong to the project.
    const templates = await ctx.db
      .query("entryTemplates")
      .withIndex("by_project_model", (q) => q.eq("projectId", projectId))
      .take(1000);
    for (const template of templates) await ctx.db.delete(template._id);
    // Environment aliases, their history and clone jobs (convex/environments.ts).
    const [aliases, aliasEvents, clones] = await Promise.all([
      ctx.db
        .query("environmentAliases")
        .withIndex("by_project_name", (q) => q.eq("projectId", projectId))
        .take(100),
      ctx.db
        .query("environmentAliasEvents")
        .withIndex("by_project_alias", (q) => q.eq("projectId", projectId))
        .take(1000),
      ctx.db
        .query("environmentClones")
        .withIndex("by_project", (q) => q.eq("projectId", projectId))
        .take(1000),
    ]);
    for (const row of [...aliases, ...aliasEvents, ...clones]) await ctx.db.delete(row._id);
    // Warehouse export settings and runs, and project clone records (docs/DATA-EXPORT.md,
    // docs/PROJECTS.md).
    const exports = await ctx.db
      .query("warehouseExports")
      .withIndex("by_project", (q) => q.eq("projectId", projectId))
      .take(10);
    for (const config of exports) await deleteExport(ctx, config);
    const projectClones = [
      ...(await ctx.db
        .query("projectClones")
        .withIndex("by_target", (q) => q.eq("targetProjectId", projectId))
        .take(100)),
      ...(await ctx.db
        .query("projectClones")
        .withIndex("by_source", (q) => q.eq("sourceProjectId", projectId))
        .take(100)),
    ];
    for (const row of projectClones) await ctx.db.delete(row._id);
    // The project's theme and its images (convex/branding.ts).
    const branding = await ctx.db
      .query("branding")
      .withIndex("by_project", (q) => q.eq("projectId", projectId))
      .unique();
    if (branding) {
      await ctx.db.delete(branding._id);
      await deleteFilesIfUnused(
        ctx,
        [branding.logoStorageId, branding.faviconStorageId].flatMap((storageId) =>
          storageId ? [{ storageId }] : [],
        ),
      );
    }
    await ctx.db.delete(projectId);
    for (const environment of environments) {
      await ctx.scheduler.runAfter(0, internal.maintenance.purgeEnvironment, {
        environmentId: environment._id,
      });
    }
    await ctx.scheduler.runAfter(0, internal.maintenance.purgeAuditLog, { projectId });
    return null;
  },
});
