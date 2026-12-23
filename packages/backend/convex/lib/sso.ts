import type { TokenBundle } from "@convex-dev/auth";
import type { AuthCore } from "@convex-dev/auth/server";
import type { FunctionReference, RegisteredMutation } from "convex/server";
import { type VString, v } from "convex/values";
import { components, internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { hashToken } from "./apiTokens";
import { ensureInstanceMember, instanceAudit, instanceMember, verifiedEmails } from "./directory";
import { fail } from "./errors";
import { emailDomain } from "./oidc";

/**
 * Enterprise SSO as a Convex Auth sign-in method (docs/SSO.md).
 *
 * Convex Auth 2.1.0 ships no public generic OIDC method: `methods/oauth` is internal and its
 * provider catalog is fixed at deploy time, while Zelto's connection is configured in the
 * Studio. So the OIDC protocol lives in lib/oidc.ts and the callback route (lib/ssoHttp.ts),
 * and only the last step goes through Convex Auth: the core's method binding (`bindMethod`,
 * the API every built-in method uses) gives `completeSignUp`/`completeSignIn`, which run the
 * app's user callbacks (users.ts) and mint the session. Zelto never signs tokens itself.
 */

export const METHOD_NAME = "sso";

/** How far apart a session and the audit entry of the sign-in that created it can be. */
const SAME_SIGN_IN_MS = 1000;

/** The `purpose` the client secret is sealed under (lib/secrets.ts). */
export const SECRET_PURPOSE = "sso-client-secret";

/** The OIDC redirect URI: the deployment's HTTP actions origin (lib/ssoHttp.ts). */
export function callbackUrl(): string {
  const site = process.env.CONVEX_SITE_URL ?? "http://127.0.0.1:3211";
  return `${site.replace(/\/+$/, "")}/sso/oidc/callback`;
}
/** What the user callbacks receive as `method.profile`. */
export const ssoProfileV = v.object({
  id: v.string(),
  issuer: v.string(),
  email: v.string(),
  emailVerified: v.boolean(),
  name: v.optional(v.string()),
  username: v.optional(v.string()),
});
type SsoProfile = typeof ssoProfileV.type;

const signInResultV = v.union(
  v.object({
    status: v.literal("complete"),
    tokens: v.object({
      accessToken: v.string(),
      refreshToken: v.string(),
      refreshTokenExpiresAt: v.number(),
      userId: v.string(),
    }),
  }),
  v.object({ status: v.literal("error"), userError: v.object({ error: v.string() }) }),
);
type SignInResult = typeof signInResultV.type;

/** The helpers Convex Auth's core puts on `ctx.convexAuth` in a bound method's mutations. */
interface BoundHelpers {
  completeSignUp(args: { profile: SsoProfile; authenticatedBy: object }): Promise<TokenBundle>;
  completeSignIn(args: {
    userId: string;
    profile: SsoProfile;
    authenticatedBy: object;
  }): Promise<TokenBundle>;
}

type CompleteArgs = { code: string; state: string };

/**
 * `AuthCore.bindMethod`, which the package's public typings leave out (it is marked internal
 * until custom methods are stable). Typed here for the one mutation SSO builds with it.
 */
interface MethodBinding {
  bindMethod(options: {
    name: typeof METHOD_NAME;
    createUser: FunctionReference<"mutation", "internal">;
    onSignIn?: FunctionReference<"mutation", "internal">;
  }): {
    authMutation(fn: {
      args: { code: VString; state: VString };
      returns: typeof signInResultV;
      handler: (
        ctx: MutationCtx & { convexAuth: BoundHelpers },
        args: CompleteArgs,
      ) => Promise<SignInResult>;
    }): RegisteredMutation<"public", CompleteArgs, Promise<SignInResult>>;
  };
}

function hasMethodBinding(core: AuthCore): core is AuthCore & MethodBinding {
  return typeof (core as Partial<MethodBinding>).bindMethod === "function";
}

/** Sets up the SSO method on Convex Auth's core, like the built-in `setup…` functions. */
export function setupSso(core: AuthCore) {
  if (!hasMethodBinding(core)) {
    throw new Error("This @convex-dev/auth version has no method binding; see docs/SSO.md");
  }
  return {
    attachUserCallbacks(callbacks: {
      createUser: FunctionReference<"mutation", "internal">;
      onSignIn?: FunctionReference<"mutation", "internal">;
    }) {
      const { authMutation } = core.bindMethod({ name: METHOD_NAME, ...callbacks });
      /**
       * Finishes an SSO sign-in: the Studio presents the one-time code the callback route put
       * in its URL and the state this tab kept since `sso.start`. Links the IdP account to its
       * Zelto user (by IdP subject, else by verified email, else SCIM's email), or creates
       * one just in time, then mints the session.
       */
      const completeSignInWithSso = authMutation({
        args: { code: v.string(), state: v.string() },
        returns: signInResultV,
        handler: async (ctx, { code, state }) => {
          const error = (code: string): SignInResult => ({
            status: "error",
            userError: { error: code },
          });
          const ticketHash = await hashToken(code);
          const request = await ctx.db
            .query("ssoAuthRequests")
            .withIndex("by_ticket", (q) => q.eq("ticketHash", ticketHash))
            .unique();
          if (!request?.identity || request.stateHash !== (await hashToken(state))) {
            return error("INVALID_CODE");
          }
          await ctx.db.delete(request._id);
          if (request.expiresAt < Date.now()) return error("EXPIRED");
          const connection = await ctx.db.get(request.connectionId);
          if (!connection?.enabled) return error("SSO_NOT_CONFIGURED");

          const { identity } = request;
          const profile: SsoProfile = {
            id: `${connection.issuer}#${identity.subject}`,
            issuer: connection.issuer,
            email: identity.email,
            emailVerified: true,
            ...(identity.name ? { name: identity.name } : {}),
            ...(identity.username ? { username: identity.username } : {}),
          };
          const account = await ctx.db
            .query("ssoAccounts")
            .withIndex("by_subject", (q) =>
              q.eq("connectionId", connection._id).eq("subject", identity.subject),
            )
            .unique();
          const known =
            account?.userId ??
            (
              await ctx.db
                .query("authIdentities")
                .withIndex("by_email", (q) => q.eq("email", identity.email))
                .first()
            )?.userId ??
            (
              await ctx.db
                .query("scimUsers")
                .withIndex("by_email", (q) => q.eq("email", identity.email))
                .first()
            )?.userId;

          let tokens: TokenBundle;
          if (known) {
            const member = await instanceMember(ctx, known);
            if (member?.deactivatedAt !== undefined) return error("ACCOUNT_DEACTIVATED");
            tokens = await ctx.convexAuth.completeSignIn({
              userId: known,
              profile,
              authenticatedBy: components.auth,
            });
          } else {
            tokens = await ctx.convexAuth.completeSignUp({
              profile,
              authenticatedBy: components.auth,
            });
          }
          const userId = tokens.userId;
          if (!account) {
            await ctx.db.insert("ssoAccounts", {
              connectionId: connection._id,
              subject: identity.subject,
              userId,
              email: identity.email,
            });
          } else if (account.email !== identity.email) {
            await ctx.db.patch(account._id, { email: identity.email });
          }
          const isNew = (await instanceMember(ctx, userId)) === null;
          await ensureInstanceMember(ctx, userId, connection.defaultRole);
          await instanceAudit(ctx, {
            actorId: userId,
            action: isNew ? "user.provision" : "sso.signIn",
            targetType: "user",
            targetId: userId,
            details: { connection: connection.name, email: identity.email, source: "sso" },
          });
          return { status: "complete", tokens };
        },
      });
      return { completeSignInWithSso };
    },
  };
}

/** The enabled connection that signs in `domain`, if any. */
export async function connectionForDomain(ctx: QueryCtx, domain: string) {
  const connections = await ctx.db.query("ssoConnections").take(20);
  return (
    connections.find(
      (connection) => connection.enabled && connection.domains.includes(domain.toLowerCase()),
    ) ?? null
  );
}

/**
 * A person's verified `emails`, those in an SSO connection's domains first: the identity provider
 * knows people by their work address.
 */
export async function workEmailsFirst(ctx: QueryCtx, emails: string[]): Promise<string[]> {
  if (emails.length < 2) return emails;
  const connections = await ctx.db.query("ssoConnections").take(20);
  const domains = connections.flatMap((connection) => connection.domains);
  const work = emails.filter((email) => domains.includes(emailDomain(email) ?? ""));
  return [...new Set([...work, ...emails])];
}

/** The email domains that require SSO right now. */
export async function enforcedDomains(ctx: QueryCtx): Promise<string[]> {
  return (await ctx.db.query("ssoConnections").take(20)).flatMap(domainsRequiringSso);
}

/** The domains `connection` requires SSO for: none while it is off or doesn't require it. */
export function domainsRequiringSso(
  connection: Pick<Doc<"ssoConnections">, "enabled" | "requireSso" | "domains">,
): string[] {
  return connection.enabled && connection.requireSso ? connection.domains : [];
}

/**
 * The domain among `enforced` that makes this person sign in with SSO, or null. It looks at
 * everything Zelto knows them by: their username, verified emails (`attestedEmail` is the one
 * a sign-in in progress just verified), and SCIM's userName and emails. Instance owners are
 * exempt, so a broken IdP can't lock the install out (docs/SSO.md).
 */
export async function ssoDomainOf(
  ctx: QueryCtx,
  userId: string,
  enforced: string[],
  attestedEmail?: string,
): Promise<string | null> {
  if (enforced.length === 0) return null;
  if ((await instanceMember(ctx, userId))?.role === "owner") return null;
  const [username, verified, scim] = await Promise.all([
    ctx.runQuery(components.authUsername.public.getUsername, { userId }),
    verifiedEmails(ctx, userId),
    ctx.db
      .query("scimUsers")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .unique(),
  ]);
  const names = [
    attestedEmail,
    username,
    scim?.userName,
    ...verified,
    ...(scim?.emails ?? []).map((email) => email.value),
  ];
  for (const name of names) {
    const domain = name ? emailDomain(name) : null;
    if (domain && enforced.includes(domain)) return domain;
  }
  return null;
}

/**
 * Called by `users.onSignIn` for every sign-in of every method. Refuses deactivated users, and
 * any method but SSO for people a connection requires SSO for (`ssoDomainOf`).
 *
 * A brand-new username + password (or passkey) account has no username yet when this runs (the
 * method sets it after the session is minted), so `endSessionsOf` checks it right after.
 */
export async function assertSignInAllowed(
  ctx: MutationCtx,
  userId: string,
  method: string,
  attestedEmail: string | undefined,
): Promise<void> {
  const member = await instanceMember(ctx, userId);
  if (member?.deactivatedAt !== undefined) {
    fail("FORBIDDEN", "This account is deactivated. Ask an administrator to reactivate it.", {
      reason: "ACCOUNT_DEACTIVATED",
    });
  }
  if (method === METHOD_NAME) return;
  const enforced = await enforcedDomains(ctx);
  if (enforced.length === 0) return;
  const domain = await ssoDomainOf(ctx, userId, enforced, attestedEmail);
  if (domain) {
    fail("FORBIDDEN", `${domain} accounts sign in with single sign-on (“Sign in with SSO”).`, {
      reason: "SSO_REQUIRED",
      domain,
    });
  }
  if (method === "usernamePassword" || method === "usernamePasskey") {
    const username = await ctx.runQuery(components.authUsername.public.getUsername, { userId });
    if (username === null) {
      await ctx.scheduler.runAfter(0, internal.sso.endSessionsOf, { userId, domains: enforced });
    }
  }
}

/**
 * Ends the user's sessions that didn't start with SSO. Sessions don't say how they started, but
 * an SSO sign-in writes its audit entry in the transaction that creates its session.
 */
export async function revokeOtherSessions(ctx: MutationCtx, userId: string): Promise<void> {
  const sessions = await ctx.runQuery(components.auth.public.listSessions, { userId });
  if (sessions.length === 0) return;
  const entries = await ctx.db
    .query("instanceAuditLog")
    .withIndex("by_actor", (q) => q.eq("actorId", userId))
    .filter((q) =>
      q.or(q.eq(q.field("action"), "sso.signIn"), q.eq(q.field("details.source"), "sso")),
    )
    .collect();
  const others = sessions.filter(
    ({ creationTime }) =>
      !entries.some((entry) => Math.abs(entry._creationTime - creationTime) < SAME_SIGN_IN_MS),
  );
  await ctx.runMutation(components.auth.public.revokeSessions, {
    sessionIds: others.map((session) => session.sessionId),
  });
}
