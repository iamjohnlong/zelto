import {
  ENTRY_DATA_SCOPE,
  appEnvelope,
  parseEvent,
  parseHostMessage,
  randomId
} from "./chunk-7AO7RVWO.js";

// src/client.ts
var AppRequestError = class extends Error {
  code;
  constructor(error) {
    super(error.message);
    this.name = "AppRequestError";
    this.code = error.code;
  }
};
var UNTIMED = {
  "dialog.open": true,
  "picker.entry": true,
  "picker.asset": true
};
function parentTransport(hostOrigins) {
  let origin = "*";
  return {
    post: (message) => window.parent.postMessage(message, origin),
    listen: (handler) => {
      const onMessage = (event) => {
        if (event.source !== window.parent || window.parent === window) return;
        if (hostOrigins && !hostOrigins.includes(event.origin)) return;
        if (origin === "*" && event.origin !== "null") origin = event.origin;
        handler(event.data);
      };
      window.addEventListener("message", onMessage);
      return () => window.removeEventListener("message", onMessage);
    }
  };
}
function createAppClient(transport, context, options = {}) {
  const timeoutMs = options.timeoutMs ?? 1e4;
  const pending = /* @__PURE__ */ new Map();
  const listeners = {
    "field.value": /* @__PURE__ */ new Set(),
    "field.errors": /* @__PURE__ */ new Set(),
    "field.disabled": /* @__PURE__ */ new Set(),
    "entry.data": /* @__PURE__ */ new Set(),
    locale: /* @__PURE__ */ new Set(),
    theme: /* @__PURE__ */ new Set()
  };
  const field = context.field ? { ...context.field } : void 0;
  const state = {
    locale: context.locale,
    theme: context.theme,
    entryData: context.scopes.includes(ENTRY_DATA_SCOPE) ? context.entry?.data : void 0
  };
  let session;
  const updates = {
    locale: ({ locale }) => {
      state.locale = locale;
    },
    theme: ({ theme }) => {
      state.theme = theme;
    },
    "entry.data": ({ data }) => {
      state.entryData = data;
    },
    "field.value": ({ value }) => {
      if (field) field.value = value;
    },
    "field.errors": ({ errors }) => {
      if (field) field.errors = errors;
    },
    "field.disabled": ({ disabled }) => {
      if (field) field.disabled = disabled;
    }
  };
  const apply = (event, payload) => {
    updates[event](payload);
    for (const listener of listeners[event]) listener(payload);
  };
  const stop = transport.listen((data) => {
    const message = parseHostMessage(data);
    if (!message || message.type === "init" || message.session !== context.session) return;
    if (message.type === "event") {
      const payload = parseEvent(message.event, message.payload);
      if (payload) apply(message.event, payload);
      return;
    }
    const request2 = pending.get(message.id);
    if (!request2) return;
    pending.delete(message.id);
    request2.cancel();
    if (message.ok) request2.resolve(message.result);
    else request2.reject(new AppRequestError(message.error));
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = randomId(16);
    const timer = UNTIMED[method] ? void 0 : setTimeout(() => {
      pending.delete(id);
      reject(new AppRequestError({ code: "TIMEOUT", message: `${method} timed out` }));
    }, timeoutMs);
    pending.set(id, {
      resolve: (result) => resolve(result),
      reject,
      cancel: () => clearTimeout(timer)
    });
    transport.post(
      appEnvelope({ type: "request", session: context.session, id, method, params })
    );
  });
  const apiSession = async () => {
    if (!session || session.expiresAt - 6e4 < Date.now()) {
      session = await request("api.session", {});
    }
    return session;
  };
  const apiFetch = async (path, init = {}) => {
    const { url, token } = await apiSession();
    const target = path.startsWith("/") && URL.canParse(path, url) ? new URL(path, url) : null;
    if (target?.origin !== new URL(url).origin) {
      throw new AppRequestError({ code: "INVALID_REQUEST", message: "Pass a path, like /graphql" });
    }
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    return await fetch(target, { ...init, headers });
  };
  const sdk = {
    context,
    config: context.app.config,
    locale: () => state.locale,
    theme: () => state.theme,
    on: (event, listener) => {
      const set = listeners[event];
      set.add(listener);
      return () => {
        set.delete(listener);
      };
    },
    field: field && context.field ? {
      definition: context.field,
      value: () => field.value,
      errors: () => field.errors,
      disabled: () => field.disabled,
      setValue: async (value) => {
        await request("field.setValue", { value });
        apply("field.value", { value });
      }
    } : null,
    entry: context.entry ? {
      id: context.entry.id,
      modelApiId: context.entry.modelApiId,
      data: () => state.entryData,
      getData: async () => {
        const { data } = await request("entry.getData", {});
        state.entryData = data;
        return data;
      },
      setField: async (name, value) => {
        await request("entry.setField", { field: name, value });
      }
    } : null,
    selection: context.selection ?? null,
    dialog: {
      params: context.dialog?.params,
      open: async (path, dialogOptions = {}) => (await request("dialog.open", { path, ...dialogOptions })).result,
      close: async (result) => {
        await request("dialog.close", result === void 0 ? {} : { result });
      }
    },
    toast: async (message, toastOptions = {}) => {
      await request("toast.show", { message, ...toastOptions });
    },
    pickEntries: async (pickOptions = {}) => (await request("picker.entry", pickOptions)).entryIds,
    pickAssets: async (pickOptions = {}) => (await request("picker.asset", pickOptions)).assetIds,
    navigate: async (target) => {
      await request("navigate", target);
    },
    api: {
      fetch: apiFetch,
      graphql: async (query, variables) => {
        const response = await apiFetch("/graphql", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query, ...variables ? { variables } : {} })
        });
        const body = await response.json();
        const first = body.errors?.[0];
        if (first) {
          throw new AppRequestError({
            code: first.extensions?.code ?? "GRAPHQL_ERROR",
            message: first.message
          });
        }
        return body.data;
      }
    },
    resize: async (height) => {
      await request("frame.resize", { height });
    },
    autoResize: () => {
      let last = -1;
      const measure = () => {
        const height = Math.ceil(document.documentElement.getBoundingClientRect().height);
        if (height === last) return;
        last = height;
        void sdk.resize(height).catch(() => void 0);
      };
      const observer = new ResizeObserver(measure);
      observer.observe(document.documentElement);
      measure();
      return () => observer.disconnect();
    },
    destroy: () => {
      stop();
      for (const request2 of pending.values()) {
        request2.cancel();
        request2.reject(new AppRequestError({ code: "CLOSED", message: "The app disconnected" }));
      }
      pending.clear();
      for (const set of Object.values(listeners)) set.clear();
    }
  };
  return sdk;
}
function connect(options = {}) {
  const transport = options.transport ?? parentTransport(options.hostOrigins);
  const timeoutMs = options.timeoutMs ?? 1e4;
  const nonce = randomId(16);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      stop();
      reject(new AppRequestError({ code: "TIMEOUT", message: "The Studio didn't answer" }));
    }, timeoutMs);
    const stop = transport.listen((data) => {
      const message = parseHostMessage(data);
      if (message?.type !== "init" || message.nonce !== nonce) return;
      stop();
      clearTimeout(timer);
      resolve(createAppClient(transport, message.context, { timeoutMs }));
    });
    transport.post(appEnvelope({ type: "ready", nonce }));
  });
}

export {
  AppRequestError,
  parentTransport,
  createAppClient,
  connect
};
