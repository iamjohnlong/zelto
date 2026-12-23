import { customCtx, customMutation, customQuery } from "convex-helpers/server/customFunctions";
import {
  type RLSConfig,
  wrapDatabaseReader,
  wrapDatabaseWriter,
} from "convex-helpers/server/rowLevelSecurity";
import {
  type MutationCtx,
  type QueryCtx,
  mutation as unguardedMutation,
  query as unguardedQuery,
} from "../_generated/server";
import { findToken } from "./apiTokens";
import { currentUserId } from "./auth";
import { RowLevelSecurity } from "./rls";
import { RLS_RULES } from "./rlsRules";

/**
 * The builders of every public query and mutation (SEC-13, docs/SECURITY.md). Their `ctx.db`
 * enforces the row-level security rules of lib/rlsRules.ts, as defense in depth under
 * `requirePermission`: rows of projects the caller can't reach are left out of reads, and
 * writing them throws. `ctx.rls` caches who the caller is and which projects they reach, so a
 * page of rows costs one membership lookup per project.
 *
 * Internal functions aren't wrapped. Clients can't call them; their callers authorized the work
 * (an HTTP route that verified a token, a mutation that scheduled a job, the auth callbacks).
 * Actions have no `ctx.db`.
 */

/** Rows of tables without a rule are unreachable (rls.test.ts checks every table has one). */
const CONFIG: RLSConfig = { defaultPolicy: "deny" };

/** A query ctx's row-level security; the `query` builder's, and a seam for tests. */
export function secureQueryCtx(ctx: QueryCtx) {
  const rls = new RowLevelSecurity({ db: ctx.db, identity: () => currentUserId(ctx), findToken });
  return { rls, db: wrapDatabaseReader(rls, ctx.db, RLS_RULES, CONFIG) };
}

/** A mutation ctx's row-level security; the `mutation` builder's, and a seam for tests. */
export function secureMutationCtx(ctx: MutationCtx) {
  const rls = new RowLevelSecurity({ db: ctx.db, identity: () => currentUserId(ctx), findToken });
  return { rls, db: wrapDatabaseWriter(rls, ctx.db, RLS_RULES, CONFIG) };
}

export const query = customQuery(unguardedQuery, customCtx(secureQueryCtx));
export const mutation = customMutation(unguardedMutation, customCtx(secureMutationCtx));

/**
 * Public functions that run without row-level security, each with why. They build with
 * `unguardedQuery`/`unguardedMutation`; rls.test.ts fails for any other use of those builders,
 * and for a module that imports `query` or `mutation` from `_generated/server`.
 */
export const RLS_EXEMPTIONS: Record<string, string> = {
  "auth.methods": "the sign-in page, signed out: whether any SSO connection is enabled",
  "sso.lookup": "the sign-in page, signed out: the SSO connection of an email's domain",
  "sso.start": "the sign-in page, signed out: starts an SSO sign-in (ssoAuthRequests)",
  "invitations.preview":
    "the invitee isn't a member yet: the invitation's secret, not membership, grants the read",
  "invitations.accept":
    "the invitee isn't a member yet: the invitation's secret lets them read it and join",
  "instance.signupPolicy":
    "the sign-in page, signed out: whether sign-ups are invite-only, and what the first account needs",
  "auth.signInWithUsernamePassword":
    "signing in, signed out: limits attempts by username, then runs the password method",
  "auth.resetPassword":
    "choosing a new password, signed out: the reset link's secret grants it for one account",
  "auth.startSignInWithUsernamePasskey":
    "signing up, signed out: checks the sign-up is allowed, then starts the passkey method's",
  "auth.signUpWithUsernamePassword":
    "signing up, signed out: grants the presented invitation, then runs the password method",
  "auth.finishSignUpWithUsernamePasskey":
    "signing up, signed out: grants the presented invitation, then runs the passkey method",
  "auth.completeSignInWithGithub":
    "signing in, signed out: grants the presented invitation, then finishes the GitHub sign-in",
  "auth.completeSignInWithGoogle":
    "signing in, signed out: grants the presented invitation, then finishes the Google sign-in",
  "auth.completeSignInWithDiscord":
    "signing in, signed out: grants the presented invitation, then finishes the Discord sign-in",
  "auth.completeSignInWithApple":
    "signing in, signed out: grants the presented invitation, then finishes the Apple sign-in",
  "auth.signInWithEmailMagicLink":
    "signing in, signed out: grants the presented invitation, then finishes the email link sign-in",
};

export { unguardedMutation, unguardedQuery };
