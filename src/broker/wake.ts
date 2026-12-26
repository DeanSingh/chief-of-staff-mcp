/**
 * Wake mode and the outbound wake relay for Desktop/Cowork sessions.
 */

import { chmodSync, readFileSync } from "node:fs";
import type { WakeFailure } from "../shared/types.ts";
import { RELAY_TOKEN_PATH, WAKE_COALESCE_MS, WAKE_ON, WAKE_RELAY, WAKE_RELAY_ENV, WAKE_REPEAT_MS } from "./config.ts";
import { db } from "./db.ts";

// --- Wake mode ---
// Active: sends publish a wake and sessions are told to arm the Monitor, which
// costs each session a turn per 30-minute re-arm. Passive: pull only, no idle
// cost. A session's own setting wins over the global one, so one agent can
// stay awake while the rest are passive.
type WakeMode = "active" | "passive";
const isWakeMode = (v: unknown): v is WakeMode => v === "active" || v === "passive";

function globalWakeMode(): WakeMode {
  const row = db.query("SELECT value FROM settings WHERE key = 'desktop_wake'").get() as { value: string } | null;
  if (isWakeMode(row?.value)) return row.value;
  // Never set: a broker started with an explicit relay keeps waking, as it did
  // before modes existed.
  return WAKE_RELAY_ENV && WAKE_ON ? "active" : "passive";
}

export const effectiveWakeMode = (override: string | null): WakeMode =>
  isWakeMode(override) ? override : globalWakeMode();

/** <relay>/<topic> for a token whose wake mode is active, minting the topic on first use. */
export function activeWakeUrl(token: string): string | undefined {
  if (!WAKE_ON) return undefined;
  const row = db.query("SELECT wake_mode FROM desktop_tokens WHERE token = ?").get(token) as {
    wake_mode: string | null;
  } | null;
  if (!row || effectiveWakeMode(row.wake_mode) !== "active") return undefined;
  const topic = wakeTopicFor(token);
  return topic ? `${WAKE_RELAY}/${topic}` : undefined;
}

/** Topics whose wake mode is active right now, so a switch can tell which ones just went passive. */
function activeTopics(): Set<string> {
  const rows = db.query("SELECT wake_topic, wake_mode FROM desktop_tokens WHERE wake_topic IS NOT NULL").all() as {
    wake_topic: string;
    wake_mode: string | null;
  }[];
  return new Set(rows.filter((r) => effectiveWakeMode(r.wake_mode) === "active").map((r) => r.wake_topic));
}

type WakeModeRequest = { mode?: string; peer_id?: string; clear_overrides?: boolean };

/** Why a /wake-mode request can't be applied, or null if it can. */
function wakeModeError(body: WakeModeRequest, perPeer: boolean): string | null {
  if (!isWakeMode(body.mode) && !(perPeer && body.mode === "default")) {
    return `mode must be active or passive${perPeer ? " (or default, to follow the global mode)" : ""}`;
  }
  if (body.mode === "active" && !WAKE_ON) {
    return "the wake relay is disabled (CLAUDE_PEERS_WAKE_RELAY=off or invalid)";
  }
  return null;
}

/** The newest desktop token for a peer id, if it is a desktop session. */
function tokenForPeer(peerId: string): string | undefined {
  const row = db.query("SELECT token FROM desktop_tokens WHERE peer_id = ? ORDER BY updated_at DESC").get(peerId) as {
    token: string;
  } | null;
  return row?.token;
}

