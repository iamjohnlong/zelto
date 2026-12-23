/**
 * React bindings: connect once, then read the field's value, the entry, the config, the locale
 * and the theme as state that follows the Studio.
 *
 * ```tsx
 * const sdk = useAppSdk();
 * const [rating, setRating] = useFieldValue(sdk);
 * ```
 */
import { useEffect, useState, useSyncExternalStore } from "react";
import { type AppSdk, type ConnectOptions, connect } from "./client";
import type { JsonObject, JsonValue, Theme } from "./protocol";

/** The SDK once the Studio has answered; null while connecting (or outside the Studio). */
export function useAppSdk(options?: ConnectOptions): AppSdk | null {
  const [sdk, setSdk] = useState<AppSdk | null>(null);
  // Connects once: the options are read on mount.
  const [initial] = useState(options);
  useEffect(() => {
    let current: AppSdk | null = null;
    let live = true;
    connect(initial).then(
      (connected) => {
        if (live) {
          current = connected;
          setSdk(connected);
        } else connected.destroy();
      },
      () => undefined,
    );
    return () => {
      live = false;
      current?.destroy();
    };
  }, [initial]);
  return sdk;
}

const noop = () => () => undefined;

/** The field's value and a setter (field locations); null until connected. */
export function useFieldValue<T extends JsonValue = JsonValue>(
  sdk: AppSdk | null,
): [T | null, (value: T) => Promise<void>] {
  const value = useSyncExternalStore(
    sdk?.field ? (onChange) => sdk.on("field.value", onChange) : noop,
    () => (sdk?.field?.value() ?? null) as T | null,
  );
  const setValue = async (next: T) => {
    if (!sdk?.field) throw new Error("Not a field location");
    await sdk.field.setValue(next);
  };
  return [value, setValue];
}

/** The field's validation errors and whether it's disabled (field locations). */
export function useFieldState(sdk: AppSdk | null): { errors: string[]; disabled: boolean } {
  const errors = useSyncExternalStore(
    sdk?.field ? (onChange) => sdk.on("field.errors", onChange) : noop,
    () => sdk?.field?.errors() ?? EMPTY,
  );
  const disabled = useSyncExternalStore(
    sdk?.field ? (onChange) => sdk.on("field.disabled", onChange) : noop,
    () => sdk?.field?.disabled() ?? false,
  );
  return { errors, disabled };
}

const EMPTY: string[] = [];
const NO_DATA: JsonObject = {};

/**
 * The open entry's data (API values by apiId), live as it's edited. Empty without an open entry
 * or the `content:read` scope.
 */
export function useEntryData(sdk: AppSdk | null): JsonObject {
  return useSyncExternalStore(
    sdk?.entry ? (onChange) => sdk.on("entry.data", onChange) : noop,
    () => sdk?.entry?.data() ?? NO_DATA,
  );
}

/** The installation's config. */
export function useConfig(sdk: AppSdk | null): JsonObject {
  return sdk?.config ?? NO_DATA;
}

/** The Studio's theme, to match it. */
export function useTheme(sdk: AppSdk | null): Theme {
  return useSyncExternalStore(
    sdk ? (onChange) => sdk.on("theme", onChange) : noop,
    () => sdk?.theme() ?? "light",
  );
}

/** The locale being edited. */
export function useLocale(sdk: AppSdk | null): string | null {
  return useSyncExternalStore(
    sdk ? (onChange) => sdk.on("locale", onChange) : noop,
    () => sdk?.locale() ?? null,
  );
}

/** Keeps the frame as tall as the page while mounted. */
export function useAutoResize(sdk: AppSdk | null): void {
  useEffect(() => sdk?.autoResize(), [sdk]);
}
