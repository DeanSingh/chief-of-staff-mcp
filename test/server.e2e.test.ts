import { Database } from "bun:sqlite";
import { test, expect, describe, beforeAll, afterAll } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { peerSecret, readSecret, secretPath, PEER_HEADER } from "../src/shared/auth.ts";
import { freePort, startBroker } from "./broker/harness.ts";

/** The repo root, where the entry files live. */
const ROOT = dirname(import.meta.dir);

// Real MCP servers (one CLI, one Desktop) over stdio against a real broker on
// a private port: proves every route the servers use carries the install
// secret and the right peer credential once the broker enforces them.
const PORT = freePort();
const HTTP = `http://127.0.0.1:${PORT}`;
const DIR = mkdtempSync(join(tmpdir(), "cp-e2e-"));
const DB = join(DIR, "peers.db");
// Stand-in for the wake relay, so no test ever publishes to a real one.
const relayHits: Array<{ path: string; body: string }> = [];
let relayStatus = 200;
const relay = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    relayHits.push({ path: new URL(req.url).pathname, body: await req.text() });
    return new Response("ok", { status: relayStatus });
  },
});
const ENV = {
  ...process.env,
  CLAUDE_PEERS_PORT: String(PORT),
  CLAUDE_PEERS_DB: DB,
  CLAUDE_PEERS_LOG: join(DIR, "server.log"),
  CLAUDE_PEERS_WAKE_RELAY: `http://127.0.0.1:${relay.port}`,
};

let broker: ReturnType<typeof Bun.spawn>;

class McpClient {
  proc: ReturnType<typeof Bun.spawn>;
  private buf = "";
  private nextId = 1;
  private waiting = new Map<number, (v: any) => void>();
  /** Methods of the notifications the server sent, in order. */
  notifications: string[] = [];
  /** The server's capabilities from initialize. */
  capabilities: any;
  constructor(env: Record<string, string | undefined>) {
    const proc = Bun.spawn(["bun", `${ROOT}/server.ts`], {
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    this.proc = proc;
    (async () => {
      const dec = new TextDecoder();
      for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
        this.buf += dec.decode(chunk);
        for (let nl = this.buf.indexOf("\n"); nl >= 0; nl = this.buf.indexOf("\n")) {
          const line = this.buf.slice(0, nl);
          this.buf = this.buf.slice(nl + 1);
          try {
            const msg = JSON.parse(line);
            if (msg.id !== undefined && this.waiting.has(msg.id)) {
              this.waiting.get(msg.id)!(msg);
              this.waiting.delete(msg.id);
            } else if (msg.id === undefined && typeof msg.method === "string") {
              this.notifications.push(msg.method);
            }
          } catch {
            /* notification or noise */
          }
        }
      }
    })();
  }
  private write(msg: unknown) {
    (this.proc.stdin as import("bun").FileSink).write(`${JSON.stringify(msg)}\n`);
    (this.proc.stdin as import("bun").FileSink).flush();
  }
  request(method: string, params: unknown): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`timeout: ${method}`)), 8000);
      this.waiting.set(id, (v) => {
        clearTimeout(t);
        resolve(v);
      });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }
  async init() {
    const r = await this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "e2e", version: "0" },
    });
    this.capabilities = r.result.capabilities;
    this.write({ jsonrpc: "2.0", method: "notifications/initialized" });
  }
  async call(name: string, args: Record<string, unknown>): Promise<string> {
    const r = await this.request("tools/call", { name, arguments: args });
    return (r.result?.content ?? []).map((c: { text: string }) => c.text).join("\n");
  }
  async toolNames(): Promise<string[]> {
    const r = await this.request("tools/list", {});
    return r.result.tools.map((t: { name: string }) => t.name);
  }
  async checkMessagesDescription(): Promise<string> {
    const r = await this.request("tools/list", {});
    return r.result.tools.find((t: { name: string }) => t.name === "check_messages").description;
  }
  stop() {
    this.proc.kill();
  }
}

