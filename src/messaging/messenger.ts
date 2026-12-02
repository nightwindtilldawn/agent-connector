// The messaging core (docs/stage-7-design.md §7.4–§7.6, §7.9): composes the
// guards, the limiters and the journal into the dispatch transaction, then
// dispatches through the recipient's Delivery and follows the message with
// runtime evidence until it settles. Never resends on its own.
//
// Every send, and every release of a held message after the user allows it:
//   0. idempotency first: a known key returns its first result, whatever has
//      changed since (availability, a direction, the policy);
//   1. facts that need waiting (the recipient's eligibility; when releasing,
//      the sender's) are gathered; if they can't be had now, the request is
//      refused for now (`unavailable`), nothing is written and the key stays
//      unused, so a retry is evaluated afresh;
//   2. BEGIN IMMEDIATE; the key again; every guard against current state;
//   3. a deny → journaled `denied`; a hold → journaled `held` with an expiry;
//   4. all allow → the limiters reserve inside a savepoint; any refusal rolls
//      every reservation back and journals `denied`;
//   5. otherwise `accepted`, participants and the audit entry; COMMIT;
//   6. outside the transaction: dispatch; `queued`, `failed` or `uncertain`.
//
// Routing, authorization (guards.ts) and limits (limiters.ts) stay separate;
// this module only composes them. It knows no agent by name.
import { EventEmitter } from "node:events";
import { logOnce, recovered } from "../log-once.ts";
import type { Db } from "../db.ts";
import type { AgentAccess } from "./access.ts";
import { AuditLog } from "./audit.ts";
import { type Exchange, Exchanges } from "./exchanges.ts";
import { frame } from "./framing.ts";
import { type DispatchFacts, type Guard, type GuardDeps, identifiedSender, runGuards, STAGE7_GUARDS } from "./guards.ts";
import { type DispatchResult, type Eligibility, type Integrations, isUnavailable, type Observation, type Unavailable } from "./integration.ts";
import { Journal, type JournalMessage, type MessageState, newMessageId } from "./journal.ts";
import { exchangeBudget, type Limiter, sessionRate } from "./limiters.ts";
import { DEFAULT_POLICY, type MessagingPolicy, POLICY_BOUNDS } from "./policy.ts";
import type { Principal, TrustLevel } from "./principal.ts";
import type { Projects } from "./projects.ts";

export { contentProblem } from "./guards.ts";

/** Hard ceiling on a message's length (characters); the policy may set a lower one (§4). */
export const MAX_CHARS_CEILING = 32_000;
/** How long the follower keeps looking for evidence of an uncertain message. */
export const UNCERTAIN_WATCH_MS = 24 * 60 * 60_000;
const DAY = 24 * 60 * 60_000;

type Endpoint = { agent: string; sessionId: string };

export interface SendRequest {
  from: Principal;
  /** Who presented the request: the grant's session key, or "user". Idempotency keys are per presenter. */
  presenter: string;
  idempotencyKey: string;
  /** The recipient; a reply may leave it out (it goes to the sender of the message it answers). */
  to?: Endpoint | null;
  text: string;
  replyTo?: string | null;
  requireReply?: boolean;
  /** The trust the calling tool requires of the sender (default: routing). */
  requiredTrust?: TrustLevel;
  /** The sender's session title, for the header. */
  fromTitle?: string | null;
  /** The sender's agent as shown to the recipient ("Codex"). */
  fromAgentName?: string;
}

export interface SendResult {
  id: string | null;
  state: MessageState;
  reason?: string;
  /** The request couldn't be decided now (evidence unavailable); nothing was recorded, and it may be sent again. */
  unavailable?: true;
  retryAfterMs?: number;
}

/** message-event/1 (§7.8): actual sender and recipient, the state, never the text. */
export interface MessageEvent {
  schema: "message-event/1";
  type: MessageState;
  messageId: string;
  exchangeId: string;
  from: Endpoint | { kind: string };
  to: Endpoint;
  at: number;
  reason?: string;
}

/** exchange-event/1 (§7.8). */
export interface ExchangeEvent {
  schema: "exchange-event/1";
  type: "capped" | "stopped" | "extended";
  exchangeId: string;
  budget: number;
  used: number;
  at: number;
}

