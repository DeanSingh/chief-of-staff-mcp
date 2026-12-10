/**
 * Talking to the broker: per-peer credentials, authenticated requests, and
 * launching the broker when it isn't running.
 */

import { closeSync, fchmodSync, openSync } from "node:fs";
import { authHeaders } from "../shared/auth.ts";
import type { PeerId, RegisterResponse } from "../shared/types.ts";
import { BROKER_LOG_PATH, BROKER_SCRIPT, BROKER_URL } from "./config.ts";
import { log } from "./log.ts";
import { noteRole } from "./role.ts";

// --- Broker communication ---

/**
 * Each peer's broker credential, from its /register response. Routes that act
 * as a peer (send, poll, ack, heartbeat, set-summary) must carry it.
 */
const credentials = new Map<PeerId, string>();

export function remember(reg: RegisterResponse): RegisterResponse {
  if (reg.peer_secret) credentials.set(reg.id, reg.peer_secret);
  noteRole(reg.id, reg.cos === true);
  return reg;
}

/** A non-2xx broker response, keeping the status so callers need not parse the message. */
export class BrokerError extends Error {
  constructor(
    readonly path: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(`Broker error (${path}): ${status} ${body}`);
    this.name = "BrokerError";
  }
}

/** What the broker said went wrong: its JSON `error` when it sent one, else the whole error. */
export function brokerErrorText(e: unknown): string {
  if (e instanceof BrokerError) {
    try {
      const { error } = JSON.parse(e.body) as { error?: unknown };
      if (typeof error === "string") return error;
    } catch {}
  }
  return e instanceof Error ? e.message : String(e);
}

/** The broker no longer has this peer: it was reaped and must register again. */
export function isNotFound(e: unknown): boolean {
  return e instanceof BrokerError && e.status === 404;
}

/** POST to the broker; `as` names the peer the call acts for. */
export async function brokerFetch<T>(path: string, body: unknown, as?: PeerId | null): Promise<T> {
  const post = () =>
    fetch(`${BROKER_URL}${path}`, {
      method: "POST",
      headers: authHeaders(as ? credentials.get(as) : undefined),
      body: JSON.stringify(body),
    });
  let res: Response;
  try {
    res = await post();
  } catch (e) {
    // Nothing listening: the broker died (a crash, or kill-broker). Start one
    // and try once more. Peers re-register on their next heartbeat's 404.
    // Only a refused connection: the request never reached a broker, so the
    // retry can't deliver a send twice. A connection dropped mid-request is
    // left to the caller.
    if ((e as { code?: string })?.code !== "ECONNREFUSED" || !(await restartBroker())) throw e;
    res = await post();
  }
  if (!res.ok) throw new BrokerError(path, res.status, await res.text());
  return res.json() as Promise<T>;
}

// One restart attempt at a time per server, and none within RESTART_BACKOFF_MS
// of a failed one: the 1s poll loop must not spawn a broker every second when
// one can't start.
const RESTART_BACKOFF_MS = 30_000;
let restarting: Promise<boolean> | null = null;
let lastFailedRestart = 0;

/** Starts the broker if it isn't answering. True when one is up afterwards. */
function restartBroker(): Promise<boolean> {
  if (restarting) return restarting;
  if (Date.now() - lastFailedRestart < RESTART_BACKOFF_MS) return Promise.resolve(false);
  restarting = (async () => {
    // Every server sees the broker go at once. A random wait lets the first
    // one's broker come up, so most of the others find it instead of each
    // spawning one that loses the port.
    await Bun.sleep(Math.random() * 1000);
    try {
      await ensureBroker();
      return true;
    } catch (e) {
      log(`Broker restart failed: ${e instanceof Error ? e.message : String(e)}`);
      lastFailedRestart = Date.now();
      return false;
    }
  })().finally(() => {
    restarting = null;
  });
  return restarting;
}

async function isBrokerAlive(): Promise<boolean> {
  try {
    const res = await fetch(`${BROKER_URL}/health`, { signal: AbortSignal.timeout(2000) });
    return res.ok;
  } catch {
    return false;
  }
}

export async function ensureBroker(): Promise<void> {
  if (await isBrokerAlive()) {
    log("Broker already running");
    return;
  }

  log("Starting broker daemon...");
  // Appended, not truncated: a restart must not erase why the last one died.
  let logFd: number | null = null;
  try {
    logFd = openSync(BROKER_LOG_PATH, "a", 0o600);
    // The mode above only applies to a new file; tighten one that already exists.
    fchmodSync(logFd, 0o600);
  } catch (e) {
    log(`Can't open ${BROKER_LOG_PATH} (${e instanceof Error ? e.message : String(e)}); broker stderr goes to ours`);
  }
  const proc = Bun.spawn(["bun", BROKER_SCRIPT], {
    stdio: ["ignore", "ignore", logFd ?? "inherit"],
    // Detach so the broker survives if this MCP server exits
    // On macOS/Linux, the broker will keep running
  });
  // The broker holds its own copy of the descriptor.
  if (logFd !== null) closeSync(logFd);

  // Unref so this process can exit without waiting for the broker
  proc.unref();

  // Wait for it to come up
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 200));
    if (await isBrokerAlive()) {
      log("Broker started");
      return;
    }
  }
  throw new Error("Failed to start broker daemon after 6 seconds");
}
