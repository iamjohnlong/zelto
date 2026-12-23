import { type AppSdk, type ConnectOptions } from "./client.js";
import type { JsonObject, JsonValue, Theme } from "./protocol.js";
/** The SDK once the Studio has answered; null while connecting (or outside the Studio). */
export declare function useAppSdk(options?: ConnectOptions): AppSdk | null;
/** The field's value and a setter (field locations); null until connected. */
export declare function useFieldValue<T extends JsonValue = JsonValue>(sdk: AppSdk | null): [T | null, (value: T) => Promise<void>];
/** The field's validation errors and whether it's disabled (field locations). */
export declare function useFieldState(sdk: AppSdk | null): {
    errors: string[];
    disabled: boolean;
};
/**
 * The open entry's data (API values by apiId), live as it's edited. Empty without an open entry
 * or the `content:read` scope.
 */
export declare function useEntryData(sdk: AppSdk | null): JsonObject;
/** The installation's config. */
export declare function useConfig(sdk: AppSdk | null): JsonObject;
/** The Studio's theme, to match it. */
export declare function useTheme(sdk: AppSdk | null): Theme;
/** The locale being edited. */
export declare function useLocale(sdk: AppSdk | null): string | null;
/** Keeps the frame as tall as the page while mounted. */
export declare function useAutoResize(sdk: AppSdk | null): void;
