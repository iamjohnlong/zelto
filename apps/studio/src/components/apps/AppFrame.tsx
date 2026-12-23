import { useNavigate } from "@tanstack/solid-router";
import { toast } from "@ui-sdk/solid/toast";
import {
  createHost,
  frameTransport,
  type Host,
  HostError,
  type HostHandlers,
} from "@zelto/app-sdk/host";
import { type AppLocation, locationUrl } from "@zelto/app-sdk/manifest";
import type { AppContext, JsonObject, JsonValue } from "@zelto/app-sdk/protocol";
import { useConvexMutation } from "@zelto/convex-solid";
import { Icon } from "@zelto/ui";
import { createEffect, createSignal, onSettled, Show } from "solid-js";
import { t } from "~/i18n";
import { accessKey, isUsable, type KeptToken } from "~/lib/access";
import { api } from "~/lib/convex";
import { toAppError } from "~/lib/errors";
import { useWorkspace } from "~/lib/workspace";
import { effectiveScopes, type InstalledApp, studioTheme, toJson } from "./apps";
import { openAppDialog, pickAssetsForApp, pickEntriesForApp } from "./overlays";

const SITE_URL = import.meta.env.VITE_CONVEX_SITE_URL as string | undefined;

/**
 * The sandbox every app frame gets: scripts, forms and new tabs. Never `allow-same-origin`: the
 * frame's origin stays opaque, so it can't reach the Studio's storage or session.
 */
const SANDBOX = "allow-scripts allow-forms allow-popups";

/** A frame's height before the app reports its own, by location. */
const START_HEIGHT: Record<AppLocation["type"], number> = {
  field: 56,
  fieldCell: 36,
  sidebar: 160,
  page: 640,
  dashboard: 200,
  entryAction: 320,
  bulkAction: 320,
};

/**
 * Session tokens by installation and environment, shared by an app's frames until they expire or
 * the person's access changes.
 */
const sessions = new Map<string, Promise<KeptToken>>();

interface AppFrameProps {
  app: InstalledApp;
  location: AppLocation;
  /** The page loaded: the location's own unless a dialog opens another. */
  path?: string;
  /** The frame's accessible name. */
  title: string;
  locale: string;
  context?: () => Pick<AppContext, "field" | "entry" | "selection" | "dialog">;
  handlers?: HostHandlers;
  watch?: {
    fieldValue?: () => JsonValue | undefined;
    fieldErrors?: () => string[];
    fieldDisabled?: () => boolean;
    entryData?: () => JsonObject;
  };
  class?: string;
}

/**
 * One app frame (docs/APPS.md): a sandboxed iframe on the app's origin, the handshake, and every
 * request the app makes, checked by `@zelto/app-sdk/host` (method, params and scopes) before
 * a handler runs, and gets the entry's data only with the `content:read` scope. Toasts, pickers,
 * navigation and API sessions work everywhere, dialogs everywhere but in table cells;
 * `handlers` adds what the location offers (a field's value, the open entry…). `watch` pushes
 * changes to the app as events.
 */
export function AppFrame(props: AppFrameProps) {
  const workspace = useWorkspace();
  // An app keeps its token and scopes: when the person's access changes, it loads again.
  return (
    <Show when={accessKey(workspace())} keyed>
      <LoadedFrame {...props} />
    </Show>
  );
}

