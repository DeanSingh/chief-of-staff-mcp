# Changelog

Notable changes. There are no tagged releases yet; `main` is the release.

## Unreleased

### Changed

- A broker that can't take its port exits before its startup sweep and
  `VACUUM`, so the extra brokers started when every server sees the broker
  die no longer touch the live broker's DB (#35).
- The servers' debug log (`~/.claude-peers.log`) is moved to `.1` past 10 MB
  (`CLAUDE_PEERS_LOG_MAX_BYTES`), keeping one generation. It had grown to
  125 MB (#35).

- A Desktop session with no claude-peers call for 72 hours
  (`CLAUDE_PEERS_DESKTOP_IDLE_MS`) is no longer heartbeated, so the broker
  reaps it and it leaves `list_peers`. The shared Desktop server kept every
  identity it had ever served alive, so abandoned ids stayed listed and
  collected mail. Its next call brings it back under the same id.
- `claim_session` given the session's own `peer_session` token returns the
  same identity instead of minting a new one, so an agent told to claim again
  keeps its id and its mail. Only a minted `cs_` token resumes; the example
  token the instructions used to print (`cs_1a2b3c4d5e6f`) is refused as a
  session key, and the instructions no longer show one.
- A running server that finds the broker gone starts a new one and retries,
  so a crashed or killed broker comes back by itself. `kill-broker` says so.

- A send to a Desktop peer wakes it only when its inbox was empty, or its
  last wake failed or is over 10 minutes old (`CLAUDE_PEERS_WAKE_REPEAT_MS`).
  Waking on every send spent ntfy.sh's anonymous daily quota, after which
  every wake was refused with HTTP 429 (#32).
- A broker the server launches appends its stderr to
  `~/.claude-peers-broker.log` (`CLAUDE_PEERS_BROKER_LOG`) instead of
  inheriting the server's, which nothing read once that server exited (#32).

- The `Stop` hook's "turn ended" event is `debug`, not `info`, so the
  default digest leaves it out (#24).
- The wake copy tells Desktop agents to keep the Monitor running silently:
  no reports that it fired, expired or was re-armed, or that a check found
  nothing (#23).
- The wake copy states the session's mode and how it is set (`/desktop-wake`,
  `set_wake`, or the broker's default), on claim, on `list_peers`, and when
  a switch either way reaches a running session (#19).
- No function in `src/` is over the complexity limit: the broker's routes
  and the server's tools dispatch from tables, and registration reads as
  its precedence order. Broker tests are split by area (#17).
- Code moved into `src/` and tests into `test/`; the root entry files stay
  for existing installs (#13).
- Stricter typecheck, pinned dev tooling, and a cognitive-complexity limit
  (#13).
- Biome lint and formatting, and CI on Linux and macOS (#12).

### Added

- The broker signs in to the wake relay with an access token saved in
  `~/.claude-peers.db.relay-token`, so publishes use that account's plan
  instead of ntfy.sh's anonymous 250 a day (#40).
- Failing wakes are reported: `send_message` tells the sender, active Desktop
  sessions hear of an outage and its end once each, and the digest carries
  `wake_failure`. `desktop-wake` also shows when the relay last accepted a
  publish. Before, only `desktop-wake` and the broker log showed an outage
  (#40).
- The broker names the commit it runs (`+dirty` if tracked files differ) in
  its startup log line and in `/health`; `bun cli.ts status` prints it (#35).
- `/wake-status` reports a run of refused relay publishes as
  `relay_failure`, and `bun cli.ts desktop-wake` prints it. The broker logs
  the first failure of a run and the recovery, not every publish (#32).
- `/claim-cos` and `/release-cos`: type one in a CLI session to make it the
  chief of staff, or give the role up. The hook carries it out and blocks the
  prompt, only when the session has a terminal, so an agent can't run it
  through `claude -p`, and the model can't invoke either command.
  `install-hooks` installs both (#27).
- The chief of staff: `bun cli.ts cos` names one peer, and only it can
  answer or escalate requests and read or acknowledge the digest as a peer;
  the broker checks the role on every call. Its server offers it
  `get_digest`, `answer_request`, `escalate_request` and `ack_digest`; every
  other session's tools are unchanged (#25).
- Hook capture for the decision queue: `install-hooks` also registers
  `Notification`, `Stop` and `SessionEnd`. A blocked agent raises one input
  request per session, a permission prompt is a warning event, and typing in
  the session or ending it closes its open requests (a peer message or task
  report does not). No agent text from `Stop` is recorded (#22).
- `bun cli.ts digest`: the decision queue from the terminal, with
  `--since`, `--limit`, `--level` and `--json`. It never moves a cursor, and
  strips control characters from agent text (#22).
- Decision queue in the broker: `events`, input requests with answer
  delivery, and a digest with an acknowledged cursor (#20).
- Desktop wake mode: active or passive, globally or per agent, with
  `bun cli.ts desktop-wake`, `/desktop-wake` and the `set_wake` tool. Passive
  is the default (#10).
- Durable CLI peer identity across restarts and `/resume` (#1).
- Content-free wake relay for cloud Cowork sessions (#2).

### Fixed

- A resumed CLI session got its old peer id back with a blank summary: the
  SessionStart re-key moved the new process's row (registered before the
  agent set a summary) onto the old id. It now keeps the session's saved
  summary unless the new row has its own (#36).
- The chief of staff's tools now appear in its running session. The server
  declares `tools.listChanged`, without which Claude Code ignored the
  re-list notice, and a session restarted with `claude --continue`, which
  takes its named id only after startup, is now told too (#26).
- `bun cli.ts watch` exits with the broker's reason when its credentials
  are refused (#12).
- A reaped peer re-registers on its next heartbeat (#9, #5).
- Each peer has its own message cursor and unread preview, so a session no
  longer misses mail or sees another session's (#8, #6).
- A returning peer gets its own summary back, not the repo's latest (#4).

### Security

- `/watch` requires the install secret and the watched peer's credential,
  and its frames carry no message content (#7).
- The broker refuses browser-shaped requests and requires an install secret
  and per-peer credentials (#3).
- If you run an older checkout, pull, then restart the broker
  (`bun cli.ts kill-broker`) and your sessions so every part runs the fixed
  code.
