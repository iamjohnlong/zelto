import {
  ENTRY_DATA_SCOPE,
  METHOD_SCOPES,
  hostEnvelope,
  parseAppMessage,
  parseParams
} from "./chunk-7AO7RVWO.js";
import "./chunk-ATMVYMVU.js";

// src/host.ts
var HostError = class extends Error {
  code;
  constructor(code, message) {
    super(message);
    this.name = "HostError";
    this.code = code;
  }
};
function frameTransport(frame) {
  return {
    post: (message) => frame.contentWindow?.postMessage(message, "*"),
    listen: (handler) => {
      const onMessage = (event) => {
        if (event.source !== null && event.source === frame.contentWindow) handler(event.data);
      };
      window.addEventListener("message", onMessage);
      return () => window.removeEventListener("message", onMessage);
    }
  };
}
function readable(context) {
  if (!context.entry || context.scopes.includes(ENTRY_DATA_SCOPE)) return context;
  return { ...context, entry: { ...context.entry, data: {} } };
}
function createHost(options) {
  const { transport, handlers } = options;
  let session = null;
  let scopes = [];
  const respond = (id, outcome) => {
    if (!session) return;
    transport.post(
      hostEnvelope(
        "result" in outcome ? { type: "response", session, id, ok: true, result: outcome.result } : { type: "response", session, id, ok: false, error: outcome }
      )
    );
  };
  const run = async (method, rawParams) => {
    const params = parseParams(method, rawParams);
    if (params === null) throw new HostError("INVALID_REQUEST", `Invalid params for ${method}`);
    const scope = METHOD_SCOPES[method];
    if (scope && !scopes.includes(scope)) {
      throw new HostError("FORBIDDEN", `${method} needs the ${scope} scope`);
    }
    const handler = handlers[method];
    if (!handler) throw new HostError("UNSUPPORTED", `${method} isn't available here`);
    return await handler(params);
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
      (error) => {
        if (error instanceof HostError) {
          respond(id, { code: error.code, message: error.message });
          return;
        }
        options.onError?.(method, error);
        respond(id, {
          code: "FAILED",
          message: error instanceof Error ? error.message : `${method} failed`
        });
      }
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
    }
  };
}
export {
  HostError,
  createHost,
  frameTransport
};
