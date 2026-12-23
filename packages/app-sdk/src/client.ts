/**
 * The app side of the protocol: `connect()` handshakes with the Studio and returns the SDK, which
 * holds the app's context, keeps it current from the host's events, and turns calls into
 * requests. Framework-agnostic; the React and Solid bindings build on it.
 */
import {
  type AppContext,
  type AppError,
  appEnvelope,
  type DialogSize,
  ENTRY_DATA_SCOPE,
  type EventName,
  type Events,
  type FieldContext,
  type JsonObject,
  type JsonValue,
  type Method,
  type MethodParams,
  type MethodResult,
  type NavigateTarget,
  parseEvent,
  parseHostMessage,
  randomId,
  type Theme,
  type ToastTone,
  type Transport,
} from "./protocol";

/** A request the host refused or failed: `code` says why (FORBIDDEN, UNSUPPORTED, TIMEOUT…). */
export class AppRequestError extends Error {
  readonly code: string;
  constructor(error: AppError) {
    super(error.message);
    this.name = "AppRequestError";
    this.code = error.code;
  }
}

/** Requests that wait on a person (dialogs, pickers) have no time limit; the others do. */
const UNTIMED: Partial<Record<Method, true>> = {
  "dialog.open": true,
  "picker.entry": true,
  "picker.asset": true,
};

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
export function parentTransport(hostOrigins?: string[]): Transport {
  let origin = "*";
  return {
    post: (message) => window.parent.postMessage(message, origin),
    listen: (handler) => {
      const onMessage = (event: MessageEvent) => {
        if (event.source !== window.parent || window.parent === window) return;
        if (hostOrigins && !hostOrigins.includes(event.origin)) return;
        if (origin === "*" && event.origin !== "null") origin = event.origin;
        handler(event.data);
      };
      window.addEventListener("message", onMessage);
      return () => window.removeEventListener("message", onMessage);
    },
  };
}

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
  readonly selection: { modelApiId: string; entryIds: string[] } | null;
  readonly dialog: {
    /** Params passed to `open`, when this frame is a dialog. */
    readonly params: JsonValue | undefined;
    /** Opens `path` of this app in a dialog; resolves with its result (null when dismissed). */
    open(
      path: string,
      options?: { title?: string; size?: DialogSize; params?: JsonValue },
    ): Promise<JsonValue>;
    /** In a dialog: closes it with `result`. */
    close(result?: JsonValue): Promise<void>;
  };
  toast(message: string, options?: { description?: string; tone?: ToastTone }): Promise<void>;
  /** The entry picker; resolves with the chosen ids (empty when cancelled). */
  pickEntries(options?: { models?: string[]; multiple?: boolean }): Promise<string[]>;
  /** The asset picker; resolves with the chosen ids (empty when cancelled). */
  pickAssets(options?: { multiple?: boolean; mimeTypes?: string[] }): Promise<string[]>;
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

interface Pending {
  resolve: (result: JsonValue) => void;
  reject: (error: AppRequestError) => void;
  /** Clears the request's timeout. */
  cancel: () => void;
}

/** The SDK over `transport`, once the host has sent `context`. */
export function createAppClient(
  transport: Transport,
  context: AppContext,
  options: { timeoutMs?: number } = {},
): AppSdk {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const pending = new Map<string, Pending>();
  const listeners: { [E in EventName]: Set<Listener<E>> } = {
    "field.value": new Set(),
    "field.errors": new Set(),
    "field.disabled": new Set(),
    "entry.data": new Set(),
    locale: new Set(),
    theme: new Set(),
  };
  const field = context.field ? { ...context.field } : undefined;
  const state = {
    locale: context.locale,
    theme: context.theme,
    entryData: context.scopes.includes(ENTRY_DATA_SCOPE) ? context.entry?.data : undefined,
  };
  let session: { url: string; token: string; expiresAt: number } | undefined;

  /** How each event updates the state the getters read. */
  const updates: { [E in EventName]: (payload: Events[E]) => void } = {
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
    },
  };

  const apply = <E extends EventName>(event: E, payload: Events[E]) => {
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
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    request.cancel();
    if (message.ok) request.resolve(message.result);
    else request.reject(new AppRequestError(message.error));
  });

  const request = <M extends Method>(method: M, params: MethodParams<M>) =>
    new Promise<MethodResult<M>>((resolve, reject) => {
      const id = randomId(16);
      const timer = UNTIMED[method]
        ? undefined
        : setTimeout(() => {
            pending.delete(id);
            reject(new AppRequestError({ code: "TIMEOUT", message: `${method} timed out` }));
          }, timeoutMs);
      pending.set(id, {
        resolve: (result) => resolve(result as MethodResult<M>),
        reject,
        cancel: () => clearTimeout(timer),
      });
      transport.post(
        appEnvelope({ type: "request", session: context.session, id, method, params }),
      );
    });

  const apiSession = async () => {
    if (!session || session.expiresAt - 60_000 < Date.now()) {
      session = await request("api.session", {});
    }
    return session;
  };

  const apiFetch = async (path: string, init: RequestInit = {}) => {
    const { url, token } = await apiSession();
    // The token goes to the API's origin and nowhere else. Only the parsed URL tells where a path
    // leads: `\` counts as `/`, and tabs and line breaks are dropped.
    const target = path.startsWith("/") && URL.canParse(path, url) ? new URL(path, url) : null;
    if (target?.origin !== new URL(url).origin) {
      throw new AppRequestError({ code: "INVALID_REQUEST", message: "Pass a path, like /graphql" });
    }
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    return await fetch(target, { ...init, headers });
  };

  const sdk: AppSdk = {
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
    field:
      field && context.field
        ? {
            definition: context.field,
            value: () => field.value,
            errors: () => field.errors,
            disabled: () => field.disabled,
            setValue: async (value) => {
              await request("field.setValue", { value });
              apply("field.value", { value });
            },
          }
        : null,
    entry: context.entry
      ? {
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
          },
        }
      : null,
    selection: context.selection ?? null,
    dialog: {
      params: context.dialog?.params,
      open: async (path, dialogOptions = {}) =>
        (await request("dialog.open", { path, ...dialogOptions })).result,
      close: async (result) => {
        await request("dialog.close", result === undefined ? {} : { result });
      },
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
      graphql: async <T>(query: string, variables?: JsonObject) => {
        const response = await apiFetch("/graphql", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ query, ...(variables ? { variables } : {}) }),
        });
        const body = (await response.json()) as {
          data?: T;
          errors?: { message: string; extensions?: { code?: string } }[];
        };
        const first = body.errors?.[0];
        if (first) {
          throw new AppRequestError({
            code: first.extensions?.code ?? "GRAPHQL_ERROR",
            message: first.message,
          });
        }
        return body.data as T;
      },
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
        void sdk.resize(height).catch(() => undefined);
      };
      const observer = new ResizeObserver(measure);
      observer.observe(document.documentElement);
      measure();
      return () => observer.disconnect();
    },
    destroy: () => {
      stop();
      for (const request of pending.values()) {
        request.cancel();
        request.reject(new AppRequestError({ code: "CLOSED", message: "The app disconnected" }));
      }
      pending.clear();
      for (const set of Object.values(listeners)) set.clear();
    },
  };
  return sdk;
}

/**
 * Handshakes with the Studio: announces the app is ready and waits for its context. Rejects with
 * TIMEOUT when no host answers (e.g. the page was opened outside the Studio).
 */
export function connect(options: ConnectOptions = {}): Promise<AppSdk> {
  const transport = options.transport ?? parentTransport(options.hostOrigins);
  const timeoutMs = options.timeoutMs ?? 10_000;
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
