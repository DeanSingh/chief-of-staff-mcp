/**
 * MCP request handlers: tools/list and tools/call.
 */

import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { Peer, PeerId, PollMessagesResponse, RegisterResponse, WakeFailure } from "../shared/types.ts";
import { brokerFetch, isNotFound, remember } from "./client.ts";
import { PEER_NAME, PEER_TYPE } from "./config.ts";
import { COORDINATOR_HANDLERS } from "./coordination.ts";
import { ackMessages, appendPendingMessages, clearPreview, deliveryStatus, inboxes, unreadBanner } from "./delivery.ts";
import { log, toolCallLogLine } from "./log.ts";
import { mcp } from "./mcp.ts";
import {
  cliRegisterBody,
  desktopRegisterBody,
  getDesktopPeerId,
  isExampleToken,
  isMintedToken,
  isAmbiguousSession,
  mintSessionToken,
  resolvableSession,
  TOKEN_PLACEHOLDER,
} from "./sessions.ts";
import { desktopPeers, state } from "./state.ts";
import { offerCos, servesCos } from "./role.ts";
import { COORDINATOR_TOOLS, SESSION_PARAM, buildTools } from "./tools.ts";
import { WAKE_PASSIVE_NOTICE, peerListHeader, takeWakeNotices, wakeCopy, wakeInstructions } from "./wake.ts";

function missingSessionIdError(toolName: string): string {
  let exampleArgs = "";
  switch (toolName) {
    case "set_summary":
      exampleArgs = '"summary": "...",';
      break;
    case "send_message":
      exampleArgs = '"to_id": "...", "message": "...",';
      break;
  }
  return `❌ claude-peers: Desktop sessions must pass \`${SESSION_PARAM}\` on "${toolName}" calls.

This MCP server is shared across all Desktop/Cowork sessions on this machine. Without \`${SESSION_PARAM}\`, your tool call cannot be attributed to your session — summaries get overwritten and messages get routed to the wrong session.

NOTE: the parameter is \`${SESSION_PARAM}\`, NOT \`session_id\`. Claude Desktop's remote-tools layer reserves the name \`session_id\` and strips it before the call reaches this server, so a value passed under that name is silently discarded.

To get your ${SESSION_PARAM}:
1. Call claim_session({ "label": "<short name for this session, e.g. PM agent>" }).
2. It returns your token: "cs_" followed by 12 hex characters.
3. Pass that token as \`${SESSION_PARAM}\` on every claude-peers tool call.

Do NOT use \`pwd\` — every cloud Cowork session shares /home/claude, so it cannot tell sessions apart and the server rejects it.

Example:
  ${toolName}({
    ${exampleArgs}
    "${SESSION_PARAM}": "${TOKEN_PLACEHOLDER}"
  })

Retry this call with ${SESSION_PARAM} included.`;
}

function ambiguousSessionError(toolName: string, value: string): string {
  return `❌ claude-peers: "${value}" is not a unique session identifier, so "${toolName}" was rejected.

${
  isExampleToken(value)
    ? "That is the example from claude-peers' own instructions, not a token minted for you. Every session that copied it would share it"
    : "Every cloud Cowork session runs with this same working directory. If sessions keyed on it, they would all share"
} ONE peer identity: your summary would overwrite another agent's, and a message addressed to that peer could be delivered back to you instead of the agent you meant to reach.

Fix — claim your own identity, then reuse it:
1. Call claim_session({ "label": "<short name for this session, e.g. PM agent>" }).
2. It returns your token: "cs_" followed by 12 hex characters.
3. Pass that token as \`${SESSION_PARAM}\` on EVERY later claude-peers call, including a retry of this one.
4. Remember the token for the whole conversation. If you are told to claim again, pass it to claim_session as \`${SESSION_PARAM}\` to keep your peer ID. Only a claim without it creates a new peer identity.`;
}

/**
 * Refuses a Desktop tool call that has no usable session key, or null to let
 * it through. One Desktop server serves every session, so a call without its
 * own key would act as some other session.
 */
