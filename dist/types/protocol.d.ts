import { type AppLocationType, type AppScope } from "./manifest.js";
export declare const PROTOCOL_VERSION = 1;
export declare const APP_SOURCE = "zelto-app";
export declare const HOST_SOURCE = "zelto-host";
export type JsonValue = string | number | boolean | null | JsonValue[] | {
    [key: string]: JsonValue;
};
export type JsonObject = {
    [key: string]: JsonValue;
};
/** Whether `value` is plain JSON, within size limits that keep a frame from flooding the host. */
export declare function isJsonValue(value: unknown, depth?: number): value is JsonValue;
export declare const isJsonObject: (value: unknown) => value is JsonObject;
export type Theme = "light" | "dark";
export declare const isTheme: (value: unknown) => value is Theme;
/** The field a field location edits (or a table cell shows). */
export interface FieldContext {
    apiId: string;
    displayName: string;
    type: string;
    list: boolean;
    required: boolean;
    localized: boolean;
    value: JsonValue;
    errors: string[];
    disabled: boolean;
}
/** What the app knows when it starts; sent with `init`. */
export interface AppContext {
    /** Ties requests to this frame's session; a reloaded frame gets a new one. */
    session: string;
    app: {
        id: string;
        name: string;
        installationId: string;
        config: JsonObject;
    };
    location: {
        type: AppLocationType;
        path: string;
    };
    project: {
        slug: string;
        name: string;
    };
    environment: {
        apiId: string;
    };
    locale: string;
    theme: Theme;
    /** What the app may do here: its scopes that the signed-in person also has. */
    scopes: AppScope[];
    /** field and fieldCell. */
    field?: FieldContext;
    /**
     * The entry open in the editor (field, sidebar, entryAction), or a cell's row. `data` is
     * empty without the `content:read` scope.
     */
    entry?: {
        id: string | null;
        modelApiId: string;
        data: JsonObject;
    };
    /** bulkAction: the selected entries. */
    selection?: {
        modelApiId: string;
        entryIds: string[];
    };
    /** A dialog's params, as passed to `dialog.open`. */
    dialog?: {
        params: JsonValue;
    };
}
export type NavigateTarget = {
    to: "entry";
    modelApiId: string;
    entryId: string;
} | {
    to: "model";
    modelApiId: string;
} | {
    to: "page";
};
export type ToastTone = "info" | "success" | "error";
export type DialogSize = "small" | "medium" | "large";
/** Each request method: its params and its result. */
export interface Methods {
    /** Sets the frame's height (field, sidebar, dashboard and dialog frames). */
    "frame.resize": {
        params: {
            height: number;
        };
        result: null;
    };
    /** field: sets the value, as the field's own editor would. */
    "field.setValue": {
        params: {
            value: JsonValue;
        };
        result: null;
    };
    /** The open entry's data (API values by field apiId), as it is in the editor. */
    "entry.getData": {
        params: Record<string, never>;
        result: {
            data: JsonObject;
        };
    };
    /** Sets one field of the open entry; the editor saves the draft as if typed. */
    "entry.setField": {
        params: {
            field: string;
            value: JsonValue;
        };
        result: null;
    };
    /** Opens a page of the app in a dialog; resolves with what it closes with. */
    "dialog.open": {
        params: {
            path: string;
            title?: string;
            size?: DialogSize;
            params?: JsonValue;
        };
        result: {
            result: JsonValue;
        };
    };
    /** In a dialog: closes it, handing `result` to the opener. */
    "dialog.close": {
        params: {
            result?: JsonValue;
        };
        result: null;
    };
    "toast.show": {
        params: {
            message: string;
            description?: string;
            tone?: ToastTone;
        };
        result: null;
    };
    /** Opens the entry picker; resolves with the chosen ids, empty when cancelled. */
    "picker.entry": {
        params: {
            models?: string[];
            multiple?: boolean;
        };
        result: {
            entryIds: string[];
        };
    };
    /** Opens the asset picker; resolves with the chosen ids, empty when cancelled. */
    "picker.asset": {
        params: {
            multiple?: boolean;
            mimeTypes?: string[];
        };
        result: {
            assetIds: string[];
        };
    };
    navigate: {
        params: NavigateTarget;
        result: null;
    };
    /** A short-lived Content API token for the app in this environment. */
    "api.session": {
        params: Record<string, never>;
        result: {
            url: string;
            token: string;
            expiresAt: number;
        };
    };
}
export type Method = keyof Methods;
export type MethodParams<M extends Method> = Methods[M]["params"];
export type MethodResult<M extends Method> = Methods[M]["result"];
/** Events the host pushes, and their payloads. */
export interface Events {
    "field.value": {
        value: JsonValue;
    };
    "field.errors": {
        errors: string[];
    };
    "field.disabled": {
        disabled: boolean;
    };
    "entry.data": {
        data: JsonObject;
    };
    locale: {
        locale: string;
    };
    theme: {
        theme: Theme;
    };
}
export type EventName = keyof Events;
/** The scope the open entry's data needs, in the context, in `entry.data` events and on request. */
export declare const ENTRY_DATA_SCOPE: AppScope;
/** The scope a method needs; methods not listed need none. */
export declare const METHOD_SCOPES: Partial<Record<Method, AppScope>>;
export interface AppError {
    /** INVALID_REQUEST, UNSUPPORTED, FORBIDDEN, NOT_FOUND, FAILED, TIMEOUT, or the host's own. */
    code: string;
    message: string;
}
export type AppMessage = {
    type: "ready";
    nonce: string;
} | {
    type: "request";
    session: string;
    id: string;
    method: Method;
    params: unknown;
};
export type HostMessage = {
    type: "init";
    nonce: string;
    context: AppContext;
} | {
    type: "response";
    session: string;
    id: string;
    ok: true;
    result: JsonValue;
} | {
    type: "response";
    session: string;
    id: string;
    ok: false;
    error: AppError;
} | {
    type: "event";
    session: string;
    event: EventName;
    payload: unknown;
};
/** A request's params checked for its method, or null when they don't fit. */
export declare function parseParams<M extends Method>(method: M, params: unknown): MethodParams<M> | null;
/** An event's payload checked for its name, or null when it doesn't fit. */
export declare function parseEvent<E extends EventName>(event: E, payload: unknown): Events[E] | null;
/** The context in an `init` message, or null when it isn't a valid one. */
export declare function parseContext(value: unknown): AppContext | null;
/** A message from an app, or null when `data` isn't a valid one. Params are checked later, by
 * method (`parseParams`), so an unknown method still gets an error response. */