export function handleWakeMode(body: WakeModeRequest): {
  ok: boolean;
  error?: string;
  wake_url?: string;
} {
  const perPeer = typeof body.peer_id === "string";
  const error = wakeModeError(body, perPeer);
  if (error) return { ok: false, error };
  const token = perPeer ? tokenForPeer(body.peer_id!) : undefined;
  if (perPeer && !token) return { ok: false, error: `${body.peer_id} is not a desktop session` };

  const before = activeTopics();
  if (perPeer) {
    db.run("UPDATE desktop_tokens SET wake_mode = ? WHERE peer_id = ?", [
      body.mode === "default" ? null : body.mode!,
      body.peer_id!,
    ]);
  } else {
    db.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('desktop_wake', ?)", [body.mode!]);
    if (body.clear_overrides) db.run("UPDATE desktop_tokens SET wake_mode = NULL");
  }
  // A Monitor still listening on a topic that just went passive gets one
  // "off", which ends it, so the agent doesn't keep re-arming.
  const after = activeTopics();
  for (const topic of before) if (!after.has(topic)) postWake(topic, "off");
  return { ok: true, wake_url: token ? activeWakeUrl(token) : undefined };
}

export function handleWakeStatus(): {
  global: WakeMode;
  relay: string | null;
  relay_token: boolean;
  relay_last_ok: string | null;
  relay_failure: RelayFailure | null;
  peers: { id: string; summary: string; mode: WakeMode; own_setting: boolean }[];
} {
  const rows = db
    .query(`
    SELECT p.id, p.summary, t.wake_mode FROM peers p JOIN desktop_tokens t ON t.peer_id = p.id
    WHERE p.peer_type = 'desktop' ORDER BY p.summary
  `)
    .all() as { id: string; summary: string; wake_mode: string | null }[];
  return {
    global: globalWakeMode(),
    relay: WAKE_ON ? WAKE_RELAY : null,
    relay_token: WAKE_ON && relayToken() !== null,
    relay_last_ok: relayLastOk,
    relay_failure: relayFailure,
    peers: rows.map((r) => ({
      id: r.id,
      summary: r.summary,
      mode: effectiveWakeMode(r.wake_mode),
      own_setting: isWakeMode(r.wake_mode),
    })),
  };
}

/** The token's wake topic, minted on first use (including tokens claimed before topics existed). */
function wakeTopicFor(token: string): string | undefined {
  const row = db.query("SELECT wake_topic FROM desktop_tokens WHERE token = ?").get(token) as {
    wake_topic: string | null;
  } | null;
  if (!row) return undefined;
  if (row.wake_topic) return row.wake_topic;
  const topic = `cp-wake-${Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, "0")).join("")}`;
  db.run("UPDATE desktop_tokens SET wake_topic = ? WHERE token = ?", [topic, token]);
  return topic;
}

// When each topic was last woken for mail. A woken agent reads its whole
// inbox, so mail that lands while earlier mail is still unread rides on that
// wake: waking on every send spent the relay's anonymous daily quota by
// mid-afternoon. The ride lasts WAKE_REPEAT_MS, not until the mail is read,
// so a wake that went out but was never acted on (the agent's read failed, or
// mail landed between its poll and its ack) is repeated by the next send
// after that. An identity nobody reads any more therefore costs at most one
// wake per WAKE_REPEAT_MS, and only while mail is sent to it. A failed
// publish forgets the topic, so the next send tries again. Memory only: after
// a broker restart the next send wakes once more, which is harmless.
const lastWoken = new Map<string, number>();

/**
 * Wake a topic for new mail. `olderUnread` says whether the recipient already
 * had unread mail before this message: if it did and was woken for it within
 * WAKE_REPEAT_MS, this message rides on that wake.
 */
export function wakeForMail(topic: string, olderUnread: boolean): void {
  const now = Date.now();
  const last = lastWoken.get(topic);
  if (olderUnread && last !== undefined && now - last < WAKE_REPEAT_MS) return;
  lastWoken.set(topic, now);
  publishWake(topic);
}

// At most one publish per topic per window. A send inside the window schedules
// one trailing publish at its end, so mail that lands just after a wake (once
// the agent has read its inbox) still wakes it again.
const wakeWindows = new Map<string, { last: number; trailing: boolean }>();

