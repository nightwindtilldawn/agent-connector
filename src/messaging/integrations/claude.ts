// Claude Code as a messaging participant (docs/stage-7-design.md §5, §7.1).
//
// Identity, corroborated: the relay runs under the Claude Code process of its
// session. The engine finds the process on the other end of the relay's
// connection, walks up its parents to a running Claude Code process, and takes
// the session id from Claude's own registry (~/.claude/sessions/<pid>.json,
// read with its start-time check by claudeProcesses()). That follows /clear,
// after which the relay's environment still names the old session. When this
// can't be done (another system, a lookup that fails), the environment's
// CLAUDE_CODE_SESSION_ID is used as asserted, routing-level identity.
//
// Delivery: the plugin's channel (src/claude-channel.ts). The journal id is the
// prompt id; the plugin records taking and submitting it, inside Claude Code.
import { claudeProcesses, type ClaudeProcess } from "../../live.ts";
import { HELD_AFTER_STOP_NOTE, type ClaudeChannel } from "../../claude-channel.ts";
import type { AgentIntegration, CallContext, Delivery, IdentityResolver, Interrupt, Resolution } from "../integration.ts";
import { ancestry, connectionOwner, processTable, type ProcessInfo } from "../process-tree.ts";
import { trustOf, type IdentityEvidence } from "../principal.ts";

export interface ClaudeIdentityDeps {
  owner?: (clientPort: number, serverPort: number) => number | null;
  table?: () => Map<number, ProcessInfo>;
  sessions?: () => Map<string, ClaudeProcess>;
}

export function claudeIdentity(deps: ClaudeIdentityDeps = {}): IdentityResolver {
  const owner = deps.owner ?? connectionOwner;
  const table = deps.table ?? processTable;
  const sessions = deps.sessions ?? (() => claudeProcesses());
  const byPid = () => new Map([...sessions().values()].map((p) => [p.pid, p] as const));

  return {
    async resolve(context: CallContext): Promise<Resolution> {
      const evidence: IdentityEvidence[] = [];
      let found: ClaudeProcess | undefined;
      if (context.connection) {
        const pid = owner(context.connection.clientPort, context.connection.serverPort);
        if (pid !== null) {
          const live = byPid();
          for (const p of ancestry(pid, table())) {
            found = live.get(p);
            if (found) break;
          }
        }
      }
      if (found) {
        evidence.push({ kind: "runtime-corroborated", source: "process-ancestry+claude-session-registry" });
        if (context.envSessionId) evidence.push({ kind: "client-asserted", source: "env:CLAUDE_CODE_SESSION_ID" });
        return {
          ok: true,
          principal: { kind: "agent-session", agent: "claude", sessionId: found.sessionId, workspace: found.cwd ?? null, evidence, trust: trustOf(evidence) },
          anchor: { claudePid: found.pid, envSessionId: context.envSessionId ?? null },
        };
      }
      if (context.envSessionId && /^[\w-]{1,128}$/.test(context.envSessionId)) {
        evidence.push({ kind: "client-asserted", source: "env:CLAUDE_CODE_SESSION_ID" });
        return {
          ok: true,
          principal: { kind: "agent-session", agent: "claude", sessionId: context.envSessionId, workspace: null, evidence, trust: trustOf(evidence) },
          anchor: { claudePid: null, envSessionId: context.envSessionId },
        };
      }
      return { ok: false, reason: "No Claude Code session found: the relay doesn't run under one, and none was named." };
    },

    stillMatches(principal, anchor, context) {
      const pid = typeof anchor?.claudePid === "number" ? anchor.claudePid : null;
      if (pid !== null) return sessions().get(principal.sessionId)?.pid === pid; // the process still runs this session (not after /clear)
      return context.envSessionId === principal.sessionId;
    },

    // Claude Code starts one relay per session (to confirm in milestone 1), so one grant per relay.
    grantContextKey: () => "claude",
  };
}

export function claudeDelivery(channel: ClaudeChannel): Delivery {
  return {
    availability(sessionId) {
      return channel.canReach(sessionId)
        ? { ok: true, needsWake: false }
        : { ok: false, reason: "The session isn't running, or the Agent Connector plugin isn't loaded in it." };
    },
    async dispatch(sessionId, message) {
      const left = channel.leave(sessionId, message.text, message.id);
      return "error" in left ? { state: "refused", reason: left.error } : { state: "queued", receipt: left.id };
    },
    observe(sessionId, message) {
      const status = channel.status(sessionId, message.receipt ?? message.id);
      if (!status) return "unknown"; // the prompt file is gone: settled and tidied, or never written
      if (status.state === "started") return "observed";
      if (status.state === "refused") return { failed: status.reason ?? "Claude Code didn't take it." };
      return "pending";
    },
  };
}

/** Stopping a running turn: the plugin aborts it with Claude Code's own $.turn.abort, if it started before the request. */
export function claudeInterrupt(channel: ClaudeChannel): Interrupt {
  return {
    availability: (sessionId) =>
      channel.supports(sessionId, "stop")
        ? { ok: true }
        : { ok: false, reason: "The session's Agent Connector plugin doesn't take stop requests (reload its plugins)." },
    request: async (sessionId) => channel.requestStop(sessionId),
    // After a stop Claude Code holds plugin input until the user types in the session (its own rule).
    status: (sessionId, id) => {
      const status = channel.stopStatus(sessionId, id);
      return status?.state === "stopped" ? { ...status, holdsInput: true, note: HELD_AFTER_STOP_NOTE } : status;
    },
  };
}

export const claudeIntegration = (channel: ClaudeChannel, deps?: ClaudeIdentityDeps): AgentIntegration => ({
  id: "claude",
  identity: claudeIdentity(deps),
  delivery: claudeDelivery(channel),
  interrupt: claudeInterrupt(channel),
});
