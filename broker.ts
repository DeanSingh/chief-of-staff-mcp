#!/usr/bin/env bun
/**
 * claude-peers broker daemon
 *
 * A singleton HTTP server on localhost:7899 backed by SQLite.
 * Tracks all registered Claude Code peers and routes messages between them.
 *
 * Auto-launched by the MCP server if not already running.
 * Run directly: bun broker.ts
 *
 * The code lives in src/broker/; this file stays at the repo root because
 * the MCP server launches it by this path.
 */

import { DB_PATH, PORT } from "./src/broker/config.ts";
import { db } from "./src/broker/db.ts";
import { startServer } from "./src/broker/http.ts";
import { cleanStalePeers } from "./src/broker/liveness.ts";
import { CODE_VERSION } from "./src/broker/version.ts";

// Take the port first. When a broker dies, every running server starts one
// and all but the first lose the port; a loser must exit here, before its
// startup sweep and VACUUM touch the live broker's DB. Nothing is served
// until the synchronous startup below returns.
try {
  startServer();
} catch (e) {
  if ((e as { code?: string })?.code !== "EADDRINUSE") throw e;
  console.error(`[claude-peers broker] 127.0.0.1:${PORT} is already in use (another broker is running); exiting`);
  process.exit(1);
}

cleanStalePeers();

// Reclaim disk space after initial cleanup
db.run("VACUUM");

// Periodically clean stale peers (every 30s)
setInterval(cleanStalePeers, 30_000);

console.error(
  `[claude-peers broker] listening on 127.0.0.1:${PORT} (db: ${DB_PATH}, code: ${CODE_VERSION ?? "unknown"})`,
);
