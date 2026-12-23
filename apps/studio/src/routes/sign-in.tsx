import { useQuery } from "@tanstack/solid-query";
import { createFileRoute, useNavigate } from "@tanstack/solid-router";
import {
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
} from "@ui-sdk/solid/segmented-control";
import {
  convexQuery,
  createPasskey,
  getPasskey,
  passkeysSupported,
  useConvex,
  useConvexAuth,
} from "@zelto/convex-solid";
import { signInPanel } from "@zelto/core";
import { Button, Icon, type IconName, PasswordField, TextField } from "@zelto/ui";
import { createEffect, createSignal, For, Loading, onSettled, Show } from "solid-js";
import { z } from "zod";
import {
  describeAuthError,
  isPasskeyCancel,
  OAUTH_PROVIDERS,
  type OAuthProvider,
} from "~/components/auth/providers";
import { SsoSignIn } from "~/components/auth/SsoSignIn";
import { BrandLogo } from "~/components/branding/BrandLogo";
import { ZeltoMark } from "~/components/branding/ZeltoMark";
import { t } from "~/i18n";
import { Trans } from "~/i18n/Trans";
import { DEFAULT_PRODUCT_NAME, productName, studioTheme } from "~/lib/branding";
import { api } from "~/lib/convex";
import { toAppError } from "~/lib/errors";
import { createForm } from "~/lib/form";
import { localPath } from "~/lib/localPath";

/** Only paths inside the Studio, so a crafted link can't send people elsewhere after sign-in. */
const searchSchema = z.object({
  redirect: z.string().optional().transform(localPath).catch(undefined),
});

export const Route = createFileRoute("/sign-in")({
  ssr: false,
  validateSearch: searchSchema,
  component: SignInPage,
});

const credentialsSchema = z.object({
  username: z
    .string()
    .trim()
    .min(3, { error: () => t("signIn.useAtLeast3Characters") }),
  password: z.string().min(8, { error: () => t("signIn.useAtLeast8Characters") }),
});

type Mode = "signIn" | "signUp";

/** Emailed links always land on /sign-in; this keeps where the person was going (invites). */
const EMAIL_LINK_DESTINATION_KEY = "zelto:auth:emailLinkDestination";

