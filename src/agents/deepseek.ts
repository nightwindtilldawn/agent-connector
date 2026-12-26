// DeepSeek Harness: one folder per session under ~/.dsh/sessions/<workspace>/
// <session-id>/, holding session.v4.jsonl while the session is in use and
// session.v4.jsonl.zstd once it goes cold (the engine reads both as the same
// text). Rules follow agent-hud-open's src/crates/agents/src/deepseek/
// transcript.rs:
//
// - The first line is the session header (`type: session`, versions 0, 2–4).
// - A seeded session (a fork) starts with its parent's history; lines before
//   the seed's end (`session/end-seed`, inherited) belong to the parent.
// - A model call's usage rides on assistant/chunk, assistant/message or
//   assistant/attempt; a retried step repeats it, so a call is counted once
//   per turn and step until an attempt line closes it.
import { join } from "node:path";
import { config } from "../config.ts";
import { findFiles, readText, statOrNull } from "../files.ts";
import { num, titleFrom, type Agent, type ConversationItem, type Line } from "./types.ts";

const isSession = (name: string) => /^session\.v\d+\.jsonl(\.zstd?)?$/.test(name);

/** The words of a message's content: text parts only (reasoning stays hidden). */
export function words(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => b && (b.type === undefined || b.type === "text") && typeof b.text === "string" && b.text)
    .map((b) => b.text)
    .join("\n");
}

/** A turn's number, where the line gives one. */
const turnNumber = (v: unknown) => (Number.isSafeInteger(v) ? (v as number) : undefined);
const at = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" ? Date.parse(v) || undefined : undefined);

/**
 * Whether a line is of the session's own turns, and not of the history it took over from its parent. That ends at a
 * line of its own (`endsSeed`). What is known of it is kept from read to read as JSON, so "not reached yet" has a word
 * for itself: Infinity would come back as null. A log that was read before there was this note may be past that line
 * already ("not known"): then what is dated before the session was created is its parent's.
 *
 * (`seed` beside it is what the sessions and their usage go by, as they always have.)
 */
function ownTurn(s: Line["state"], seq: number, time: number | undefined, endsSeed: boolean): boolean {
  s.turnsFrom ??= s.seed === null ? "not known" : s.seed === Infinity ? "not reached" : (s.seed ?? 0);
  const created = time !== undefined && time >= (s.createdAt ?? Infinity);
  if (endsSeed && (typeof s.turnsFrom !== "number" || seq < s.turnsFrom)) {
    if (created) s.turnsFrom = seq;
    else s.turnsMarker = seq;
    return false;
  }
  if (s.turnsFrom === "not reached" && s.turnsMarker !== undefined && created) s.turnsFrom = s.turnsMarker;
  if (s.turnsFrom === "not known") return created || s.createdAt === undefined;
  return s.turnsFrom !== "not reached" && seq >= s.turnsFrom;
}