function publishWake(topic: string): void {
  const now = Date.now();
  const w = wakeWindows.get(topic);
  if (w && now - w.last < WAKE_COALESCE_MS) {
    if (!w.trailing) {
      w.trailing = true;
      setTimeout(
        () => {
          w.trailing = false;
          w.last = Date.now();
          postWake(topic);
        },
        w.last + WAKE_COALESCE_MS - now,
      );
    }
    return;
  }
  wakeWindows.set(topic, { last: now, trailing: false });
  postWake(topic);
}

// The relay's current run of failures. A relay that refuses every publish (a
// spent quota answers 429) otherwise fails silently, because mail still
// arrives on the agent's next pull. `bun cli.ts desktop-wake` shows every run;
// agents and the digest are told through wakeFailure().
type RelayFailure = WakeFailure & { failures: number };
let relayFailure: RelayFailure | null = null;
let relayLastOk: string | null = null;

/** One dropped connection is noise; a second failure in a row is worth telling agents about. */
const FAILURES_TO_REPORT = 2;

/** Why wakes aren't going out, or null while they are (or nobody has tried). */
export function wakeFailure(): WakeFailure | null {
  if (!relayFailure || relayFailure.failures < FAILURES_TO_REPORT) return null;
  return { error: relayFailure.error, since: relayFailure.since };
}

/**
 * The relay access token, null without a token file, or "" for a file that
 * holds no usable token. Read on every publish, so saving, replacing or
 * deleting the file takes effect without a broker restart.
 */
function relayToken(): string | null {
  try {
    const token = readFileSync(RELAY_TOKEN_PATH, "utf8").trim();
    chmodSync(RELAY_TOKEN_PATH, 0o600);
    return /^[\x21-\x7e]+$/.test(token) ? token : "";
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? null : "";
  }
}

function relayFailed(topic: string, body: "wake" | "off", error: string): void {
  if (body === "wake") lastWoken.delete(topic);
  // Log the first failure of a run and the recovery, not every send in between.
  if (!relayFailure) {
    console.error(`[claude-peers broker] wake publish failed: ${error}`);
    relayFailure = { error, since: new Date().toISOString(), failures: 1 };
  } else {
    relayFailure = { ...relayFailure, error, failures: relayFailure.failures + 1 };
  }
}

function relayOk(): void {
  relayLastOk = new Date().toISOString();
  if (!relayFailure) return;
  console.error(`[claude-peers broker] wake relay recovered after ${relayFailure.failures} failed publish(es)`);
  relayFailure = null;
}

function statusHint(status: number, signedIn: boolean): string {
  if (status === 429) return " (rate limited: ntfy.sh's daily quota?)";
  if (signedIn && (status === 401 || status === 403)) return " (the relay refused the token)";
  return "";
}

// Fire-and-forget: a slow or dead relay must never delay or fail a send. The
// mail is already queued; the agent still finds it on its next pull.
function postWake(topic: string, body: "wake" | "off" = "wake"): void {
  const token = relayToken();
  if (token === "") {
    relayFailed(topic, body, "the relay token file is empty or unreadable");
    return;
  }
  fetch(`${WAKE_RELAY}/${topic}`, {
    method: "POST",
    body,
    headers: token ? { authorization: `Bearer ${token}` } : {},
    // The token is for the configured relay only: never follow it elsewhere.
    redirect: "manual",
    signal: AbortSignal.timeout(3000),
  })
    .then((r) => {
      // fetch resolves on 4xx/5xx; a rate-limited relay (429) must not fail silently.
      if (r.ok) {
        relayOk();
      } else {
        relayFailed(topic, body, `HTTP ${r.status}${statusHint(r.status, token !== null)}`);
      }
      return r.body?.cancel();
    })
    // Only the error's name and code: a thrown fetch's message can carry the URL, and so the topic.
    .catch((e: { name?: string; code?: string }) =>
      relayFailed(topic, body, `${e?.name ?? "Error"}${e?.code ? ` (${e.code})` : ""}`),
    );
}
