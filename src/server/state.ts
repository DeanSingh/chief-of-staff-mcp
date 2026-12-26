/**
 * Mutable state shared across the server's modules.
 */

import type { PeerId, WakeFailure } from "../shared/types.ts";

export const state = {
  /** The CLI host peer's id; null on a Desktop server, which has no host peer. */
  myId: null as PeerId | null,
  myCwd: process.cwd(),
  myGitRoot: null as string | null,
  /** The most recent summary, for re-registration. */
  myLastSummary: "",
};

// For desktop (Cowork), multiple sessions share this server process.
// Each session registers as a separate peer, keyed by its peer_session value.
// wakeNotice: a wake mode switch the session hasn't been told about yet,
// appended to its next tool result. lastActive: when the session last made a
// claude-peers call (Date.now()); the heartbeat drops it after DESKTOP_IDLE_MS.
// wakeFailure: the relay failure as of the last heartbeat; toldWakeFailing:
// whether the session has been told, so it hears of each outage and recovery once.
export type DesktopPeer = {
  peerId: PeerId;
  summary: string;
  wakeUrl?: string;
  wakeNotice?: string;
  wakeFailure?: WakeFailure;
  toldWakeFailing?: boolean;
  lastActive: number;
};
export const desktopPeers = new Map<string, DesktopPeer>();
