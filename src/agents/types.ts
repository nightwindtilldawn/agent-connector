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
   * The client's own name for the turn, where its log gives one: two names are two turns, however close their marks.
   * Where the client can use a name again for another turn, its start gives the name with its own time
   * (turnNamedAgain), and its end the name alone.
   */
  turn?: string;
  /**
   * On an end mark, how the turn ended, only where the log itself says so. Left out, the log says no more than
   * that the turn ended. That a turn was cut off by its process going is never a log's to say (src/turn-records.ts).
   */
  ended?: Exclude<TurnEnding, "interrupted" | "unknown">;
}

/** The name of a turn whose client may use `name` again: only with its start does it say which turn. */
export const turnNamedAgain = (name: string | number, startedAt: number) => `${name}@${startedAt}`;

/** Whether two marks' names for their turns are one name, whichever start either was given with. */
export function sameTurnName(a: string, b: string): boolean {
  const name = (turn: string) => turn.replace(/@\d+$/, "");
  return a === b || name(a) === name(b);
}

/**
 * Whether an end mark is the end of the turn a start mark began, for reading a log back from its end: not another
 * turn's by the client's names, where both give one, and not from before the start, where both have a time.
 */
export function endsTurn(start: Pick<TurnMark, "turn" | "at">, end: Pick<TurnMark, "turn" | "at">): boolean {
  if (start.turn !== undefined && end.turn !== undefined && !sameTurnName(start.turn, end.turn)) return false;
  return start.at === undefined || end.at === undefined || end.at >= start.at;
}

/**
 * Whether the last turn a log tells of is open: the last line that holds `start`, with no line after it that holds
 * `end` and is that turn's (endsTurn). `mark` takes from a line whose turn it marks, and when.
 */
export function lastTurnOpen(text: string, start: string, end: string, mark: (line: any) => Pick<TurnMark, "turn" | "at">): boolean {
  const read = (at: number) => {
    const stop = text.indexOf("\n", at);
    try {
      return mark(JSON.parse(text.slice(text.lastIndexOf("\n", at) + 1, stop < 0 ? undefined : stop)));
    } catch {
      return {}; // a line cut short: it says no more than that it is one
    }
  };
  const from = text.lastIndexOf(start);
  if (from < 0) return false;
  const last = read(from);
  for (let at = text.indexOf(end, from); at >= 0; at = text.indexOf(end, at + 1)) if (endsTurn(last, read(at))) return false;
  return true;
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
