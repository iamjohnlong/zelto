import type { JSX } from "@solidjs/web";
import { useQuery } from "@tanstack/solid-query";
import { createFileRoute, Navigate, Outlet, useLocation, useRouter } from "@tanstack/solid-router";
import { convexQuery, useConvexAuth, useConvexMutation } from "@zelto/convex-solid";
import {
  createEffect,
  createMemo,
  createSignal,
  Loading,
  Match,
  onSettled,
  Show,
  Switch,
} from "solid-js";
import { LanguageSync } from "~/components/account/LanguagePreference";
import { ShellSkeleton } from "~/components/Spinner";
import { t } from "~/i18n";
import { api } from "~/lib/convex";
import { registerWebMcp, setPageAgentRoutes } from "~/lib/pageAgent";
import { forgetPerson, rememberPerson } from "~/lib/session";

export const Route = createFileRoute("/_authed")({
  ssr: false,
  component: AuthedLayout,
});

/** Signed-in pages. Each renders its own frame (AppShell) with the sidebar that fits it. */
function AuthedLayout() {
  const auth = useConvexAuth();
  const location = useLocation();
  const router = useRouter();
  const wasSignedIn = createMemo<boolean>((before) => before === true || auth.isAuthenticated());
  const signedOut = () => !auth.isLoading() && !auth.isAuthenticated();
  // The session ended here: by signing out, in another tab, or because it was revoked or expired.
  // The page loads anew, so nothing the tab holds of this person is left for the next one.
  createEffect(
    () => signedOut() && wasSignedIn(),
    (ended) => {
      if (!ended) return;
      forgetPerson();
      const redirect = router.latestLocation.href;
      window.location.replace(router.buildLocation({ to: "/sign-in", search: { redirect } }).href);
    },
  );
  // The page agent asks more on the settings pages: it goes by the routes on screen.
  onSettled(() => {
    setPageAgentRoutes(() => router.state.matches.map((match) => match.routeId));
    return () => setPageAgentRoutes(null);
  });
  return (
    <Switch fallback={<ShellSkeleton />}>
      <Match when={signedOut() && !wasSignedIn()}>
        {/* Back here after signing in, e.g. to an invitation link. */}
        <Navigate to="/sign-in" search={{ redirect: location().href }} />
      </Match>
      <Match when={auth.isAuthenticated()}>
        <InstanceMember>
          <Outlet />
        </InstanceMember>
      </Match>
    </Switch>
  );
}

/**
 * Joins the install once per session; the first user becomes its owner. The pages wait until the
 * browser holds nothing of anyone else.
 */
function InstanceMember(props: { children: JSX.Element }) {
  const ensureMember = useConvexMutation(api.instance.ensureMember);
  const me = useQuery(() => convexQuery(api.instance.me, {}));
  const [ready, setReady] = createSignal(false);
  const [remembered, setRemembered] = createSignal(false);
  createEffect(
    () => (me.isSuccess ? me.data.userId : null),
    (userId) => {
      if (userId === null) return;
      if (rememberPerson(userId)) window.location.reload();
      else setRemembered(true);
    },
  );
  onSettled(() => {
    void ensureMember({}).then(() => setReady(true));
  });
  // AI-10: the page bridge's tools for the browser's own agent, where it has WebMCP.
  onSettled(() => registerWebMcp());
  return (
    <Show
      when={ready() && remembered()}
      fallback={<ShellSkeleton label={t("authed.joiningWorkspace")} />}
    >
      <Loading>
        <LanguageSync />
      </Loading>
      {props.children}
    </Show>
  );
}
