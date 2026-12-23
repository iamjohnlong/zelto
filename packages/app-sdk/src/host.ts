/**
 * The host side of the protocol, for the Studio (and for tests, with a fake transport): answers
 * the app's handshake with its context, checks every request (method, params, scope) before a
 * handler sees it, and pushes events. Handlers implement the capabilities the location offers;
 * a method without a handler answers UNSUPPORTED.
 */
import {
  type AppContext,
  ENTRY_DATA_SCOPE,
  type EventName,
  type Events,
  hostEnvelope,
  type JsonValue,
  METHOD_SCOPES,
  type Method,
  type MethodParams,
  type MethodResult,
  parseAppMessage,
  parseParams,
  type Transport,
} from "./protocol";

/** A refusal a handler throws: its code and message reach the app as they are. */
export class HostError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "HostError";
    this.code = code;
  }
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
export function frameTransport(frame: HTMLIFrameElement): Transport {
  return {
    post: (message) => frame.contentWindow?.postMessage(message, "*"),
    listen: (handler) => {
      const onMessage = (event: MessageEvent) => {
        if (event.source !== null && event.source === frame.contentWindow) handler(event.data);
      };
      window.addEventListener("message", onMessage);
      return () => window.removeEventListener("message", onMessage);
    },
  };
}

/** The context as its own scopes let the app read it: with the entry's data empty, or as it is. */
function readable(context: AppContext): AppContext {
  if (!context.entry || context.scopes.includes(ENTRY_DATA_SCOPE)) return context;
  return { ...context, entry: { ...context.entry, data: {} } };
}

/**
 * Serves one app frame. `context` is read at each handshake (a reloaded frame gets the current
 * one, under a new session). The open entry's data only goes to an app whose scopes include
 * `content:read`, at every location; a field's own value always goes to the app that edits it.
 */
export function createHost(options: {
  transport: Transport;
  context: () => Omit<AppContext, "session">;
  handlers: HostHandlers;
  /** Called with requests that failed in a handler (not refusals), e.g. to log them. */
  onError?: (method: Method, error: unknown) => void;
}): Host {
  const { transport, handlers } = options;
  let session: string | null = null;
  let scopes: readonly string[] = [];

  const respond = (
    id: string,
    outcome: { result: JsonValue } | { code: string; message: string },
  ) => {
    if (!session) return;
    transport.post(
      hostEnvelope(
        "result" in outcome
          ? { type: "response", session, id, ok: true, result: outcome.result }
          : { type: "response", session, id, ok: false, error: outcome },
      ),
    );
  };

  const run = async <M extends Method>(method: M, rawParams: unknown): Promise<JsonValue> => {
    const params = parseParams(method, rawParams);
    if (params === null) throw new HostError("INVALID_REQUEST", `Invalid params for ${method}`);
    const scope = METHOD_SCOPES[method];
    if (scope && !scopes.includes(scope)) {
      throw new HostError("FORBIDDEN", `${method} needs the ${scope} scope`);
    }
    const handler = handlers[method];
    if (!handler) throw new HostError("UNSUPPORTED", `${method} isn't available here`);
    return (await handler(params)) as JsonValue;
  };

  const stop = transport.listen((data) => {
    const message = parseAppMessage(data);
    if (!message) return;
    if (message.type === "ready") {
      const context = readable({ ...options.context(), session: crypto.randomUUID() });
      session = context.session;
      scopes = context.scopes;
      transport.post(hostEnvelope({ type: "init", nonce: message.nonce, context }));
      return;
    }
    if (message.session !== session) return;
    const { id, method } = message;
    run(method, message.params).then(
      (result) => respond(id, { result: result ?? null }),
      (error: unknown) => {
        if (error instanceof HostError) {
          respond(id, { code: error.code, message: error.message });
          return;
        }
        options.onError?.(method, error);
        respond(id, {
          code: "FAILED",
          message: error instanceof Error ? error.message : `${method} failed`,
        });
      },
    );
  });

  return {
    emit: (event, payload) => {
      if (event === "entry.data" && !scopes.includes(ENTRY_DATA_SCOPE)) return;
      if (session) transport.post(hostEnvelope({ type: "event", session, event, payload }));
    },
    connected: () => session !== null,
    destroy: () => {
      stop();
      session = null;
    },
  };
}
