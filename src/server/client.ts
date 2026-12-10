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
  const res = await fetch(`${BROKER_URL}${path}`, {
    method: "POST",
    headers: authHeaders(as ? credentials.get(as) : undefined),
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new BrokerError(path, res.status, await res.text());
  return res.json() as Promise<T>;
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
