// Codex (the desktop app) as a messaging participant (docs/stage-7-design.md
// §5, §7.1).
//
// Identity, routing-level: one desktop process hosts every thread, so the
// process tree can't tell threads apart. The thread comes from each MCP call's
// `_meta` (where exactly is what milestone 1 finds out; the keys below are the
// candidates) and is cross-checked: a Codex thread the ledger knows, a
// conversation (not a reviewer thread or an archived chat), loaded in Codex now.
//
// Delivery: Codex's own queue (thread/queue/add). The journal id goes in as the
// message's client id, and Codex writes it into the thread's log as
// "client_id": that line is the evidence the message arrived, exact even when
// two messages have the same text. Agent senders never wake a closed thread.
import { blankCodexRollout, codexStart } from "../../agents/native-start.ts";
import { codexToolName } from "../../relay/names.ts";
import { WORKBENCH_TOOLS } from "../agent-tools.ts";

import type { Db } from "../../db.ts";
import { codexImportedThreads, codexIsReviewer, codexThreadHidden, codexTurnOpen } from "../../agents/codex.ts";
import { logHasClientId, clientIdOf, CodexOutbox, codexQueueBilling, codexEnqueue, codexThreadOpen, codexThreadState } from "../../agents/codex-send.ts";

const toOpen = (state: "open" | "closed" | "unknown") => (state === "unknown" ? "unknown" : state === "open");
import { codexAvailable } from "../../agents/codex-hook-review.ts";
import {
  isUnavailable,
  type AgentIntegration,
  type CallContext,
  type Delivery,
  type Eligibility,
  type IdentityResolver,
  type SessionInfo,
} from "../integration.ts";
import { trustOf, type IdentityEvidence } from "../principal.ts";
import { connectionOwnerAsync, processTableAsync, type OwnerLookup, type ProcessInfo } from "../process-tree.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** `_meta` keys that may carry the thread id, in the order they're tried. */
const threadKeys = ["threadId", "thread_id", "codex/threadId", "conversationId", "conversation_id"];
export const THREAD_META_KEYS = [...threadKeys, "sessionId", "session_id"];

/** The thread id in a call's `_meta`, and the key it was under; null when none is there. */
export function threadFromMeta(meta: Record<string, unknown> | undefined): { thread: string; key: string } | null {
  if (!meta) return null;
  for (const key of THREAD_META_KEYS) {
    const v = meta[key];
    if (typeof v === "string" && UUID.test(v)) return { thread: v.toLowerCase(), key };
  }
  return null;
}

export { logHasClientId, clientIdOf } from "../../agents/codex-send.ts";

export interface CodexDeps {
  /** Fresh connection and process evidence for automatic project trust. */
  owner?: (clientPort: number, serverPort: number) => OwnerLookup | Promise<OwnerLookup>;
  table?: () => Map<number, ProcessInfo> | null | Promise<Map<number, ProcessInfo> | null>;
  /** Whether Codex has the thread loaded; "unknown" when that couldn't be checked now. */
  threadOpen?: (thread: string) => boolean | "unknown";
  canSend?: () => boolean;
  enqueue?: typeof codexEnqueue;
  /** Whether the rollout's last turn is open (codexTurnOpen); null when no turn event is in its tail. */
  turnOpen?: (file: string) => boolean | null;
}

function threadFile(db: Db, thread: string): string | null {
  const row = db.prepare("SELECT file FROM sessions WHERE key = ?").get(`codex:${thread}`) as { file?: string } | undefined;
  return row?.file ?? null;
}

/**
 * Codex's threads as messaging sees them: one the ledger knows, not hidden (codexThreadHidden: reviewer threads,
 * archived chats, untouched imported copies), and open in Codex now.
 */