// A desktop peer registered straight with the broker, before any server knows it.
async function registerDesktop(token: string): Promise<string> {
  const secret = readSecret(secretPath(DB))!;
  const res = await fetch(`${HTTP}/register`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
    body: JSON.stringify({
      pid: process.pid,
      cwd: "/tmp/e2e",
      git_root: null,
      tty: null,
      summary: "",
      peer_type: "desktop",
      session_token: token,
    }),
  });
  return ((await res.json()) as { id: string }).id;
}

// A third peer driven directly, the way the broker tests do.
async function asPeer(path: string, id: string, body: Record<string, unknown>) {
  const secret = readSecret(secretPath(DB))!;
  const res = await fetch(`${HTTP}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${secret}`,
      [PEER_HEADER]: peerSecret(secret, id),
    },
    body: JSON.stringify(body),
  });
  return res.json() as Promise<any>;
}

beforeAll(async () => {
  broker = await startBroker(ENV);
});

afterAll(() => {
  broker.kill();
  relay.stop(true);
  rmSync(DIR, { recursive: true, force: true });
});

describe("servers against a hardened broker", () => {
  test("cli and desktop servers register, send, receive and ack", async () => {
    const cli = new McpClient({
      ...ENV,
      CLAUDE_PEERS_PEER_TYPE: "cli",
      CLAUDE_PEERS_NAME: "e2e cli",
      CLAUDE_CODE_SESSION_ID: `e2e-${PORT}`,
    });
    const desk = new McpClient({ ...ENV, CLAUDE_PEERS_PEER_TYPE: "desktop" });
    try {
      await cli.init();
      await desk.init();

      const cliList = await cli.call("list_peers", { scope: "machine" });
      const cliId = cliList.match(/Your peer ID: (\w+)/)?.[1];
      expect(cliId).toBeDefined();

      const claimed = await desk.call("claim_session", { label: "e2e desk" });
      const token = claimed.match(/cs_[0-9a-f]{12}/)?.[0];
      const deskId = claimed.match(/Your peer ID is (\w+)/)?.[1];
      expect(token).toBeDefined();
      expect(deskId).toBeDefined();

      expect(await desk.call("set_summary", { summary: "e2e desk summary", peer_session: token })).toContain(
        "Summary updated",
      );
      expect(await desk.call("send_message", { to_id: cliId, message: "desk to cli", peer_session: token })).toContain(
        "Message sent",
      );
      expect(await cli.call("check_messages", {})).toContain("desk to cli");

      expect(await cli.call("send_message", { to_id: deskId, message: "cli to desk" })).toContain("Message sent");
      expect(await desk.call("check_messages", { peer_session: token })).toContain("cli to desk");
      // Acked: nothing left for the desktop peer.
      expect((await asPeer("/peek-messages", deskId!, { id: deskId })).messages).toEqual([]);

      // The desktop peer's token appears nowhere in what other peers see.
      expect(await cli.call("list_peers", { scope: "machine" })).not.toContain(token!);
    } finally {
      cli.stop();
      desk.stop();
    }
  }, 30_000);

  // Issue #6: one shared server, mail queued for a session before the server
  // knew it, at a lower id than mail it has already seen for another session.
  test("each desktop session keeps its own cursor and preview", async () => {
    const desk = new McpClient({ ...ENV, CLAUDE_PEERS_PEER_TYPE: "desktop" });
    try {
      await desk.init();
      const claimed = await desk.call("claim_session", { label: "e2e A" });
      const tokenA = claimed.match(/cs_[0-9a-f]{12}/)![0];
      const idA = claimed.match(/Your peer ID is (\w+)/)![1]!;

      const tokenB = "cs_bbbbbbbbbbbb";
      const idB = await registerDesktop(tokenB);
      const sender = await registerDesktop("cs_cccccccccccc");
      await asPeer("/send-message", sender, { from_id: sender, to_id: idB, text: "early mail for B" });
      await asPeer("/send-message", sender, { from_id: sender, to_id: idA, text: "private note for A" });
      await Bun.sleep(1500); // a poll cycle sees A's mail

      // The shared tool list says mail is waiting but shows none of it.
      const banner = await desk.checkMessagesDescription();
      expect(banner).toMatch(/waiting/i);
      expect(banner).not.toContain("private note for A");

      // B's first tool call puts it on this server; its older mail still arrives.
      await desk.call("set_summary", { summary: "e2e B", peer_session: tokenB });
      await Bun.sleep(1500);
      expect(await desk.call("set_summary", { summary: "e2e B", peer_session: tokenB })).toContain("early mail for B");

      // B's piggyback didn't clear A's banner; A's check_messages clears the last one.
      expect(await desk.checkMessagesDescription()).toMatch(/waiting/i);
      expect(await desk.call("check_messages", { peer_session: tokenA })).toContain("private note for A");
      expect(await desk.checkMessagesDescription()).not.toMatch(/waiting/i);
    } finally {
      desk.stop();
    }
  }, 30_000);
});

