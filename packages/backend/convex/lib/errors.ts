import { ConvexError, type Value } from "convex/values";

export type ErrorCode =
  | "UNAUTHENTICATED"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "CONFLICT"
  | "INVALID_SCHEMA"
  | "STALE_CHANGESET"
  | "CONFIRMATION_REQUIRED"
  | "VALIDATION_FAILED"
  | "UNIQUE_VIOLATION"
  | "SINGLETON_EXISTS"
  | "LOCALE_IN_USE"
  | "DOCUMENT_TOO_LARGE"
  | "CONTENT_FROZEN"
  | "WORKFLOW_LOCKED"
  | "WORKFLOW_REQUIRED"
  /** AI budgets (lib/aiBudgets.ts): details `{scope, limit, used, resetsAt}`. */
  | "BUDGET_EXCEEDED"
  /** Too many AI requests a minute: details `{scope: "rate", retryAfterMs, resetsAt}`. */
  | "RATE_LIMITED"
  /** Variants (lib/variants.ts): the entry has as many variants as its environment allows. */
  | "VARIANT_LIMIT"
  /** A translation connector (DeepL, Google, a webhook) failed (lib/machineTranslation.ts). */
  | "CONNECTOR_FAILED"
  /** The sign-up policy (lib/signups.ts) refused to create a new account. */
  | "SIGNUPS_CLOSED"
  /** The install's first account needs `ZELTO_SETUP_TOKEN` (lib/signups.ts). */
  | "SETUP_CODE_REQUIRED"
  /** `ZELTO_SETUP_TOKEN` is shorter than 16 characters (lib/signups.ts). */
  | "SETUP_CODE_TOO_SHORT";

export interface ErrorData {
  code: ErrorCode;
  message: string;
  details?: Value;
}

/** Throws the structured error every public function uses; clients switch on `data.code`. */
export function fail(code: ErrorCode, message: string, details?: Value): never {
  const data: ErrorData = details === undefined ? { code, message } : { code, message, details };
  throw new ConvexError(data as unknown as Value);
}

/** Fails with VALIDATION_FAILED, listing every issue (path, code, message) in `details.errors`. */
export function failValidation(
  errors: { path: string; code: string; message: string }[],
  extra: Record<string, string> = {},
): never {
  fail("VALIDATION_FAILED", errors[0]?.message ?? "The entry is invalid", {
    ...extra,
    errors: errors.map((error) => ({ ...error })),
  });
}