function sessionGuard(name: string, args: ToolArgs, sessionId: string | undefined): ToolResult | null {
  // Tools that establish identity rather than requiring one.
  const EXEMPT = name === "list_peers" || name === "claim_session";

  // GUARD 2: reject session keys that are not unique per session. Accepting
  // /home/claude silently aliases every cloud Cowork session onto one peer —
  // summaries overwrite each other and messages can be delivered back to the
  // sender. Failing loudly here is strictly better than aliasing quietly.
  if (PEER_TYPE === "desktop" && !EXEMPT && sessionId && isAmbiguousSession(sessionId)) {
    log(`REJECTED ${name}: ambiguous ${SESSION_PARAM}="${sessionId}"`);
    return {
      content: [
        {
          type: "text" as const,
          text: ambiguousSessionError(name, sessionId),
        },
      ],
      isError: true,
    };
  }

  // GUARD 1: desktop sessions must pass a session key for identity-bearing
  // tools. The MCP server process is shared across all Desktop/Cowork
  // sessions, so without one, tool calls collapse onto the host peer (state.myId)
  // and multiple sessions overwrite each other's summaries. list_peers is
  // exempt because it's read-only and sessions need it for discovery;
  // claim_session is exempt because it is how a session gets a key.
  if (PEER_TYPE === "desktop" && !sessionId && !EXEMPT) {
    log(`REJECTED ${name}: no ${SESSION_PARAM}. arg keys=[${Object.keys(args ?? {}).join(", ")}]`);
    return {
      content: [
        {
          type: "text" as const,
          text: missingSessionIdError(name),
        },
      ],
      isError: true,
    };
  }
  return null;
}

/** Installs the tools/list and tools/call handlers on the MCP server. */
export function registerHandlers(): void {
  mcp.setRequestHandler(ListToolsRequestSchema, async () => {
    const served = new Set([...(state.myId ? [state.myId] : []), ...[...desktopPeers.values()].map((e) => e.peerId)]);
    const previews = [...served].map((id) => inboxes.get(id)?.preview ?? "").filter(Boolean);
    const banner = unreadBanner(previews, PEER_TYPE, served.size);
    const tools = buildTools(PEER_TYPE, offerCos());
    if (!banner) return { tools };

    // Inject the banner into check_messages description
    const dynamicTools = tools.map((t) => {
      if (t.name === "check_messages") {
        return { ...t, description: `${banner}\n\n${t.description}` };
      }
      return t;
    });
    return { tools: dynamicTools };
  });

  mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
    log(toolCallLogLine(req.params.name, req.params.arguments));
    const { name, arguments: args } = req.params;
    // Prefer SESSION_PARAM. `session_id` is still accepted for direct MCP
    // clients (Claude Code CLI, .mcp.json), where nothing strips it — but it
    // never survives Desktop's remote-devices path. See SESSION_PARAM above.
    const sessionId = (args?.[SESSION_PARAM] ?? args?.session_id) as string | undefined;

    const refused = sessionGuard(name, args, sessionId);
    if (refused) return refused;

    // claim_session resumes only a minted token. Any other value (a pwd, a
    // made-up string) is ignored there, so the claim mints an unguessable
    // token instead of registering the caller's string as its bearer token.
    const identitySession =
      name === "claim_session" && !isMintedToken(sessionId) ? undefined : resolvableSession(sessionId);
    const effectivePeerId =
      identitySession && PEER_TYPE === "desktop" ? await getDesktopPeerId(identitySession) : state.myId;
    const toolResult = await handleTool(name, args, effectivePeerId, identitySession);
    const entry = identitySession ? desktopPeers.get(identitySession) : undefined;
    if (entry) entry.lastActive = Date.now();
    toolResult.content.push(...takeWakeNotices(entry).map((n) => ({ type: "text" as const, text: `\n\n${n}` })));
    return appendPendingMessages(toolResult, name, effectivePeerId);
  });
}

export type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

