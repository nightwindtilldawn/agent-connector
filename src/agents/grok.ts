// Grok CLI: one folder per session under ~/.grok/sessions/<encoded cwd>/<id>/.
// `updates.jsonl` is the session's ACP stream (session/update and
// _x.ai/session/update); each turn ends with a turn_completed line that
// carries the turn's token usage. `summary.json` beside it holds the
// generated title. Rules follow agent-hud-open's
// src/crates/agents/src/grok/transcript.rs.
//
// Not read: `logs/unified.jsonl`, whose per-call inference records the
// reference maps onto sessions when present; turn totals cover the same calls.
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { config } from "../config.ts";
import { findFiles, statOrNull } from "../files.ts";
import { lastTurnOpen, num, titleFrom, type Agent, type ConversationItem } from "./types.ts";

const UPDATE_METHODS = new Set(["session/update", "_x.ai/session/update"]);

function readJson(path: string): any {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/** The session's generated title and folder, from summary.json beside the updates. */
function summary(updatesPath: string): { title?: string; cwd?: string } {
  const s = readJson(join(dirname(updatesPath), "summary.json"));
  const title = typeof s?.session_summary === "string" ? titleFrom(s.session_summary) : undefined;
  return { title, cwd: typeof s?.info?.cwd === "string" ? s.info.cwd : undefined };
}

/** The session's folder from the parent folder's name (the cwd, URL-encoded). */
function cwdFromPath(updatesPath: string): string | undefined {
  try {
    return decodeURIComponent(basename(dirname(dirname(updatesPath))));
  } catch {
    return undefined;
  }
}

const chunkText = (u: any) => (u?.content?.type === "text" && typeof u.content.text === "string" ? u.content.text : "");

export const grok: Agent = {
  id: "grok",
  name: "Grok CLI",

  discover() {
    return findFiles(join(config.grokHome, "sessions"), (name) => name === "updates.jsonl", 4);
  },

  parseLine(v, line, sink) {
    if (!UPDATE_METHODS.has(v?.method)) return;
    const p = v.params ?? {};
    const sessionId = typeof p.sessionId === "string" ? p.sessionId : undefined;
    if (!sessionId) return;
    const s = line.state;
    const at = typeof p._meta?.agentTimestampMs === "number" ? p._meta.agentTimestampMs : undefined;
    const u = p.update ?? {};
    const kind = u.sessionUpdate;

    if (!s.seen) {
      s.seen = true;
      const sum = summary(line.path);
      sink.session({ sessionId, file: line.path, cwd: sum.cwd ?? cwdFromPath(line.path), client: "Grok CLI" });
      if (sum.title) sink.session({ sessionId, title: { text: sum.title, rank: 1 } });
    }
    // Each line of the session this folder is for names the file, so the session's log is the one being written.
    if (at !== undefined) sink.session({ sessionId, ...(basename(dirname(line.path)) === sessionId && { file: line.path }), at });
    const model = u._meta?.modelId ?? p._meta?.modelId;
    if (typeof model === "string") s.model = model;

    // No turn id is passed on. A prompt's own lines carry none: Grok names it (promptId) only on the lines of its
    // answer and on its completion, so a start can't be named when it is read. The times tell its turns apart.
    if (kind === "user_message_chunk") {
      sink.turn?.({ sessionId, phase: "start", at });
      const title = titleFrom(chunkText(u));
      if (title) sink.session({ sessionId, title: { text: title, rank: 2 } });
      return;
    }
    if (kind !== "turn_completed") return;
    // The turn's stop reason, in the protocol's own words: "end_turn" is a turn that ran to its end, "cancelled"
    // one that was stopped. Any other, or none, says only that the turn ended.
    const ended = u.stop_reason === "end_turn" ? ("finished" as const) : u.stop_reason === "cancelled" ? ("stopped" as const) : undefined;
    sink.turn?.({ sessionId, phase: "end", at, ...(ended && { ended }) });

    // A finished turn: Grok has usually renamed the session by now.
    const sum = summary(line.path);
    if (sum.title) sink.session({ sessionId, title: { text: sum.title, rank: 1 } });
    const usage = u.usage;
    if (!usage || at === undefined) return;
    const eventId = p._meta?.eventId ?? `o${line.offset}`;
    // One event per model the turn used; the turn's totals when it names none.
    const perModel: Array<[string, any]> =
      usage.modelUsage && typeof usage.modelUsage === "object" && Object.keys(usage.modelUsage).length
        ? Object.entries(usage.modelUsage)
        : [[s.model ?? "Unknown", usage]];
    for (const [name, m] of perModel) {
      const input = num(m.inputTokens);
      const read = num(m.cachedReadTokens ?? m.cacheReadTokens);
      const write = num(m.cacheCreationTokens);
      if (read > input) continue; // not a shape the reference trusts
      const output = num(m.outputTokens);
      sink.event(
        {
          key: `grok:${sessionId}:${eventId}:${name}`,
          sessionId,
          model: name,
          at,
          // Grok's input is the whole prompt (its totalTokens is input + output), so it
          // includes cache reads and cache writes; the ledger keeps all three apart,
          // as it does for Codex. Never below zero.
          input: Math.max(0, input - read - write),
          output,
          reasoning: Math.min(num(m.reasoningTokens), output),
          cacheRead: read,
          cacheWrite: write,
        },
        "replace",
      );
    }
  },

  items(v, offset) {
    if (!UPDATE_METHODS.has(v?.method)) return [];
    const p = v.params ?? {};
    const u = p.update ?? {};
    const at = p._meta?.agentTimestampMs;
    const turn = p._meta?.promptId ?? u._meta?.promptId ?? "t";
    switch (u.sessionUpdate) {
      case "user_message_chunk": {
        const text = chunkText(u);
        // Chunks of one message share an id, so the view joins them.
        return text ? [{ id: `${turn}:user`, role: "user", at, text }] : [];
      }
      case "agent_message_chunk": {
        const text = chunkText(u);
        return text ? [{ id: `${turn}:assistant`, role: "assistant", at, text }] : [];
      }
      case "tool_call": {
        const input = u.rawInput === undefined ? undefined : JSON.stringify(u.rawInput, null, 2);
        const name = u._meta?.["x.ai/tool"]?.name ?? u.title ?? "tool";
        return [{ id: String(u.toolCallId ?? `o${offset}`), role: "assistant", at, tool: { name, input } } as ConversationItem];
      }
      default:
        return [];
    }
  },
};

/** A row of active_sessions.json whose pid is running (not yet checked to be Grok's). */
export interface GrokActiveEntry {
  sessionId: string;
  pid: number;
  /** When the session opened (ms since the epoch), when the row says. */
  opened?: number;
}

/**
 * The registry's sessions whose pid is alive: active_sessions.json lists open
 * sessions with the CLI's process id. A pid alone can belong to another
 * program after Windows reuses it; live.ts's openGrokSessions() checks that.
 */
export function grokActiveEntries(home = config.grokHome): GrokActiveEntry[] {
  const out: GrokActiveEntry[] = [];
  const list = readJson(join(home, "active_sessions.json"));
  for (const entry of Array.isArray(list) ? list : []) {
    if (typeof entry?.session_id !== "string" || typeof entry?.pid !== "number") continue;
    try {
      process.kill(entry.pid, 0);
    } catch (e: any) {
      if (e?.code !== "EPERM") continue; // EPERM: alive, someone else's to signal
    }
    const opened = typeof entry.opened_at === "string" ? Date.parse(entry.opened_at) : Number.NaN;
    out.push({ sessionId: entry.session_id, pid: entry.pid, ...(Number.isFinite(opened) ? { opened } : {}) });
  }
  return out;
}

/** The ids of grokActiveEntries(): unverified, for callers that only need the registry's word. */
export function grokOpenSessions(home = config.grokHome): Set<string> {
  return new Set(grokActiveEntries(home).map((e) => e.sessionId));
}

/**
 * Whether a session's last turn is still going: a user message with no
 * turn_completed after it, in the log and by its time (Grok's user messages
 * don't name their turn). Read from the end of updates.jsonl, again only when
 * its size or time changed.
 */
const turns = new Map<string, { stamp: string; open: boolean }>();
export function grokTurnOpen(file: string): boolean {
  const stat = statOrNull(file);
  if (!stat) return false;
  const stamp = `${stat.size}:${stat.mtimeMs}`;
  const known = turns.get(file);
  if (known?.stamp === stamp) return known.open;
  let open = false;
  try {
    const text = readFileSync(file, "utf8");
    open = lastTurnOpen(text, '"sessionUpdate":"user_message_chunk"', '"sessionUpdate":"turn_completed"', (v) => ({
      at: typeof v.params?._meta?.agentTimestampMs === "number" ? v.params._meta.agentTimestampMs : undefined,
    }));
  } catch {} // unreadable for now: not open
  turns.set(file, { stamp, open });
  return open;
}
