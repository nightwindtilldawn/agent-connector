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
  /** A folder to store. `null` clears a folder the complete document no longer names. Left out: this update does not say. */
  cwd?: string | null;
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
  /**
   * What a turn of the session could do to its folder, where the log says: `read-only`, or `write` for anything
   * more. Kept per session as the most it was ever given (src/headless-runs.ts). It is a record, never a permission.
   */
  access?: "read-only" | "write";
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

export interface DocumentBinding {
  session_id: string;
  cwd: string | null;
  state: string | null;
}

export interface Line {
  path: string;
  offset: number; // byte offset where the line starts
  /** Per-file memory a parser keeps between reads; saved with the offset. */
  state: Record<string, any>;
  /** Earlier spellings and workspace bindings for a case-insensitive document id, oldest first. */
  priorDocuments?(id: string): DocumentBinding[];
}

/** Something a session ran in the background, as its client reported it back to the session. */
export interface BackgroundEvent {
  /** How it ended, by the client's own record. `unknown`: that can't be told, which is never shown as success. */
  outcome: "completed" | "failed" | "stopped" | "unknown";
  /** What the session called it. */
  label?: string;
  /** The client's one line about it. */
  summary?: string;
  /** A command's own exit code. It says that the command ended, and nothing of what it was run for. */
  exitCode?: number;
}

/** One message or tool step in a conversation view. */
export interface ConversationItem {
  id: string;
  planEvent?: true;
  role: "user" | "assistant" | "tool";
  at?: number;
  text?: string;
  tool?: { name: string; input?: string };
  /** The client wrote this row itself, by the record's own marker and never by its text. `text` is the record's, whole. */
  background?: BackgroundEvent;
}

export interface Agent {
  id: AgentId;
  /** True only for a ledger key that represents one distinct model response. */
  identifiedResponse?(key: string): boolean;
  name: string;
  /**
   * Every transcript file this agent has on this computer. With `sessions` (their ids), those that can hold a line of one
   * of these: what stands in a folder named for another session may be left out, and a folder that is there and can't be
   * listed throws. That is asked in a step that nothing may interrupt, so it lists no folder it needn't.
   */
  discover(sessions?: ReadonlySet<string>): string[];
  /**
   * The discovered file is one JSON document, rewritten whole, not a jsonl log. The engine reads it from the start
   * whenever its size or time changes, including when the writer left no trailing newline.
   */
  document?: true;
  /** Signal a conversation refresh on changes. Only its dedicated reader may open this file. */
  watchOnly?(path: string): boolean;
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
  /**
   * Whether a session started by this client name ran without anyone at it: a command that takes one prompt, works and
   * exits (src/headless-runs.ts). The name is the session's own log's, and each agent knows its own.
   */
  headless?(client: string | null): boolean;
  /**
   * The final answer that is the last word of a log, for a client that doesn't always write that a turn is over.
   * `state` is what this agent's own parser keeps of the file. An answer says how the turn ended and when, but not by
   * itself that it did: a client can make the model go on after one. So it counts as the turn's end only once the
   * client is known to be in no turn, or to be gone (src/turn-records.ts). Where the next prompt follows in the log, the
   * parser gives the end itself.
   */
  lastAnswer?(state: Record<string, any>): { sessionId: string; at: number } | undefined;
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
