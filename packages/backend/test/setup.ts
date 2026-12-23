/// <reference types="vite/client" />

import { register as registerActionRetrier } from "@convex-dev/action-retrier/test";
import { register as registerAgent } from "@convex-dev/agent/test";
import { registerPassword } from "@convex-dev/auth/components/password/test";
import { registerUsername } from "@convex-dev/auth/components/username/test";
import { registerCore, sessionIdentity } from "@convex-dev/auth/test";
import { register as registerGeospatial } from "@convex-dev/geospatial/test";
import { register as registerProsemirrorSync } from "@convex-dev/prosemirror-sync/test";
import { register as registerR2 } from "@convex-dev/r2/test";
import { register as registerRag } from "@convex-dev/rag/test";
import { register as registerRateLimiter } from "@convex-dev/rate-limiter/test";
import type { FieldDef, ModelDef, SchemaOp } from "@zelto/core";
import type { FunctionArgs } from "convex/server";
import { ConvexError } from "convex/values";
import { convexTest, type TestConvex, type TestConvexForDataModel } from "convex-test";
import { api } from "../convex/_generated/api";
import type { DataModel, Id } from "../convex/_generated/dataModel";
import type { Outbound } from "../convex/lib/remoteFetch";
import { type GuardedRequest, guardedText } from "../convex/outbound";
import schema from "../convex/schema";

/** Convex function modules and generated code, without tests and type declarations. */
export const modules = import.meta.glob([
  "../convex/**/*.{ts,js}",
  "!../convex/**/*.test.ts",
  "!../convex/**/*.d.ts",
]);

export const TEST_PASSWORD = "correct horse battery staple";

export type Backend = TestConvex<typeof schema>;

/**
 * A fresh in-memory backend with the Convex Auth components mounted. `limits` holds every
 * function to Convex's limits on what one transaction reads and writes.
 */
export function newBackend({ limits = false }: { limits?: boolean } = {}): Backend {
  const t = convexTest({ schema, modules, transactionLimits: limits });
  registerCore(t);
  registerPassword(t);
  registerUsername(t);
  registerAgent(t);
  registerRateLimiter(t);
  registerRag(t);
  registerProsemirrorSync(t);
  registerGeospatial(t);
  // Asset files in R2 (lib/assetStorage.ts); tests fake the bucket (test/fakeS3.ts).
  registerR2(t);
  // The R2 helper registers its retrier at the top level; the component uses it nested.
  registerActionRetrier(t, "r2/actionRetrier");
  return t;
}

/**
 * Makes guarded requests (convex/outbound.ts) in-process, for tests that call lib code directly
 * instead of through an action's ctx.
 */
export const directOutbound: Outbound = {
  runAction: ((_action: unknown, args: GuardedRequest) =>
    guardedText(args)) as Outbound["runAction"],
};

/** A test client calling as one signed-in session. */
export type SessionClient = TestConvexForDataModel<DataModel> & { userId: string };

/**
 * Sets the sign-up policy (lib/signups.ts) directly. Tests sign up several people, so `signUp`
 * opens sign-ups unless the test chose a policy first.
 */
export async function setSignupPolicy(t: Backend, signups: "invite" | "open"): Promise<void> {
  await t.run(async (ctx) => {
    const existing = await ctx.db.query("instanceSettings").first();
    if (existing) await ctx.db.patch(existing._id, { signups });
    else await ctx.db.insert("instanceSettings", { signups, updatedBy: "test" });
  });
}

/** Signs a user up for real and returns a client acting as that user's session. */
export async function signUp(t: Backend, username: string): Promise<SessionClient> {
  const chosen = await t.run(
    async (ctx) => (await ctx.db.query("instanceSettings").first()) !== null,
  );
  if (!chosen) await setSignupPolicy(t, "open");
  const result = await t.mutation(api.auth.signUpWithUsernamePassword, {
    username,
    password: TEST_PASSWORD,
  });
  if (result.status !== "complete") {
    throw new Error(`sign-up of ${username} failed: ${JSON.stringify(result.userError)}`);
  }
  const client = t.withIdentity(sessionIdentity(result.tokens));
  return Object.assign(client, { userId: result.tokens.userId });
}

