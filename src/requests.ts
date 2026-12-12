// Requests waiting for the user, from every agent: one owner for every card.
// Each request brings its own way to turn a decision into the agent's answer
// (`respond`) and to deliver it (`answer`): a hook's held connection for
// Claude Code and Codex, a file the DeepSeek Harness plugin reads. A request
// answered elsewhere, or whose hook went away, takes its card away.
import type { RequestView } from "./api-types.ts";
export type { RequestView } from "./api-types.ts";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { claudeResponse, type Decision, type ParsedRequest } from "./agents/claude-requests.ts";

export type PendingRequest = ParsedRequest & RequestView;

/** Turns the user's decision into what the agent reads; undefined when it doesn't fit the request. */
export type Respond = (request: ParsedRequest, decision: Decision) => object | undefined;

interface Entry {
  request: PendingRequest;
  answer: (output: object | undefined) => void;
  respond: Respond;
  beforeAnswer?: (output: object) => string | undefined;
}

export class Requests extends EventEmitter {
  private pending = new Map<string, Entry>();

  /**
   * Adds a card; `answer` is called once, with the reply or undefined if the
   * request is settled elsewhere. `respond` defaults to the hook reply Claude
   * Code and Codex read.
   */
  add(
    agent: string,
    parsed: ParsedRequest,
    answer: (output: object | undefined) => void,
    respond: Respond = claudeResponse,
    beforeAnswer?: (output: object) => string | undefined,
  ): string {
    const id = randomUUID();
    this.pending.set(id, { request: { ...parsed, id, agent, createdAt: Date.now() }, answer, respond, beforeAnswer });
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
    const output = entry.respond(entry.request, decision);
    if (!output) return "That answer does not fit this request.";
    const refusal = entry.beforeAnswer?.(output);
    if (refusal) return refusal;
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

  /** A waiting request by id. */
  get(id: string): PendingRequest | undefined {
    return this.pending.get(id)?.request;
  }

  list(): RequestView[] {
    return [...this.pending.values()].map(({ request: { input, suggestions, transcriptPath, ...view } }) => view);
  }

  /** Sessions with a card waiting, as agent:sessionId. */
  waitingSessions(): Set<string> {
    return new Set([...this.pending.values()].map((e) => `${e.request.agent}:${e.request.sessionId}`));
  }
}
