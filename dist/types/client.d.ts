/**
 * The app side of the protocol: `connect()` handshakes with the Studio and returns the SDK, which
 * holds the app's context, keeps it current from the host's events, and turns calls into
 * requests. Framework-agnostic; the React and Solid bindings build on it.
 */
import { type AppContext, type AppError, type DialogSize, type EventName, type Events, type FieldContext, type JsonObject, type JsonValue, type NavigateTarget, type Theme, type ToastTone, type Transport } from "./protocol.js";
/** A request the host refused or failed: `code` says why (FORBIDDEN, UNSUPPORTED, TIMEOUT…). */
export declare class AppRequestError extends Error {
    readonly code: string;
    constructor(error: AppError);
}
export interface ConnectOptions {
    /** How messages travel; the parent window by default. */
    transport?: Transport;
    /** How long to wait for the host, and for each request; 10 s by default. */
    timeoutMs?: number;
    /** Only accept a host on these origins (e.g. your Studio's); any by default. */
    hostOrigins?: string[];
}
/**
 * Messages to and from the parent window (the Studio). Until the host has answered, messages go
 * to any origin (they carry nothing private); after that, only to the host's.
 */
export declare function parentTransport(hostOrigins?: string[]): Transport;
type Listener<E extends EventName> = (payload: Events[E]) => void;
export interface AppSdk {
    /** Everything the host sent on start, kept current by its events. */
    readonly context: AppContext;
    readonly config: JsonObject;
    locale(): string;
    theme(): Theme;
    /** Calls `listener` on each `event` from the host; returns the unsubscribe. */
    on<E extends EventName>(event: E, listener: Listener<E>): () => void;
    /** Field and table-cell locations: the field's value, errors and state. */
    readonly field: {
        readonly definition: FieldContext;
        value(): JsonValue;
        errors(): string[];
        disabled(): boolean;
        /** Sets the field's value in the editor, which saves the draft. */
        setValue(value: JsonValue): Promise<void>;
    } | null;
    /** The open entry (field, sidebar and entry-action locations, and table cells). */
    readonly entry: {
        readonly id: string | null;
        readonly modelApiId: string;
        /** The entry's data, live as it's edited; undefined without the `content:read` scope. */
        data(): JsonObject | undefined;
        /** Fresh data from the editor; needs the `content:read` scope. */
        getData(): Promise<JsonObject>;
        /** Sets one field (by apiId); the editor saves the draft. */
        setField(field: string, value: JsonValue): Promise<void>;
    } | null;
    /** bulkAction: the selected entries. */
    readonly selection: {
        modelApiId: string;
        entryIds: string[];
    } | null;
    readonly dialog: {
        /** Params passed to `open`, when this frame is a dialog. */
        readonly params: JsonValue | undefined;
        /** Opens `path` of this app in a dialog; resolves with its result (null when dismissed). */
        open(path: string, options?: {
            title?: string;
            size?: DialogSize;
            params?: JsonValue;
        }): Promise<JsonValue>;
        /** In a dialog: closes it with `result`. */
        close(result?: JsonValue): Promise<void>;
    };
    toast(message: string, options?: {
        description?: string;
        tone?: ToastTone;
    }): Promise<void>;
    /** The entry picker; resolves with the chosen ids (empty when cancelled). */
    pickEntries(options?: {
        models?: string[];
        multiple?: boolean;
    }): Promise<string[]>;
    /** The asset picker; resolves with the chosen ids (empty when cancelled). */
    pickAssets(options?: {
        multiple?: boolean;
        mimeTypes?: string[];
    }): Promise<string[]>;
    navigate(target: NavigateTarget): Promise<void>;
    /** The Content and Management APIs, with a short-lived token for this app. */
    readonly api: {
        /** `fetch` for a path of the API (`/graphql`, `/rest/v1/…`); adds the token. */
        fetch(path: string, init?: RequestInit): Promise<Response>;
        /** Runs a GraphQL query; throws on errors. */
        graphql<T = JsonObject>(query: string, variables?: JsonObject): Promise<T>;
    };
    /** Sets the frame's height in pixels. */
    resize(height: number): Promise<void>;
    /** Keeps the frame as tall as the document; returns the stop function. */
    autoResize(): () => void;
    /** Stops listening to the host. */
    destroy(): void;
}
/** The SDK over `transport`, once the host has sent `context`. */
export declare function createAppClient(transport: Transport, context: AppContext, options?: {
    timeoutMs?: number;
}): AppSdk;
/**
 * Handshakes with the Studio: announces the app is ready and waits for its context. Rejects with
 * TIMEOUT when no host answers (e.g. the page was opened outside the Studio).
 */
export declare function connect(options?: ConnectOptions): Promise<AppSdk>;
export {};