/** An instance owner with project "demo" and its `main` environment. */
export async function setupProject(t: Backend) {
  const owner = await signUp(t, "owner");
  await owner.mutation(api.instance.ensureMember, {});
  const projectId = await owner.mutation(api.projects.create, { name: "Demo", slug: "demo" });
  const [environment] = await owner.query(api.environments.listByProject, { projectId });
  if (!environment) throw new Error("project has no environment");
  return { owner, projectId, environmentId: environment._id };
}

/** Proposes and applies a changeset in one step. */
export async function changeSchema(
  client: SessionClient,
  environmentId: Id<"environments">,
  ops: SchemaOp[],
  confirmDestructive = false,
) {
  const changesetId = await client.mutation(api.changesets.propose, {
    environmentId,
    title: "test change",
    source: "code",
    ops,
  });
  return await client.mutation(api.changesets.apply, { changesetId, confirmDestructive });
}

/** The `data.code` of a ConvexError thrown by `promise`. */
export async function errorCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    const data: unknown = error instanceof ConvexError ? error.data : undefined;
    if (
      typeof data === "object" &&
      data !== null &&
      "code" in data &&
      typeof data.code === "string"
    ) {
      return data.code;
    }
    throw error;
  }
  throw new Error("expected the call to fail");
}

/** A field with every flag off; tests override what they need. */
export function field(
  overrides: Partial<FieldDef> & Pick<FieldDef, "id" | "apiId" | "type">,
): FieldDef {
  return {
    displayName: overrides.apiId,
    list: false,
    required: false,
    unique: false,
    localized: false,
    visibility: "readWrite",
    filterable: false,
    searchable: false,
    ...overrides,
  };
}

/** Post: localized required title, unique slug, body, filterable date, plain rating. */
export const postModel: ModelDef = {
  id: "mdl_post",
  apiId: "Post",
  pluralApiId: "Posts",
  displayName: "Post",
  kind: "model",
  titleFieldId: "fld_title",
  fields: [
    field({
      id: "fld_title",
      apiId: "title",
      type: "string",
      required: true,
      localized: true,
      filterable: true,
      searchable: true,
    }),
    field({
      id: "fld_slug",
      apiId: "slug",
      type: "slug",
      unique: true,
      filterable: true,
      config: { slugSourceFieldId: "fld_title" },
    }),
    field({ id: "fld_body", apiId: "body", type: "text", searchable: true }),
    field({ id: "fld_published", apiId: "publishedOn", type: "date", filterable: true }),
    field({ id: "fld_rating", apiId: "rating", type: "int" }),
  ],
};

/** Signs up `username` and makes them a member of the project with a system role. */
export async function addMember(
  t: Backend,
  projectId: Id<"projects">,
  username: string,
  roleKey: string,
): Promise<SessionClient> {
  const client = await signUp(t, username);
  await client.mutation(api.instance.ensureMember, {});
  await t.run(async (ctx) => {
    const role = await ctx.db
      .query("roles")
      .withIndex("by_project_key", (q) => q.eq("projectId", projectId).eq("key", roleKey))
      .unique();
    if (!role) throw new Error(`no ${roleKey} role`);
    await ctx.db.insert("projectMembers", { projectId, userId: client.userId, roleId: role._id });
  });
  return client;
}

/** Signs up `username` and makes them a member holding a new custom role with these limits. */
export async function addRoleMember(
  t: Backend,
  owner: SessionClient,
  projectId: Id<"projects">,
  username: string,
  role: Omit<FunctionArgs<typeof api.roles.create>, "projectId" | "name">,
): Promise<SessionClient> {
  const roleId = await owner.mutation(api.roles.create, { projectId, name: username, ...role });
  const client = await signUp(t, username);
  await client.mutation(api.instance.ensureMember, {});
  await t.run(async (ctx) => {
    await ctx.db.insert("projectMembers", { projectId, userId: client.userId, roleId });
  });
  return client;
}