/** The invitation secret of an `/invite/<secret>` path, which sign-ups present (docs/AUTH.md). */
function inviteOf(path: string | null | undefined): string | undefined {
  const match = path?.match(/^\/invite\/([^/?#]+)/);
  return match?.[1] ? decodeURIComponent(match[1]) : undefined;
}

/** The `invite` argument of the sign-up and sign-in mutations, when there is one. */
function inviteArgs(invite: string | undefined): { invite?: string } {
  return invite ? { invite } : {};
}

const errorClass =
  "flex items-start gap-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-[0.8125rem] text-red-700 dark:border-red-500/30 dark:bg-red-500/10 dark:text-red-300";

function SignInPage() {
  const auth = useConvexAuth();
  const convex = useConvex();
  const navigate = useNavigate();
  const search = Route.useSearch();
  const [linkDestination, setLinkDestination] = createSignal<string | null>(null);
  const destination = () => linkDestination() ?? search().redirect ?? "/projects";
  const invited = () => search().redirect?.startsWith("/invite/") ?? false;
  const invite = () => inviteOf(search().redirect);
  const [mode, setMode] = createSignal<Mode>("signIn");
  const [setupCode, setSetupCode] = createSignal("");
  const [formError, setFormError] = createSignal("");
  /** What a sign-up presents: the invitation, and the code the install's first account needs. */
  const signupArgs = () => ({
    ...inviteArgs(invite()),
    ...(setupCode().trim() ? { setupCode: setupCode().trim() } : {}),
  });
  /** Which non-form action is running: a passkey ceremony or a returning redirect. */
  const [busy, setBusy] = createSignal<"passkey" | "redirect" | null>(null);
  // Someone already signed in goes straight on, once a returning email link (which may link
  // an address to them) has finished.
  createEffect(
    () => auth.isAuthenticated() && busy() !== "redirect",
    (authenticated) => {
      if (authenticated) void navigate({ href: destination() });
    },
  );

  // Back from an OAuth provider, or opened from an emailed link: finish that sign-in.
  onSettled(() => {
    setBusy("redirect");
    const stored = localStorage.getItem(EMAIL_LINK_DESTINATION_KEY);
    void auth
      .completeRedirect(api.auth.signInWithEmailMagicLink, inviteArgs(inviteOf(stored)))
      .then((result) => {
        if (result.status === "complete" && stored) {
          localStorage.removeItem(EMAIL_LINK_DESTINATION_KEY);
          setLinkDestination(stored);
        }
        if (result.status === "error") setFormError(describeAuthError({ error: result.error }));
      })
      .catch((error: unknown) => setFormError(toAppError(error).message))
      .finally(() => setBusy(null));
  });

  const form = createForm({
    defaultValues: { username: "", password: "" },
    schema: credentialsSchema,
    onSubmit: async (values) => {
      setFormError("");
      try {
        const result =
          mode() === "signUp"
            ? await auth.signIn(api.auth.signUpWithUsernamePassword, {
                ...values,
                ...signupArgs(),
              })
            : await auth.signIn(api.auth.signInWithUsernamePassword, values);
        // Once the session is in, the effect above moves on.
        if (result.status === "complete") return;
        setFormError(describeAuthError(result.userError));
      } catch (error) {
        setFormError(toAppError(error).message);
      }
    },
  });

  /** Signs in with any passkey of this site, or creates an account with a new one. */
  const continueWithPasskey = async () => {
    setFormError("");
    const username = form.values().username.trim();
    if (mode() === "signUp" && username.length < 3) {
      setFormError(t("signIn.pickAUsernameAtLeast3"));
      return;
    }
    setBusy("passkey");
    try {
      if (mode() === "signIn") {
        const { options } = await convex.mutation(
          api.auth.startAutofillSignInWithUsernamePasskey,
          {},
        );
        const response = await getPasskey(options);
        const result = await auth.signIn(api.auth.finishSignInWithUsernamePasskey, { response });
        if (result.status === "error") setFormError(describeAuthError(result.userError));
        return;
      }
      const start = await convex.mutation(api.auth.startSignInWithUsernamePasskey, {
        username,
        ...signupArgs(),
      });
      if (!start.success) return setFormError(describeAuthError(start.userError));
      if (start.step === "authenticate") {
        return setFormError(describeAuthError({ error: "USERNAME_TAKEN" }));
      }
      const response = await createPasskey(start.options);
      const result = await auth.signIn(api.auth.finishSignUpWithUsernamePasskey, {
        username,
        response,
        ...signupArgs(),
      });
      if (result.status === "error") setFormError(describeAuthError(result.userError));
    } catch (error) {
      if (!isPasskeyCancel(error)) setFormError(toAppError(error).message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <main class="grid min-h-screen bg-canvas lg:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)]">
      <BrandPanel />
      <div class="flex items-center justify-center px-6 py-12">
        <div class="flex w-full max-w-[22rem] flex-col gap-7">
          <div class="flex flex-col gap-5">
            <span class="flex items-center gap-2.5 lg:hidden">
              <BrandLogo class="size-8">
                <ZeltoMark class="size-8" />
              </BrandLogo>
              <span class="text-[0.9375rem] font-semibold tracking-tight">
                {t("signIn.studio", { productName: productName() })}
              </span>
            </span>
            <div class="flex flex-col gap-1.5">
              <h1 class="text-2xl font-semibold tracking-tight">
                {mode() === "signIn" ? t("signIn.welcomeBack") : t("signIn.createYourAccount")}
              </h1>
              <p class="text-sm text-muted">
                {invited()
                  ? t("signIn.signInOrCreateAnAccount")
                  : mode() === "signIn"
                    ? t("signIn.signInToYourWorkspaceTo")
                    : t("signIn.pickAUsernameAndPasswordTo")}
              </p>
            </div>
          </div>
          <Show when={invited()}>
            <p class="flex items-center gap-2.5 rounded-lg border border-indigo-200 bg-brand-soft px-3 py-2.5 text-[0.8125rem] text-indigo-800 dark:border-indigo-500/30 dark:text-indigo-200">
              <Icon name="send" class="size-4 shrink-0" />
              {t("signIn.youveBeenInvitedToAProject")}
            </p>
          </Show>
          <div class="flex flex-col gap-5 rounded-xl border border-line bg-surface p-6 shadow-sm">
            <form
              class="flex flex-col gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                void form.submit();
              }}
            >
              <Loading fallback={null}>
                <ModeChoice
                  mode={mode()}
                  invited={invited()}
                  onModeChange={(value) => {
                    setMode(value);
                    setFormError("");
                  }}
                />
              </Loading>
              <TextField
                label={t("signIn.username")}
                name="username"
                autocomplete="username webauthn"
                value={form.values().username}
                onValueChange={(value) => form.setValue("username", value)}
                error={form.errors().username}
              />
              <PasswordField
                label={t("signIn.password")}
                name="password"
                autocomplete={mode() === "signUp" ? "new-password" : "current-password"}
                value={form.values().password}
                onValueChange={(value) => form.setValue("password", value)}
                error={form.errors().password}
              />
              <Show when={mode() === "signUp"}>
                <Loading fallback={null}>
                  <SetupCodeField value={setupCode()} onValueChange={setSetupCode} />
                </Loading>
              </Show>
              <Show when={formError()}>
                <p role="alert" class={errorClass}>
                  <Icon name="x" class="mt-0.5 size-3.5 shrink-0" />
                  {formError()}
                </p>
              </Show>
              <Button
                type="submit"
                variant="solid"
                disabled={form.isSubmitting() || busy() !== null}
                class="mt-1 w-full"
              >
                {busy() === "redirect"
                  ? t("signIn.checking")
                  : form.isSubmitting()
                    ? mode() === "signIn"
                      ? t("signIn.signingIn")
                      : t("signIn.creatingAccount")
                    : mode() === "signIn"
                      ? t("signIn.signIn")
                      : t("signIn.createAccount")}
              </Button>
            </form>
            <div class="flex items-center gap-3 text-xs text-muted" aria-hidden="true">
              <Trans message="signIn.or" values={{ span: <span class="h-px flex-1 bg-line" /> }} />
            </div>
            <div class="flex flex-col gap-2">
              <Show when={passkeysSupported()}>
                <Button
                  class="w-full"
                  disabled={busy() !== null}
                  onClick={() => void continueWithPasskey()}
                >
                  <Icon name="key" class="size-4" />
                  {busy() === "passkey"
                    ? t("signIn.waitingForYourPasskey")
                    : mode() === "signIn"
                      ? t("signIn.signInWithAPasskey")
                      : t("signIn.createAccountWithAPasskey")}
                </Button>
              </Show>
              <Loading fallback={null}>
                <OtherMethods
                  disabled={busy() !== null}
                  destination={destination()}
                  invite={invite()}
                  onError={setFormError}
                />
              </Loading>
            </div>
          </div>
          <p class="text-center text-xs text-muted">
            {productName() === DEFAULT_PRODUCT_NAME
              ? t("signIn.zeltoIsOpenSourceAndSelf")
              : t("signIn.poweredByZeltoOpenSourceAnd")}
          </p>
        </div>
      </div>
    </main>
  );
}

/**
 * Sign in or create an account. Creating one is offered only when the sign-up policy allows it
 * (docs/AUTH.md): open sign-ups, the install's first account, or an invitation link.
 */
function ModeChoice(props: { mode: Mode; invited: boolean; onModeChange: (mode: Mode) => void }) {
  const policy = useQuery(() => convexQuery(api.instance.signupPolicy, {}));
  const canSignUp = () =>
    props.invited || policy.data.signups === "open" || policy.data.firstAccount;
  // A hidden "Create account" can't stay chosen.
  createEffect(canSignUp, (allowed) => {
    if (!allowed && props.mode === "signUp") props.onModeChange("signIn");
  });
  return (
    <Show
      when={canSignUp()}
      fallback={
        <p class="text-[0.8125rem] text-muted">{t("signIn.accountsAreCreatedFromAnInvitation")}</p>
      }
    >
      <SegmentedControl<Mode>
        aria-label={t("common.account")}
        value={props.mode}
        onValueChange={(value) => {
          if (value) props.onModeChange(value);
        }}
      >
        <SegmentedControlIndicator />
        <SegmentedControlItem value="signIn">{t("signIn.signIn")}</SegmentedControlItem>
        <SegmentedControlItem value="signUp">{t("signIn.createAccount")}</SegmentedControlItem>
      </SegmentedControl>
    </Show>
  );
}

/** The code the install's first account needs, on a deployment that sets one (docs/AUTH.md). */
function SetupCodeField(props: { value: string; onValueChange: (value: string) => void }) {
  const policy = useQuery(() => convexQuery(api.instance.signupPolicy, {}));
  return (
    <Show when={policy.data.setupCode}>
      <TextField
        label={t("signIn.setupCode")}
        description={t("signIn.theFirstAccountNeedsTheSetupCode")}
        name="setupCode"
        autocomplete="off"
        value={props.value}
        onValueChange={props.onValueChange}
      />
    </Show>
  );
}

/**
 * The OAuth providers, SSO and the email link: only those the deployment has configured. None can
 * create the first account of an install that needs a setup code.
 */
function OtherMethods(props: {
  disabled: boolean;
  destination: string;
  /** The invitation the person came from: an OAuth sign-in may create their account with it. */
  invite: string | undefined;
  onError: (message: string) => void;
}) {
  const auth = useConvexAuth();
  const methods = useQuery(() => convexQuery(api.auth.methods, {}));
  const policy = useQuery(() => convexQuery(api.instance.signupPolicy, {}));
  const providers = () => OAUTH_PROVIDERS.filter((provider) => methods.data[provider.key]);
  const [email, setEmail] = createSignal("");
  const [sentTo, setSentTo] = createSignal<string | null>(null);
  const [sending, setSending] = createSignal(false);

  const continueWith = async (provider: OAuthProvider) => {
    props.onError("");
    try {
      // Back to this page (with its ?redirect), where the callback is finished.
      const url = await auth.startOAuth(
        provider.start,
        provider.complete,
        window.location.href,
        undefined,
        inviteArgs(props.invite),
      );
      window.location.assign(url);
    } catch (error) {
      props.onError(toAppError(error).message);
    }
  };

  const sendLink = async () => {
    props.onError("");
    setSending(true);
    try {
      localStorage.setItem(EMAIL_LINK_DESTINATION_KEY, props.destination);
      const result = await auth.sendEmailLink(api.auth.sendEmailMagicLink, email().trim());
      if (result.success) setSentTo(email().trim());
      else props.onError(describeAuthError(result.userError));
    } catch (error) {
      props.onError(toAppError(error).message);
    } finally {
      setSending(false);
    }
  };

  return (
    <Show
      when={!policy.data.setupCode}
      fallback={
        <p class="text-[0.8125rem] text-muted">{t("signIn.otherMethodsWorkOnceTheFirst")}</p>
      }
    >
      <Show when={providers().length > 0}>
        <div class={`grid gap-2 ${providers().length > 1 ? "grid-cols-2" : "grid-cols-1"}`}>
          <For each={providers()}>
            {(provider) => (
              <Button
                class="w-full"
                disabled={props.disabled}
                onClick={() => void continueWith(provider)}
              >
                {provider.mark()}
                <span class="sr-only">{t("signIn.continueWith")}</span>
                {provider.label}
              </Button>
            )}
          </For>
        </div>
      </Show>
      <Show when={methods.data.sso}>
        <SsoSignIn disabled={props.disabled} onError={props.onError} />
      </Show>
      <Show when={methods.data.emailLink}>
        <Show
          when={sentTo()}
          fallback={
            <form
              class="mt-2 flex flex-col gap-2 border-t border-line pt-4"
              onSubmit={(event) => {
                event.preventDefault();
                void sendLink();
              }}
            >
              <TextField
                label={t("common.email")}
                name="email"
                type="email"
                autocomplete="email"
                placeholder="you@example.com"
                value={email()}
                onValueChange={setEmail}
              />
              <Button
                type="submit"
                class="w-full"
                disabled={props.disabled || sending() || !email().includes("@")}
              >
                <Icon name="send" class="size-4" />
                {sending() ? t("signIn.sending") : t("signIn.emailMeASignInLink")}
              </Button>
            </form>
          }
        >
          {(address) => (
            <p
              role="status"
              class="mt-2 flex items-start gap-2.5 rounded-lg border border-line bg-canvas px-3 py-2.5 text-[0.8125rem]"
            >
              <Icon name="inbox" class="mt-0.5 size-4 shrink-0 text-brand" />
              <span>
                <Trans
                  message="signIn.checkForASignInLink"
                  values={{ address: address() }}
                  tags={{ span: (children) => <span class="font-medium">{children}</span> }}
                />
              </span>
            </p>
          )}
        </Show>
      </Show>
    </Show>
  );
}

const HIGHLIGHTS: { icon: IconName; title: string; text: string }[] = [
  {
    icon: "layers",
    get title() {
      return t("signIn.modelAnything");
    },
    get text() {
      return t("signIn.schemaChangesAreReviewableChangesetsFrom");
    },
  },
  {
    icon: "zap",
    get title() {
      return t("signIn.liveByDefault");
    },
    get text() {
      return t("signIn.editsPresenceAndPreviewsUpdateIn");
    },
  },
  {
    icon: "globe",
    get title() {
      return t("signIn.everyFeatureFree");
    },
    get text() {
      return t("signIn.unlimitedLocalesStagesEnvironmentsAndRoles");
    },
  },
];

/**
 * The product side of the page on wide screens: the mark, what Zelto is, and why. Zelto's
 * purple by default; a theme's accent (docs/THEMING.md) recolours its glows, and its secondary
 * text is made as strong as that accent needs for 4.5:1 contrast (core `signInPanel`).
 */
function BrandPanel() {
  const panel = () => {
    const accent = studioTheme().accentColor;
    return accent ? signInPanel(accent) : null;
  };
  const muted = () => {
    const colors = panel();
    return colors ? { color: `rgb(255 255 255 / ${colors.mutedAlpha})` } : undefined;
  };
  const glows = () => {
    const colors = panel();
    if (!colors) return undefined;
    const glow = (percent: number) => `color-mix(in srgb, ${colors.glow} ${percent}%, transparent)`;
    return {
      "background-image": `radial-gradient(60rem 40rem at 0% 0%, ${glow(colors.glowAlpha * 100)}, transparent 60%), radial-gradient(40rem 30rem at 100% 100%, ${glow(30)}, transparent 60%)`,
    };
  };
  return (
    <aside class="relative hidden overflow-hidden border-e border-white/10 bg-zinc-950 text-white lg:flex lg:flex-col lg:justify-between lg:p-12">
      <div
        aria-hidden="true"
        class="pointer-events-none absolute inset-0 bg-[radial-gradient(60rem_40rem_at_0%_0%,rgb(99_102_241/0.45),transparent_60%),radial-gradient(40rem_30rem_at_100%_100%,rgb(168_85_247/0.35),transparent_60%)]"
        style={glows()}
      />
      <div
        aria-hidden="true"
        class="pointer-events-none absolute inset-0 [mask-image:radial-gradient(ellipse_at_center,black,transparent_75%)] bg-[linear-gradient(to_right,rgb(255_255_255/0.06)_1px,transparent_1px),linear-gradient(to_bottom,rgb(255_255_255/0.06)_1px,transparent_1px)] bg-[size:2.5rem_2.5rem]"
      />
      <span class="relative flex items-center gap-3">
        <BrandLogo class="size-9">
          <ZeltoMark class="size-9" onDark />
        </BrandLogo>
        <span class="flex flex-col leading-tight">
          <span class="font-semibold tracking-tight">{productName()}</span>
          <span class="text-xs text-white/60" style={muted()}>
            {t("common.studio")}
          </span>
        </span>
      </span>
      <div class="relative flex max-w-md flex-col gap-8">
        <div class="flex flex-col gap-3">
          <p class="text-[2rem] leading-tight font-semibold tracking-tight text-balance">
            {t("signIn.structuredContentComposedPieceByPiece")}
          </p>
          <p class="text-[0.9375rem] text-white/65" style={muted()}>
            {t("signIn.theOpenSourceHeadlessCmsOn")}
          </p>
        </div>
        <ul class="flex flex-col gap-4">
          <For each={HIGHLIGHTS}>
            {(item) => (
              <li class="flex gap-3">
                <span class="flex size-8 shrink-0 items-center justify-center rounded-lg bg-white/10 ring-1 ring-white/15 ring-inset">
                  <span class={panel() ? "flex" : "flex text-indigo-200"} style={muted()}>
                    <Icon name={item.icon} class="size-4" />
                  </span>
                </span>
                <span class="flex flex-col">
                  <span class="text-sm font-medium">{item.title}</span>
                  <span class="text-[0.8125rem] text-white/60" style={muted()}>
                    {item.text}
                  </span>
                </span>
              </li>
            )}
          </For>
        </ul>
      </div>
      <p class="relative text-xs text-white/45" style={muted()}>
        {t("signIn.mitLicensedBuiltOnConvex")}
      </p>
    </aside>
  );
}
