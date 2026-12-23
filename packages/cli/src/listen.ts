import { parseArgs } from "node:util";
import { SIGNATURE_HEADER, signWebhook } from "@zelto/core";
import { call } from "@zelto/management";
import { ConvexClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import { remoteOf } from "./transfer";

export const LISTEN_USAGE = `Local webhooks:
  zelto listen --forward <url> [--events <a,b>] [--models <A,B>] [--webhook <name>]
      Receives the environment's webhook events while it runs and POSTs each, signed, to <url>
      (e.g. http://localhost:3001/api/webhook), with no public tunnel. --events and --models
      narrow what's sent (default: every event and model); --webhook copies an existing
      webhook's filters and payload template, to try them locally. Verify requests with the
      signing secret it prints. Deliveries show in the Studio's delivery log. The token needs
      settings:write and content:read, must read every stage, and can't follow a role limited
      to some content. --convex-url (or $ZELTO_CONVEX_URL) overrides where it subscribes, when
      the deployment's own URL isn't reachable from here.`;

/** What `POST /management/v1/webhooks/listen` answers. */
interface Session {
  webhookId: string;
  secret: string;
  convexUrl: string | null;
  environment: string;
  events: string[];
  expiresAt: number;
}

export interface PendingDelivery {
  _id: string;
  event: string;
  body: string;
}

// A type, not an interface: Convex function arguments need an index signature.
export type ForwardResult = {
  ok: boolean;
  responseStatus?: number;
  responseText?: string;
  durationMs: number;
};

const HEARTBEAT_MS = 30_000;
/** How long ending the session may take on exit before giving up (it then expires). */
const STOP_TIMEOUT_MS = 3_000;
const TIMEOUT_MS = 10_000;

const pendingRef = makeFunctionReference<
  "query",
  { token: string; webhookId: string },
  { expiresAt: number; deliveries: PendingDelivery[] } | null
>("webhookListeners:pending");
const reportRef = makeFunctionReference<
  "mutation",
  { token: string; webhookId: string; deliveryId: string } & ForwardResult,
  null
>("webhookListeners:report");
const heartbeatRef = makeFunctionReference<
  "mutation",
  { token: string; webhookId: string },
  number | null
>("webhookListeners:heartbeat");
const stopRef = makeFunctionReference<"mutation", { token: string; webhookId: string }, null>(
  "webhookListeners:stop",
);

/**
 * POSTs one delivery to the local URL the way the deployment would: the same headers, signed
 * now with the session's secret. A 2xx answer within 10 seconds counts as delivered.
 */
export async function forwardDelivery(
  forward: string,
  secret: string,
  delivery: PendingDelivery,
  fetchImpl: typeof fetch = fetch,
): Promise<ForwardResult> {
  const started = Date.now();
  try {
    const response = await fetchImpl(forward, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "Zelto-Webhooks/1 (zelto listen)",
        "Zelto-Event": delivery.event,
        "Zelto-Delivery": delivery._id,
        [SIGNATURE_HEADER]: await signWebhook(secret, Math.floor(Date.now() / 1000), delivery.body),
      },
      body: delivery.body,
    });
    const text = await response.text().catch(() => "");
    return {
      ok: response.status >= 200 && response.status < 300,
      responseStatus: response.status,
      responseText: text.slice(0, 2048),
      durationMs: Date.now() - started,
    };
  } catch (error) {
    return {
      ok: false,
      responseText: `Couldn't reach ${forward}: ${error instanceof Error ? error.message : String(error)}`,
      durationMs: Date.now() - started,
    };
  }
}

export async function runListen(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      forward: { type: "string" },
      events: { type: "string" },
      models: { type: "string" },
      webhook: { type: "string" },
      url: { type: "string" },
      token: { type: "string" },
      "convex-url": { type: "string" },
    },
  });
  if (!values.forward) {
    console.error(`Pass --forward <url>.\n\n${LISTEN_USAGE}`);
    return 1;
  }
  const forward = values.forward;
  const remote = remoteOf(values);
  const list = (text: string | undefined) =>
    text
      ?.split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  const session = await call<Session>(remote, "/management/v1/webhooks/listen", {
    method: "POST",
    body: JSON.stringify({
      forward,
      events: list(values.events),
      models: list(values.models),
      webhook: values.webhook,
    }),
  });
  const convexUrl = values["convex-url"] ?? process.env.ZELTO_CONVEX_URL ?? session.convexUrl;
  if (!convexUrl) {
    console.error("The deployment didn't say where to subscribe; pass --convex-url.");
    return 1;
  }
  const args = { token: remote.token, webhookId: session.webhookId };
  console.log(
    `Forwarding ${session.events.join(", ")} in ${session.environment} to ${forward}.\nSigning secret: ${session.secret}\nPress Ctrl+C to stop.`,
  );

  const client = new ConvexClient(convexUrl);
  // Deliveries already being forwarded: the subscription repeats them until reported.
  const seen = new Set<string>();
  // The command's exit code, once the session ends (Promise.withResolvers is ES2024).
  let resolve: (code: number) => void = () => undefined;
  const promise = new Promise<number>((done) => {
    resolve = done;
  });
  let stopped = false;
  const finish = async (code: number, end: boolean) => {
    if (stopped) return;
    stopped = true;
    clearInterval(heartbeat);
    subscription();
    if (end) {
      let timer: NodeJS.Timeout | undefined;
      const ended = await Promise.race([
        client.mutation(stopRef, args).then(
          () => true,
          () => false,
        ),
        new Promise<boolean>((done) => {
          timer = setTimeout(() => done(false), STOP_TIMEOUT_MS);
        }),
      ]);
      clearTimeout(timer);
      console.log(
        ended
          ? "Session ended."
          : "Couldn't end the session; it ends on its own within 90 seconds.",
      );
    }
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await client.close();
    resolve(code);
  };
  // The first Ctrl+C (or SIGTERM) ends the session; a second one exits at once.
  let signals = 0;
  const onSignal = () => {
    signals += 1;
    if (signals > 1) {
      console.error("Forced exit; the session ends on its own within 90 seconds.");
      process.exit(130);
    }
    console.log("Stopping…");
    void finish(0, true);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  const subscription = client.onUpdate(
    pendingRef,
    args,
    (result) => {
      if (result === null) {
        console.error("The listen session ended.");
        void finish(1, false);
        return;
      }
      for (const delivery of result.deliveries) {
        if (seen.has(delivery._id)) continue;
        seen.add(delivery._id);
        void forwardDelivery(forward, session.secret, delivery).then(async (outcome) => {
          console.log(
            `${new Date().toLocaleTimeString()}  ${delivery.event.padEnd(20)} ${
              outcome.responseStatus ?? "---"
            }  ${outcome.durationMs} ms${outcome.ok ? "" : `  ${outcome.responseText ?? ""}`}`,
          );
          await client
            .mutation(reportRef, { ...args, deliveryId: delivery._id, ...outcome })
            .catch((error: unknown) =>
              console.error(error instanceof Error ? error.message : error),
            );
        });
      }
    },
    (error) => {
      console.error(error.message);
      void finish(1, true);
    },
  );
  const heartbeat = setInterval(() => {
    void client
      .mutation(heartbeatRef, args)
      .then((expiresAt) => {
        if (expiresAt === null) {
          console.error("The listen session ended.");
          void finish(1, false);
        }
      })
      .catch((error: unknown) => console.error(error instanceof Error ? error.message : error));
  }, HEARTBEAT_MS);
  return await promise;
}
