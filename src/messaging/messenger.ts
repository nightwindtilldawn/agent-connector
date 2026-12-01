// The messaging core (docs/stage-7-design.md §7.5–§7.6), milestone 1 slice:
// journal a message before dispatching it, dispatch it through the
// recipient's Delivery, and follow it with runtime evidence until it settles;
// after a restart, reconcile what wasn't settled. Never resend on its own.
//
// Milestone 1 checks only what delivery needs (an identified sender, not
// itself, a recipient that can take it without waking, valid content). The
// policy pipeline (authorizations, approvals, budgets) comes in milestone 3
// and runs before step 2 of send().
import { EventEmitter } from "node:events";
import type { Db } from "../db.ts";
import type { Integrations, Observation } from "./integration.ts";
import { frame } from "./framing.ts";
import { Journal, newMessageId, type JournalMessage, type MessageState } from "./journal.ts";
import { sessionKey, type Principal } from "./principal.ts";

/** Hard ceiling on a message's length (characters); configuration may set a lower one (§4). */
export const MAX_CHARS_CEILING = 32_000;
export const DEFAULT_MAX_CHARS = 16_000;
/** How long the follower keeps looking for evidence of an uncertain message. */
export const UNCERTAIN_WATCH_MS = 24 * 60 * 60_000;

export interface SendRequest {
  from: Principal;
  /** Who presented the request: the grant's session key, or "user". Idempotency keys are per presenter. */
  presenter: string;
  idempotencyKey: string;
  to: { agent: string; sessionId: string };
  text: string;
  replyTo?: string | null;
  requireReply?: boolean;
  /** The sender's session title, for the header. */
  fromTitle?: string | null;
  /** The sender's agent as shown to the recipient ("Codex"). */
  fromAgentName?: string;
}

export interface SendResult {
  id: string | null;
  state: MessageState;
  reason?: string;
}

/** message-event/1 (§7.8): actual sender and recipient, the state, never the text. */
export interface MessageEvent {
  schema: "message-event/1";
  type: MessageState;
  messageId: string;
  exchangeId: string;
  from: { agent: string; sessionId: string } | { kind: string };
  to: { agent: string; sessionId: string };
  at: number;
  reason?: string;
}

const endpoint = (p: Principal) => (p.kind === "agent-session" ? { agent: p.agent, sessionId: p.sessionId } : { kind: p.kind });

/** Content checks: non-empty, no NUL, within the limits. Returns a reason, or null when fine. */
export function contentProblem(text: unknown, maxChars: number): string | null {
  if (typeof text !== "string") return "The message must be text.";
  if (!text.trim()) return "Nothing to send.";
  if (text.includes("\0")) return "The message contains a NUL character.";
  if (text.length > maxChars) return `The message is ${text.length} characters, over the limit of ${maxChars}.`;
  return null;
}

export class Messenger extends EventEmitter {
  readonly journal: Journal;
  private readonly db: Db;
  private readonly integrations: Integrations;
  private readonly maxChars: number;
  /** Messages whose dispatch is running in this process: the follower leaves them alone. */
  private readonly dispatching = new Set<string>();

  constructor(db: Db, integrations: Integrations, opts: { maxChars?: number } = {}) {
    super();
    this.db = db;
    this.journal = new Journal(db);
    this.integrations = integrations;
    this.maxChars = Math.min(opts.maxChars ?? DEFAULT_MAX_CHARS, MAX_CHARS_CEILING);
  }

  private emitState(m: JournalMessage, at = Date.now()) {
    const event: MessageEvent = {
      schema: "message-event/1",
      type: m.state,
      messageId: m.id,
      exchangeId: m.exchangeId,
      from: endpoint(m.from),
      to: m.to,
      at,
      ...(m.reason ? { reason: m.reason } : {}),
    };
    this.emit("message", event);
  }

  private settle(id: string, state: MessageState, extra: { reason?: string | null; receipt?: string | null; from?: MessageState[] } = {}) {
    if (this.journal.setState(id, state, extra)) {
      const m = this.journal.get(id);
      if (m) this.emitState(m);
    }
  }