/** The claim_session reply: the session's id and token, how to use them, and its wake copy. */
function claimedText(lead: string, id: PeerId, token: string, wakeUrl: string | undefined): string {
  const wake = wakeCopy(wakeUrl, "claim");
  return `${lead} Your peer ID is ${id}.

Your ${SESSION_PARAM} token is:

${token}

Pass \`"${SESSION_PARAM}": "${token}"\` on EVERY subsequent claude-peers call (send_message, set_summary, check_messages). Remember it for the whole conversation. If you are ever told to claim your session again, pass this token to claim_session: you keep this peer ID and its mail. A claim without it creates a new peer identity.

Next: call set_summary (with your token) to tell other peers what you are working on.${wake ? `\n\n${wake}` : ""}`;
}

async function claimSession(
  args: ToolArgs,
  effectivePeerId: PeerId | null,
  sessionId: string | undefined,
): Promise<ToolResult> {
  // A session that still holds its token keeps its identity. Minting a new
  // one stranded mail sent to the old id, and left the old id listed.
  const resumed = sessionId ? desktopPeers.get(sessionId) : undefined;
  if (sessionId && effectivePeerId && resumed) {
    log(`Re-claimed a session -> same peer ${effectivePeerId}`);
    return {
      content: [
        {
          type: "text" as const,
          text: claimedText(
            "✅ Session resumed: same identity as before.",
            effectivePeerId,
            sessionId,
            resumed.wakeUrl,
          ),
        },
      ],
    };
  }
  const label = ((args as { label?: string })?.label ?? "").trim();
  const token = mintSessionToken();
  try {
    const reg = remember(
      await brokerFetch<RegisterResponse>("/register", {
        ...desktopRegisterBody(token, label || PEER_NAME),
        cwd: label ? `${state.myCwd} (${label})` : state.myCwd,
      }),
    );
    desktopPeers.set(token, {
      peerId: reg.id,
      summary: label || PEER_NAME,
      wakeUrl: reg.wake_url,
      lastActive: Date.now(),
    });
    log(`Claimed a session -> peer ${reg.id} (${label})`);
    return {
      content: [{ type: "text" as const, text: claimedText("✅ Session claimed.", reg.id, token, reg.wake_url) }],
    };
  } catch (e) {
    return {
      content: [
        {
          type: "text" as const,
          text: `Error claiming session: ${e instanceof Error ? e.message : String(e)}`,
        },
      ],
      isError: true,
    };
  }
}

async function listPeers(
  args: ToolArgs,
  effectivePeerId: PeerId | null,
  sessionId: string | undefined,
): Promise<ToolResult> {
  const scope = (args as { scope: string }).scope as "machine" | "directory" | "repo";
  try {
    const peers = await brokerFetch<Peer[]>("/list-peers", {
      scope,
      cwd: state.myCwd,
      git_root: state.myGitRoot,
      exclude_id: effectivePeerId,
    });

    const header = effectivePeerId
      ? peerListHeader(effectivePeerId, sessionId ? desktopPeers.get(sessionId)?.wakeUrl : undefined)
      : `⚠️ You have no peer identity yet. Desktop/Cowork sessions must call \`claim_session\` (with a short label) to get a \`${SESSION_PARAM}\` token, then pass that token on every claude-peers tool call except list_peers. Do NOT use \`pwd\` — every cloud session shares /home/claude and would collide onto one identity. Note the parameter is \`${SESSION_PARAM}\`, NOT \`session_id\` — Claude Desktop reserves that name and strips it in transit. Until you claim one, other peers cannot message you and set_summary/send_message will error.\n\n`;

    if (peers.length === 0) {
      return {
        content: [
          {
            type: "text" as const,
            text: `${header}No other Claude Code instances found (scope: ${scope}).`,
          },
        ],
      };
    }

    const lines = peers.map((p) => {
      const parts = [`ID: ${p.id}`, `Type: ${p.peer_type ?? "cli"}`, `PID: ${p.pid}`, `CWD: ${p.cwd}`];
      if (p.git_root) parts.push(`Repo: ${p.git_root}`);
      if (p.tty) parts.push(`TTY: ${p.tty}`);
      if (p.summary) parts.push(`Summary: ${p.summary}`);
      parts.push(`Last seen: ${p.last_seen}`);
      return parts.join("\n  ");
    });

    return {
      content: [
        {
          type: "text" as const,
          text: `${header}Found ${peers.length} peer(s) (scope: ${scope}):\n\n${lines.join("\n\n")}`,
        },
      ],
    };
  } catch (e) {
    return {
      content: [
        {
          type: "text" as const,
          text: `Error listing peers: ${e instanceof Error ? e.message : String(e)}`,
        },
      ],
      isError: true,
    };
  }
}

