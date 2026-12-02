// Limiters (docs/stage-7-design.md §7.5): resources, separate from guards and
// routing. Each reserves inside the dispatch transaction or refuses; the
// transaction rolls every earlier reservation back when a later one refuses,
// so a send that passes the exchange budget but fails the session rate leaves
// the budget unspent. Task, project and team budgets join later as Limiters.
import type { Db } from "../db.ts";
import type { Exchanges } from "./exchanges.ts";
import type { MessagingPolicy } from "./policy.ts";
import type { Principal } from "./principal.ts";

export interface LimitRequest {
  from: Principal;
  exchangeId: string;
  policy: MessagingPolicy;
  now: number;
}

export interface Limiter {
  id: string;
  /** Inside the dispatch transaction: reserve capacity, or refuse with a reason. */
  reserve(request: LimitRequest): { ok: true } | { ok: false; reason: string };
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