describe("desktop sessions after a reap", () => {
  // Issue #5: a desktop peer reaped while its server keeps running must come
  // back on its own, not stay unreachable until it happens to call set_summary.
  test("a reaped desktop session is re-registered by the next heartbeat", async () => {
    const desk = new McpClient({ ...ENV, CLAUDE_PEERS_PEER_TYPE: "desktop", CLAUDE_PEERS_HEARTBEAT_MS: "1000" });
    try {
      await desk.init();
      const claimed = await desk.call("claim_session", { label: "e2e reaped" });
      const token = claimed.match(/cs_[0-9a-f]{12}/)![0];
      const id = claimed.match(/Your peer ID is (\w+)/)![1]!;
      const sender = await registerDesktop("cs_dddddddddddd");

      await asPeer("/unregister", id, { id }); // as cleanStalePeers does after 30 min without a heartbeat
      expect((await asPeer("/send-message", sender, { from_id: sender, to_id: id, text: "x" })).ok).toBe(false);

      await Bun.sleep(2500); // two heartbeats
      const sent = await asPeer("/send-message", sender, { from_id: sender, to_id: id, text: "you're back" });
      expect(sent.ok).toBe(true);
      expect(await desk.call("check_messages", { peer_session: token })).toContain("you're back");
    } finally {
      desk.stop();
    }
  }, 30_000);
});

describe("desktop sessions that go idle", () => {
  // A Desktop server serves every session it has ever seen. Heartbeating all
  // of them kept abandoned identities alive forever, collecting mail nobody
  // reads. An idle session is dropped instead, and comes back on its next call.
  test("an idle session is no longer kept alive; an active one is; the idle one returns with the same id", async () => {
    const desk = new McpClient({
      ...ENV,
      CLAUDE_PEERS_PEER_TYPE: "desktop",
      CLAUDE_PEERS_HEARTBEAT_MS: "500",
      CLAUDE_PEERS_DESKTOP_IDLE_MS: "1500",
    });
    try {
      await desk.init();
      const a = await desk.call("claim_session", { label: "e2e idle" });
      const tokenA = a.match(/cs_[0-9a-f]{12}/)![0];
      const idA = a.match(/Your peer ID is (\w+)/)![1]!;
      const b = await desk.call("claim_session", { label: "e2e busy" });
      const tokenB = b.match(/cs_[0-9a-f]{12}/)![0];
      const idB = b.match(/Your peer ID is (\w+)/)![1]!;
      const sender = await registerDesktop("cs_eeeeeeeeeeee");

      // A goes quiet past the limit; B keeps calling.
      for (let t = 0; t < 2500; t += 400) {
        await desk.call("check_messages", { peer_session: tokenB });
        await Bun.sleep(400);
      }
      // The broker reaps both, as it does after 30 min without a heartbeat.
      await asPeer("/unregister", idA, { id: idA });
      await asPeer("/unregister", idB, { id: idB });
      await Bun.sleep(1500); // three heartbeats

      expect((await asPeer("/send-message", sender, { from_id: sender, to_id: idA, text: "x" })).ok).toBe(false);
      expect((await asPeer("/send-message", sender, { from_id: sender, to_id: idB, text: "y" })).ok).toBe(true);

      // A's next call brings it back under the same id.
      await desk.call("set_summary", { summary: "e2e idle, back", peer_session: tokenA });
      const sent = await asPeer("/send-message", sender, { from_id: sender, to_id: idA, text: "welcome back" });
      expect(sent.ok).toBe(true);
      expect(await desk.call("check_messages", { peer_session: tokenA })).toContain("welcome back");
    } finally {
      desk.stop();
    }
  }, 30_000);
});