async function sendMessage(
  args: ToolArgs,
  effectivePeerId: PeerId | null,
  _sessionId: string | undefined,
): Promise<ToolResult> {
  const { to_id, message } = args as { to_id: string; message: string };
  if (!to_id) {
    return {
      content: [
        {
          type: "text" as const,
          text: "Missing to_id. Call list_peers first to get peer IDs, then pass the ID as to_id.",
        },
      ],
      isError: true,
    };
  }
  if (!effectivePeerId) {
    return {
      content: [{ type: "text" as const, text: "Not registered with broker yet" }],
      isError: true,
    };
  }
  try {
    const result = await brokerFetch<{
      ok: boolean;
      error?: string;
      woke?: number;
      target_last_seen?: string;
      target_type?: string;
      wake_failure?: WakeFailure;
    }>(
      "/send-message",
      {
        from_id: effectivePeerId,
        to_id,
        text: message,
      },
      effectivePeerId,
    );
    if (!result.ok) {
      return {
        content: [{ type: "text" as const, text: `Failed to send: ${result.error}` }],
        isError: true,
      };
    }
    return {
      content: [{ type: "text" as const, text: `Message sent to peer ${to_id}: ${deliveryStatus(result)}.` }],
    };
  } catch (e) {
    return {
      content: [
        {
          type: "text" as const,
          text: `Error sending message: ${e instanceof Error ? e.message : String(e)}`,
        },
      ],
      isError: true,
    };
  }
}

/** The broker reaped this peer: register it again with `summary`, in one call. Returns the new id. */
async function reregisterWithSummary(sessionId: string | undefined, summary: string): Promise<PeerId> {
  if (sessionId && PEER_TYPE === "desktop") {
    desktopPeers.delete(sessionId);
    const reg = remember(await brokerFetch<RegisterResponse>("/register", desktopRegisterBody(sessionId, summary)));
    desktopPeers.set(sessionId, { peerId: reg.id, summary, wakeUrl: reg.wake_url, lastActive: Date.now() });
    log(`Re-registered a desktop session as peer ${reg.id}`);
    return reg.id;
  }
  const reg = remember(await brokerFetch<RegisterResponse>("/register", cliRegisterBody(summary)));
  state.myId = reg.id;
  state.myLastSummary = summary;
  log(`Re-registered as peer ${state.myId} after stale cleanup`);
  return reg.id;
}

async function setSummary(
  args: ToolArgs,
  effectivePeerId: PeerId | null,
  sessionId: string | undefined,
): Promise<ToolResult> {
  const { summary } = args as { summary: string };
  if (!effectivePeerId) {
    return {
      content: [{ type: "text" as const, text: "Not registered with broker yet" }],
      isError: true,
    };
  }
  try {
    await brokerFetch("/set-summary", { id: effectivePeerId, summary }, effectivePeerId);
    // Update the right summary store
    if (sessionId && PEER_TYPE === "desktop") {
      const entry = desktopPeers.get(sessionId);
      if (entry) entry.summary = summary;
    } else {
      state.myLastSummary = summary;
    }
    return {
      content: [{ type: "text" as const, text: `Summary updated: "${summary}" (your peer ID: ${effectivePeerId})` }],
    };
  } catch (e) {
    // If peer was cleaned up, re-register
    const errMsg = e instanceof Error ? e.message : String(e);
    if (isNotFound(e)) {
      try {
        const id = await reregisterWithSummary(sessionId, summary);
        return {
          content: [
            { type: "text" as const, text: `Re-registered and summary set: "${summary}" (new peer ID: ${id})` },
          ],
        };
      } catch {
        // fall through to error
      }
    }
    return {
      content: [
        {
          type: "text" as const,
          text: `Error setting summary: ${errMsg}`,
        },
      ],
      isError: true,
    };
  }
}

