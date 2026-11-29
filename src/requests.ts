// Requests waiting for the user: one owner for every card. A hook's
// connection stays open while its card waits; an answer goes back on it, and
// a connection that closes (Claude Code was answered in its terminal, or gave
// up) takes the card away.
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { claudeResponse, type Decision, type ParsedRequest } from "./agents/claude-requests.ts";

export interface PendingRequest extends ParsedRequest {
  id: string;
  agent: string;
  createdAt: number;
}

/** What the page sees of a request. */
export type RequestView = Omit<PendingRequest, "input" | "suggestions" | "transcriptPath">;

interface Entry {
  request: PendingRequest;
  answer: (output: object | undefined) => void;
}

export class Requests extends EventEmitter {
  private pending = new Map<string, Entry>();

  /** Adds a card; `answer` is called once, with the hook's reply or undefined if it is withdrawn. */
  add(agent: string, parsed: ParsedRequest, answer: (output: object | undefined) => void): string {
    const id = randomUUID();
    this.pending.set(id, { request: { ...parsed, id, agent, createdAt: Date.now() }, answer });
    this.emit("change");
    return id;
  }

  /** The hook went away: drop its card without answering. */
  withdraw(id: string) {
    if (this.pending.delete(id)) this.emit("change");
  }

  /** Applies the user's decision. Returns an error message, or undefined on success. */
  decide(id: string, decision: Decision): string | undefined {
    const entry = this.pending.get(id);
    if (!entry) return "This request is no longer waiting.";
    const output = entry.request.agent === "claude" ? claudeResponse(entry.request, decision) : undefined;
    if (!output) return "That answer does not fit this request.";
    this.pending.delete(id);
    entry.answer(output);
    this.emit("change");
    return undefined;
  }

  /**
   * The request was answered somewhere else (in Claude Code's terminal): drop
   * the card and let the hook end without an answer, which Claude Code ignores.
   */
  settle(id: string) {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    entry.answer(undefined);
    this.emit("change");
  }

  /** The waiting requests in full, for the engine's own checks. */
  waiting(): PendingRequest[] {
    return [...this.pending.values()].map((e) => e.request);
  }

  list(): RequestView[] {
    return [...this.pending.values()].map(({ request: { input, suggestions, transcriptPath, ...view } }) => view);
  }

  /** Sessions with a card waiting, as agent:sessionId. */
  waitingSessions(): Set<string> {
    return new Set([...this.pending.values()].map((e) => `${e.request.agent}:${e.request.sessionId}`));
  }
}
