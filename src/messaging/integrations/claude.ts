// Claude Code as a messaging participant (docs/stage-7-design.md §5, §7.1).
//
// Identity, corroborated: the relay runs under the Claude Code process of its
// session. The engine finds the process on the other end of the relay's
// connection, walks up its parents to a running Claude Code process, and takes
// the session id from Claude's own registry (~/.claude/sessions/<pid>.json,
// read with its start-time check by claudeProcesses()). That follows /clear,
// after which the relay's environment still names the old session. When the
// lookup ran and found no Claude Code above the caller, the bind is refused.
// Only when the lookup itself couldn't run (another system, netstat or the
// process table failing) is the environment's CLAUDE_CODE_SESSION_ID used, as
// asserted, routing-level identity, and only for a session the registry shows
// running (§7.2, narrowed 2026-12-02).
//
// Delivery: the plugin's channel (src/claude-channel.ts). The journal id is the
// prompt id; the plugin records taking and submitting it, inside Claude Code.
import { channelDelivery, channelReplies } from "../channel-delivery.ts";
import { claudeToolName } from "../../relay/names.ts";
import { PROJECT_MEMORY_TOOLS } from "../agent-tools.ts";
import { claudeFolderNow, claudeSessionsVerified, type ClaudeProcess, type ClaudeSessionsView } from "../../live.ts";
import type { TurnEvidence } from "../../turn-records.ts";
import { HELD_AFTER_STOP_NOTE, type ClaudeChannel } from "../../claude-channel.ts";
import type { AgentIntegration, CallContext, Delivery, IdentityResolver, Interrupt, Resolution, SessionSource, Unavailable } from "../integration.ts";
import { ancestry, connectionOwnerAsync, processTableAsync, type OwnerLookup, type ProcessInfo } from "../process-tree.ts";
import { trustOf, type IdentityEvidence } from "../principal.ts";

/** Claude Code's sessions as the strict checks read them: running ones, and those that couldn't be checked now. */
export type ClaudeSessionsSource = () => Map<string, ClaudeProcess> | ClaudeSessionsView | Promise<Map<string, ClaudeProcess> | ClaudeSessionsView>;

export interface ClaudeIdentityDeps {
  /** The connection's owner: null when none, "unavailable" when the lookup failed now, "unsupported" off Windows. */
  owner?: (clientPort: number, serverPort: number) => OwnerLookup | Promise<OwnerLookup>;
  /** The process table: empty when it can't be read here (not Windows), null when the read failed now. */
  table?: () => Map<number, ProcessInfo> | null | Promise<Map<number, ProcessInfo> | null>;
  sessions?: ClaudeSessionsSource;
}

/** The view, from a source that may give only the running sessions (tests). */
async function viewOf(source: ClaudeSessionsSource): Promise<ClaudeSessionsView> {
  const v = await source();
  return v instanceof Map ? { live: v, unavailable: new Map() } : v;
}

const unavailableSession = (u: { reason: string; retryAfterMs: number }): Unavailable => ({
  ok: false,
  unavailable: true,
  reason: `Claude Code's session couldn't be checked now (${u.reason})`,
  retryAfterMs: u.retryAfterMs,
});

const lookupUnavailable: Unavailable = { ok: false, unavailable: true, reason: "The caller's process couldn't be looked up now.", retryAfterMs: 2000 };
const untraced: Unavailable = { ok: false, unavailable: true, reason: "The caller's connection couldn't be traced to a process.", retryAfterMs: 2000 };
const partialRegistry = unavailableSession({ reason: "the session registry could only be read in part", retryAfterMs: 2000 });

// contextOf creates a new object per HTTP call. Hand off the fresh socket
// observation to the optional verifier without keeping it on a reusable grant.
const directRelays = new WeakMap<CallContext, { parent: number; session: string }>();

