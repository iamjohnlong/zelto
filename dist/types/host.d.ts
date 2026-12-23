/**
 * The host side of the protocol, for the Studio (and for tests, with a fake transport): answers
 * the app's handshake with its context, checks every request (method, params, scope) before a
 * handler sees it, and pushes events. Handlers implement the capabilities the location offers;
 * a method without a handler answers UNSUPPORTED.
 */
import { type AppContext, type EventName, type Events, type Method, type MethodParams, type MethodResult, type Transport } from "./protocol.js";
/** A refusal a handler throws: its code and message reach the app as they are. */
export declare class HostError extends Error {
    readonly code: string;
    constructor(code: string, message: string);
}
export type HostHandlers = {
    [M in Method]?: (params: MethodParams<M>) => MethodResult<M> | Promise<MethodResult<M>>;
};
export interface Host {
    /** Pushes an event to the app, once it has connected. */
    emit<E extends EventName>(event: E, payload: Events[E]): void;
    /** Whether the app has connected. */
    connected(): boolean;
    destroy(): void;
}
/**
 * Messages to and from an app's iframe. Its sandbox has no `allow-same-origin`, so its origin is
 * opaque ("null"): the frame is recognised by its window instead, and messages to it can't name
 * an origin.
 */
export declare function frameTransport(frame: HTMLIFrameElement): Transport;
/**
 * Serves one app frame. `context` is read at each handshake (a reloaded frame gets the current
 * one, under a new session). The open entry's data only goes to an app whose scopes include
 * `content:read`, at every location; a field's own value always goes to the app that edits it.
 */
export declare function createHost(options: {
    transport: Transport;
    context: () => Omit<AppContext, "session">;
    handlers: HostHandlers;
    /** Called with requests that failed in a handler (not refusals), e.g. to log them. */
    onError?: (method: Method, error: unknown) => void;
}): Host;