function LoadedFrame(props: AppFrameProps) {
  const workspace = useWorkspace();
  const navigate = useNavigate();
  const startSession = useConvexMutation(api.apps.startSession);
  const [height, setHeight] = createSignal(
    props.location.height ?? START_HEIGHT[props.location.type],
  );
  const src = () => locationUrl(props.app.manifest.baseUrl, props.path ?? props.location.path);
  const scopes = () => effectiveScopes(props.app, workspace().permissions);
  let frame: HTMLIFrameElement | undefined;
  let host: Host | undefined;

  const modelIdOf = (apiId: string) =>
    workspace().snapshot.models.find((model) => model.apiId === apiId)?.id;

  const session = async () => {
    const environmentId = workspace().environment._id;
    const access = accessKey(workspace());
    const key = `${props.app._id}:${environmentId}`;
    const cached = sessions.get(key);
    const current = cached ? await cached.catch(() => null) : null;
    if (current && isUsable(current, access, 120_000)) return current;
    const started = startSession({ installationId: props.app._id, environmentId }).then(
      (session) => ({ ...session, access }),
    );
    sessions.set(key, started);
    try {
      return await started;
    } catch (error) {
      sessions.delete(key);
      throw error;
    }
  };

  const common: HostHandlers = {
    "frame.resize": ({ height: next }) => {
      setHeight(Math.min(Math.max(next, 24), 4000));
      return null;
    },
    "toast.show": ({ message, description, tone }) => {
      // The toast says whose it is: the app wrote the rest.
      toast(t("appFrame.toastFrom", { name: props.app.manifest.name, message }), {
        ...(description ? { description } : {}),
        type: tone === "error" ? "error" : tone === "success" ? "success" : "info",
      });
      return null;
    },
    "dialog.open": async ({ path, title, size, params }) => {
      // A list has a frame per row, which nobody opened: a cell only shows its value.
      if (props.location.type === "fieldCell") {
        throw new HostError("UNSUPPORTED", t("appFrame.tableCellsCantOpenDialogs"));
      }
      const context = props.context?.() ?? {};
      const result = await openAppDialog({
        app: props.app,
        location: props.location,
        path,
        title: title ?? props.app.manifest.name,
        locale: props.locale,
        size: size ?? "medium",
        params: params ?? null,
        context: {
          ...(context.entry ? { entry: context.entry } : {}),
          ...(context.selection ? { selection: context.selection } : {}),
        },
        handlers: props.handlers ?? {},
      });
      return { result };
    },
    "picker.entry": async ({ models, multiple }) => {
      const modelIds = (models ?? []).map((apiId) => {
        const id = modelIdOf(apiId);
        if (!id) throw new HostError("NOT_FOUND", t("appFrame.theresNoModel", { apiId }));
        return id;
      });
      const entryIds = await pickEntriesForApp({
        modelIds:
          modelIds.length > 0
            ? modelIds
            : workspace()
                .snapshot.models.filter((model) => model.kind !== "component")
                .map((model) => model.id),
        multiple: multiple ?? false,
        title: t("appFrame.chooseFor", { name: props.app.manifest.name }),
      });
      return { entryIds };
    },
    "picker.asset": async ({ multiple, mimeTypes }) => ({
      assetIds: await pickAssetsForApp({
        multiple: multiple ?? false,
        mimeTypes,
        title: t("appFrame.chooseFor", { name: props.app.manifest.name }),
      }),
    }),
    navigate: async (target) => {
      const slug = workspace().project.slug;
      const search = { env: workspace().environment.apiId };
      if (target.to === "page") {
        await navigate({
          to: "/projects/$slug/apps/$installationId",
          params: { slug, installationId: props.app._id },
          search,
        });
      } else if (!modelIdOf(target.modelApiId)) {
        throw new HostError(
          "NOT_FOUND",
          t("appFrame.theresNoModel2", { modelApiId: target.modelApiId }),
        );
      } else if (target.to === "model") {
        await navigate({
          to: "/projects/$slug/content/$modelApiId",
          params: { slug, modelApiId: target.modelApiId },
          search,
        });
      } else {
        await navigate({
          to: "/projects/$slug/content/$modelApiId/$entryId",
          params: { slug, modelApiId: target.modelApiId, entryId: target.entryId },
          search,
        });
      }
      return null;
    },
    "api.session": async () => {
      if (!SITE_URL)
        throw new HostError("UNSUPPORTED", t("appFrame.theContentApiUrlIsntConfigured"));
      try {
        const { token, expiresAt } = await session();
        return { url: SITE_URL, token, expiresAt };
      } catch (error) {
        const appError = toAppError(error);
        throw new HostError(appError.code, appError.message);
      }
    },
  };

  onSettled(() => {
    if (!frame) return;
    host = createHost({
      transport: frameTransport(frame),
      context: () => ({
        app: {
          id: props.app.manifest.id,
          name: props.app.manifest.name,
          installationId: props.app._id,
          config: toJson(props.app.config) as JsonObject,
        },
        location: { type: props.location.type, path: props.path ?? props.location.path },
        project: { slug: workspace().project.slug, name: workspace().project.name },
        environment: { apiId: workspace().environment.apiId },
        locale: props.locale,
        theme: studioTheme(),
        scopes: scopes(),
        ...props.context?.(),
      }),
      // Location handlers come last: a field's own setValue, a dialog's close.
      handlers: { ...common, ...props.handlers },
      onError: (method, error) => console.error(`App ${props.app.manifest.id}: ${method}`, error),
    });
    return () => host?.destroy();
  });

  createEffect(studioTheme, (theme) => host?.emit("theme", { theme }));
  createEffect(
    () => props.locale,
    (locale) => host?.emit("locale", { locale }),
  );
  createEffect(
    () => props.watch?.fieldValue?.(),
    (value) => {
      if (value !== undefined) host?.emit("field.value", { value });
    },
  );
  createEffect(
    () => props.watch?.fieldErrors?.(),
    (errors) => {
      if (errors) host?.emit("field.errors", { errors });
    },
  );
  createEffect(
    () => props.watch?.fieldDisabled?.(),
    (disabled) => {
      if (disabled !== undefined) host?.emit("field.disabled", { disabled });
    },
  );
  createEffect(
    () => props.watch?.entryData?.(),
    (data) => {
      if (data) host?.emit("entry.data", { data });
    },
  );

  return (
    <Show
      when={src()}
      fallback={
        <p class="flex items-center gap-2 text-xs text-red-600 dark:text-red-400">
          <Icon name="x" class="size-3.5" />
          {t("appFrame.hasNoPageHere", { name: props.app.manifest.name })}
        </p>
      }
    >
      {(url) => (
        <div class={`relative min-w-0 ${props.class ?? ""}`}>
          <iframe
            ref={(element) => {
              frame = element;
            }}
            src={url()}
            title={props.title}
            sandbox={SANDBOX}
            allow=""
            referrerpolicy="no-referrer"
            loading={props.location.type === "fieldCell" ? "lazy" : undefined}
            class="block w-full border-0 bg-transparent"
            style={{ height: `${height()}px` }}
          />
        </div>
      )}
    </Show>
  );
}
