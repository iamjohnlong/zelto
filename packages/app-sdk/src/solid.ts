/**
 * Solid bindings: connect once, then read the field's value, the entry, the locale and the
 * theme as accessors that follow the Studio. Call them in a component or another owner; they
 * stop listening when it's disposed.
 *
 * ```tsx
 * const sdk = createAppSdk();
 * <Show when={sdk()}>{(sdk) => <Rating sdk={sdk()} />}</Show>
 * ```
 */
import { type Accessor, createSignal, onCleanup } from "solid-js";
import { type AppSdk, type ConnectOptions, connect } from "./client";
import type { EventName, JsonObject, JsonValue, Theme } from "./protocol";

/** The SDK once the Studio has answered; undefined while connecting (or outside the Studio). */
export function createAppSdk(options?: ConnectOptions): Accessor<AppSdk | undefined> {
  const [sdk, setSdk] = createSignal<AppSdk>();
  let live = true;
  connect(options).then(
    (connected) => {
      if (live) setSdk(() => connected);
      else connected.destroy();
    },
    () => undefined,
  );
  onCleanup(() => {
    live = false;
    sdk()?.destroy();
  });
  return sdk;
}

/** A value read from the SDK, read again after each `event`. */
function fromEvent<T>(sdk: AppSdk, event: EventName, read: () => T): Accessor<T> {
  const [version, setVersion] = createSignal(0);
  onCleanup(sdk.on(event, () => setVersion((current) => current + 1)));
  return () => {
    version();
    return read();
  };
}

/** The field's value and a setter (field locations). */
export function createFieldValue<T extends JsonValue = JsonValue>(
  sdk: AppSdk,
): [Accessor<T | null>, (value: T) => Promise<void>] {
  const field = sdk.field;
  if (!field) throw new Error("Not a field location");
  const value = fromEvent(sdk, "field.value", () => field.value() as T | null);
  return [value, (next) => field.setValue(next)];
}

/** The field's validation errors and whether it's disabled (field locations). */
export function createFieldState(sdk: AppSdk): {
  errors: Accessor<string[]>;
  disabled: Accessor<boolean>;
} {
  const field = sdk.field;
  if (!field) throw new Error("Not a field location");
  return {
    errors: fromEvent(sdk, "field.errors", () => field.errors()),
    disabled: fromEvent(sdk, "field.disabled", () => field.disabled()),
  };
}

/**
 * The open entry's data (API values by apiId), live as it's edited. Empty without an open entry
 * or the `content:read` scope.
 */
export function createEntryData(sdk: AppSdk): Accessor<JsonObject> {
  return fromEvent(sdk, "entry.data", () => sdk.entry?.data() ?? {});
}

/** The Studio's theme, to match it. */
export function createTheme(sdk: AppSdk): Accessor<Theme> {
  return fromEvent(sdk, "theme", () => sdk.theme());
}

/** The locale being edited. */
export function createLocale(sdk: AppSdk): Accessor<string> {
  return fromEvent(sdk, "locale", () => sdk.locale());
}

/** Keeps the frame as tall as the page until the owner is disposed. */
export function createAutoResize(sdk: AppSdk): void {
  onCleanup(sdk.autoResize());
}
