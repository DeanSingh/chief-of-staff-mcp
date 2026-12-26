/**
 * Desktop wake mode, the wake relay, and `bun cli.ts desktop-wake`.
 */

import { test, expect, describe, afterAll } from "bun:test";
import { chmodSync, rmSync, statSync, writeFileSync } from "node:fs";
import { ROOT, LIVE_PIDS, freePort, headersFor, postTo, removeDb, startBroker, useBroker } from "./harness.ts";

const { PORT, HTTP, DB, BROKER_ENV, relay, post, restartBroker } = useBroker();

describe("wake relay", () => {
  type Reg = { id: string; wake_topic?: string; wake_url?: string };
  const TOPIC = /^cp-wake-[0-9a-f]{24}$/;
  const sleepers: ReturnType<typeof Bun.spawn>[] = [];
  const livePid = () => {
    const p = Bun.spawn(["sleep", "30"]);
    sleepers.push(p);
    return p.pid;
  };
  afterAll(() => {
    for (const p of sleepers) {
      try {
        p.kill();
      } catch {}
    }
  });
  const regDesktop = (token: string, base = HTTP, db = DB) =>
    postTo<Reg>(base, db, "/register", {
      pid: LIVE_PIDS[0],
      cwd: token,
      git_root: null,
      tty: null,
      summary: "Cowork",
      peer_type: "desktop",
      session_token: token,
    });
  const regCli = (base = HTTP, db = DB) =>
    postTo<Reg>(base, db, "/register", {
      pid: livePid(),
      cwd: "/tmp/wake",
      git_root: null,
      tty: null,
      summary: "Sender",
      peer_type: "cli",
    });
  const hitsFor = (topic: string) => relay.hits.filter((h) => h.path === `/${topic}`);
  async function waitFor(cond: () => boolean, ms = 1000) {
    for (let t = 0; t < ms && !cond(); t += 20) await Bun.sleep(20);
  }

  test("desktop register returns a cp-wake- topic; cli does not", async () => {
    expect((await regDesktop("cs_wake_a")).wake_topic).toMatch(TOPIC);
    expect((await regCli()).wake_topic).toBeUndefined();
  });

  test("desktop register returns the full wake URL on the broker's own relay", async () => {
    // The broker is the single source of truth for the relay: a server whose
    // env names a different relay must not print a URL nobody publishes to.
    const d = await regDesktop("cs_wake_url");
    expect(d.wake_url).toBe(`http://127.0.0.1:${relay.port}/${d.wake_topic}`);
    expect((await regCli()).wake_url).toBeUndefined();
  });

  test("same token → same topic across re-register", async () => {
    const a = await regDesktop("cs_wake_b");
    const b = await regDesktop("cs_wake_b");
    expect(a.wake_topic).toMatch(TOPIC);
    expect(b.id).toBe(a.id);
    expect(b.wake_topic).toBe(a.wake_topic!);
  });

  test("topic survives reap and resurrection", async () => {
    const a = await regDesktop("cs_wake_c");
    await post("/unregister", { id: a.id });
    await restartBroker();
    const b = await regDesktop("cs_wake_c");
    expect(a.wake_topic).toMatch(TOPIC);
    expect(b.id).toBe(a.id);
    expect(b.wake_topic).toBe(a.wake_topic!);
  });

  test("a token minted before topics existed gets one on its next register, then keeps it", async () => {
    const a = await regDesktop("cs_wake_d");
    const { Database } = require("bun:sqlite");
    const d = new Database(DB);
    d.run("UPDATE desktop_tokens SET wake_topic = NULL WHERE token = ?", ["cs_wake_d"]);
    d.close();
    const b = await regDesktop("cs_wake_d");
    expect(b.wake_topic).toMatch(TOPIC);
    expect(b.wake_topic).not.toBe(a.wake_topic!);
    expect((await regDesktop("cs_wake_d")).wake_topic).toBe(b.wake_topic!);
  });

  test("send to a desktop peer publishes exactly 'wake' to its topic", async () => {
    const d = await regDesktop("cs_wake_e");
    const s = await regCli();
    const res = await post<{ ok: boolean }>("/send-message", { from_id: s.id, to_id: d.id, text: "secret plans" });
    expect(res.ok).toBe(true);
    await waitFor(() => hitsFor(d.wake_topic!).length > 0);
    expect(hitsFor(d.wake_topic!)).toEqual([{ path: `/${d.wake_topic}`, body: "wake" }]);
    expect(relay.hits.some((h) => h.body.includes("secret") || h.path.includes(d.id) || h.path.includes(s.id))).toBe(
      false,
    );
  });

  test("list-peers never carries a wake topic", async () => {
    await regDesktop("cs_wake_h");
    const peers = await post<unknown[]>("/list-peers", { scope: "machine", cwd: "/", git_root: null });
    expect(JSON.stringify(peers)).not.toContain("cp-wake-");
  });

  test("send to a cli peer publishes nothing", async () => {
    const a = await regCli();
    const b = await regCli();
    const before = relay.hits.length;
    await post("/send-message", { from_id: a.id, to_id: b.id, text: "hi" });
    await Bun.sleep(300);
    expect(relay.hits.length).toBe(before);
  });

  // The test broker's coalescing window and repeat limit (see useBroker).
  const WINDOW_MS = 1000;
  const REPEAT_MS = 3000;
  const readAll = async (id: string) => {
    const { messages } = await post<{ messages: { id: number }[] }>("/poll-messages", { id });
    await post("/ack-messages", { id, message_ids: messages.map((m) => m.id) });
  };

  test("a burst to an agent that hasn't read yet publishes one wake, with no trailing one", async () => {
    const d = await regDesktop("cs_wake_f");
    const s = await regCli();
    for (let i = 0; i < 5; i++) await post("/send-message", { from_id: s.id, to_id: d.id, text: `m${i}` });
    await Bun.sleep(WINDOW_MS + 300);
    expect(hitsFor(d.wake_topic!).length).toBe(1);
  });

  test("mail while earlier mail is unread rides on its wake; the first mail after a read wakes again", async () => {
    const d = await regDesktop("cs_wake_unread");
    const s = await regCli();
    await post("/send-message", { from_id: s.id, to_id: d.id, text: "first" });
    await waitFor(() => hitsFor(d.wake_topic!).length > 0);
    await Bun.sleep(WINDOW_MS + 100);
    await post("/send-message", { from_id: s.id, to_id: d.id, text: "second" });
    await post("/send-message", { from_id: s.id, to_id: d.id, text: "third" });
    await Bun.sleep(300);
    expect(hitsFor(d.wake_topic!).length).toBe(1);

    await readAll(d.id);
    await post("/send-message", { from_id: s.id, to_id: d.id, text: "fourth" });
    await waitFor(() => hitsFor(d.wake_topic!).length > 1);
    expect(hitsFor(d.wake_topic!).map((h) => h.body)).toEqual(["wake", "wake"]);
  });

  test("unread mail whose wake is older than the repeat limit: the next send wakes again", async () => {
    // A wake can go out and never be acted on (the agent's read failed); mail
    // must not ride on it forever.
    const d = await regDesktop("cs_wake_repeat");
    const s = await regCli();
    await post("/send-message", { from_id: s.id, to_id: d.id, text: "first" });
    await waitFor(() => hitsFor(d.wake_topic!).length > 0);
    await Bun.sleep(REPEAT_MS + 200);
    await post("/send-message", { from_id: s.id, to_id: d.id, text: "second" });
    await waitFor(() => hitsFor(d.wake_topic!).length > 1);
    expect(hitsFor(d.wake_topic!).map((h) => h.body)).toEqual(["wake", "wake"]);
  });

  test("mail just after a wake the agent already read gets one trailing wake when the window closes", async () => {
    const d = await regDesktop("cs_wake_trail");
    const s = await regCli();
    await post("/send-message", { from_id: s.id, to_id: d.id, text: "first" });
    await waitFor(() => hitsFor(d.wake_topic!).length > 0);
    await readAll(d.id);
    await post("/send-message", { from_id: s.id, to_id: d.id, text: "second" });
    await Bun.sleep(200);
    expect(hitsFor(d.wake_topic!).length).toBe(1);
    await waitFor(() => hitsFor(d.wake_topic!).length > 1, WINDOW_MS + 1000);
    expect(hitsFor(d.wake_topic!).length).toBe(2);
  });

  test("a wake the relay refused is tried again on the next message, and the failure shows in wake-status", async () => {
    const d = await regDesktop("cs_wake_retry");
    const s = await regCli();
    const status = () => post<{ relay_failure: { error: string; failures: number } | null }>("/wake-status", {});
    relay.status = 429;
    try {
      await post("/send-message", { from_id: s.id, to_id: d.id, text: "first" });
      await waitFor(() => hitsFor(d.wake_topic!).length > 0);
      await Bun.sleep(100);
      expect((await status()).relay_failure).toMatchObject({ error: expect.stringContaining("HTTP 429"), failures: 1 });
    } finally {
      relay.status = 200;
    }
    await Bun.sleep(WINDOW_MS + 100);
    await post("/send-message", { from_id: s.id, to_id: d.id, text: "second" });
    await waitFor(() => hitsFor(d.wake_topic!).length > 1);
    await Bun.sleep(100);
    expect(hitsFor(d.wake_topic!).length).toBe(2);
    expect((await status()).relay_failure).toBeNull();
  });

  describe("relay access token", () => {
    const TOKEN_FILE = `${DB}.relay-token`;
    type Failure = { error: string; failures: number } | null;
    const status = () => post<{ relay_token: boolean; relay_failure: Failure }>("/wake-status", {});
    /** Sends one message to a fresh desktop peer and returns its topic once the publish settled. */
    async function sendTo(token: string): Promise<string> {
      const d = await regDesktop(token);
      const s = await regCli();
      await post("/send-message", { from_id: s.id, to_id: d.id, text: "x" });
      await Bun.sleep(300);
      return d.wake_topic!;
    }
    const authFor = (topic: string) => relay.auth[relay.hits.findIndex((h) => h.path === `/${topic}`)];
    afterAll(async () => {
      rmSync(TOKEN_FILE, { force: true });
      await sendTo("cs_token_reset"); // ends any failure run for the tests after these
    });

    test("without a token file, publishes are anonymous", async () => {
      expect(authFor(await sendTo("cs_token_none"))).toBeNull();
      expect((await status()).relay_token).toBe(false);
    });

    test("a saved token is sent without a restart, and its file is made owner-only", async () => {
      writeFileSync(TOKEN_FILE, "tk_first\n");
      chmodSync(TOKEN_FILE, 0o644);
      expect(authFor(await sendTo("cs_token_saved"))).toBe("Bearer tk_first");
      expect(statSync(TOKEN_FILE).mode & 0o777).toBe(0o600);
      writeFileSync(TOKEN_FILE, "tk_second");
      expect(authFor(await sendTo("cs_token_replaced"))).toBe("Bearer tk_second");
      const st = await status();
      expect(st.relay_token).toBe(true);
      expect(JSON.stringify(st)).not.toContain("tk_");
    });

    for (const [i, text] of ["", "two words", "tk_a\ntk_b"].entries()) {
      test(`a token file holding ${JSON.stringify(text)} is a reported failure, not an anonymous publish`, async () => {
        writeFileSync(TOKEN_FILE, text);
        const topic = await sendTo(`cs_token_bad${i}`);
        expect(hitsFor(topic)).toEqual([]);
        const st = await status();
        expect(st.relay_failure!.error).toBe("the relay token file is empty or unreadable");
        expect(st.relay_token).toBe(false);
      });
    }

    test("a refused token says so", async () => {
      writeFileSync(TOKEN_FILE, "tk_revoked");
      relay.status = 401;
      try {
        await sendTo("cs_token_refused");
        const { error } = (await status()).relay_failure!;
        expect(error).toBe("HTTP 401 (the relay refused the token)");
      } finally {
        relay.status = 200;
      }
    });

    test("a redirect is not followed, so the token never reaches another address", async () => {
      writeFileSync(TOKEN_FILE, "tk_secret");
      relay.status = 307;
      relay.location = `http://127.0.0.1:${relay.port}/elsewhere`;
      try {
        await sendTo("cs_token_redirect");
        expect(hitsFor("elsewhere")).toEqual([]);
        expect((await status()).relay_failure!.error).toBe("HTTP 307");
      } finally {
        relay.status = 200;
        relay.location = "";
      }
    });
  });

  test("senders, heartbeats and the digest report failing wakes from the second failure until one works", async () => {
    type Told = { wake_failure?: { error: string; since: string } | null };
    const d = await regDesktop("cs_wake_told");
    const s = await regCli();
    const send = async (to_id: string) => {
      const r = await post<Told>("/send-message", { from_id: s.id, to_id, text: "x" });
      await Bun.sleep(WINDOW_MS + 200);
      return r.wake_failure;
    };
    const beat = async (id: string) => (await post<Told>("/heartbeat", { id })).wake_failure;
    const digest = async () => (await post<Told>("/get-digest", {})).wake_failure;
    relay.status = 429;
    try {
      expect(await send(d.id)).toBeUndefined();
      // One failure can be a dropped connection: nobody is told yet.
      expect(await beat(d.id)).toBeUndefined();
      expect(await digest()).toBeNull();
      await send(d.id);
      const failure = { error: expect.stringContaining("HTTP 429"), since: expect.any(String) };
      expect(await send(d.id)).toEqual(failure);
      expect(await beat(d.id)).toEqual(failure);
      expect(await digest()).toEqual(failure);
      // A CLI peer never uses the relay, so neither it nor its senders are told.
      expect(await send(s.id)).toBeUndefined();
      expect(await beat(s.id)).toBeUndefined();
    } finally {
      relay.status = 200;
    }
    await send(d.id);
    expect(await beat(d.id)).toBeUndefined();
    expect(await digest()).toBeNull();
  }, 20_000);

  test("send succeeds when the relay hangs", async () => {
    const d = await regDesktop("cs_wake_g");
    const s = await regCli();
    relay.hang = true;
    try {
      const t0 = performance.now();
      const res = await post<{ ok: boolean }>("/send-message", { from_id: s.id, to_id: d.id, text: "still queued" });
      expect(res.ok).toBe(true);
      expect(performance.now() - t0).toBeLessThan(500);
      const peek = await post<{ messages: Array<{ text: string }> }>("/peek-messages", { id: d.id });
      expect(peek.messages.map((m) => m.text)).toContain("still queued");
    } finally {
      relay.hang = false;
    }
  });

  // Off unless Dean opts in: an unset relay, "off", and a relay that would
  // publish in clear text over the internet all mean no topics and no egress.
  const { CLAUDE_PEERS_WAKE_RELAY: _relay, ...UNSET } = BROKER_ENV;
  for (const [i, [label, env]] of (
    [
      ["unset (the default)", UNSET],
      ["off", { ...BROKER_ENV, CLAUDE_PEERS_WAKE_RELAY: "off" }],
      ["a plain-http remote relay", { ...BROKER_ENV, CLAUDE_PEERS_WAKE_RELAY: "http://ntfy.example" }],
      [
        "a relay URL with shell metacharacters",
        { ...BROKER_ENV, CLAUDE_PEERS_WAKE_RELAY: 'https://ntfy.example/x";touch /tmp/cp-pwned;"' },
      ],
    ] as const
  ).entries()) {
    test(`relay ${label}: no topic, no publish`, async () => {
      const OFF_PORT = freePort();
      const OFF_HTTP = `http://127.0.0.1:${OFF_PORT}`;
      const OFF_DB = `${import.meta.dir}/.test-broker-off-${OFF_PORT}.db`;
      const off = await startBroker({ ...env, CLAUDE_PEERS_PORT: String(OFF_PORT), CLAUDE_PEERS_DB: OFF_DB });
      try {
        const d = await regDesktop(`cs_wake_off${i}`, OFF_HTTP, OFF_DB);
        expect(d.id).toBeDefined();
        expect(d.wake_topic).toBeUndefined();
        expect(d.wake_url).toBeUndefined();
        const s = await regCli(OFF_HTTP, OFF_DB);
        const before = relay.hits.length;
        await postTo(OFF_HTTP, OFF_DB, "/send-message", { from_id: s.id, to_id: d.id, text: "x" });
        await Bun.sleep(300);
        expect(relay.hits.length).toBe(before);
      } finally {
        off.kill();
        await off.exited;
        await removeDb(OFF_DB);
      }
    });
  }

  test("an HTTP error from the relay is logged, without the topic", async () => {
    const ERR_PORT = freePort();
    const ERR_HTTP = `http://127.0.0.1:${ERR_PORT}`;
    const ERR_DB = `${import.meta.dir}/.test-broker-err-${ERR_PORT}.db`;
    const b = await startBroker(
      { ...BROKER_ENV, CLAUDE_PEERS_PORT: String(ERR_PORT), CLAUDE_PEERS_DB: ERR_DB },
      "pipe",
    );
    relay.status = 429;
    try {
      const d = await regDesktop("cs_wake_err", ERR_HTTP, ERR_DB);
      const s = await regCli(ERR_HTTP, ERR_DB);
      // Two refused wakes (the second is a retry) log once; the recovery logs once.
      for (const text of ["x", "y"]) {
        const before = hitsFor(d.wake_topic!).length;
        await postTo(ERR_HTTP, ERR_DB, "/send-message", { from_id: s.id, to_id: d.id, text });
        await waitFor(() => hitsFor(d.wake_topic!).length > before);
        await Bun.sleep(WINDOW_MS + 100);
      }
      relay.status = 200;
      await postTo(ERR_HTTP, ERR_DB, "/send-message", { from_id: s.id, to_id: d.id, text: "z" });
      await waitFor(() => hitsFor(d.wake_topic!).length > 2);
      await Bun.sleep(200);
      b.kill();
      const err = await new Response(b.stderr as ReadableStream).text();
      expect(err.match(/wake publish failed: HTTP 429/g)).toHaveLength(1);
      expect(err).toContain("wake relay recovered after 2 failed publish(es)");
      expect(err).not.toContain(d.wake_topic!);
    } finally {
      relay.status = 200;
      b.kill();
      await b.exited;
      await removeDb(ERR_DB);
    }
  });

  test("a relay that can't be reached is logged and reported without the topic", async () => {
    // freePort() is a port nothing listens on, so the relay refuses the connection.
    const deadRelay = `http://127.0.0.1:${freePort()}`;
    const DEAD_PORT = freePort();
    const DEAD_HTTP = `http://127.0.0.1:${DEAD_PORT}`;
    const DEAD_DB = `${import.meta.dir}/.test-broker-dead-${DEAD_PORT}.db`;
    const b = await startBroker(
      {
        ...BROKER_ENV,
        CLAUDE_PEERS_PORT: String(DEAD_PORT),
        CLAUDE_PEERS_DB: DEAD_DB,
        CLAUDE_PEERS_WAKE_RELAY: deadRelay,
      },
      "pipe",
    );
    try {
      const d = await regDesktop("cs_wake_dead", DEAD_HTTP, DEAD_DB);
      const s = await regCli(DEAD_HTTP, DEAD_DB);
      await postTo(DEAD_HTTP, DEAD_DB, "/send-message", { from_id: s.id, to_id: d.id, text: "x" });
      let failure: { error: string } | null = null;
      for (let t = 0; t < 3000 && !failure; t += 50) {
        failure = (await postTo<{ relay_failure: { error: string } | null }>(DEAD_HTTP, DEAD_DB, "/wake-status", {}))
          .relay_failure;
        if (!failure) await Bun.sleep(50);
      }
      expect(failure).not.toBeNull();
      expect(failure!.error).not.toContain(d.wake_topic!);
      expect(failure!.error).not.toContain(deadRelay);
      b.kill();
      const err = await new Response(b.stderr as ReadableStream).text();
      expect(err).toContain("wake publish failed:");
      expect(err).not.toContain(d.wake_topic!);
    } finally {
      b.kill();
      await b.exited;
      await removeDb(DEAD_DB);
    }
  });

  describe("wake mode", () => {
    const setMode = (body: Record<string, unknown>) =>
      fetch(`${HTTP}/wake-mode`, {
        method: "POST",
        headers: headersFor(DB, "/wake-mode", body),
        body: JSON.stringify(body),
      });
    const status = () =>
      post<{ global: string; relay: string | null; peers: { id: string; mode: string; own_setting: boolean }[] }>(
        "/wake-status",
        {},
      );
    const beat = (id: string) => post<{ ok: boolean; wake_url?: string }>("/heartbeat", { id });
    // These tests share one broker with the rest of the file: leave it active.
    afterAll(async () => {
      await setMode({ mode: "active", clear_overrides: true });
    });

    test("a broker started with a relay is active by default", async () => {
      const d = await regDesktop("cs_mode_a");
      expect((await status()).global).toBe("active");
      expect((await status()).peers.find((p) => p.id === d.id)).toMatchObject({ mode: "active", own_setting: false });
      expect((await beat(d.id)).wake_url).toBe(d.wake_url!);
    });

    test("passive: no wake URL, no publish, and an armed topic gets one 'off'", async () => {
      const d = await regDesktop("cs_mode_b");
      const s = await regCli();
      expect((await setMode({ mode: "passive" })).status).toBe(200);
      await waitFor(() => hitsFor(d.wake_topic!).length > 0);
      expect(hitsFor(d.wake_topic!)).toEqual([{ path: `/${d.wake_topic}`, body: "off" }]);

      expect((await regDesktop("cs_mode_b")).wake_url).toBeUndefined();
      expect((await beat(d.id)).wake_url).toBeUndefined();
      await post("/send-message", { from_id: s.id, to_id: d.id, text: "hi" });
      await Bun.sleep(300);
      expect(hitsFor(d.wake_topic!)).toHaveLength(1); // still just the "off"

      // Switching to the mode it's already in sends nothing.
      await setMode({ mode: "passive" });
      await Bun.sleep(200);
      expect(hitsFor(d.wake_topic!)).toHaveLength(1);
      await setMode({ mode: "active" });
    });

    test("an agent's own setting wins over the global one, and default clears it", async () => {
      const keep = await regDesktop("cs_mode_keep");
      const other = await regDesktop("cs_mode_other");
      const s = await regCli();
      await setMode({ mode: "passive" });
      expect((await setMode({ mode: "active", peer_id: keep.id })).status).toBe(200);

      expect((await beat(keep.id)).wake_url).toBe(keep.wake_url!);
      expect((await beat(other.id)).wake_url).toBeUndefined();
      expect((await status()).peers.find((p) => p.id === keep.id)).toMatchObject({ mode: "active", own_setting: true });
      const before = hitsFor(keep.wake_topic!).length;
      await post("/send-message", { from_id: s.id, to_id: keep.id, text: "still awake?" });
      await waitFor(() => hitsFor(keep.wake_topic!).length > before);
      expect(hitsFor(keep.wake_topic!).at(-1)).toEqual({ path: `/${keep.wake_topic}`, body: "wake" });

      // Back to the global (passive) mode: that's a switch to passive, so "off".
      expect((await setMode({ mode: "default", peer_id: keep.id })).status).toBe(200);
      await waitFor(() => hitsFor(keep.wake_topic!).at(-1)?.body === "off");
      expect(hitsFor(keep.wake_topic!).at(-1)!.body).toBe("off");
      expect((await beat(keep.id)).wake_url).toBeUndefined();
      await setMode({ mode: "active" });
    });

    test("--all clears every agent's own setting", async () => {
      const d = await regDesktop("cs_mode_all");
      await setMode({ mode: "active", peer_id: d.id });
      await setMode({ mode: "passive", clear_overrides: true });
      expect((await status()).peers.find((p) => p.id === d.id)).toMatchObject({ mode: "passive", own_setting: false });
      await setMode({ mode: "active" });
    });

    test("the mode survives a broker restart", async () => {
      const d = await regDesktop("cs_mode_restart");
      await setMode({ mode: "passive" });
      await restartBroker();
      expect((await status()).global).toBe("passive");
      expect((await regDesktop("cs_mode_restart")).wake_url).toBeUndefined();
      expect(d.wake_url).toBeDefined();
      await setMode({ mode: "active" });
    });

    test("bad requests are refused", async () => {
      const c = await regCli();
      expect((await setMode({ mode: "loud" })).status).toBe(400);
      expect((await setMode({ mode: "default" })).status).toBe(400); // default needs an agent
      expect((await setMode({ mode: "active", peer_id: c.id })).status).toBe(400); // not a desktop session
      expect(
        (
          await fetch(`${HTTP}/wake-mode`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ mode: "passive" }),
          })
        ).status,
      ).toBe(401);
      expect((await status()).global).toBe("active");
    });
  });
});

