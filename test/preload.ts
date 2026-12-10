/**
 * Runs before every test file. Server modules read their log paths at import,
 * so unit tests that load them wrote to the user's real ~/.claude-peers.log,
 * and since log rotation, could rotate it. Point both logs at a temp dir.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "cp-test-logs-"));
// Always, even if the shell exports them: a test run must never touch real logs.
process.env.CLAUDE_PEERS_LOG = join(dir, "peers.log");
process.env.CLAUDE_PEERS_BROKER_LOG = join(dir, "broker.log");
