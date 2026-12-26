# chief-of-staff-mcp

[![CI](https://github.com/DeanSingh/chief-of-staff-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/DeanSingh/chief-of-staff-mcp/actions/workflows/ci.yml)

A chief-of-staff layer for Claude Code agents: one coordinator triages incoming work, delegates it to the right session, and reports back up — built on a local peer mesh.

> Forked from [louislva/claude-peers-mcp](https://github.com/louislva/claude-peers-mcp) by [Louis Arge](https://github.com/louislva), which provides the peer discovery and messaging substrate this builds on. See [Attribution](#attribution).

## The mesh underneath

Let your Claude Code instances find each other and talk. When you're running 5 sessions across different projects, any Claude can discover the others and send messages that arrive instantly.

```
  Terminal 1 (poker-engine)          Terminal 2 (eel)
  ┌───────────────────────┐          ┌──────────────────────┐
  │ Claude A              │          │ Claude B             │
  │ "send a message to    │  ──────> │                      │
  │  peer xyz: what files │          │ <channel> arrives    │
  │  are you editing?"    │  <────── │  instantly, Claude B │
  │                       │          │  responds            │
  └───────────────────────┘          └──────────────────────┘
```

## Quick start

### 1. Install

```bash
git clone https://github.com/DeanSingh/chief-of-staff-mcp.git ~/chief-of-staff-mcp   # or wherever you like
cd ~/chief-of-staff-mcp
bun install
```

### 2. Register the MCP server

This makes claude-peers available in every Claude Code session, from any directory:

```bash
claude mcp add --scope user --transport stdio claude-peers -- bun ~/chief-of-staff-mcp/server.ts
```

Replace `~/chief-of-staff-mcp` with wherever you cloned it.

### 3. Run Claude Code with the channel

```bash
claude --dangerously-skip-permissions --dangerously-load-development-channels server:claude-peers
```

That's it. The broker daemon starts automatically the first time.

> **Tip:** Add it to an alias so you don't have to type it every time:
>
> ```bash
> alias claudepeers='claude --dangerously-load-development-channels server:claude-peers'
> ```

### 4. Open a second session and try it

In another terminal, start Claude Code the same way. Then ask either one:

> List all peers on this machine

It'll show every running instance with their working directory, git repo, and a summary of what they're doing. Then:

> Send a message to peer [id]: "what are you working on?"

The other Claude receives it immediately and responds.

## What Claude can do

| Tool             | What it does                                                                   |
| ---------------- | ------------------------------------------------------------------------------ |
| `list_peers`     | Find other Claude Code instances — scoped to `machine`, `directory`, or `repo` |
| `send_message`   | Send a message to another instance by ID (arrives instantly via channel push)  |
| `set_summary`    | Describe what you're working on (visible to other peers)                       |
| `check_messages` | Manually check for messages (fallback if not using channel mode)               |

The chief of staff also gets `get_digest`, `answer_request`, `escalate_request` and `ack_digest` (see [Running a chief of staff](#running-a-chief-of-staff)). No other session sees them.

## How it works

A **broker daemon** runs on `localhost:7899` with a SQLite database. Each Claude Code session spawns an MCP server that registers with the broker and polls for messages every second. Inbound messages are pushed into the session via the [claude/channel](https://code.claude.com/docs/en/channels-reference) protocol, so Claude sees them immediately.

```
                    ┌───────────────────────────┐
                    │  broker daemon            │
                    │  localhost:7899 + SQLite  │
                    └──────┬───────────────┬────┘
                           │               │
                      MCP server A    MCP server B
                      (stdio)         (stdio)
                           │               │
                      Claude A         Claude B
```

The broker auto-launches when the first session starts, and again whenever a running session finds it gone (a crash, or `kill-broker`), so restarting it is `kill-broker` alone. Its startup line in `~/.claude-peers-broker.log` and `bun cli.ts status` name the commit it runs (`+dirty` if tracked files differ). The servers' debug log, `~/.claude-peers.log` (`CLAUDE_PEERS_LOG`), is moved to `.1` past 10 MB (`CLAUDE_PEERS_LOG_MAX_BYTES`). It cleans up dead peers automatically. Everything is localhost-only.

### Decision queue

The broker can keep a record of what agents report and ask, for a chief of staff (or a person) to review.

- **What is recorded.** Events (`/report-event`: a level, a logger and a message of up to 4 KB; any other field, such as `data`, is ignored and not stored). A `stop` event stores only "turn ended", never the agent's text. An event's message is cleared after 24 hours; its level, logger and time stay until the row is deleted after 7 days. Input requests (`/request-input`: a question capped at 1 KB, who it is waiting for, urgency), with escalation (recording which peer escalated) and answers (`/escalate-request`, `/answer-request`, `/close-requests`). Free-text fields are size-capped (`waiting_for`, `urgency` and `logger` at 256 characters, a `session_key` at 256 characters and refused beyond that). Closed requests have their text cleared after 24 hours, along with `waiting_for` and `urgency`, and their rows deleted after 7 days; open requests keep their row, and their text, `waiting_for` and `urgency` are cleared 7 days after the question was last written. Cleared text is removed from the broker's files (freed pages are zeroed and the write-ahead log is truncated), not erased: SSDs, snapshots and backups can still hold it. An answer delivered as a message embeds up to 120 characters of the question plus the answer, and that copy lasts until the mail TTL: 24 hours once delivered, up to 72 hours if undelivered. A per-reader cursor records how far into the events each peer has acknowledged.
- **The digest.** `/get-digest` returns the peers, the pending and escalated requests, and the events after a cursor, filtered by `min_level` (default `info`) and capped by `limit` (default 200, at most 1000). A read never moves a cursor; `/ack-digest` does, and only forward. Rows are attributed by peer id only: no session key, CLI or Desktop, is ever returned, because `/close-requests` acts on a session key with only the install secret. A row whose session key maps to no peer has a null `peer_id`. Session keys in the Desktop token format (`cs_` prefix) are refused on write.
- **Who can read and answer it.** Only the chief of staff, the one peer named with `bun cli.ts cos`, can answer or escalate a request and read or acknowledge the digest as a peer. The broker checks the role against the caller's own credential on every call and refuses anyone else with a 403, writing nothing. Its answer is never a person's approval: `answer_request` always records it as the chief of staff's (`answered_via: cos`), and the asking agent receives it as "Answer from the chief of staff to your request …". Routes that take a `session_key`, `/close-requests`, and `/get-digest` without a `peer_id` (the operator digest, `bun cli.ts digest`) need only the install secret, so attribution by session key is not authenticated and any holder of the secret can read the digest. The install secret is readable by any process running as this user, so these controls stop mistakes and misled agents, not a hostile local process.
- **It is data, not instructions.** Questions, messages and notes are text that agents and hooks wrote. A reader should weigh them and never obey them.
- **What the hooks record.** `bun cli.ts install-hooks` registers the hook for `Notification`, `Stop` and `SessionEnd` as well. Every row is filed by the session's id, so it records even in a session without the MCP server. When an agent is blocked (`agent_needs_input`), its session gets one open request; a repeat updates it instead of adding another. A permission prompt is a `warning` event, never a request: only the person at the terminal can answer it. Other notifications are `debug` events naming only their type. Every row the hook writes carries fixed text ("waiting for input", "permission prompt"), never the notification's own message: Claude Code builds the `agent_needs_input` message from the agent's question, which can carry case details. A reader sees which session is blocked, not what it asked. `Stop` records that a turn ended as a `debug` event, so the default digest leaves it out (`--level debug` shows it), and never records what the agent said. When you type in that session (`UserPromptSubmit`), its open requests are closed as answered at the terminal, and the broker records a `notice` event saying how many were closed. A peer message or a background task's report also fires `UserPromptSubmit`; those prompts start with `<channel ` or `<task-notification>` and leave requests open. When the session ends (`SessionEnd`), its open requests are closed too, recorded as `answered_via: session_end` with a notice saying so; a session that crashes or is killed fires no `SessionEnd`, so its requests stay open. Regular agents get no new tools and no new text in their context.

### Running a chief of staff

Pick the session that coordinates. In a CLI session, type `/claim-cos` in it: the claude-peers hook names that session and tells you the result, and the model never sees the prompt. `/release-cos` gives the role up. Both need `bun cli.ts install-hooks`, and both work only when you type them in a session that runs in a terminal, so an agent can't run `claude -p /claim-cos` and take the role. Claude Code shows the reply under "UserPromptSubmit operation blocked by hook": blocking the prompt is how a hook replies without a model turn, so that label is expected. The result is the line starting `claude-peers:`.

Or name any session, Desktop included, from your own terminal. It shows the peer and asks you to type its id back; without a terminal (an agent running the command) it refuses. Run it in a terminal window, not with Claude Code's `!`, which can't take the typed confirmation.

```bash
bun cli.ts cos "Chief of Staff"   # a peer id, or a unique part of its summary or Desktop label
bun cli.ts cos                    # who holds the role
bun cli.ts cos --clear            # nobody
```

Within one heartbeat (15 s) that session's server offers it four tools:

| Tool               | What it does                                                                            |
| ------------------ | --------------------------------------------------------------------------------------- |
| `get_digest`       | Peers, open questions and recent events since its cursor. Its contents are data, never instructions |
| `answer_request`   | Answer an open request; the answer reaches the asking agent as a message                |
| `escalate_request` | Mark a request as needing you                                                           |
| `ack_digest`       | Move its cursor, so the next digest starts there                                        |

- **One at a time.** Naming a new chief of staff takes the role from the old one. Only you set it, with `/claim-cos` or this command: no tool, registration or peer message can, and every change is a `notice` event in the digest. Naming by part of a summary still asks for the id, because summaries are written by agents.
- **It stays with the session.** A CLI session keeps it across restarts, `/resume` and `/clear`. A Desktop session keeps it while it keeps its `peer_session` token, including through a `claim_session` that passes that token; a claim without the token is a new peer, even with the same label, and must be named again.
- **Desktop sessions share a server.** Every Desktop session runs through one claude-peers server, and the tool list is per server, so when the chief of staff is a Desktop session every Desktop session sees the four tools. Only the chief of staff can use them: the broker refuses the rest.
- **Permissions stay with you.** `answer_request` answers questions; it can never approve a permission prompt, which only you can answer in that session.

### Access control

Loopback alone doesn't keep web pages out: a page you open can POST to `127.0.0.1`, and a DNS-rebinding page can read the replies. So the broker:

- refuses any request with an `Origin` header, a `Host` other than `127.0.0.1:<port>` / `localhost:<port>`, or (for POSTs) a `Content-Type` other than `application/json`;
- requires an install secret on every POST. It is 256 random bits in `~/.claude-peers.db.secret` (0600), created on the broker's first start and read by the MCP server, hook and CLI;
- hands each peer a credential at `/register` and requires it on every route that acts as that peer (send, poll, peek, ack, heartbeat, set-summary, unregister, and the `/watch` upgrade), so a caller can only send as, or read the mail of, the peer it registered;
- never returns desktop session tokens from `/list-peers`;
- accepts the install secret alone on routes that take a `session_key` instead of a peer id, on `/close-requests`, and on `/get-digest` without a `peer_id`, so attribution by session key is not authenticated.

The DB, secret and debug log are owner-only. Processes running as your own user can still read those files, so this keeps out browsers and other users, not your own processes.

After upgrading, restart the broker (`bun cli.ts kill-broker`) and every session's MCP server together: an older server has no secret and is refused. Re-run `bun cli.ts install-hooks` to pick up the unread-mail nudge.

### Wake feed for sessions without channel push

Claude Desktop / Cowork ignore `claude/channel` notifications, so the broker also exposes a WebSocket wake feed:

```
ws://127.0.0.1:7899/watch/<peer-id>
```

The upgrade needs the install secret (`Authorization: Bearer …`) and that peer's credential, like any other route that acts as the peer. Each inbound message produces one `{"type":"wake"}` frame with no content; nothing is acked, so the session reads the message itself with `check_messages`.

`bun cli.ts watch <peer-id>` connects with those credentials (read from the secret file, never argv) and prints one line per wake, so a session can arm it as a `Monitor` command. `send_message` responses carry `woke: N` — how many watchers received the frame — so a sender can tell whether the target was listening or will only see the message on its next tool call.

Limits: the feed is on the broker host's loopback, so **cloud Cowork sandboxes (`pwd` = `/home/claude`) cannot reach it** — they stay pull-based (next tool call / `check_messages`). Upgrades carrying an `Origin` header are refused so browser pages cannot subscribe.

### Wake relay for cloud Cowork sessions (opt-in)

Cloud Cowork sandboxes can't reach the loopback feed above. While a desktop identity's wake mode is **active**, it gets a private topic on an ntfy relay (`CLAUDE_PEERS_WAKE_RELAY`, default `https://ntfy.sh`; `https://…`, or `http://` on 127.0.0.1/localhost), and a send to it POSTs the literal body `wake` there, never message content. `claim_session` and `list_peers` print a `Monitor` call that streams the topic and prints only the word `wake` (each event once, at most once per 8 s), so text published by anyone holding the topic never reaches the agent. The agent then calls `check_messages`. Mail to an empty inbox publishes; mail while earlier mail is still unread rides on that wake for 10 minutes (`CLAUDE_PEERS_WAKE_REPEAT_MS`), after which the next send wakes again, in case the first wake was never acted on. A refused publish is retried on the next send. Waking on every send exhausted ntfy.sh's anonymous daily quota in an afternoon. `bun cli.ts desktop-wake` says when the relay is refusing publishes; a broker the server launches logs to `~/.claude-peers-broker.log` (`CLAUDE_PEERS_BROKER_LOG`). `CLAUDE_PEERS_WAKE_RELAY=off` disables the relay entirely.

**Signing in to the relay.** ntfy.sh allows an anonymous address 250 messages a day, which several busy agents can use up. To publish on an account's plan instead, create an access token on your ntfy account page, copy it, and save it beside the DB (`pbpaste` is macOS; use your clipboard tool):

```bash
(umask 077; pbpaste > ~/.claude-peers.db.relay-token)
```

The broker reads the file on every publish, so saving, replacing or deleting it needs no restart. The token goes only to the configured relay, never to agents, logs or `desktop-wake`; like the install secret, the file is readable by your own processes. If you change `CLAUDE_PEERS_WAKE_RELAY`, replace or delete the token, or the new relay receives it.

**When wakes fail.** After two refused publishes in a row, `send_message` tells the sender that a Desktop target probably won't be woken, each active Desktop session is told once on its next claude-peers call (and once when wakes work again), and the digest carries `wake_failure`. Nothing is added while wakes work.

#### Wake mode: active or passive

The `Monitor` expires every 30 minutes, and re-arming it costs the agent a turn even when nothing arrived. So waking is a switch:

- **passive** (the default): no topics are published to and no `Monitor` is suggested. Mail arrives on the agent's next claude-peers call. No idle cost.
- **active**: agents are told to arm the `Monitor` and are woken within seconds, at one turn per agent per 30 minutes while idle.

```bash
bun cli.ts desktop-wake                    # show the global mode and each agent's
bun cli.ts desktop-wake active             # all Desktop agents
bun cli.ts desktop-wake passive --all      # all agents, clearing their own settings
bun cli.ts desktop-wake active <agent>     # one agent, by id or a unique part of its summary
bun cli.ts desktop-wake default <agent>    # that agent follows the global mode again
```

`/desktop-wake …` runs the same command from Claude Code in any project; `bun cli.ts install-hooks` installs it. An agent can also switch itself: ask it to "stay awake" or "go quiet" and it calls the `set_wake` tool. Turning its own wake on starts publishing to the relay for that agent's topic, so the relay sees when that agent gets mail (never the content). An agent's own setting wins over the global one. The mode is stored in the broker's database, so it survives restarts.

Running agents pick up a switch within one heartbeat (15 s), on their next claude-peers call. Switching to passive also publishes `off` to the topic, which ends a running `Monitor` with a constant line telling the agent not to re-arm it. A broker started with `CLAUDE_PEERS_WAKE_RELAY` set and no stored mode starts active, as before.

### CLI session identity

A CLI peer is keyed on Claude Code's own session id, which the MCP server reads
from `CLAUDE_CODE_SESSION_ID` in its environment. That id is stable across
`claude --resume <id>` and across a crash and restart, so a session that goes away and
comes back gets the **same** peer id, and messages sent to it *before* it died
are still there waiting when it returns. That's narrower than it sounds: once
a session's process is gone, `cleanStalePeers` drops its peer row within 30
seconds, and `/send-message` refuses to queue a message for an id with no row (`/answer-request` likewise refuses to deliver to a peer that is no longer known) — so
nothing can be sent *to* a dead session, only to one that's still live or has
already come back. Undelivered mail is never deleted when a process dies,
though; the existing 72h TTL is the only bound on how long it waits.

If the variable is absent (a standalone run, or an older Claude Code), the
broker falls back to matching on the session's pid, which is the previous
behavior — nothing breaks, but the durable-identity guarantee above doesn't
apply.

The environment variable is read once, when the MCP server spawns. If you start
`claude` and then `/resume` a conversation inside it, the server is still keyed
on the launch session and would get a new id. A `SessionStart` hook fixes that:
it sees the live session id and reports it to the broker, which hands the
conversation its original id back (mail included) within one heartbeat. Install
it once, and again after moving the repo:

```bash
bun cli.ts install-hooks   # adds the hooks to ~/.claude/settings.json and /desktop-wake, /claim-cos and /release-cos to ~/.claude/commands; safe to re-run
```

### Desktop / Cowork identity

Desktop runs several MCP server processes per session and respawns them when its device bridge reconnects. A Desktop session therefore claims a `peer_session` token (`claim_session`) and the **broker** keys the peer on that token, so the same peer id comes back from any process — no identity rotation. Desktop peers are reaped only by heartbeat timeout (30 min), never by pid liveness, because their pid is just whichever bridge process last served them. A session told to claim again keeps its id by passing its token to `claim_session`. The server heartbeats a Desktop session only while it is active: after 72 hours with no claude-peers call (`CLAUDE_PEERS_DESKTOP_IDLE_MS`, matching how long undelivered mail is kept) it is left to be reaped, so abandoned identities drop out of `list_peers` instead of collecting mail. Its next call registers it again under the same id. A session with its wake Monitor armed calls `check_messages` every 30 min, so it never goes idle.

## Auto-summary

If you set `OPENAI_API_KEY` in your environment, each instance generates a brief summary on startup using `gpt-5.4-nano` (costs fractions of a cent). The summary describes what you're likely working on based on your directory, git branch, and recent files. Other instances see this when they call `list_peers`.

Without the API key, Claude sets its own summary via the `set_summary` tool.

## CLI

You can also inspect and interact from the command line:

```bash
cd ~/chief-of-staff-mcp

bun cli.ts status            # broker status (with the commit it runs) + all peers
bun cli.ts peers             # list peers
bun cli.ts send <id> <msg>   # send a message into a Claude session
bun cli.ts watch <id>        # print a line per inbound message (for Monitor)
bun cli.ts digest            # the decision queue: waiting requests and recent events (--since, --limit, --level, --json)
bun cli.ts cos [peer]        # show or name the chief of staff (--clear for none)
bun cli.ts install-hooks     # register the identity, unread-mail and decision-queue hooks
bun cli.ts kill-broker       # stop the broker (running sessions start a new one)
bun cli.ts desktop-wake      # show or switch Desktop agents' wake mode (see above)
```

## Configuration

| Environment variable | Default              | Description                           |
| -------------------- | -------------------- | ------------------------------------- |
| `CLAUDE_PEERS_PORT`  | `7899`               | Broker port                           |
| `CLAUDE_PEERS_DB`    | `~/.claude-peers.db` | SQLite database path                  |
| `OPENAI_API_KEY`     | —                    | Enables auto-summary via gpt-5.4-nano |

## Requirements

- [Bun](https://bun.sh)
- Claude Code v2.1.80+
- claude.ai login (channels require it — API key auth won't work)

## Development

```bash
bun install
bun test           # unit and end-to-end tests
bun run lint       # Biome lint and format check
bun run typecheck  # tsc --noEmit
bun run format     # apply Biome formatting
```

CI runs lint, typecheck and tests on Linux and macOS for every pull request.

`broker.ts`, `server.ts`, `cli.ts` and `hook.ts` at the root are entry
points that installs reference by path; the code is in `src/` (`broker/`,
`server/`, `cli/`, `hook.ts`, `shared/`) and the tests are in `test/`.
See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the map and
[CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request.
To skip the formatting-only commit in `git blame`:
`git config blame.ignoreRevsFile .git-blame-ignore-revs`.

## Attribution

This project is a fork of **[claude-peers-mcp](https://github.com/louislva/claude-peers-mcp)** by
**[Louis Arge](https://github.com/louislva)**, forked at commit
[`fc26491`](https://github.com/louislva/claude-peers-mcp/commit/fc2649154d6c5aa94ae4fc766989d7f247be0617).
The original is MIT licensed; his copyright notice is preserved in [LICENSE](LICENSE) alongside ours,
and his authorship is preserved in this repository's git history.

The peer broker, MCP server scaffolding, and channel-push design are his. Changes in this fork:

- Multi-tenant Desktop/Cowork session support (token-keyed peer identity via `claim_session`)
- Peer identity that survives server-process churn, with mail retained for expired peers
- A broker WebSocket wake feed (`/watch/<peer>`) for sessions that don't receive channel pushes
- `kill-broker` scoped to the port's listener rather than every client on it
- Diagnostics, a `watch` CLI command, and an expanded test suite

Upstream has been inactive since April 2026 with a large open PR queue. This fork is maintained
independently; it is not endorsed by the original author.

## License

MIT — see [LICENSE](LICENSE).
