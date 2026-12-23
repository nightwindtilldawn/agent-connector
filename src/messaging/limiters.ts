// Limiters (docs/stage-7-design.md §7.5): resources, separate from guards and
// routing. Each reserves inside the dispatch transaction or refuses; the
// transaction rolls every earlier reservation back when a later one refuses,
// so a send that passes the exchange budget but fails the session rate leaves
// the budget unspent. Task, project and team budgets join later as Limiters.
import type { Db } from "../db.ts";
import type { Exchanges } from "./exchanges.ts";
import type { MessagingPolicy } from "./policy.ts";
import type { Principal } from "./principal.ts";

/** The delivery a decision would allow: which message, to which session, and the project messaging placed that session in for this decision. */
export interface DeliveryRequest {
  /** The messaging journal's id for the message. */
  messageId: string;
  from: Principal;
  to: { agent: string; sessionId: string };
  /**
   * The recipient's project as messaging's guards read it for this decision, by id: null when its session has no
   * folder or the folder is in no project, undefined when that couldn't be read. One reading decides for the guards
   * and for every limiter: a limiter never places the recipient again for itself.
   */
  toProject: string | null | undefined;
  now: number;
}

export interface LimitRequest extends DeliveryRequest {
  exchangeId: string;
  policy: MessagingPolicy;
  /**
   * Whether accepting the message now allows a handoff to the recipient's client. False for a direct reply that
   * waits in the journal for get_replies (docs/pull-replies-design.md): if it later goes natively, `claim` is asked.
   */
  delivers: boolean;
}

/**
 * A refusal. `forNow` says the cause is the owner's to lift (a pause, a limit the owner can raise): a message the
 * owner is releasing then stays held instead of being denied.
 */
export type LimitRefusal = { ok: false; reason: string; forNow?: true };

export interface Limiter {
  id: string;
  /** Inside the dispatch transaction: reserve capacity, or refuse with a reason. */
  reserve(request: LimitRequest): { ok: true } | LimitRefusal;
  /**
   * Inside the transaction that claims an accepted, waiting reply for a native handoff (the pull fallback): reserve
   * what a handoff costs beyond what `reserve` took when the reply was accepted, or refuse. A refused reply keeps
   * waiting.
   */
  claim?(request: DeliveryRequest): { ok: true } | LimitRefusal;
  /**
   * A last look right before the handoff, after the transaction that allowed it and after everything the delivery
   * waits for first (a billing check). It decides by what stands now, not by what was reserved: it may reserve
   * what the delivery now needs (in a transaction of its own) or refuse. A refusal means the message is not handed
   * over: it is recorded as failed, as a delivery its client refused, and `settled` is told. `toProject` is the
   * reading the decision was made by.
   */
  recheck?(request: DeliveryRequest): { ok: true } | { ok: false; reason: string };
  /**
   * Inside the transaction that records how an allowed handoff went: `refused` only when the message definitely did
   * not reach the recipient's client. Called at most once per outcome written; safe to call again for a message.
   */
  settled?(messageId: string, outcome: "queued" | "refused" | "uncertain", now: number): void;
}

/** Agent sends per exchange: `UPDATE … WHERE used < budget`, succeeding only if a row changed. The user's sends are free. */
export function exchangeBudget(exchanges: Exchanges): Limiter {
  return {
    id: "exchange-budget",
    reserve({ from, exchangeId, policy, now }) {
      const exchange = exchanges.ensure(exchangeId, policy.exchangeBudget, now);
      if (from.kind !== "agent-session") return { ok: true };
      if (exchange.state === "stopped") return { ok: false, reason: "The user stopped this exchange." };
      if (exchanges.reserve(exchangeId, now)) return { ok: true };
      return { ok: false, reason: `This exchange has used its ${exchange.budget} messages. The user can extend it.` };
    },
  };
}

/** Sends a session made in the last minute, counted in the same transaction. */
export function sessionRate(db: Db): Limiter {
  return {
    id: "session-rate",
    reserve({ from, policy, now }) {
      if (from.kind !== "agent-session") return { ok: true };
      const { n } = db
        .prepare("SELECT COUNT(*) AS n FROM agent_messages WHERE from_agent = ? AND from_session = ? AND accepted_at > ?")
        .get(from.agent, from.sessionId, now - 60_000) as { n: number };
      if (Number(n) < policy.sendsPerMinute) return { ok: true };
      return { ok: false, reason: `This session sent ${policy.sendsPerMinute} messages in the last minute. Wait a moment.` };
    },
  };
}