describe("claim_session with a token", () => {
  // Told to "claim your session" again, an agent that still holds its token
  // must keep its id: a new one strands mail sent to the old.
  test("passing the session's token keeps its peer id and its mail; omitting it mints a new one", async () => {
    const desk = new McpClient({ ...ENV, CLAUDE_PEERS_PEER_TYPE: "desktop" });
    try {
      await desk.init();
      const first = await desk.call("claim_session", { label: "e2e reclaim" });
      const token = first.match(/cs_[0-9a-f]{12}/)![0];
      const id = first.match(/Your peer ID is (\w+)/)![1]!;
      const sender = await registerDesktop("cs_ffffffffffff");
      await asPeer("/send-message", sender, { from_id: sender, to_id: id, text: "before the re-claim" });

      const again = await desk.call("claim_session", { label: "e2e reclaim", peer_session: token });
      expect(again).toContain(`Your peer ID is ${id}`);
      expect(again).toContain(token);
      expect(await desk.call("check_messages", { peer_session: token })).toContain("before the re-claim");

      const fresh = await desk.call("claim_session", { label: "e2e reclaim" });
      expect(fresh).not.toContain(`Your peer ID is ${id}`);

      // Only a minted token resumes: anything else gets a new, unguessable one.
      const madeUp = await desk.call("claim_session", { label: "e2e reclaim", peer_session: "/sessions/foo" });
      expect(madeUp).toContain("Session claimed.");
      expect(madeUp).toMatch(/cs_[0-9a-f]{12}/);
      expect(madeUp).not.toContain("/sessions/foo");

      // The example token older instructions printed is shaped like a minted
      // one, but every agent that copied it would share it: it never resumes.
      const example = await desk.call("claim_session", { label: "e2e reclaim", peer_session: "cs_1a2b3c4d5e6f" });
      expect(example).toContain("Session claimed.");
      expect(example.match(/cs_[0-9a-f]{12}/g)?.every((t) => t !== "cs_1a2b3c4d5e6f")).toBe(true);
      const copied = await desk.call("set_summary", { summary: "x", peer_session: "cs_1a2b3c4d5e6f" });
      expect(copied).toContain("not a token minted for you");

      // Our own copy shows no value that would work as a token.
      const missing = await desk.call("send_message", { to_id: id, message: "x" });
      expect(missing).toContain("peer_session");
      expect(missing).not.toMatch(/cs_[0-9a-f]{12}/);
    } finally {
      desk.stop();
    }
  }, 30_000);
});

describe("tool dispatch", () => {
  // Tool names come from the client: one that is an Object prototype key must
  // be as unknown as any other, not dispatched to a built-in.
  test("an unknown tool name is refused, including prototype keys", async () => {
    const cli = new McpClient({
      ...ENV,
      CLAUDE_PEERS_PEER_TYPE: "cli",
      CLAUDE_CODE_SESSION_ID: `e2e-dispatch-${PORT}`,
    });
    try {
      await cli.init();
      for (const name of ["no_such_tool", "constructor", "toString", "__proto__"]) {
        const r = await cli.request("tools/call", { name, arguments: {} });
        expect(JSON.stringify(r)).toContain(`Unknown tool: ${name}`);
      }
    } finally {
      cli.stop();
    }
  }, 30_000);
});