export declare function parseAppMessage(data: unknown): AppMessage | null;
/** A message from the host, or null when `data` isn't a valid one. */
export declare function parseHostMessage(data: unknown): HostMessage | null;
/** `message` in its envelope, ready for postMessage. */
export declare const appEnvelope: (message: AppMessage) => {
    type: "ready";
    nonce: string;
    source: string;
    version: number;
} | {
    type: "request";
    session: string;
    id: string;
    method: Method;
    params: unknown;
    source: string;
    version: number;
};
export declare const hostEnvelope: (message: HostMessage) => {
    type: "init";
    nonce: string;
    context: AppContext;
    source: string;
    version: number;
} | {
    type: "response";
    session: string;
    id: string;
    ok: true;
    result: JsonValue;
    source: string;
    version: number;
} | {
    type: "response";
    session: string;
    id: string;
    ok: false;
    error: AppError;
    source: string;
    version: number;
} | {
    type: "event";
    session: string;
    event: EventName;
    payload: unknown;
    source: string;
    version: number;
};
/** How messages travel: a window pair in the browser, an in-memory pair in tests. */
export interface Transport {
    post(message: unknown): void;
    /** Calls `handler` with each message received; returns the unsubscribe. */
    listen(handler: (data: unknown) => void): () => void;
}
/** A random id for nonces, sessions and request ids. */
export declare function randomId(length?: number): string;