export function codexSessions(
  db: Db,
  deps: CodexDeps = {},
): {
  eligibility(thread: string): Eligibility;
  folderNow(thread: string): string | null | undefined;
  openNow(thread: string): { workspace: string | null } | false | undefined;
  list(): SessionInfo[];
} {
  const threadOpen = deps.threadOpen ?? ((t: string) => toOpen(codexThreadState(t)));
  const row = db.prepare("SELECT file, cwd, title FROM sessions WHERE key = ?");
  const used = db.prepare("SELECT 1 FROM events WHERE session = ? LIMIT 1");
  // An open thread has moved recently; older ones aren't checked one by one (each check opens a lock file).
  const recent = db.prepare("SELECT session_id FROM sessions WHERE agent = 'codex' AND updated_at >= ? ORDER BY updated_at DESC LIMIT ?");
  const self = {
    list(): SessionInfo[] {
      const ids = (recent.all(Date.now() - LIST_RECENT_MS, LIST_MAX) as Array<{ session_id: string }>).map((r) => r.session_id);
      return ids.flatMap((id) => {
        const e = self.eligibility(id);
        return e.ok ? [e.session] : [];
      });
    },
    /** The thread's folder as the ledger has it now. */
    folderNow(thread: string): string | null | undefined {
      const r = row.get(`codex:${thread}`) as { cwd?: string | null } | undefined;
      return r ? (r.cwd ?? null) : undefined;
    },
    /** By `eligibility` itself, which waits for nothing here: the thread is one the user sees and Codex has it open. */
    openNow(thread: string): { workspace: string | null } | false | undefined {
      const e = self.eligibility(thread);
      if (e.ok) return { workspace: e.session.workspace };
      return isUnavailable(e) ? undefined : false;
    },
    eligibility(thread: string): Eligibility {
      if (!UUID.test(thread)) return { ok: false, reason: "Not a Codex thread." };
      const r = row.get(`codex:${thread}`) as { file?: string; cwd?: string; title?: string } | undefined;
      if (!r) return { ok: false, reason: "No such Codex thread." };
      if (codexThreadHidden(thread, r.file, used.get(`codex:${thread}`) !== undefined))
        return { ok: false, reason: "That Codex thread isn't a conversation the user sees." };
      const open = threadOpen(thread);
      if (open === "unknown") return { ok: false, unavailable: true, reason: "Whether Codex has the thread open couldn't be checked now." };
      if (!open) return { ok: false, reason: "That Codex thread isn't open in Codex." };
      return { ok: true, session: { agent: "codex", sessionId: thread, title: r.title ?? null, workspace: r.cwd ?? null } };
    },
  };
  return self;
}

/** Codex threads the session view considers: moved within this long, at most this many. */
const LIST_RECENT_MS = 7 * 24 * 60 * 60_000;
const LIST_MAX = 200;

export function codexIdentity(db: Db, deps: CodexDeps = {}): IdentityResolver {
  const sessions = codexSessions(db, deps);
  return {
    async resolve(context: CallContext) {
      const found = threadFromMeta(context.meta);
      if (!found) return { ok: false, reason: "The call didn't say which Codex thread it came from." };
      const eligible = sessions.eligibility(found.thread);
      if (!eligible.ok) return eligible; // a refusal, or unavailable (no verdict)
      const evidence: IdentityEvidence[] = [{ kind: "client-asserted", source: `mcp:_meta.${found.key}` }];
      return {
        ok: true,
        principal: {
          kind: "agent-session",
          agent: "codex",
          sessionId: found.thread,
          workspace: eligible.session.workspace,
          evidence,
          trust: trustOf(evidence),
        },
      };
    },
    stillMatches(principal, _anchor, context) {
      return threadFromMeta(context.meta)?.thread === principal.sessionId;
    },
    acceptsSessionBinding(principal, { meta }) {
      // A sessionId may identify a transport rather than the conversation.
      // Require an explicit thread and agreement of every thread alias present.
      if (!meta) return false;
      const keys = threadKeys.filter((key) => Object.hasOwn(meta, key));
      return keys.length > 0 && keys.every((key) => typeof meta[key] === "string" && meta[key].toLowerCase() === principal.sessionId);
    },
    // One relay may serve several threads: a grant per thread.
    grantContextKey: (context) => `codex:${threadFromMeta(context.meta)?.thread ?? "none"}`,
  };
}