export const deepseek: Agent = {
  id: "deepseek",
  name: "DeepSeek Harness",

  discover(sessions) {
    return findFiles(join(config.dshHome, "sessions"), isSession, 3, sessions);
  },

  parseLine(v, line, sink) {
    const s = line.state;
    const kind = typeof v?.type === "string" ? v.type : "";
    if (kind === "session") {
      if (![0, 2, 3, 4].includes(Number(v.version ?? 0)) || typeof v.id !== "string") return;
      s.id = v.id;
      s.createdAt = at(v.createdAt);
      // A seeded session's parent history ends where its seed does: unknown until that line.
      s.seed = typeof v.seedLength === "number" ? v.seedLength : Number(v.version) >= 2 && v.isSeeded === true ? Infinity : 0;
      s.turnsFrom = s.seed === Infinity ? "not reached" : s.seed;
      sink.session({ sessionId: v.id, file: line.path, cwd: typeof v.cwd === "string" ? v.cwd : undefined, client: "DeepSeek Harness", at: s.createdAt });
      return;
    }
    if (!s.id) return;
    const d = v.data ?? {};

    if (kind === "request/header" || kind === "request/context") {
      const c = kind === "request/header" ? d.header?.config : d;
      if (typeof c?.model === "string") s.model = c.model;
      return;
    }
    const time = at(v.time);
    const turn = turnNumber(d.turn);
    const seq = typeof v.seq === "number" ? v.seq : 0;
    const own = ownTurn(s, seq, time, time !== undefined && kind === "session/end-seed" && d.inherited === true);
    if (time === undefined) {
      // A line with no time says when nothing. A turn's end still says which turn it ends, by the turn's number.
      if (own && kind === "turn/end" && turn !== undefined)
        sink.turn?.({ sessionId: s.id, phase: "end", ...(d.reason?.kind === "completed" && { ended: "finished" as const }), turn });
      return;
    }
    if (kind === "session/end-seed" && d.inherited === true && (s.seed === Infinity || seq < s.seed)) {
      if (time >= (s.createdAt ?? Infinity)) s.seed = seq;
      else s.seedMarker = seq;
      return;
    }
    if (s.seed === Infinity && s.seedMarker !== undefined && time >= (s.createdAt ?? Infinity)) s.seed = s.seedMarker;
    if (seq < (s.seed === Infinity ? Number.MAX_SAFE_INTEGER : (s.seed ?? 0))) return; // the parent's history

    if (kind !== "session/title") sink.session({ sessionId: s.id, at: time });
    // The Harness numbers a session's turns, and an end carries its own turn's number. A number can be used again (a
    // session taken back to an earlier turn).
    const named = turn !== undefined && { turn };
    if (own && kind === "turn/start") sink.turn?.({ sessionId: s.id, phase: "start", at: time, ...named });
    // A turn's end gives its reason. "completed" is a turn that ran to its end, the one reason seen in the
    // Harness's logs so far. Any other, or none, says only that the turn ended.
    else if (own && kind === "turn/end")
      sink.turn?.({ sessionId: s.id, phase: "end", at: time, ...(d.reason?.kind === "completed" && { ended: "finished" as const }), ...named });
    if (kind === "session/title" && typeof d.title === "string") {
      const title = titleFrom(d.title);
      if (title) sink.session({ sessionId: s.id, title: { text: title, rank: 1 } });
      return;
    }
    if (kind === "user/message" && d.source?.kind === "user") {
      const title = titleFrom(words(d.content));
      if (title) sink.session({ sessionId: s.id, title: { text: title, rank: 2 } });
      return;
    }
    if (kind === "llm/retry-started") {
      s.lastAttempt = undefined;
      return;
    }
    if (kind !== "assistant/chunk" && kind !== "assistant/message" && kind !== "assistant/attempt") return;

    const fromStream = Array.isArray(d.stream) ? [...d.stream].reverse().find((x: any) => x?.chunk?.type === "usage")?.chunk?.usage : undefined;
    const u = d.usage && typeof d.usage === "object" ? d.usage : (fromStream ?? (d.chunk?.type === "usage" ? d.chunk.usage : undefined));
    if (!u || typeof u.inputTokens !== "number" || typeof u.outputTokens !== "number" || d.turn == null || d.step == null) return;
    // The same turn and step again (a chunk, then its message) is the same call.
    const same = kind !== "assistant/attempt" && s.lastAttempt?.turn === d.turn && s.lastAttempt?.step === d.step;
    let key: string;
    if (same) key = s.lastAttempt.key;
    else {
      s.attempts = (s.attempts ?? 0) + 1;
      key = `a${s.attempts}`;
    }
    s.lastAttempt = kind === "assistant/attempt" ? undefined : { turn: d.turn, step: d.step, key };
    const output = num(u.outputTokens);
    const model = typeof d.message?.source?.model === "string" ? d.message.source.model : (s.model ?? "Unknown");
    sink.event(
      {
        // Per session, not per file: the same call read again from the compressed copy counts once.
        key: `deepseek:${s.id}:${key}`,
        sessionId: s.id,
        model,
        at: time,
        input: num(u.inputTokens),
        output,
        reasoning: Math.min(num(u.reasoningTokens), output),
        cacheRead: num(u.cacheReadTokens),
        cacheWrite: num(u.cacheWriteTokens),
      },
      "max",
    );
  },

  items(v, offset) {
    const d = v?.data ?? {};
    const time = at(v?.time);
    if (v?.type === "user/message") {
      if (d.source?.kind !== "user") return []; // the Harness's own context, not the person's words
      const text = words(d.content);
      return text ? [{ id: `o${offset}`, role: "user", at: time, text }] : [];
    }
    if (v?.type !== "assistant/message") return [];
    const content = d.message?.content ?? d.content;
    const rows: ConversationItem[] = [];
    const text = words(content);
    if (text) rows.push({ id: `o${offset}`, role: "assistant", at: time, text });
    for (const [i, b] of (Array.isArray(content) ? content : []).entries()) {
      if (b?.type !== "tool-call") continue;
      let input = typeof b.arguments === "string" ? b.arguments : JSON.stringify(b.arguments ?? b.input ?? {});
      try {
        input = JSON.stringify(JSON.parse(input), null, 2);
      } catch {} // not JSON: shown as written
      rows.push({ id: `o${offset}:t${i}`, role: "assistant", at: time, tool: { name: String(b.name ?? "tool"), input } });
    }
    return rows;
  },
};

/**
 * Whether a session's last turn is still going: a turn/start with no
 * turn/end after it. The Harness writes live sessions compressed too.
 */
const turns = new Map<string, { stamp: string; open: boolean }>();
export function deepseekTurnOpen(file: string): boolean {
  const stat = statOrNull(file);
  if (!stat) return false;
  const stamp = `${stat.size}:${stat.mtimeMs}`;
  const known = turns.get(file);
  if (known?.stamp === stamp) return known.open;
  let open = false;
  try {
    const text = readText(file).toString("utf8");
    open = text.lastIndexOf('"type":"turn/start"') > text.lastIndexOf('"type":"turn/end"');
  } catch {} // unreadable for now: not open
  turns.set(file, { stamp, open });
  return open;
}