export interface MessagingDeps {
  projects: Projects;
  access: AgentAccess;
  /** The policy as it stands now (read at every decision). */
  policy?: () => MessagingPolicy;
  /** Defaults to Stage 7's guards and limiters; a test or a later stage may add its own. */
  guards?: readonly Guard[];
  limiters?: (db: Db, exchanges: Exchanges) => Limiter[];
}

const endpoint = (p: Principal) => (p.kind === "agent-session" ? { agent: p.agent, sessionId: p.sessionId } : { kind: p.kind });
const resultOf = (m: JournalMessage): SendResult => ({ id: m.id, state: m.state, ...(m.reason ? { reason: m.reason } : {}) });
const unavailableResult = (u: Unavailable): SendResult => ({
  id: null,
  state: "denied",
  reason: u.reason,
  unavailable: true,
  ...(u.retryAfterMs ? { retryAfterMs: u.retryAfterMs } : {}),
});
/** Longest idempotency key kept. */
const MAX_KEY_LENGTH = 200;
const AGENT_ID = /^[\w-]{1,40}$/;
const SESSION_ID = /^[\w.:-]{1,128}$/;
const isEndpoint = (v: unknown): v is Endpoint =>
  !!v &&
  typeof (v as Endpoint).agent === "string" &&
  typeof (v as Endpoint).sessionId === "string" &&
  AGENT_ID.test((v as Endpoint).agent) &&
  SESSION_ID.test((v as Endpoint).sessionId);

/** What the transaction decided. */
/**
 * What the transaction decided. `changed`: this call wrote the message's current state (only then is an event
 * emitted, and an accepted message dispatched, so an earlier request's message is never dispatched again).
 * `forNow`: refused without writing anything.
 */
type Decision = { message: JournalMessage; changed: boolean; capped?: Exchange } | { forNow: SendResult };

/**
 * Requests (any outcome) one agent session may have journaled per minute. Denials and holds are journaled before
 * any limiter runs, so this bounds what a looping agent can write: past it, the request is refused for now and
 * nothing is recorded. Always above the configured send rate, so it never limits sends that would be accepted.
 */
export const attemptsPerMinute = (policy: MessagingPolicy) => Math.max(12, 2 * policy.sendsPerMinute);

export class Messenger extends EventEmitter {
  readonly journal: Journal;
  readonly exchanges: Exchanges;
  readonly audit: AuditLog;
  private readonly db: Db;
  private readonly integrations: Integrations;
  private readonly deps: GuardDeps;
  private readonly policy: () => MessagingPolicy;
  private readonly guards: readonly Guard[];
  private readonly limiters: Limiter[];
  /** Messages whose dispatch is running in this process: the follower leaves them alone. */
  private readonly dispatching = new Set<string>();

  constructor(db: Db, integrations: Integrations, deps: MessagingDeps) {
    super();
    this.db = db;
    this.journal = new Journal(db);
    this.exchanges = new Exchanges(db);
    this.audit = new AuditLog(db);
    this.integrations = integrations;
    this.policy = deps.policy ?? (() => DEFAULT_POLICY);
    this.guards = deps.guards ?? STAGE7_GUARDS;
    this.limiters = (deps.limiters ?? ((d, x) => [exchangeBudget(x), sessionRate(d)]))(db, this.exchanges);
    this.deps = { projects: deps.projects, access: deps.access, exchanges: this.exchanges, journal: this.journal };
  }