  async send(req: SendRequest, now = Date.now()): Promise<SendResult> {
    // 1. Checks that need no state (milestone 3 adds the policy pipeline here).
    if (req.from.kind !== "agent-session" && req.from.kind !== "user") return { id: null, state: "denied", reason: "The sender isn't identified." };
    if (req.from.kind === "agent-session" && sessionKey(req.from) === sessionKey(req.to))
      return { id: null, state: "denied", reason: "A session can't message itself." };
    const delivery = this.integrations.get(req.to.agent)?.delivery;
    if (!delivery) return { id: null, state: "denied", reason: `${req.to.agent} sessions can't receive messages.` };
    const limit = Math.min(this.maxChars, delivery.maxChars ?? Number.POSITIVE_INFINITY);
    const problem = contentProblem(req.text, limit);
    if (problem) return { id: null, state: "denied", reason: problem };
    const available = delivery.availability(req.to.sessionId);
    if (!available.ok) return { id: null, state: "denied", reason: available.reason };
    if (available.needsWake) return { id: null, state: "denied", reason: "The session isn't open, and agent messages don't wake sessions." };

    // 2. Idempotency and the journal entry, in one transaction: a repeated request returns the first result.
    let message: JournalMessage;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const earlier = this.journal.byIdempotencyKey(req.presenter, req.idempotencyKey);
      if (earlier) {
        this.db.exec("COMMIT");
        return { id: earlier.id, state: earlier.state, ...(earlier.reason ? { reason: earlier.reason } : {}) };
      }
      const id = newMessageId();
      message = this.journal.insert({
        id,
        exchangeId: id, // a new message starts an exchange; replies join theirs (milestone 3)
        idempotencyKey: req.idempotencyKey,
        grantSession: req.presenter,
        from: req.from,
        to: req.to,
        text: req.text,
        replyTo: req.replyTo ?? null,
        resendOf: null,
        requireReply: Boolean(req.requireReply),
        state: "accepted",
        createdAt: now,
      });
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.emitState(message);

    // 3. Dispatch, outside the transaction. Whatever happens is journaled; nothing is retried.
    this.dispatching.add(message.id);
    try {
      const framed = frame({
        id: message.id,
        fromAgent: req.fromAgentName ?? (req.from.kind === "agent-session" ? req.from.agent : "the user"),
        fromTitle: req.fromTitle ?? null,
        replyTo: message.replyTo,
        text: req.text,
        replyTool: message.requireReply ? "send_message" : undefined,
      });
      let result;
      try {
        result = await delivery.dispatch(req.to.sessionId, { id: message.id, text: framed }, { mayWake: false });
      } catch (error) {
        result = { state: "uncertain" as const, reason: `Delivery failed partway: ${(error as Error).message}` };
      }
      if (result.state === "queued") this.settle(message.id, "queued", { receipt: result.receipt ?? null, from: ["accepted"] });
      else if (result.state === "refused") this.settle(message.id, "failed", { reason: result.reason, from: ["accepted"] });
      else this.settle(message.id, "uncertain", { reason: result.reason, from: ["accepted"] });
    } finally {
      this.dispatching.delete(message.id);
    }
    const settled = this.journal.get(message.id)!;
    return { id: settled.id, state: settled.state, ...(settled.reason ? { reason: settled.reason } : {}) };
  }

  /**
   * One pass of the follower: asks each in-flight message's delivery for
   * evidence and settles what it can. After a restart, a message still
   * `accepted` (its dispatch never recorded) is looked for, never redispatched.
   */
  follow(): number {
    let settled = 0;
    for (const m of this.journal.inFlight()) {
      if (this.dispatching.has(m.id)) continue;
      const delivery = this.integrations.get(m.to.agent)?.delivery;
      let seen: Observation;
      try {
        seen = delivery ? delivery.observe(m.to.sessionId, { id: m.id, receipt: m.receipt ?? undefined, sentAt: m.createdAt }) : "unknown";
      } catch {
        seen = "unknown";
      }
      const from = [m.state];
      if (seen === "observed") this.settle(m.id, "observed", { from });
      else if (typeof seen === "object") this.settle(m.id, "failed", { reason: seen.failed, from });
      else if (seen === "pending") {
        if (m.state === "accepted") this.settle(m.id, "queued", { from });
        else continue;
      } else {
        this.settle(m.id, "uncertain", {
          reason:
            m.state === "accepted"
              ? "Agent Connector stopped while handing this message over, and the recipient shows no sign of it. It may or may not have arrived."
              : "The recipient's evidence of this message is gone. It may or may not have arrived.",
          from,
        });
      }
      settled++;
    }
    // Evidence of an uncertain message can still appear (a Codex thread that ran later): upgrade it, never resend.
    for (const m of this.journal.uncertainSince(Date.now() - UNCERTAIN_WATCH_MS)) {
      const delivery = this.integrations.get(m.to.agent)?.delivery;
      try {
        if (delivery?.observe(m.to.sessionId, { id: m.id, receipt: m.receipt ?? undefined, sentAt: m.createdAt }) === "observed") {
          this.settle(m.id, "observed", { reason: null, from: ["uncertain"] });
          settled++;
        }
      } catch {} // try again next pass
    }
    return settled;
  }
}
