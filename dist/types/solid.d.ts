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
import { type Accessor } from "solid-js";
import { type AppSdk, type ConnectOptions } from "./client.js";
import type { JsonObject, JsonValue, Theme } from "./protocol.js";
/** The SDK once the Studio has answered; undefined while connecting (or outside the Studio). */
export declare function createAppSdk(options?: ConnectOptions): Accessor<AppSdk | undefined>;
/** The field's value and a setter (field locations). */
export declare function createFieldValue<T extends JsonValue = JsonValue>(sdk: AppSdk): [Accessor<T | null>, (value: T) => Promise<void>];
/** The field's validation errors and whether it's disabled (field locations). */
export declare function createFieldState(sdk: AppSdk): {
    errors: Accessor<string[]>;
    disabled: Accessor<boolean>;
};
/**
 * The open entry's data (API values by apiId), live as it's edited. Empty without an open entry
 * or the `content:read` scope.
 */
export declare function createEntryData(sdk: AppSdk): Accessor<JsonObject>;
/** The Studio's theme, to match it. */
export declare function createTheme(sdk: AppSdk): Accessor<Theme>;
/** The locale being edited. */
export declare function createLocale(sdk: AppSdk): Accessor<string>;
/** Keeps the frame as tall as the page until the owner is disposed. */
export declare function createAutoResize(sdk: AppSdk): void;
