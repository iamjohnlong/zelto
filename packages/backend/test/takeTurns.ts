import { once } from "node:events";
import { createServer, type Server } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import type { TestProject } from "vitest/node";

/**
 * At most two backend test runs at a time on one machine; later ones wait their turn. A run takes
 * about 1 GB, so several at once (agents working in parallel) push a small machine into swap,
 * where runs of a few seconds take minutes and correct tests time out.
 *
 * A run's turn is a local port it holds: the system frees it however the run ends, even killed.
 */
const TURNS = [47_821, 47_822];
/** Then a run goes ahead anyway: the ones before it hang, or another program has the ports. */
const MAX_WAIT_MS = 5 * 60_000;

/** Holds `port` until closed; null when another run has it. */
async function hold(port: number): Promise<Server | null> {
  const server = createServer().unref();
  server.listen({ port, host: "127.0.0.1", exclusive: true });
  try {
    await once(server, "listening");
  } catch (error) {
    // Any other error means ports can't be opened here (a sandbox): runs don't wait then.
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") return null;
  }
  return server;
}

async function takeTurn(): Promise<Server | null> {
  for (const port of TURNS) {
    const turn = await hold(port);
    if (turn) return turn;
  }
  return null;
}

export default async function setup({ vitest }: TestProject) {
  // Watch mode stays open, so it would keep its turn for hours.
  if (vitest.config.watch) return;
  let turn = await takeTurn();
  if (!turn) console.log("Two backend test runs are already going here: waiting for one to end.");
  const giveUpAt = Date.now() + MAX_WAIT_MS;
  while (!turn && Date.now() < giveUpAt) {
    await sleep(250);
    turn = await takeTurn();
  }
  return () => turn?.close();
}