describe("cli sessions after a reap", () => {
  // Issue #5, CLI side: the heartbeat's 404 triggers the re-register, with no
  // list-peers round trip on every beat.
  test("a reaped cli session is re-registered by the next heartbeat", async () => {
    const cli = new McpClient({
      ...ENV,
      CLAUDE_PEERS_PEER_TYPE: "cli",
      CLAUDE_PEERS_NAME: "e2e cli reaped",
      CLAUDE_CODE_SESSION_ID: `e2e-reaped-${PORT}`,
      CLAUDE_PEERS_HEARTBEAT_MS: "1000",
    });
    try {
      await cli.init();
      const id = (await cli.call("list_peers", { scope: "machine" })).match(/Your peer ID: (\w+)/)![1]!;
      const sender = await registerDesktop("cs_eeeeeeeeeeee");

      await asPeer("/unregister", id, { id });
      expect((await asPeer("/send-message", sender, { from_id: sender, to_id: id, text: "x" })).ok).toBe(false);

      await Bun.sleep(2500); // two heartbeats
      // peer_sessions hands the same id back, so the old address works again.
      const sent = await asPeer("/send-message", sender, { from_id: sender, to_id: id, text: "cli is back" });
      expect(sent.ok).toBe(true);
      expect(await cli.call("check_messages", {})).toContain("cli is back");
    } finally {
      cli.stop();
    }
  }, 30_000);
});