  private currentPolicy(): MessagingPolicy {
    const p = this.policy();
    return { ...p, maxChars: Math.min(p.maxChars, MAX_CHARS_CEILING) };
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

  private emitExchange(type: ExchangeEvent["type"], x: Exchange, at = Date.now()) {
    const event: ExchangeEvent = { schema: "exchange-event/1", type, exchangeId: x.id, budget: x.budget, used: x.used, at };
    this.emit("exchange", event);
  }

  private settle(id: string, state: MessageState, extra: Parameters<Journal["setState"]>[2] = {}) {
    if (this.journal.setState(id, state, extra)) {
      const m = this.journal.get(id);
      if (m) this.emitState(m);
    }
  }

  /** A session's eligibility from its agent's SessionSource; a lookup that throws is Unavailable. */
  private async eligibility(s: Endpoint): Promise<Eligibility | null> {
    const source = this.integrations.get(s.agent)?.sessions;
    if (!source) return null;
    try {
      return await source.eligibility(s.sessionId);
    } catch (error) {
      return { ok: false, unavailable: true, reason: `The session couldn't be checked now: ${(error as Error).message}` };
    }
  }

  private facts(
    m: { from: Principal; to: Endpoint; text: unknown; replyTo: string | null; requireReply: boolean },
    recipient: DispatchFacts["recipient"],
    extra: { sender?: DispatchFacts["sender"]; requiredTrust?: TrustLevel; now: number; policy: MessagingPolicy },
  ): DispatchFacts {
    return {
      ...m,
      requiredTrust: extra.requiredTrust ?? "routing",
      policy: extra.policy,
      now: extra.now,
      delivery: this.integrations.get(m.to.agent)?.delivery,
      recipient,
      ...(extra.sender ? { sender: extra.sender } : {}),
      senderDelivery: m.from.kind === "agent-session" ? this.integrations.get(m.from.agent)?.delivery : undefined,
    };
  }

  /** Runs `body` as one immediate transaction. */
  private transaction<T>(body: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const out = body();
      this.db.exec("COMMIT");
      return out;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Inside the transaction, once the guards allowed: every limiter reserves in a savepoint, or all are rolled back.
   * Returns the refusal, or null when every reservation held (the caller then accepts inside the savepoint's scope).
   */
  private reserveAll(from: Principal, exchangeId: string, policy: MessagingPolicy, now: number, accept: () => void): string | null {
    this.db.exec("SAVEPOINT limits");
    try {
      for (const limiter of this.limiters) {
        const r = limiter.reserve({ from, exchangeId, policy, now });
        if (!r.ok) {
          this.db.exec("ROLLBACK TO limits");
          this.db.exec("RELEASE limits");
          return r.reason;
        }
      }
      accept();
      this.db.exec("RELEASE limits");
      return null;
    } catch (error) {
      this.db.exec("ROLLBACK TO limits");
      this.db.exec("RELEASE limits");
      throw error;
    }
  }

  private cappedAfter(exchangeId: string, before: Exchange | undefined): Exchange | undefined {
    const after = this.exchanges.get(exchangeId);
    return after && after.state === "capped" && before?.state !== "capped" ? after : undefined;
  }

  async send(req: SendRequest, now = Date.now()): Promise<SendResult> {
    // Malformed or unidentified requests are refused before anything is read or written: only an identified sender
    // (an agent session with the tool's trust and unrevoked access, or the user) can make the journal keep anything.
    const refuse = (reason: string): SendResult => ({ id: null, state: "denied", reason });
    if (typeof req.idempotencyKey !== "string" || !req.idempotencyKey || req.idempotencyKey.length > MAX_KEY_LENGTH)
      return refuse("The request has no valid idempotency key.");
    if (req.from?.kind === "agent-session") {
      // Idempotency keys are the sender's own: a session can't present (or read back) another's requests.
      if (req.presenter !== `${req.from.agent}:${req.from.sessionId}`) return refuse("The request doesn't come from the session it names.");
    } else if (req.from?.kind === "user") {
      if (req.presenter !== "user") return refuse("The request doesn't come from the session it names.");
    } else return refuse("The sender isn't identified.");
    const identity = identifiedSender.check(
      this.facts({ from: req.from, to: { agent: "", sessionId: "" }, text: "", replyTo: null, requireReply: false }, null, {
        requiredTrust: req.requiredTrust,
        now,
        policy: this.currentPolicy(),
      }),
      this.deps,
    );
    if (identity.kind === "deny") return refuse(identity.reason);

    // 0. Idempotency before anything else.
    const known = this.journal.byIdempotencyKey(req.presenter, req.idempotencyKey);
    if (known) return resultOf(known);

    const replyTo = typeof req.replyTo === "string" && req.replyTo ? req.replyTo : null;
    const parent = replyTo ? this.journal.get(replyTo) : undefined;
    let to = req.to ?? null;
    // A reply may leave out its recipient: it's the sender of the message answered, but only of one this session
    // received (anything else answers as if there were no such message).
    if (
      !to &&
      parent &&
      parent.from.kind === "agent-session" &&
      req.from.kind === "agent-session" &&
      parent.to.agent === req.from.agent &&
      parent.to.sessionId === req.from.sessionId
    )
      to = { agent: parent.from.agent, sessionId: parent.from.sessionId };
    if (!isEndpoint(to)) return refuse("Name the recipient as an agent and a session id.");
    to = { agent: to.agent, sessionId: to.sessionId };

    // A reply to a parent that's only queued: look for the recipient's runtime evidence first (§7.4).
    if (
      parent &&
      parent.state === "queued" &&
      req.from.kind === "agent-session" &&
      parent.to.agent === req.from.agent &&
      parent.to.sessionId === req.from.sessionId
    )
      this.followOne(parent);

    // 1. Facts that need waiting.
    const recipient = await this.eligibility(to);
    if (recipient && isUnavailable(recipient)) {
      // Said the same way for every session, reachable or not (project isolation). The cause goes to the engine log,
      // once per agent and reason (keyed by the registered agent, so a caller can't grow it with made-up ids).
      logOnce(`messages:recipient-check:${to.agent}`, `[messages] couldn't check ${to.agent} sessions now`, recipient.reason);
      return unavailableResult({ ...recipient, reason: "That session couldn't be checked now. Try again shortly." });
    }

    if (recipient) recovered(`messages:recipient-check:${to.agent}`, `[messages] ${to.agent} sessions can be checked again`);

    // 2–5. The transaction.
    const policy = this.currentPolicy();
    const message = { from: req.from, to, text: req.text, replyTo, requireReply: Boolean(req.requireReply) };
    const facts = this.facts(message, recipient as DispatchFacts["recipient"], { requiredTrust: req.requiredTrust, now, policy });
    const decided = this.transaction((): Decision => {
      const earlier = this.journal.byIdempotencyKey(req.presenter, req.idempotencyKey);
      if (earlier) return { message: earlier, changed: false };
      if (req.from.kind === "agent-session") {
        const { n } = this.db
          .prepare("SELECT COUNT(*) AS n FROM agent_messages WHERE from_agent = ? AND from_session = ? AND created_at > ?")
          .get(req.from.agent, req.from.sessionId, now - 60_000) as { n: number };
        if (Number(n) >= attemptsPerMinute(policy))
          return {
            forNow: unavailableResult({
              ok: false,
              unavailable: true,
              reason: "This session is sending too many requests. Wait a moment.",
              retryAfterMs: 60_000,
            }),
          };
      }
      const id = newMessageId();
      const exchangeId = (replyTo && this.journal.get(replyTo)?.exchangeId) || id;
      const base = {
        id,
        exchangeId,
        idempotencyKey: req.idempotencyKey,
        grantSession: req.presenter,
        from: req.from,
        to,
        replyTo,
        resendOf: null,
        requireReply: message.requireReply,
        createdAt: now,
      };
      const verdict = runGuards(this.guards, facts, this.deps);
      // A denial keeps its reason and metadata, never the text: only a held message needs it (to be released).
      const denied = (reason: string, why: string): Decision => {
        const m = this.journal.insert({ ...base, text: null, state: "denied", reason });
        this.audit.record(req.from, "send", id, "denied", why, now);
        return { message: m, changed: true };
      };
      if (verdict.kind === "deny") {
        // The sender's identity or access stopped holding since the check above: nothing is written.
        if (verdict.guard === "identified-sender") return { forNow: { id: null, state: "denied", reason: verdict.reason } };
        return denied(verdict.reason, `${verdict.guard}: ${verdict.detail ?? verdict.reason}`);
      }
      if (verdict.kind === "hold") {
        // At most one message per sender and recipient waits for the user: no pile of approval cards.
        if (req.from.kind === "agent-session" && this.journal.heldBetween(req.from, to)) {
          const reason = "A message from this session to that one is already waiting for the user's approval.";
          return denied(reason, `${verdict.guard}: ${reason}`);
        }
        const m = this.journal.insert({ ...base, text: req.text, state: "held", reason: verdict.reason, expiresAt: now + policy.heldExpiryMs });
        this.audit.record(req.from, "send", id, "held", `${verdict.guard}: ${verdict.reason}`, now);
        return { message: m, changed: true };
      }
      const before = this.exchanges.get(exchangeId);
      let accepted: JournalMessage | undefined;
      const refused = this.reserveAll(req.from, exchangeId, policy, now, () => {
        accepted = this.journal.insert({ ...base, text: req.text, state: "accepted" });
        this.recordParticipants(exchangeId, req.from, to);
        this.audit.record(req.from, "send", id, "accepted", null, now);
      });
      if (refused) return denied(refused, refused);
      return { message: accepted!, changed: true, capped: this.cappedAfter(exchangeId, before) };
    });

    return this.afterDecision(decided, { fromTitle: req.fromTitle ?? null, fromAgentName: req.fromAgentName });
  }

  private recordParticipants(exchangeId: string, from: Principal, to: Endpoint) {
    this.exchanges.addParticipants(exchangeId, from.kind === "agent-session" ? [{ agent: from.agent, sessionId: from.sessionId }, to] : [to]);
  }

  /** Emits what the transaction decided and, for an accepted message, dispatches it. */
  private async afterDecision(d: Decision, framing: { fromTitle: string | null; fromAgentName?: string }): Promise<SendResult> {
    if ("forNow" in d) return d.forNow;
    if (!d.changed) return resultOf(d.message);
    this.emitState(d.message);
    if (d.capped) this.emitExchange("capped", d.capped);
    if (d.message.state !== "accepted" || this.dispatching.has(d.message.id)) return resultOf(d.message);
    await this.dispatch(d.message, framing);
    return resultOf(this.journal.get(d.message.id)!);
  }

  /** Step 6, outside the transaction. Whatever happens is journaled; nothing is retried. */
  private async dispatch(message: JournalMessage, framing: { fromTitle: string | null; fromAgentName?: string }) {
    const delivery = this.integrations.get(message.to.agent)?.delivery;
    this.dispatching.add(message.id);
    try {
      if (!delivery) {
        this.settle(message.id, "failed", { reason: `${message.to.agent} sessions can't receive messages.`, from: ["accepted"] });
        return;
      }
      const sender = message.from.kind === "agent-session" ? this.integrations.get(message.from.agent) : undefined;
      const framed = frame({
        id: message.id,
        fromAgent: framing.fromAgentName ?? (message.from.kind === "agent-session" ? (sender?.name ?? message.from.agent) : "the user"),
        fromTitle: framing.fromTitle,
        replyTo: message.replyTo,
        text: message.text ?? "",
        // Only an agent can be answered by message; the user, writing from the workbench, isn't.
        replyTool: message.from.kind === "agent-session" ? (delivery.replyTool ?? "send_message") : undefined,
        requireReply: message.requireReply,
        // An agent with no delivery can't be answered; the user (through the workbench) isn't answered by message.
        senderCanReceive: message.from.kind === "agent-session" ? Boolean(sender?.delivery) : undefined,
      });
      let result: DispatchResult;
      try {
        result = await delivery.dispatch(message.to.sessionId, { id: message.id, text: framed }, { mayWake: false });
      } catch (error) {
        result = { state: "uncertain" as const, reason: `Delivery failed partway: ${(error as Error).message}` };
      }
      if (result.state === "queued") this.settle(message.id, "queued", { receipt: result.receipt ?? null, from: ["accepted"] });
      else if (result.state === "refused") this.settle(message.id, "failed", { reason: result.reason, from: ["accepted"] });
      else this.settle(message.id, "uncertain", { reason: result.reason, from: ["accepted"] });
    } finally {
      this.dispatching.delete(message.id);
    }
  }

  // ---- held messages: the user's decision ----

  /**
   * The user allows a held message: the pair is approved (first contact), then the whole pipeline runs again
   * against current state, so a revocation, a removed direction or a stopped exchange since the hold still denies
   * it. Past its expiry it's `expired` and nothing is dispatched.
   */
  async approve(id: string, now = Date.now()): Promise<SendResult> {
    const held = this.journal.get(id);
    if (!held) return { id: null, state: "denied", reason: "No such message." };
    if (held.state !== "held") return resultOf(held);
    if (held.expiresAt != null && held.expiresAt <= now) {
      this.expire(held, now);
      return resultOf(this.journal.get(id)!);
    }
    const user = { kind: "user" } as const;
    if (held.from.kind === "agent-session") {
      this.deps.projects.approvePair(`${held.from.agent}:${held.from.sessionId}`, `${held.to.agent}:${held.to.sessionId}`, now);
      this.audit.record(user, "approve-pair", `${held.from.agent}:${held.from.sessionId} ${held.to.agent}:${held.to.sessionId}`, "approved", null, now);
    }

    const recipient = await this.eligibility(held.to);
    if (recipient && isUnavailable(recipient)) return unavailableResult(recipient);
    let sender: Eligibility | null = null;
    if (held.from.kind === "agent-session") {
      sender = await this.eligibility({ agent: held.from.agent, sessionId: held.from.sessionId });
      if (sender && isUnavailable(sender)) return unavailableResult(sender);
      if (!sender) sender = { ok: false, reason: `${held.from.agent} sessions can't be checked.` };
    }

    const policy = this.currentPolicy();
    const decided = this.transaction((): Decision => {
      const m = this.journal.get(id)!;
      if (m.state !== "held") return { message: m, changed: false };
      const facts = this.facts(m, recipient as DispatchFacts["recipient"], {
        sender: (sender ?? undefined) as DispatchFacts["sender"],
        now,
        policy,
      });
      const verdict = runGuards(this.guards, facts, this.deps);
      if (verdict.kind === "deny") {
        this.journal.setState(id, "denied", { reason: verdict.reason, clearText: true, from: ["held"] }, now);
        this.audit.record(user, "release", id, "denied", `${verdict.guard}: ${verdict.detail ?? verdict.reason}`, now);
        return { message: this.journal.get(id)!, changed: true };
      }
      if (verdict.kind === "hold") return { message: m, changed: false }; // still waiting on something only the user can give
      const before = this.exchanges.get(m.exchangeId);
      const refused = this.reserveAll(m.from, m.exchangeId, policy, now, () => {
        this.journal.setState(id, "accepted", { clearReason: true, from: ["held"] }, now);
        this.recordParticipants(m.exchangeId, m.from, m.to);
        this.audit.record(user, "release", id, "accepted", null, now);
      });
      if (refused) {
        this.journal.setState(id, "denied", { reason: refused, clearText: true, from: ["held"] }, now);
        this.audit.record(user, "release", id, "denied", refused, now);
      }
      return { message: this.journal.get(id)!, changed: true, capped: refused ? undefined : this.cappedAfter(m.exchangeId, before) };
    });
    const title = sender?.ok ? sender.session.title : null;
    return this.afterDecision(decided, { fromTitle: title });
  }

  /** The user declines a held message. */
  decline(id: string, now = Date.now()): SendResult {
    const reason = "The user declined this message.";
    if (this.journal.setState(id, "denied", { reason, clearText: true, from: ["held"] }, now)) {
      this.audit.record({ kind: "user" }, "release", id, "denied", reason, now);
      this.emitState(this.journal.get(id)!);
    }
    const m = this.journal.get(id);
    return m ? resultOf(m) : { id: null, state: "denied", reason: "No such message." };
  }

  private expire(m: JournalMessage, now: number) {
    const reason = "The user didn't decide before this message expired. It wasn't sent.";
    if (this.journal.setState(m.id, "expired", { reason, clearText: true, from: ["held"] }, now)) {
      this.audit.record({ kind: "system", component: "messenger" }, "expire", m.id, "expired", null, now);
      this.emitState(this.journal.get(m.id)!);
    }
  }

  // ---- exchanges: the user's Stop and Extend ----

  stopExchange(id: string, now = Date.now()): boolean {
    if (!this.exchanges.stop(id, now)) return false;
    this.audit.record({ kind: "user" }, "stop-exchange", id, "stopped", null, now);
    this.emitExchange("stopped", this.exchanges.get(id)!);
    return true;
  }

  extendExchange(id: string, more: number, now = Date.now()): boolean {
    const bound = POLICY_BOUNDS.exchangeBudget.max; // never more than the policy's own upper bound at once
    if (!Number.isInteger(more) || more < 1 || more > bound || !this.exchanges.extend(id, more, now)) return false;
    this.audit.record({ kind: "user" }, "extend-exchange", id, "extended", `+${more}`, now);
    this.emitExchange("extended", this.exchanges.get(id)!);
    return true;
  }

  // ---- the follower ----

  /** Asks a message's delivery for evidence and settles what it can; returns whether it settled. */
  private followOne(m: JournalMessage): boolean {
    if (this.dispatching.has(m.id)) return false;
    const delivery = this.integrations.get(m.to.agent)?.delivery;
    let seen: Observation;
    try {
      seen = delivery ? delivery.observe(m.to.sessionId, { id: m.id, receipt: m.receipt ?? undefined, sentAt: m.acceptedAt ?? m.createdAt }) : "unknown";
    } catch {
      seen = "unknown";
    }
    const from = [m.state];
    if (seen === "observed") this.settle(m.id, "observed", { from });
    else if (typeof seen === "object") this.settle(m.id, "failed", { reason: seen.failed, from });
    else if (seen === "pending") {
      if (m.state !== "accepted") return false;
      this.settle(m.id, "queued", { from });
    } else {
      this.settle(m.id, "uncertain", {
        reason:
          m.state === "accepted"
            ? "Agent Connector stopped while handing this message over, and the recipient shows no sign of it. It may or may not have arrived."
            : "The recipient's evidence of this message is gone. It may or may not have arrived.",
        from,
      });
    }
    return true;
  }

  /**
   * One pass of the follower: settles in-flight messages by evidence and expires held messages past their time.
   * After a restart, a message still `accepted` (its dispatch never recorded) is looked for, never redispatched.
   */
  follow(now = Date.now()): number {
    let settled = 0;
    for (const m of this.journal.heldExpired(now)) {
      this.expire(m, now);
      settled++;
    }
    for (const m of this.journal.inFlight()) if (this.followOne(m)) settled++;
    // Evidence of an uncertain message can still appear (a Codex thread that ran later): upgrade it, never resend.
    for (const m of this.journal.uncertainSince(now - UNCERTAIN_WATCH_MS)) {
      const delivery = this.integrations.get(m.to.agent)?.delivery;
      try {
        if (delivery?.observe(m.to.sessionId, { id: m.id, receipt: m.receipt ?? undefined, sentAt: m.acceptedAt ?? m.createdAt }) === "observed") {
          this.settle(m.id, "observed", { clearReason: true, from: ["uncertain"] });
          settled++;
        }
      } catch {} // try again next pass
    }
    return settled;
  }

  // ---- retention and purge (§7.9) ----

  /** Clears text past the content retention and removes rows past the metadata retention. Run from tidyLedger's schedule. */
  retain(now = Date.now()): { cleared: number; removed: number } {
    const p = this.currentPolicy();
    const textBefore = now - p.contentRetentionDays * DAY;
    const rowsBefore = now - p.metadataRetentionDays * DAY;
    const settledOnly = "state NOT IN ('held', 'accepted', 'queued')";
    return this.transaction(() => {
      const removed = Number(this.db.prepare(`DELETE FROM agent_messages WHERE created_at < ? AND ${settledOnly}`).run(rowsBefore).changes);
      const cleared = Number(
        this.db.prepare(`UPDATE agent_messages SET text = NULL WHERE text IS NOT NULL AND created_at < ? AND ${settledOnly}`).run(textBefore).changes,
      );
      this.db.prepare("DELETE FROM audit_log WHERE at < ?").run(rowsBefore);
      this.db.prepare("DELETE FROM agent_exchanges WHERE updated_at < ? AND id NOT IN (SELECT exchange_id FROM agent_messages)").run(rowsBefore);
      this.db.exec("DELETE FROM agent_exchange_participants WHERE exchange_id NOT IN (SELECT id FROM agent_exchanges)");
      return { cleared, removed };
    });
  }

  /**
   * The user's purge: message text removed everywhere Agent Connector keeps it. Held messages can't be sent without
   * their text, so they're declined first; each delivery that keeps prompt files removes its copies. Metadata stays
   * until its retention. A delivered message is still in the recipient's own transcript: purge can't reach that.
   */
  purge(now = Date.now()): { cleared: number } {
    for (const m of this.journal.held()) {
      if (this.journal.setState(m.id, "denied", { reason: "Purged before the user decided.", from: ["held"] }, now)) this.emitState(this.journal.get(m.id)!);
    }
    const ids = (this.db.prepare("SELECT id, to_agent FROM agent_messages WHERE text IS NOT NULL").all() as any[]).map((r) => ({
      id: r.id,
      agent: r.to_agent,
    }));
    const cleared = Number(this.db.prepare("UPDATE agent_messages SET text = NULL WHERE text IS NOT NULL").run().changes);
    const byAgent = new Map<string, string[]>();
    for (const { id, agent } of ids) byAgent.set(agent, [...(byAgent.get(agent) ?? []), id]);
    for (const [agent, list] of byAgent) {
      try {
        this.integrations.get(agent)?.delivery?.purge?.(list);
      } catch {} // the journal is cleared regardless
    }
    this.audit.record({ kind: "user" }, "purge", null, "purged", `${cleared} messages`, now);
    return { cleared };
  }
}
