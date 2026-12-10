/**
 * The debug log. Tool calls are logged by name and argument keys only.
 */

import { appendFileSync, chmodSync, renameSync, statSync } from "node:fs";
import { DEBUG_LOG_PATH } from "./config.ts";

// Every server on the machine appends to one file, and nothing trimmed it:
// it reached 125 MB. Past this size it is moved to <path>.1 (one generation).
const LOG_MAX_BYTES = Number(process.env.CLAUDE_PEERS_LOG_MAX_BYTES) || 10 * 1024 * 1024;
// Checked every this many lines, not on every write.
const ROTATE_CHECK_EVERY = 500;
let linesUntilCheck = 0;

/** Moves `path` to `path`.1 if it is over `max` bytes, and starts a fresh owner-only file. */
export function rotateIfLarge(path: string, max: number): void {
  try {
    if (statSync(path).size <= max) return;
    renameSync(path, `${path}.1`);
    tightenLogFile(path);
  } catch {
    // Logging must never break the server
  }
}

// --- Utility ---

// Claude Desktop launches one MCP server process per consumer (local app,
// localMcpBridge for remote/Cowork sessions). Only one of them gets a log
// file — the bridge instance's stderr goes to /dev/null, which makes the
// sessions that actually hit bugs invisible. Mirror every log line to a
// file so both processes are diagnosable.
/** The debug log records peer ids and tool names: owner-only. */
export function tightenLogFile(path: string): void {
  try {
    appendFileSync(path, "", { mode: 0o600 });
    chmodSync(path, 0o600);
  } catch {
    // Logging must never break the server
  }
}

/** One log line per tool call. Names only: values carry session tokens and message text. */
export function toolCallLogLine(name: string, args: Record<string, unknown> | undefined): string {
  return `Tool call ${name} args=[${Object.keys(args ?? {}).join(", ")}]`;
}

export function log(msg: string) {
  const line = `[claude-peers] ${msg}`;
  // MCP stdio servers must only use stderr for logging (stdout is the MCP protocol)
  console.error(line);
  if (--linesUntilCheck <= 0) {
    linesUntilCheck = ROTATE_CHECK_EVERY;
    rotateIfLarge(DEBUG_LOG_PATH, LOG_MAX_BYTES);
  }
  try {
    appendFileSync(DEBUG_LOG_PATH, `${new Date().toISOString()} pid=${process.pid} ${line}\n`);
  } catch {
    // Logging must never break the server
  }
}