describe("cli desktop-wake", () => {
  const run = async (...args: string[]) => {
    const p = Bun.spawn(["bun", `${ROOT}/cli.ts`, "desktop-wake", ...args], {
      env: { ...process.env, CLAUDE_PEERS_PORT: String(PORT), CLAUDE_PEERS_DB: DB },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, out, err] = await Promise.all([
      p.exited,
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
    ]);
    return { code, out, err };
  };
  const desk = async (summary: string, token: string) =>
    (
      await post<{ id: string }>("/register", {
        pid: process.pid,
        cwd: `/tmp/${summary}`,
        git_root: null,
        tty: null,
        summary,
        peer_type: "desktop",
        session_token: token,
      })
    ).id;

  test("sets one agent by a unique part of its summary, then back to the global mode", async () => {
    const id = await desk("Quokka wake agent", "cs_cliwake_quokka1");
    const on = await run("active", "quokka");
    expect(on.code).toBe(0);
    expect(on.out).toMatch(new RegExp(`${id}\\s+active\\*`));
    const back = await run("default", id);
    expect(back.code).toBe(0);
    expect(back.out).not.toMatch(new RegExp(`${id}\\s+\\w+\\*`));
  });

  test("refuses a name that matches several agents, or none", async () => {
    await desk("Wombat wake agent one", "cs_cliwake_wombat1");
    await desk("Wombat wake agent two", "cs_cliwake_wombat2");
    const many = await run("active", "wombat");
    expect(many.code).toBe(1);
    expect(many.err).toContain('"wombat" matches 2 Desktop sessions');
    const none = await run("active", "no-such-agent-xyz");
    expect(none.code).toBe(1);
    expect(none.err).toContain('No Desktop session matches "no-such-agent-xyz"');
  });

  test("status says when the relay is refusing wakes", async () => {
    const id = await desk("Numbat wake agent", "cs_cliwake_numbat");
    const sender = await post<{ id: string }>("/register", {
      pid: process.ppid,
      cwd: "/tmp/numbat-sender",
      git_root: null,
      tty: null,
      summary: "sender",
      peer_type: "cli",
    });
    relay.status = 429;
    try {
      const before = relay.hits.length;
      await post("/send-message", { from_id: sender.id, to_id: id, text: "x" });
      for (let t = 0; t < 1000 && relay.hits.length === before; t += 20) await Bun.sleep(20);
      await Bun.sleep(100);
      const r = await run("status");
      expect(r.code).toBe(0);
      expect(r.out).toMatch(/Relay failing since .*HTTP 429/);
    } finally {
      relay.status = 200;
    }
    await post("/send-message", { from_id: sender.id, to_id: id, text: "y" });
    await Bun.sleep(1300); // past the coalescing window
    const ok = await run("status");
    expect(ok.out).toContain("Last publish the relay accepted: ");
    expect(ok.out).not.toContain("Relay failing");
  });

  test("an unknown mode, or default without an agent, prints usage and exits 1", async () => {
    for (const args of [["bogus"], ["default"]]) {
      const r = await run(...args);
      expect(r.code).toBe(1);
      expect(r.err).toContain("Usage: bun cli.ts desktop-wake");
    }
  });
});