export function codexDelivery(db: Db, deps: CodexDeps = {}): Delivery {
  const threadOpen = deps.threadOpen ?? codexThreadOpen;
  const canSend = deps.canSend ?? codexAvailable;
  const enqueue = deps.enqueue ?? codexEnqueue;
  const used = db.prepare("SELECT 1 FROM events WHERE session = ? LIMIT 1");
  return {
    // Codex has a built-in send_message (to its own sub-agents); ours is the relay's, under the agent_connector server.
    replyTool: codexToolName("send_message"),
    availability(thread) {
      if (!UUID.test(thread)) return { ok: false, reason: "Not a Codex thread." };
      const file = threadFile(db, thread);
      if (!file) return { ok: false, reason: "No such Codex thread." };
      if (codexThreadHidden(thread, file, used.get(`codex:${thread}`) !== undefined))
        return { ok: false, reason: "That Codex thread isn't a conversation the user sees." };
      if (!canSend()) return { ok: false, reason: "Codex isn't installed where Agent Connector can find it." };
      return { ok: true, needsWake: threadOpen(thread) !== true };
    },
    async dispatch(thread, message, { beforeLook, lastLook }) {
      // Codex starts before it takes the message: the engine's last look is asked after that, by codexEnqueue.
      let stopped: string | undefined;
      const sent = await enqueue(thread, message.text, undefined, undefined, {
        messageId: clientIdOf(message.id),
        mayWake: false,
        ...(beforeLook && { beforeLook }),
        ...(lastLook && { lastLook: () => (stopped = lastLook()) }),
      });
      if ("messageId" in sent) return { state: "queued", receipt: sent.messageId };
      // Refused by the look, before anything was submitted: definite, whatever its words.
      if (stopped) return { state: "refused", reason: stopped };
      // The request went out but no clear answer came back: Codex may have queued it.
      if (sent.uncertain || /didn't answer|unclear/i.test(sent.error)) return { state: "uncertain", reason: sent.error };
      return { state: "refused", reason: sent.error };
    },
    // Mid-turn by the rollout: its last task_started / task_complete / turn_aborted. A thread no app holds isn't.
    turnActive(thread) {
      if (!UUID.test(thread)) return false;
      const held = deps.threadOpen ? deps.threadOpen(thread) : toOpen(codexThreadState(thread));
      if (held === "unknown") return "unknown";
      if (!held) return false;
      const file = threadFile(db, thread);
      if (!file) return "unknown";
      // The lock held and the turn open is mid-turn, however long since the rollout was written (a long tool call):
      // quiet time is no evidence the turn is over. A crashed Codex releases the lock, and that answers false.
      const open = (deps.turnOpen ?? codexTurnOpen)(file);
      return open === null ? "unknown" : open;
    },
    // A queued next message can be waiting for a genuine long turn. A receipt without a live turn is bounded.
    pendingActive(thread) {
      return this.turnActive?.(thread) === true;
    },
    observe(thread, message) {
      const file = threadFile(db, thread);
      if (!file) return "unknown";
      if (logHasClientId(file, message.receipt ?? clientIdOf(message.id))) return "observed";
      // Without Codex's acknowledgement (the receipt) nothing shows it was queued: not yet in the log isn't evidence.
      return message.receipt ? "pending" : "unknown";
    },
  };
}

export function codexIntegration(db: Db, deps?: CodexDeps): AgentIntegration {
  const outbox = new CodexOutbox(deps?.enqueue);
  return {
    id: "codex",
    name: "Codex",
    // For turn records (src/turn-records.ts): Codex holds a thread's lock while the thread is loaded, and a Codex that
    // crashed or closed has released it. Whether a turn is open the records know themselves, by its id: codexTurnOpen
    // is turnActive's question, and says only what the last event is.
    turnEvidence(thread) {
      if (!UUID.test(thread)) return "unknown";
      const held = deps?.threadOpen ? deps.threadOpen(thread) : toOpen(codexThreadState(thread));
      if (held === "unknown") return "unknown";
      return held ? "running" : "gone";
    },
    projectTrust: {
      profile: "codex-local-thread-v1",
      recipient:
        "Current and future local Codex sessions, including their models, hooks and workers. Models can change. Trust Codex to route threads correctly, including workers sharing their connection.",
      async verify(principal, context) {
        // Only the installed relay shape qualifies for automatic access. An
        // arbitrary descendant (e.g. a command run by a thread) is insufficient.
        // Thread attribution still relies on trusted client routing plus the
        // explicit metadata and current ledger checks that surround this probe.
        const socket = context.connection;
        if (principal.agent !== "codex" || context.integration !== "codex" || socket?.destroyed !== false) return false;
        const pid = await (deps?.owner ?? connectionOwnerAsync)(socket.clientPort, socket.serverPort);
        if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) return false;
        const table = await (deps?.table ?? processTableAsync)();
        const relay = table?.get(pid);
        return !!relay && relay.name.toLowerCase() === "node.exe" && table?.get(relay.parent)?.name.toLowerCase() === "codex.exe" && socket.destroyed === false;
      },
    },
    billing: codexQueueBilling,
    teamOverview: true,
    tools: WORKBENCH_TOOLS,
    identity: codexIdentity(db, deps),
    sessions: codexSessions(db, deps),
    delivery: codexDelivery(db, deps),
    replies: {
      canQueue: () => !process.env.AGENT_CONNECTOR_NO_CODEX_TRUST && (deps?.canSend?.() ?? codexAvailable()),
      send(thread, text, _billingId, _ownerCurrent, beforePrompt) {
        const file = threadFile(db, thread) ?? undefined;
        if (codexIsReviewer(file)) return { error: "This is Codex's approval reviewer, not a conversation: it takes no messages." };
        return outbox.send(thread, text, file, undefined, undefined, beforePrompt);
      },
      status: (thread, id) => outbox.status(thread, id),
    },
    workbench: {
      nativeStart: process.platform === "win32" ? codexStart : undefined,
      visibility() {
        const imported = codexImportedThreads();
        return (id, file, used) => !codexThreadHidden(id, file, used, imported);
      },
      state(id, file, at, _live, client) {
        const open = file ? codexTurnOpen(file) : null;
        // A newly saved empty thread has no turn. Its fresh timestamp alone isn't activity.
        if (open === null) return client === "agent_connector" && file && blankCodexRollout(file, id) ? "idle" : undefined;
        return open && Date.now() - at < 30 * 60_000 ? "running" : "closed";
      },
      footer: (s) =>
        s.reachable
          ? { kind: "composer", queuesWhileWorking: true }
          : { kind: "readonly", title: "Read-only session · Codex isn't installed where Agent Connector can find it" },
    },
  };
}