async function setWake(
  args: ToolArgs,
  effectivePeerId: PeerId | null,
  sessionId: string | undefined,
): Promise<ToolResult> {
  const mode = (args as { mode?: string })?.mode;
  const entry = sessionId ? desktopPeers.get(sessionId) : undefined;
  if (!effectivePeerId || !entry) {
    return {
      content: [{ type: "text" as const, text: "set_wake is for Desktop sessions: claim_session first." }],
      isError: true,
    };
  }
  try {
    const r = await brokerFetch<{ wake_url?: string }>("/wake-mode", { mode, peer_id: effectivePeerId });
    entry.wakeUrl = r.wake_url;
    entry.wakeNotice = undefined;
    return {
      content: [
        {
          type: "text" as const,
          text: r.wake_url
            ? wakeInstructions(r.wake_url, "claim")
            : mode === "passive"
              ? WAKE_PASSIVE_NOTICE
              : `This session now follows the global wake mode, which is passive. ${WAKE_PASSIVE_NOTICE}`,
        },
      ],
    };
  } catch (e) {
    return {
      content: [
        { type: "text" as const, text: `Error setting wake mode: ${e instanceof Error ? e.message : String(e)}` },
      ],
      isError: true,
    };
  }
}

async function checkMessages(
  _args: ToolArgs,
  effectivePeerId: PeerId | null,
  _sessionId: string | undefined,
): Promise<ToolResult> {
  if (!effectivePeerId) {
    return {
      content: [{ type: "text" as const, text: "Not registered with broker yet" }],
      isError: true,
    };
  }
  try {
    const result = await brokerFetch<PollMessagesResponse>("/poll-messages", { id: effectivePeerId }, effectivePeerId);
    if (result.messages.length > 0) {
      await ackMessages(effectivePeerId, result.messages);
    }
    await clearPreview(effectivePeerId);
    if (result.messages.length === 0) {
      return {
        content: [{ type: "text" as const, text: "No new messages." }],
      };
    }
    const lines = result.messages.map((m) => `From ${m.from_id} (${m.sent_at}):\n${m.text}`);
    return {
      content: [
        {
          type: "text" as const,
          text: `${result.messages.length} new message(s):\n\n${lines.join("\n\n---\n\n")}`,
        },
      ],
    };
  } catch (e) {
    return {
      content: [
        {
          type: "text" as const,
          text: `Error checking messages: ${e instanceof Error ? e.message : String(e)}`,
        },
      ],
      isError: true,
    };
  }
}

export type ToolArgs = Record<string, unknown> | undefined;
export type ToolHandler = (
  args: ToolArgs,
  effectivePeerId: PeerId | null,
  sessionId: string | undefined,
) => Promise<ToolResult>;

/** One handler per tool. A Map, so a tool name like "constructor" is just unknown. */
const TOOL_HANDLERS = new Map<string, ToolHandler>([
  ["claim_session", claimSession],
  ["list_peers", listPeers],
  ["send_message", sendMessage],
  ["set_summary", setSummary],
  ["set_wake", setWake],
  ["check_messages", checkMessages],
  ...COORDINATOR_HANDLERS,
]);

async function handleTool(
  name: string,
  args: ToolArgs,
  effectivePeerId: PeerId | null,
  sessionId: string | undefined,
): Promise<ToolResult> {
  // A coordinator tool this server doesn't offer is as unknown as any other.
  const handler = COORDINATOR_TOOLS.has(name) && !servesCos() ? undefined : TOOL_HANDLERS.get(name);
  if (!handler) throw new Error(`Unknown tool: ${name}`);
  return handler(args, effectivePeerId, sessionId);
}
