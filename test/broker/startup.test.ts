/**
 * Broker startup: a second broker on a taken port leaves the live DB alone,
 * and a broker says which code it is running.
 */

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { ROOT, useBroker } from "./harness.ts";

const { HTTP, DB, BROKER_ENV } = useBroker();

describe("broker startup", () => {
  // When a broker dies, every server starts one; all but the first lose the
  // port. A loser must exit before its startup sweep touches the live DB.
  // Must run within 30s of this file's broker starting (keep it first): its
  // periodic sweep would remove the planted row too and hide a regression.
  test("a broker that can't take the port exits without sweeping the DB", async () => {
    const dead = Bun.spawn(["true"]);
    await dead.exited;
    const d = new Database(DB);
    const now = new Date().toISOString();
    d.run(
      "INSERT INTO peers (id, pid, cwd, summary, peer_type, registered_at, last_seen) VALUES (?, ?, '/tmp/x', '', 'cli', ?, ?)",
      ["deadpeer", dead.pid, now, now],
    );
    d.close();

    const loser = Bun.spawn(["bun", `${ROOT}/broker.ts`], { env: BROKER_ENV, stdout: "ignore", stderr: "pipe" });
    const code = await loser.exited;
    const err = await new Response(loser.stderr as ReadableStream).text();
    expect(code).not.toBe(0);
    expect(err).toContain("is already in use");

    const after = new Database(DB, { readonly: true });
    expect(after.query("SELECT id FROM peers WHERE id = 'deadpeer'").get()).not.toBeNull();
    after.close();
  });

  test("/health says which commit the broker is running", async () => {
    const health = (await (await fetch(`${HTTP}/health`)).json()) as { code?: string };
    const head = Bun.spawnSync(["git", "-C", ROOT, "rev-parse", "--short", "HEAD"]).stdout.toString().trim();
    expect(health.code).toMatch(new RegExp(`^${head}(\\+dirty)?$`));
  });
});