export function claudeIdentity(deps: ClaudeIdentityDeps = {}): IdentityResolver {
  const owner = deps.owner ?? connectionOwnerAsync;
  const table = deps.table ?? processTableAsync;
  const sessions: ClaudeSessionsSource = deps.sessions ?? (() => claudeSessionsVerified());

  return {
    async resolve(context: CallContext): Promise<Resolution> {
      directRelays.delete(context);
      const evidence: IdentityEvidence[] = [];
      // Whether the lookup ran: the connection's process was found and the process table read. When it ran, its
      // answer is final (§7.2, narrowed 2026-12-02): a caller not under Claude Code is refused, whatever it names.
      // Where it can run, it decides: a lookup that failed, and a connection that traces to no process (the caller
      // closed it, or never was what it claims), are no verdict (503), never a reason to take the environment's
      // id. The environment counts only where the lookup can't run at all (review of PR #34, 2026-12-02).
      let lookupRan = false;
      let found: ClaudeProcess | undefined;
      if (context.connection) {
        const pid = await owner(context.connection.clientPort, context.connection.serverPort);
        if (pid === "unavailable") return lookupUnavailable;
        if (pid === null) return untraced;
        const processes = pid !== "unsupported" ? await table() : new Map<number, ProcessInfo>();
        // Failed, or (with a traced owner) empty: a successful read on Windows is never empty.
        if (processes === null || (pid !== "unsupported" && processes.size === 0)) return lookupUnavailable;
        const view = await viewOf(sessions);
        if (pid !== "unsupported") {
          lookupRan = true;
          const live = new Map([...view.live.values()].map((p) => [p.pid, p] as const));
          const unchecked = new Map([...view.unavailable.values()].map((u) => [u.pid, u] as const));
          for (const p of ancestry(pid, processes)) {
            found = live.get(p);
            if (found) break;
            // A Claude Code above the caller whose process couldn't be checked now: no verdict either way.
            const u = unchecked.get(p);
            if (u) return unavailableSession(u);
            if (view.unreadablePids?.has(p)) return partialRegistry;
          }
          const relay = processes.get(pid);
          if (
            found &&
            relay?.name.toLowerCase() === "node.exe" &&
            relay.parent === found.pid &&
            processes.get(found.pid)?.name.toLowerCase() === "claude.exe"
          ) {
            directRelays.set(context, { parent: found.pid, session: found.sessionId });
          }
          if (!found && view.incomplete && !view.unreadablePids) return partialRegistry;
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
      if (lookupRan) return { ok: false, reason: "The caller doesn't run under a Claude Code session." };
      const view = await viewOf(sessions);
      // The lookup couldn't run: the environment's id, only for a session Claude Code's registry shows running,
      // and anchored to that session's process like a corroborated grant. Trust stays routing.
      const asserted = context.envSessionId && /^[\w-]{1,128}$/.test(context.envSessionId) ? context.envSessionId : undefined;
      const named = asserted ? view.live.get(asserted) : undefined;
      const unchecked = asserted ? view.unavailable.get(asserted) : undefined;
      if (!named && unchecked) return unavailableSession(unchecked);
      if (asserted && !named && view.incomplete) return partialRegistry;
      if (named) {
        evidence.push({ kind: "client-asserted", source: "env:CLAUDE_CODE_SESSION_ID" });
        return {
          ok: true,
          principal: { kind: "agent-session", agent: "claude", sessionId: named.sessionId, workspace: named.cwd ?? null, evidence, trust: trustOf(evidence) },
          anchor: { claudePid: named.pid, envSessionId: context.envSessionId },
        };
      }
      return {
        ok: false,
        reason: context.envSessionId
          ? "The session the relay names isn't a running Claude Code session."
          : "No Claude Code session found: the relay doesn't run under one, and none was named.",
      };
    },

    async stillMatches(principal, anchor) {
      // The process still runs this session (not after /clear, not after it exited); or it couldn't be checked now.
      const pid = typeof anchor?.claudePid === "number" ? anchor.claudePid : null;
      if (pid === null) return false;
      const view = await viewOf(sessions);
      const live = view.live.get(principal.sessionId);
      if (live) return live.pid === pid;
      const u = view.unavailable.get(principal.sessionId);
      if (u) return u.pid === pid ? unavailableSession(u) : false;
      if (!view.incomplete || (view.unreadablePids && !view.unreadablePids.has(pid))) return false;
      // A visible replacement after /clear settles this even when another registry file is unreadable.
      for (const entry of view.live.values()) if (entry.pid === pid) return false;
      return partialRegistry;
    },

    async acceptsSessionBinding(principal, context, anchor) {
      // Environment-only fallback may route messages but cannot pair memory.
      // Trace this connection too, including on a new socket of the same relay.
      if (principal.trust !== "corroborated" || (context.envSessionId && context.envSessionId !== principal.sessionId)) return false;
      const current = await this.resolve(context);
      return (
        current.ok &&
        current.principal.trust === "corroborated" &&
        current.principal.sessionId === principal.sessionId &&
        current.anchor?.claudePid === anchor?.claudePid &&
        context.connection?.destroyed === false
      );
    },
    // Claude Code starts one relay per session (to confirm in milestone 1), so one grant per relay.
    grantContextKey: () => "claude",
  };
}

/** Claude Code's sessions: every session is visible; a live one is in Claude Code's registry with its process running. */
export function claudeSessions(given?: ClaudeSessionsSource): SessionSource {
  const sessions: ClaudeSessionsSource = given ?? (() => claudeSessionsVerified());
  return {
    // From the registry itself, which `eligibility` reads too before it waits for each process's evidence.
    ...(given ? {} : { folderNow: claudeFolderNow }),
    async eligibility(sessionId, anchor) {
      const view = await viewOf(sessions);
      const p = view.live.get(sessionId);
      if (p && anchor && p.pid !== anchor.claudePid) return { ok: false, reason: "The Claude Code session process changed." };
      if (p) return { ok: true, session: { agent: "claude", sessionId, title: p.name ?? null, workspace: p.cwd ?? null } };
      const u = view.unavailable.get(sessionId);
      if (u) return unavailableSession(u);
      return view.incomplete ? partialRegistry : { ok: false, reason: "That Claude Code session isn't running." };
    },
    async list() {
      // Only sessions known to be running: one that couldn't be checked isn't listed this time.
      const view = await viewOf(sessions);
      return [...view.live.values()].map((p) => ({ agent: "claude", sessionId: p.sessionId, title: p.name ?? null, workspace: p.cwd ?? null }));
    },
  };
}

export function claudeDelivery(channel: ClaudeChannel, sessions: ClaudeSessionsSource = () => claudeSessionsVerified()): Delivery {
  return {
    ...channelDelivery(channel, "Claude Code"),
    replyTool: claudeToolName("send_message"),
    // Mid-turn by Claude Code's own registry: busy, or waiting on the user inside a turn (a permission prompt).
    async turnActive(sessionId) {
      const view = await viewOf(sessions);
      const p = view.live.get(sessionId);
      if (p) return p.status === "running" || p.status === "waiting";
      return view.unavailable.has(sessionId) || view.incomplete ? "unknown" : false;
    },
  };
}

/**
 * What Claude Code's own registry shows for a session now, for turn records (src/turn-records.ts): the same
 * evidence turnActive reads. Gone only when the registry was read whole and no longer holds the session.
 */
export function claudeTurnEvidence(sessions: ClaudeSessionsSource = () => claudeSessionsVerified()) {
  return async (sessionId: string): Promise<TurnEvidence> => {
    const view = await viewOf(sessions);
    const p = view.live.get(sessionId);
    if (p) return p.status === "running" || p.status === "waiting" ? "busy" : "idle";
    return view.unavailable.has(sessionId) || view.incomplete ? "unknown" : "gone";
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

import { claudeStart } from "../../agents/native-start.ts";
export const claudeIntegration = (channel?: ClaudeChannel, deps?: ClaudeIdentityDeps): AgentIntegration => ({
  id: "claude",
  name: "Claude Code",
  projectTrust: {
    profile: "claude-code-process-v1",
    recipient:
      "Current and future local Claude Code sessions, including their models, hooks and workers. Models can change. Trust Claude Code to route workers sharing the same session.",
    verify(principal, context, anchor) {
      const relay = directRelays.get(context);
      directRelays.delete(context);
      return (
        !!relay &&
        principal.agent === "claude" &&
        context.integration === "claude" &&
        principal.trust === "corroborated" &&
        relay.session === principal.sessionId &&
        relay.parent === anchor?.claudePid &&
        relay.parent > 0 &&
        context.connection?.destroyed === false
      );
    },
  },
  billing: {
    providerManaged: true,
    note: "Provider Managed covers plugin messages and replies. Stop affects the active session turn. Memory tasks remain blocked.",
  },
  teamOverview: true,
  tools: [
    "whoami",
    "list_sessions",
    "send_message",
    "get_replies",
    "publish_plan",
    "list_tasks",
    "claim_task",
    "report_progress",
    "release_task",
    "assign_task",
    "review_task",
    "propose_plan",
    "team_workers",
    "team_overview",
    "organize_sessions",
    "get_guidelines",
    ...PROJECT_MEMORY_TOOLS,
  ],
  identity: claudeIdentity(deps),
  sessions: claudeSessions(deps?.sessions),
  workbench: {
    nativeStart: process.platform === "win32" && channel ? claudeStart(channel) : undefined,
    runningObservedAt: (id, live) => live.get(id)?.observedAt,
    state: (id, _file, _at, live) => live.get(id)?.status ?? "closed",
    footer(s) {
      if (s.state === "closed") return { kind: "ended", title: "Session ended", resumeCli: "claude" };
      if (s.reachable) return { kind: "composer", queuesWhileWorking: true };
      return {
        kind: "offline",
        title: "Not connected · the Agent Connector plugin isn't loaded in this session",
        help: ["Run ", { code: "npm run plugin:install" }, ", then start Claude Code again or type ", { code: "/reload-plugins" }, " in it."],
      };
    },
  },
  replies: channel && channelReplies(channel),
  delivery: channel && claudeDelivery(channel, deps?.sessions),
  interrupt: channel && claudeInterrupt(channel),
  turnEvidence: claudeTurnEvidence(deps?.sessions),
});
