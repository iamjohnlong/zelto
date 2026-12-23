import type { JSX } from "@solidjs/web";
import type { OAuthCompleteRef, OAuthStartRef } from "@zelto/convex-solid";
import { t } from "~/i18n";
import { api } from "~/lib/convex";

/** The OAuth providers of convex/auth.ts, in the order the sign-in page lists them. */
export interface OAuthProvider {
  /** The key of `auth.methods` and the `method` of an identity. */
  key: "github" | "google" | "discord" | "apple";
  label: string;
  start: OAuthStartRef;
  complete: OAuthCompleteRef;
  mark: () => JSX.Element;
}

export const OAUTH_PROVIDERS: OAuthProvider[] = [
  {
    key: "github",
    label: "GitHub",
    start: api.auth.startSignInWithGithub,
    complete: api.auth.completeSignInWithGithub,
    mark: () => (
      <svg viewBox="0 0 16 16" aria-hidden="true" class="size-4 fill-current">
        <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0016 8c0-4.42-3.58-8-8-8z" />
      </svg>
    ),
  },
  {
    key: "google",
    label: "Google",
    start: api.auth.startSignInWithGoogle,
    complete: api.auth.completeSignInWithGoogle,
    mark: () => (
      <svg viewBox="0 0 24 24" aria-hidden="true" class="size-4">
        <path
          fill="#4285F4"
          d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.27-4.74 3.27-8.1z"
        />
        <path
          fill="#34A853"
          d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84A11 11 0 0 0 12 23z"
        />
        <path
          fill="#FBBC05"
          d="M5.84 14.1a6.6 6.6 0 0 1 0-4.2V7.06H2.18a11 11 0 0 0 0 9.88l3.66-2.84z"
        />
        <path
          fill="#EA4335"
          d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15A10.96 10.96 0 0 0 12 1 11 11 0 0 0 2.18 7.06l3.66 2.84C6.71 7.31 9.14 5.38 12 5.38z"
        />
      </svg>
    ),
  },
  {
    key: "discord",
    label: "Discord",
    start: api.auth.startSignInWithDiscord,
    complete: api.auth.completeSignInWithDiscord,
    mark: () => (
      <svg viewBox="0 0 24 24" aria-hidden="true" class="size-4 fill-[#5865F2]">
        <path d="M20.32 4.37a19.8 19.8 0 0 0-4.89-1.52.07.07 0 0 0-.08.04c-.21.38-.44.87-.61 1.25a18.27 18.27 0 0 0-5.49 0 12.64 12.64 0 0 0-.62-1.25.08.08 0 0 0-.08-.04 19.74 19.74 0 0 0-4.88 1.52.07.07 0 0 0-.03.03C.53 9.05-.32 13.58.1 18.06a.08.08 0 0 0 .03.06 19.9 19.9 0 0 0 5.99 3.03.08.08 0 0 0 .08-.03c.46-.63.87-1.3 1.23-1.99a.08.08 0 0 0-.04-.11 13.1 13.1 0 0 1-1.87-.89.08.08 0 0 1-.01-.13l.37-.29a.07.07 0 0 1 .08-.01c3.93 1.79 8.18 1.79 12.06 0a.07.07 0 0 1 .08.01l.37.29a.08.08 0 0 1-.01.13c-.6.35-1.22.65-1.87.89a.08.08 0 0 0-.04.11c.36.7.77 1.36 1.23 1.99a.08.08 0 0 0 .08.03 19.84 19.84 0 0 0 6-3.03.08.08 0 0 0 .03-.05c.5-5.18-.84-9.67-3.55-13.66a.06.06 0 0 0-.03-.03zM8.02 15.33c-1.18 0-2.16-1.09-2.16-2.42 0-1.33.96-2.42 2.16-2.42 1.21 0 2.18 1.1 2.16 2.42 0 1.33-.96 2.42-2.16 2.42zm7.97 0c-1.18 0-2.16-1.09-2.16-2.42 0-1.33.96-2.42 2.16-2.42 1.21 0 2.18 1.1 2.16 2.42 0 1.33-.95 2.42-2.16 2.42z" />
      </svg>
    ),
  },
  {
    key: "apple",
    label: "Apple",
    start: api.auth.startSignInWithApple,
    complete: api.auth.completeSignInWithApple,
    mark: () => (
      <svg viewBox="0 0 24 24" aria-hidden="true" class="size-4 fill-current">
        <path d="M16.37 12.9c-.03-2.6 2.12-3.85 2.22-3.91-1.21-1.77-3.09-2.01-3.76-2.04-1.6-.16-3.12.94-3.93.94-.81 0-2.06-.92-3.39-.89-1.74.03-3.35 1.01-4.25 2.57-1.81 3.14-.46 7.79 1.3 10.34.86 1.25 1.89 2.65 3.23 2.6 1.3-.05 1.79-.84 3.36-.84 1.57 0 2.01.84 3.38.81 1.4-.03 2.28-1.27 3.13-2.53.99-1.45 1.39-2.86 1.42-2.93-.03-.01-2.72-1.04-2.75-4.14zM13.8 5.27c.71-.87 1.2-2.07 1.06-3.27-1.03.04-2.28.69-3.02 1.55-.66.76-1.24 1.99-1.09 3.16 1.15.09 2.33-.58 3.05-1.44z" />
      </svg>
    ),
  },
];

