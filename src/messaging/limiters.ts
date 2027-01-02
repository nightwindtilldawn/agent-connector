// Limiters (docs/stage-7-design.md §7.5): resources, separate from guards and
// routing. Each reserves inside the dispatch transaction or refuses; the
// transaction rolls every earlier reservation back when a later one refuses,
// so a send that passes the exchange budget but fails the session rate leaves
// the budget unspent. Task, project and team budgets join later as Limiters.
import type { Db } from "../db.ts";
import type { Exchanges } from "./exchanges.ts";
import type { MessagingPolicy } from "./policy.ts";
import type { Principal } from "./principal.ts";
import type { Whereabouts } from "./projects.ts";

/** Where a delivery's recipient is, as it is when a limiter asks. */
export interface RecipientPlace {
  /**
   * The projects its session may belong to, and the others that claim it (`Projects.whereNow`). Read when a limiter
   * first asks, and once per decision or look, so a limiter that doesn't need it costs nothing. It is stricter than
   * what messaging's guards go by: they may still remember a folder that doesn't answer now, or take an unreadable
   * worktree for part of the folder around it.
   */
  where(): Whereabouts;
  /** The sender's present placement, when the decision depends on both sessions. */
  whereFrom?(): Whereabouts;
}

/**
 * The delivery a decision would allow: which message, to which session, and where that session is. At the last look
 * before the handoff, the same, read again: the delivery may have waited since, and the owner may have registered or
 * unregistered a project meanwhile.
 */
export interface DeliveryRequest extends RecipientPlace {
  /** The messaging journal's id for the message. */
  messageId: string;
  from: Principal;
  to: { agent: string; sessionId: string };
  /** For a reply that waited for get_replies: when its text is due to be deleted. From then on it isn't sent. */
  textUntil?: number;
  now: number;
}

/** What a last look is asked about: a delivery that was allowed, and may have waited since. */
export interface LastLookRequest extends DeliveryRequest {
  /**
   * Whether both sessions are still in the projects the message was allowed between. "moved": that one is in another
   * project now, or in none, because it changed folder or its folder's project changed. "unread": its project can't be
   * read now. Read when it is asked. Nothing is said for a sender that isn't an agent's session, nor after a look at
   * the recipient's folder: then the guards were just asked again, by where both sessions are now.
   */
  moved(): { who: "sender" | "recipient"; how: "moved" | "unread" } | undefined;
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

/** Captured before asynchronous eligibility checks. Only the engine supplies a notice key. */
export interface DeliveryIntent extends Pick<DeliveryRequest, "from" | "to"> {
  replyTo?: string | null;
  resendOf?: string;
  noticeKey?: string;
  /** With a notice that is news of a project and of no run: that project. */
  noticeProject?: string;
  /** With a notice: the time it is decided at, as its sender gave it. */
  now?: number;
}

export interface Limiter {
  id: string;
  /** Pin an intent across waits. The returned function checks and records it in the hold or reservation transaction. */
  capture?(intent: DeliveryIntent): (messageId: string, place: RecipientPlace) => LimitRefusal | null;
  /** Revalidate a stored intent before consent or a pull, without starting a turn. */
  validate?(request: DeliveryRequest): LimitRefusal | null;
  /** Recheck ordinary permissions too at every handoff of a bound delivery. */
  bound?(messageId: string): boolean;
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
   * over: it is recorded as failed, as a delivery its client refused, and `settled` is told.
   */
  recheck?(request: LastLookRequest): { ok: true } | { ok: false; reason: string };
  /**
   * Inside the transaction that records how an allowed handoff went: `refused` only when the recipient's client
   * definitely did not run the message. That can come after `queued`: a client that took the message can still
   * refuse it (Claude Code refuses a prompt that expired before it was submitted). It never comes after
   * `uncertain`. Called at most once per outcome written; safe to call again for a message.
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