describe("desktop wake mode", () => {
  const setMode = async (body: Record<string, unknown>) => {
    const secret = readSecret(secretPath(DB))!;
    const res = await fetch(`${HTTP}/wake-mode`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(200);
  };

  test("a switch reaches a running session, and set_wake changes only that session", async () => {
    const desk = new McpClient({ ...ENV, CLAUDE_PEERS_PEER_TYPE: "desktop", CLAUDE_PEERS_HEARTBEAT_MS: "1000" });
    try {
      await desk.init();
      await setMode({ mode: "passive" });
      const claimed = await desk.call("claim_session", { label: "e2e wake" });
      const token = claimed.match(/cs_[0-9a-f]{12}/)![0];
      expect(claimed).not.toContain("Monitor(");

      // Turned on globally: the session hears about it on its next call.
      await setMode({ mode: "active" });
      await Bun.sleep(2500); // two heartbeats
      const on = await desk.call("set_summary", { summary: "e2e wake", peer_session: token });
      expect(on).toContain(
        "Wake mode for this session is active (set with /desktop-wake or set_wake, or the broker's default).",
      );
      expect(on).toContain("Monitor(");
      const topic = on.match(/cp-wake-[0-9a-f]{24}/)![0];
      // Told once, not on every call.
      expect(await desk.call("set_summary", { summary: "e2e wake", peer_session: token })).not.toContain("Monitor(");

      // The agent goes quiet on its own: its Monitor gets "off", the global mode stays active.
      const off = await desk.call("set_wake", { mode: "passive", peer_session: token });
      expect(off).toContain("now passive");
      for (let i = 0; i < 50 && !relayHits.some((h) => h.path === `/${topic}` && h.body === "off"); i++)
        await Bun.sleep(20);
      expect(relayHits.filter((h) => h.path === `/${topic}`).map((h) => h.body)).toEqual(["off"]);
      await Bun.sleep(1500);
      expect(await desk.call("set_summary", { summary: "e2e wake", peer_session: token })).not.toContain("now ");
    } finally {
      desk.stop();
      await setMode({ mode: "active", clear_overrides: true });
    }
  }, 30_000);

  test("a sender and the unwoken session are both told when the relay refuses wakes", async () => {
    // Each send goes to a fresh session: a second one to the same session within 10 s wouldn't publish.
    const desk = new McpClient({ ...ENV, CLAUDE_PEERS_PEER_TYPE: "desktop", CLAUDE_PEERS_HEARTBEAT_MS: "500" });
    const claim = async (label: string) => {
      const text = await desk.call("claim_session", { label });
      return { id: text.match(/peer ID is (\S+)\./)![1]!, token: text.match(/cs_[0-9a-f]{12}/)![0] };
    };
    try {
      await desk.init();
      await setMode({ mode: "active", clear_overrides: true });
      const from = await claim("e2e sender");
      const targets = [await claim("e2e t1"), await claim("e2e t2"), await claim("e2e t3")];
      relayStatus = 429;
      const replies: string[] = [];
      for (const t of targets) {
        replies.push(await desk.call("send_message", { to_id: t.id, message: "hi", peer_session: from.token }));
        await Bun.sleep(300);
      }
      expect(replies[0]).not.toContain("wakes are failing (");
      expect(replies[2]).toContain("wakes are failing (HTTP 429");
      await Bun.sleep(1200); // two heartbeats
      const read = await desk.call("check_messages", { peer_session: targets[0]!.token });
      expect(read).toContain("claude-peers wakes are failing for every Desktop session");
    } finally {
      relayStatus = 200;
      desk.stop();
    }
  }, 30_000);

  test("a global switch to passive reaches a running session", async () => {
    const desk = new McpClient({ ...ENV, CLAUDE_PEERS_PEER_TYPE: "desktop", CLAUDE_PEERS_HEARTBEAT_MS: "1000" });
    try {
      await desk.init();
      await setMode({ mode: "active", clear_overrides: true });
      const claimed = await desk.call("claim_session", { label: "e2e wake off" });
      const token = claimed.match(/cs_[0-9a-f]{12}/)![0];
      expect(claimed).toContain(
        "Wake mode for this session is active (set with /desktop-wake or set_wake, or the broker's default).",
      );

      await setMode({ mode: "passive" });
      await Bun.sleep(2500); // two heartbeats
      const off = await desk.call("set_summary", { summary: "e2e wake off", peer_session: token });
      expect(off).toContain(
        "Wake mode for this session is now passive (set with /desktop-wake or set_wake, or the broker's default).",
      );
      expect(off).not.toContain("Monitor(");
    } finally {
      desk.stop();
      await setMode({ mode: "active", clear_overrides: true });
    }
  }, 30_000);
});

describe("chief of staff tools", () => {
  const COORDINATOR = ["get_digest", "answer_request", "escalate_request", "ack_digest"];
  // As `bun cli.ts cos` and the hook do: the install secret, no peer credential.
  const operator = async (path: string, body: Record<string, unknown>) => {
    const secret = readSecret(secretPath(DB))!;
    const res = await fetch(`${HTTP}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify(body),
    });
    return res.json() as Promise<any>;
  };
  const requestRow = (id: string) => {
    const db = new Database(DB, { readonly: true });
    try {
      return db.query("SELECT state, answer, escalated_at FROM input_requests WHERE id = ?").get(id);
    } finally {
      db.close();
    }
  };
  const cursorRow = (peer: string) => {
    const db = new Database(DB, { readonly: true });
    try {
      return db.query("SELECT position FROM digest_cursors WHERE peer_id = ?").get(peer);
    } finally {
      db.close();
    }
  };

  test("the named CLI session gets the tools, answers a hook's request, and acks the digest", async () => {
    const askerKey = `e2e-asker-${PORT}`;
    const asker = new McpClient({ ...ENV, CLAUDE_PEERS_PEER_TYPE: "cli", CLAUDE_CODE_SESSION_ID: askerKey });
    const cos = new McpClient({
      ...ENV,
      CLAUDE_PEERS_PEER_TYPE: "cli",
      CLAUDE_CODE_SESSION_ID: `e2e-cos-${PORT}`,
      CLAUDE_PEERS_HEARTBEAT_MS: "1000",
    });
    try {
      await asker.init();
      await cos.init();
      const cosId = (await cos.call("list_peers", { scope: "machine" })).match(/Your peer ID: (\w+)/)![1]!;

      // Claude Code re-lists a server's tools on list_changed only when it declares this.
      expect(cos.capabilities.tools.listChanged).toBe(true);

      // Not named yet: the tools are neither offered nor dispatched.
      for (const name of COORDINATOR) expect(await cos.toolNames()).not.toContain(name);
      expect(JSON.stringify(await cos.request("tools/call", { name: "get_digest", arguments: {} }))).toContain(
        "Unknown tool: get_digest",
      );

      expect((await operator("/set-cos", { peer_id: cosId })).ok).toBe(true);
      await Bun.sleep(2500); // a heartbeat tells the server
      expect(cos.notifications).toContain("notifications/tools/list_changed");
      expect(await cos.toolNames()).toEqual(expect.arrayContaining(COORDINATOR));
      for (const name of COORDINATOR) expect(await asker.toolNames()).not.toContain(name);
      expect(asker.notifications).not.toContain("notifications/tools/list_changed");

      // As the Notification hook files it: by session key.
      const { request_id } = await operator("/request-input", {
        session_key: askerKey,
        question: "Deploy tonight?",
        source: "hook",
      });
      const digest = await cos.call("get_digest", {});
      const head = digest.match(/^cursor (\d+)→(\d+); call ack_digest with (\d+) once you have acted on it\./)!;
      expect(head).not.toBeNull();
      expect(head[3]).toBe(head[2]);
      const to = Number(head[2]);
      const body = JSON.parse(digest.slice(digest.indexOf("\n\n") + 2));
      expect(body.pending.map((r: { id: string }) => r.id)).toContain(request_id);

      // The tool has no answered_via: whatever the agent passes, it is recorded as the chief of staff's.
      const answered = await cos.call("answer_request", { request_id, answer: "Yes, go ahead", answered_via: "human" });
      expect(answered).toContain(`Answered request ${request_id}`);
      expect(answered).toContain("queued — CLI peer");
      const mail = await asker.call("check_messages", {});
      expect(mail).toContain(`Answer from the chief of staff to your request ${request_id}`);
      expect(mail).toContain("Yes, go ahead");
      const db = new Database(DB, { readonly: true });
      try {
        expect(db.query("SELECT answered_via FROM input_requests WHERE id = ?").get(request_id)).toEqual({
          answered_via: "cos",
        });
      } finally {
        db.close();
      }

      expect(await cos.call("ack_digest", { position: to })).toContain(`Acknowledged the digest up to ${to}`);
      expect(await cos.call("get_digest", {})).toStartWith(`cursor ${to}→`);
    } finally {
      asker.stop();
      cos.stop();
      await operator("/set-cos", { peer_id: null });
    }
  }, 30_000);

  test("Desktop: another session on the COS's server is refused by the broker, and nothing is written", async () => {
    const desk = new McpClient({ ...ENV, CLAUDE_PEERS_PEER_TYPE: "desktop", CLAUDE_PEERS_HEARTBEAT_MS: "1000" });
    try {
      await desk.init();
      const a = await desk.call("claim_session", { label: "e2e chief" });
      const tokenA = a.match(/cs_[0-9a-f]{12}/)![0];
      const idA = a.match(/Your peer ID is (\w+)/)![1]!;
      const b = await desk.call("claim_session", { label: "e2e chief" });
      const tokenB = b.match(/cs_[0-9a-f]{12}/)![0];
      const idB = b.match(/Your peer ID is (\w+)/)![1]!;
      expect(idB).not.toBe(idA);

      await operator("/set-cos", { peer_id: idA });
      await Bun.sleep(2500);
      // One server serves both sessions, so both see the tools...
      expect(await desk.toolNames()).toEqual(expect.arrayContaining(COORDINATOR));

      const { request_id } = await operator("/request-input", {
        session_key: `e2e-desk-asker-${PORT}`,
        question: "q?",
      });
      // ...but only A may use them: the broker refuses B on every one.
      for (const [name, args] of [
        ["get_digest", {}],
        ["answer_request", { request_id, answer: "from B" }],
        ["escalate_request", { request_id, note: "from B" }],
        ["ack_digest", { position: 1 }],
      ] as const) {
        const r = await desk.request("tools/call", { name, arguments: { ...args, peer_session: tokenB } });
        expect(r.result.isError).toBe(true);
        expect(r.result.content[0].text).toContain("only the chief of staff");
      }
      expect(requestRow(request_id)).toEqual({ state: "pending", answer: null, escalated_at: null });
      expect(cursorRow(idB)).toBeNull();

      expect(await desk.call("escalate_request", { request_id, note: "needs Dean", peer_session: tokenA })).toContain(
        `Escalated request ${request_id}`,
      );
    } finally {
      desk.stop();
      await operator("/set-cos", { peer_id: null });
    }
  }, 30_000);
});

describe("broker launch", () => {
  test("a broker the server launches writes its stderr to the broker log", async () => {
    // A port with no broker on it, so the server launches its own.
    const port = freePort();
    const log = join(DIR, "broker.log");
    await Bun.write(log, "earlier run\n");
    chmodSync(log, 0o644);
    const server = Bun.spawn(["bun", `${ROOT}/server.ts`], {
      env: {
        ...ENV,
        CLAUDE_PEERS_PORT: String(port),
        CLAUDE_PEERS_DB: join(DIR, "launch.db"),
        CLAUDE_PEERS_BROKER_LOG: log,
        CLAUDE_PEERS_PEER_TYPE: "cli",
      },
      stdin: "pipe",
      stdout: "ignore",
      stderr: "ignore",
    });
    try {
      for (let i = 0; i < 80 && !(await Bun.file(log).text()).includes("listening on"); i++) await Bun.sleep(100);
      const text = await Bun.file(log).text();
      expect(text).toStartWith("earlier run\n"); // appended, not truncated
      expect(text).toContain(`listening on 127.0.0.1:${port}`);
      expect(statSync(log).mode & 0o777).toBe(0o600);
    } finally {
      server.kill();
      await server.exited;
      // The broker outlives the server by design; stop it whether or not the test passed.
      const lsof = Bun.spawnSync(["lsof", "-t", `-iTCP:${port}`, "-sTCP:LISTEN"]);
      const brokerPid = Number(lsof.stdout.toString().trim());
      if (brokerPid) process.kill(brokerPid);
    }
  }, 15_000);
});

describe("broker respawn", () => {
  // Servers started the broker only at their own startup, so after a crash or
  // kill-broker every peer failed until someone started one by hand.
  test("a server whose broker dies starts a new one and carries on", async () => {
    const port = freePort();
    const db = join(DIR, "respawn.db");
    const env = {
      ...ENV,
      CLAUDE_PEERS_PORT: String(port),
      CLAUDE_PEERS_DB: db,
      CLAUDE_PEERS_BROKER_LOG: join(DIR, "respawn-broker.log"),
      CLAUDE_PEERS_PEER_TYPE: "cli",
      CLAUDE_PEERS_NAME: "e2e respawn",
      CLAUDE_CODE_SESSION_ID: `e2e-respawn-${port}`,
    };
    const listener = () =>
      Number(
        Bun.spawnSync(["lsof", "-t", `-iTCP:${port}`, "-sTCP:LISTEN"])
          .stdout.toString()
          .trim(),
      );
    const cli = new McpClient(env);
    try {
      await cli.init();
      const first = listener();
      expect(first).toBeGreaterThan(0);
      process.kill(first);
      let second = 0;
      for (let i = 0; i < 100 && !(second && second !== first); i++) {
        await Bun.sleep(100);
        second = listener();
      }
      expect(second).toBeGreaterThan(0);
      expect(second).not.toBe(first);
      expect(await cli.call("check_messages", {})).toContain("No new messages");
    } finally {
      cli.stop();
      await cli.proc.exited;
      const pid = listener();
      if (pid) process.kill(pid);
    }
  }, 30_000);
});