/** Names for the sign-in methods an account can have, as the Account page lists them. */
export const METHOD_LABELS: Record<string, string> = {
  get usernamePassword() {
    return t("authProviders.usernameAndPassword");
  },
  get usernamePasskey() {
    return t("authProviders.passkey");
  },
  get emailMagicLink() {
    return t("authProviders.emailLink");
  },
  github: "GitHub",
  google: "Google",
  discord: "Discord",
  apple: "Apple",
  get sso() {
    return t("common.singleSignOn");
  },
};

/** Messages for the `userError` codes of every sign-in method. */
export function describeAuthError(error: { error: string } & Record<string, unknown>): string {
  switch (error.error) {
    case "USERNAME_TAKEN":
      return t("authProviders.thatUsernameIsAlreadyTaken");
    case "INVALID_CREDENTIALS":
      return t("authProviders.incorrectUsernameOrPassword");
    case "PASSWORD_TOO_SHORT":
      return t("authProviders.passwordMustBeAtLeastCharacters", {
        minimumLength: String(error.minimumLength),
      });
    case "PASSWORD_TOO_COMMON":
      return t("authProviders.thatPasswordIsTooCommonChoose");
    case "USERNAME_HAS_INVALID_CHARACTERS":
      return t("authProviders.theUsernameContainsCharactersThatArent");
    case "INVALID_RESET_LINK":
      return t("authProviders.thisResetLinkNoLongerWorks");
    case "RATE_LIMITED":
      return t("authProviders.tooManyAttemptsTryAgainIn");
    case "INVALID_EMAIL":
      return t("authProviders.enterAValidEmailAddress");
    case "ACCESS_DENIED":
      return t("authProviders.signInWasCancelledAtThe");
    case "EXPIRED":
    case "INVALID_CODE":
    case "INVALID_FLOW":
    case "INVALID_CHALLENGE":
    case "INCORRECT_CODE":
      return t("authProviders.thatSignInLinkHasExpired");
    case "OTHER_BROWSER":
      return t("authProviders.openTheSignInLinkIn");
    case "CHALLENGE_EXPIRED":
      return t("authProviders.thePasskeyPromptTimedOutTry");
    case "UNKNOWN_CREDENTIAL":
    case "PASSKEY_NOT_FOUND":
      return t("authProviders.thatPasskeyIsntRegisteredWithThis");
    case "LAST_PASSKEY":
      return t("authProviders.thisIsYourOnlyPasskeyAdd");
    case "TOO_MANY_PASSKEYS":
      return t("authProviders.youveReachedTheLimitOf20");
    case "PROTOCOL_ERROR":
      return t("authProviders.thePasskeyCouldntBeVerifiedTry");
    // Enterprise SSO (convex/lib/ssoHttp.ts, lib/sso.ts)
    case "INVALID_ID_TOKEN":
    case "TOKEN_EXCHANGE_FAILED":
    case "SSO_FAILED":
      return t("authProviders.yourIdentityProvidersResponseCouldntBe");
    case "EMAIL_NOT_VERIFIED":
      return t("authProviders.yourIdentityProviderDidntConfirmYour");
    case "DOMAIN_NOT_ALLOWED":
      return t("authProviders.thatEmailDomainIsntAllowedTo");
    case "ACCOUNT_DEACTIVATED":
      return t("authProviders.thisAccountIsDeactivatedAskAn");
    case "SSO_NOT_CONFIGURED":
      return t("authProviders.singleSignOnIsNoLonger");
    default:
      return t("authProviders.somethingWentWrongPleaseTryAgain");
  }
}

/** A WebAuthn prompt the person dismissed rejects with NotAllowedError; that is not an error. */
export function isPasskeyCancel(error: unknown): boolean {
  return error instanceof DOMException && error.name === "NotAllowedError";
}
