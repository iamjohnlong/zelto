import { useConvexMutation } from "@zelto/convex-solid";
import { type Accessor, createEffect, createMemo, createSignal } from "solid-js";
import { z } from "zod";
import { accessKey, isUsable, type KeptToken } from "./access";
import { api } from "./convex";
import { useWorkspace } from "./workspace";

const sessionSchema = z.object({ token: z.string(), expiresAt: z.number(), access: z.string() });

/** Tokens are replaced this long before they expire, so an open preview never loses access. */
const RENEW_BEFORE_MS = 15 * 60 * 1000;

function readStored(key: string): KeptToken | null {
  try {
    const parsed = sessionSchema.safeParse(JSON.parse(sessionStorage.getItem(key) ?? "null"));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * A preview token for the side-by-side preview of the open environment: it reads drafts and
 * expires after a couple of hours. One is kept per browser tab (sessionStorage), renewed in the
 * background while the preview stays open, and replaced when the person's access changes.
 * Undefined until the first one arrives, and while it's being replaced.
 */
export function createPreviewToken(): Accessor<string | undefined> {
  const workspace = useWorkspace();
  const startSession = useConvexMutation(api.previews.startSession);
  const [session, setSession] = createSignal<KeptToken>();

  const environmentId = createMemo(() => workspace().environment._id);
  const access = createMemo(() => accessKey(workspace()));
  const madeFor = () => ({ id: environmentId(), access: access() });

  createEffect(madeFor, ({ id, access: current }) => {
    const key = `zelto:preview:${id}`;
    let timer = 0;
    let stopped = false;

    const use = (next: KeptToken) => {
      setSession(next);
      timer = window.setTimeout(renew, Math.max(0, next.expiresAt - RENEW_BEFORE_MS - Date.now()));
    };
    const renew = () => {
      void startSession({ environmentId: id }).then((started) => {
        if (stopped) return;
        const next = { ...started, access: current };
        sessionStorage.setItem(key, JSON.stringify(next));
        use(next);
      });
    };

    const stored = readStored(key);
    if (stored && isUsable(stored, current, RENEW_BEFORE_MS)) use(stored);
    else {
      setSession(undefined);
      renew();
    }
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  });

  return () => session()?.token;
}
