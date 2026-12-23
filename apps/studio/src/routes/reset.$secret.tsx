import { createFileRoute, Link } from "@tanstack/solid-router";
import { useConvexMutation } from "@zelto/convex-solid";
import { Button, Icon, PasswordField } from "@zelto/ui";
import { createSignal, Show } from "solid-js";
import { describeAuthError } from "~/components/auth/providers";
import { BrandLogo } from "~/components/branding/BrandLogo";
import { ZeltoMark } from "~/components/branding/ZeltoMark";
import { FormError } from "~/components/settings/parts";
import { t } from "~/i18n";
import { api } from "~/lib/convex";
import { toAppError } from "~/lib/errors";

export const Route = createFileRoute("/reset/$secret")({
  ssr: false,
  component: ResetPasswordPage,
});

/** Where a password reset link lands (docs/AUTH.md): sets a new password, and signs nobody in. */
function ResetPasswordPage() {
  const params = Route.useParams();
  const resetPassword = useConvexMutation(api.auth.resetPassword);
  const [password, setPassword] = createSignal("");
  const [error, setError] = createSignal<string | null>(null);
  const [saving, setSaving] = createSignal(false);
  const [done, setDone] = createSignal(false);

  const onSubmit = async (event: SubmitEvent) => {
    event.preventDefault();
    setError(null);
    setSaving(true);
    try {
      const result = await resetPassword({ secret: params().secret, password: password() });
      if (result.success) setDone(true);
      else setError(describeAuthError(result.userError));
    } catch (cause) {
      setError(toAppError(cause).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <main class="flex min-h-screen items-center justify-center bg-canvas px-6 py-12">
      <div class="flex w-full max-w-[22rem] flex-col gap-7">
        <div class="flex flex-col gap-5">
          <BrandLogo class="size-8">
            <ZeltoMark class="size-8" />
          </BrandLogo>
          <div class="flex flex-col gap-1.5" role="status">
            <h1 class="text-2xl font-semibold tracking-tight">
              {done() ? t("resetPassword.passwordChanged") : t("resetPassword.chooseANewPassword")}
            </h1>
            <p class="text-sm text-muted">
              {done()
                ? t("resetPassword.signInWithIt")
                : t("resetPassword.youAreSignedOutElsewhere")}
            </p>
          </div>
        </div>
        <Show
          when={!done()}
          fallback={
            <Button variant="solid" render={(attributes) => <Link {...attributes} to="/sign-in" />}>
              {t("signIn.signIn")}
              <Icon name="arrowRight" />
            </Button>
          }
        >
          <form
            class="flex flex-col gap-4 rounded-xl border border-line bg-surface p-6 shadow-sm"
            onSubmit={(event) => void onSubmit(event)}
          >
            <PasswordField
              label={t("account.newPassword")}
              name="password"
              autocomplete="new-password"
              required
              value={password()}
              onValueChange={setPassword}
            />
            <FormError message={error()} />
            <Button type="submit" variant="solid" disabled={saving()}>
              {saving() ? t("resetPassword.saving") : t("resetPassword.setPassword")}
            </Button>
          </form>
        </Show>
      </div>
    </main>
  );
}
