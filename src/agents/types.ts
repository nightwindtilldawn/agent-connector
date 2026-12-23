// The shape every agent follows. An agent only describes its own files and
// formats; the engine does the reading, storing and counting.

import type { TurnEnding } from "../api-types.ts";
import type { PlanAdapter } from "../run-plan.ts";

export type AgentId = string;

/** Integration ids are also the prefix of a session key and the relay's client name. */
export function validIntegrationId(id: unknown): id is AgentId {
  return typeof id === "string" && /^[\w-]{1,40}$/.test(id);
}

export interface Tokens {
  input: number; // uncached input
  output: number; // includes reasoning
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface UsageEvent extends Tokens {
  key: string; // unique per model call
  sessionId: string;
  model: string;
  at: number; // ms since epoch
}

export interface SessionUpdate {
  sessionId: string;
  file?: string;
  cwd?: string;
  client?: string;
  at?: number; // a line's time: widens started_at / updated_at
  /** A title candidate and its rank: 0 named by the user, 1 generated, 2 first prompt. */
  title?: { text: string; rank: 0 | 1 | 2 };
  /**
   * Whether the session is a subordinate agent: one the harness started to do work for another (Codex's spawned
   * threads), its owner named by agent and id; "unknown" when the log says it's subordinate but not of whom, or
   * says so in a form not understood. "none": the log says it isn't (a conversation, a fork the user continues on
   * their own, a reviewer thread). Left out: the update doesn't say.
   */
  parent?: SessionRef | "unknown" | "none";
  /** A subordinate session's role as the harness names it: its task, and the harness's nickname for the agent. */
  role?: SessionRole;
}

export interface SessionRole {
  task?: string;
  nickname?: string;
}

/** A session named unambiguously: its agent and the agent's own id for it. */
export interface SessionRef {
  agent: AgentId;
  sessionId: string;
}

/** A turn's start or end, as the agent's own log marks it. */
export interface TurnMark {
  sessionId: string;
  phase: "start" | "end";
  /** When the log says it happened. */
  at?: number;
  /**
   * The client's own name for the turn, where its log gives one. An id (a string) is one turn's for good. A number is
   * given again when a session is taken back to an earlier turn, so there a turn is its number and its start. Two
   * names are two turns, however close their marks. Which turn a mark is of is worked out in one place
   * (src/turn-records.ts, decide).
   */
  turn?: string | number;
  /**
   * On an end mark, how the turn ended, only where the log itself says so. Left out, the log says no more than
   * that the turn ended. That a turn was cut off by its process going is never a log's to say (src/turn-records.ts).
   */
  ended?: Exclude<TurnEnding, "interrupted" | "unknown">;
}

/**
 * Whether the last turn of a log is open, by its turn marks, oldest first. The last mark says it: a start is an open
 * turn, an end a closed one. But where every mark is named, an end can be of an earlier turn and be written after the
 * last one began: the last turn is still open when no end after its start is its own. A mark written again says
 * nothing new. Whether an end came before or after a start is asked of the log's order and never of the times: a
 * clock can be set back while a turn runs, and an end is its turn's all the same.
 */
export function lastTurnOpen(marks: ReadonlyArray<Pick<TurnMark, "phase" | "turn" | "at">>): boolean {
  if (marks.at(-1)?.phase !== "end") return marks.length > 0;
  if (marks.some((m) => m.turn === undefined)) return false;
  const known = new Set<string>();
  let open: string | number | undefined;
  for (const { phase, turn, at } of marks) {
    // An id's mark is known by the id, a number's by its time as well. With neither, it can be another turn's.
    const mark = typeof turn === "string" ? `${phase} ${turn}` : at === undefined ? undefined : `${phase} ${turn} ${at}`;
    if (mark !== undefined && known.has(mark)) continue;
    if (mark !== undefined) known.add(mark);
    if (phase === "start") open = turn;
    else if (turn === open) open = undefined;
  }
  return open !== undefined;
}

/** Where a parser writes what a line says. */
export interface Sink {
  /** A turn began or ended (for tracking what the workspace looked like around it). */
  turn?(mark: TurnMark): void;
  session(update: SessionUpdate): void;
  /**
   * A metered call. "max" keeps the largest value of each counter seen for
   * the key (Claude Code repeats one call over several lines); "replace"
   * stores it as given.
   */
  event(event: UsageEvent, merge: "max" | "replace"): void;
}

export interface Line {
  path: string;
  offset: number; // byte offset where the line starts
  /** Per-file memory a parser keeps between reads; saved with the offset. */
  state: Record<string, any>;
}

/** One message or tool step in a conversation view. */
export interface ConversationItem {
  id: string;
  planEvent?: true;
  role: "user" | "assistant" | "tool";
  at?: number;
  text?: string;
  tool?: { name: string; input?: string };
}

export interface Agent {
  id: AgentId;
  name: string;
  /** Every transcript file this agent has on this computer. */
  discover(): string[];
  parseLine(value: any, line: Line, sink: Sink): void;
  /** The rows a conversation view shows for one transcript line. */
  items?(value: any, offset: number, source?: string | null): ConversationItem[];
  /** Projects native planning records before item display text is clipped. */
  planReader?(sessionId: string): PlanAdapter;
  /**
   * Set when every session's log says whether it's a subordinate agent (SessionUpdate.parent), as Codex's first
   * record does. Until that's been read, messaging treats the session as not yet classified (src/session-hierarchy.ts).
   */
  reportsOwnership?: true;
}

export function toMs(value: unknown): number | undefined {
  if (typeof value === "number") return value < 1e12 ? value * 1000 : value;
  if (typeof value !== "string") return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
}

export function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** A short single-line title from a prompt's words. */
export function titleFrom(text: string): string | undefined {
  const line = text.replace(/\s+/g, " ").trim();
  if (!line) return undefined;
  return line.length > 80 ? line.slice(0, 79) + "…" : line;
}
